// Shared harness of the headless Tiny RDM administration suite.
//
// The suite calls the real `tinyrdm/backend/services` packages with the `web`
// build tag. This file owns the event bridge those services use in web mode,
// the isolated profile directory, the connection fixture and the CLI helpers
// that render replies exactly like Tiny RDM does.

package admin_e2e

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"tinyrdm/backend/services"
	"tinyrdm/backend/types"
)

const (
	connName = "anydb-admin-e2e"
	dbMain   = 700_001
	dbSparse = 1_000_000
	// The CLI renders one reply per command; a missing event means the service
	// lost the event bridge, so the wait is a hard failure.
	cliWait = 10 * time.Second
	// Monitor batches every second and PubSub every 300 ms.
	eventWait = 8 * time.Second
	// Connection settings keep every scan and load bounded.
	connTimeout  = 10
	execTimeout  = 10
	loadSize     = 16
	refreshEvery = 5
)

var fixture *fixtureState

// eventBridge mirrors the web-mode callbacks installed by `main_web.go`.
type eventBridge struct {
	mu         sync.Mutex
	handlerTbl map[string]func(any)
}

func newEventBridge() *eventBridge {
	return &eventBridge{handlerTbl: map[string]func(any){}}
}

func (b *eventBridge) register(name string, handler func(any)) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.handlerTbl[name] = handler
}

func (b *eventBridge) handlerOf(name string) func(any) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.handlerTbl[name]
}

func (b *eventBridge) emit(name string, data any) {
	handler := b.handlerOf(name)
	if handler != nil {
		handler(data)
	}
}

func (b *eventBridge) capture(name string) *eventSink {
	sink := &eventSink{ch: make(chan any, 256)}
	b.register(name, sink.push)
	return sink
}

// eventSink keeps the last events this suite subscribed to.
type eventSink struct {
	ch chan any
}

func (s *eventSink) push(data any) {
	select {
	case s.ch <- data:
	default:
	}
}

func (s *eventSink) drain() {
	for {
		select {
		case <-s.ch:
		default:
			return
		}
	}
}

func (s *eventSink) next(t *testing.T, what string) any {
	t.Helper()
	select {
	case data := <-s.ch:
		return data
	case <-time.After(eventWait):
		t.Fatalf("timed out waiting for %s", what)
		return nil
	}
}

func (s *eventSink) match(t *testing.T, what string, match func(any) bool) any {
	t.Helper()
	deadline := time.After(eventWait)
	for {
		select {
		case data := <-s.ch:
			if match(data) {
				return data
			}
		case <-deadline:
			t.Fatalf("timed out waiting for %s", what)
			return nil
		}
	}
}

func (s *eventSink) quiet() bool {
	return len(s.ch) == 0
}

// fixtureState is the one open Tiny RDM profile used by every scenario.
type fixtureState struct {
	addr     string
	host     string
	port     int
	password string
	cfg      types.ConnectionConfig
	bridge   *eventBridge
	cli      *cliSession
	cliAddr  string
	cliID    int64
}

func TestMain(m *testing.M) {
	addr := os.Getenv("ANYDB_ADMIN_E2E_ADDR")
	password := os.Getenv("ANYDB_ADMIN_E2E_PASSWORD")
	if addr == "" || password == "" {
		fmt.Fprintln(
			os.Stderr,
			"ANYDB_ADMIN_E2E_ADDR and ANYDB_ADMIN_E2E_PASSWORD are required; run run.js",
		)
		os.Exit(2)
	}
	host, port_text, err := net.SplitHostPort(addr)
	if err != nil {
		fmt.Fprintf(os.Stderr, "invalid ANYDB_ADMIN_E2E_ADDR %q: %v\n", addr, err)
		os.Exit(2)
	}
	port, err := strconv.Atoi(port_text)
	if err != nil || port < 1 || port > 65535 {
		fmt.Fprintf(os.Stderr, "invalid ANYDB_ADMIN_E2E_ADDR port %q\n", port_text)
		os.Exit(2)
	}
	// Every profile write must stay inside this run, so a developer machine
	// never gains a connection created by the suite.
	conf_dir, err := os.MkdirTemp("", "tinyrdm-admin-e2e-")
	if err != nil {
		fmt.Fprintf(os.Stderr, "cannot create the isolated profile: %v\n", err)
		os.Exit(2)
	}
	if err = os.Setenv("XDG_CONFIG_HOME", conf_dir); err != nil {
		fmt.Fprintf(os.Stderr, "cannot isolate the profile: %v\n", err)
		os.Exit(2)
	}
	bridge := newEventBridge()
	services.EmitEventFunc = bridge.emit
	services.RegisterHandlerFunc = bridge.register
	ctx := context.Background()
	services.Connection().Start(ctx)
	services.Browser().Start(ctx)
	services.Cli().Start(ctx)
	services.Pubsub().Start(ctx)
	services.Monitor().Start(ctx)
	fixture = &fixtureState{
		addr:     addr,
		host:     host,
		port:     port,
		password: password,
		bridge:   bridge,
	}
	code := m.Run()
	services.Monitor().StopAll()
	services.Pubsub().StopAll()
	services.Cli().CloseAll()
	services.Browser().Stop()
	os.RemoveAll(conf_dir)
	os.Exit(code)
}

// open saves the connection profile and opens the browser and CLI sessions.
func (f *fixtureState) open(t *testing.T) {
	t.Helper()
	f.cfg = types.ConnectionConfig{
		Name:            connName,
		Network:         "tcp",
		Addr:            f.host,
		Port:            f.port,
		Password:        f.password,
		LastDB:          dbMain,
		DefaultFilter:   "*",
		KeySeparator:    ":",
		ConnTimeout:     connTimeout,
		ExecTimeout:     execTimeout,
		DBFilterType:    "show",
		DBFilterList:    []int{dbMain, dbSparse},
		LoadSize:        loadSize,
		RefreshInterval: refreshEvery,
	}
	resp := services.Connection().SaveConnection("", f.cfg)
	respCheck(t, resp, "SaveConnection")
	if resp.Msg != "" {
		t.Fatalf("SaveConnection message: %s", resp.Msg)
	}
	respCheck(t, services.Connection().TestConnection(f.cfg), "TestConnection")
	respCheck(t, services.Browser().OpenConnection(connName), "OpenConnection")
	sink := f.bridge.capture(outputEvent(connName))
	resp = services.Cli().StartCli(connName, dbMain)
	respCheck(t, resp, "StartCli")
	f.cli = &cliSession{server: connName, bridge: f.bridge, sink: sink}
	sink.drain()
	t.Cleanup(func() {
		services.Cli().CloseCli(connName)
		services.Browser().CloseConnection(connName)
	})
}

// close removes the profile and closes the sessions.
func (f *fixtureState) close(t *testing.T) {
	t.Helper()
	respCheck(t, services.Cli().CloseCli(connName), "CloseCli")
	respCheck(t, services.Browser().CloseConnection(connName), "CloseConnection")
	respCheck(t, services.Connection().DeleteConnection(connName), "DeleteConnection")
}

func respCheck(t *testing.T, resp types.JSResp, what string) {
	t.Helper()
	if !resp.Success {
		t.Fatalf("%s failed: %s", what, resp.Msg)
	}
}

func dataMap(t *testing.T, data any, what string) map[string]any {
	t.Helper()
	out, ok := data.(map[string]any)
	if !ok {
		t.Fatalf("%s data has type %T, want map[string]any", what, data)
	}
	return out
}

// dbName renders the INFO keyspace entry of one logical database.
func dbName(db int) string { return "db" + strconv.Itoa(db) }

func outputEvent(server string) string { return "cmd:output:" + server }

func inputEvent(server string) string { return "cmd:input:" + server }

// cliSession drives the real Tiny RDM CLI service.
type cliSession struct {
	server string
	bridge *eventBridge
	sink   *eventSink
}

// cliReply is the rendered `cliOutput` of one command.
type cliReply struct {
	content []string
	prompt  string
}

func (r cliReply) text() string { return strings.Join(r.content, "\n") }

func (r cliReply) intOf(t *testing.T) int64 {
	t.Helper()
	value, err := strconv.ParseInt(strings.TrimSpace(r.text()), 10, 64)
	if err != nil {
		t.Fatalf("reply %q is not an integer: %v", r.text(), err)
	}
	return value
}

func (c *cliSession) do(t *testing.T, cmd string) cliReply {
	t.Helper()
	c.sink.drain()
	handler := c.bridge.handlerOf(inputEvent(c.server))
	if handler == nil {
		t.Fatalf("CLI input handler for %q is missing", c.server)
	}
	handler(cmd)
	return replyOf(t, c.sink.next(t, "reply of "+cmd), cmd)
}

func (c *cliSession) doOK(t *testing.T, cmd string) {
	t.Helper()
	reply := c.do(t, cmd)
	if reply.text() != "OK" {
		t.Fatalf("%q replied %q, want OK", cmd, reply.text())
	}
}

func (c *cliSession) selectDB(t *testing.T, db int) {
	t.Helper()
	c.doOK(t, "SELECT "+strconv.Itoa(db))
}

// replyOf reads the exported fields of the unexported `cliOutput` value.
func replyOf(t *testing.T, data any, cmd string) cliReply {
	t.Helper()
	value := reflect.ValueOf(data)
	if value.Kind() != reflect.Struct {
		t.Fatalf("%q emitted %T, want a struct", cmd, data)
	}
	out := cliReply{}
	if field := value.FieldByName("Content"); field.IsValid() && field.CanInterface() {
		out.content = field.Interface().([]string)
	}
	if field := value.FieldByName("Prompt"); field.IsValid() && field.CanInterface() {
		out.prompt = field.Interface().(string)
	}
	return out
}

// quoteBytes renders every byte as a Go escape so the CLI reply splitting can
// never corrupt a binary argument and `SplitCmd` restores the exact octets.
func quoteBytes(raw []byte) string {
	var builder strings.Builder
	builder.WriteByte('"')
	for _, octet := range raw {
		fmt.Fprintf(&builder, `\x%02x`, octet)
	}
	builder.WriteByte('"')
	return builder.String()
}

func jsonInto(t *testing.T, data any, out any, what string) {
	t.Helper()
	raw, err := json.Marshal(data)
	if err != nil {
		t.Fatalf("%s cannot be encoded: %v", what, err)
	}
	if err = json.Unmarshal(raw, out); err != nil {
		t.Fatalf("%s cannot be decoded: %v", what, err)
	}
}

func respDataMap(t *testing.T, resp types.JSResp, what string) map[string]any {
	t.Helper()
	respCheck(t, resp, what)
	return dataMap(t, resp.Data, what)
}
