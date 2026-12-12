// Administration scenarios: search index listing, CLIENT LIST/INFO,
// CONFIG GET, MEMORY/OBJECT, SLOWLOG, MONITOR and PubSub.

package admin_e2e

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"tinyrdm/backend/services"
)

type eventNameData struct {
	EventName string `json:"eventName"`
}

type publishData struct {
	Received int64 `json:"received"`
}

type slowLogView struct {
	Timestamp int64  `json:"timestamp"`
	Client    string `json:"client"`
	Addr      string `json:"addr"`
	Cmd       string `json:"cmd"`
	Cost      int64  `json:"cost"`
}

type slowLogData struct {
	List []slowLogView `json:"list"`
}

type subMessageView struct {
	Timestamp int64  `json:"timestamp"`
	Channel   string `json:"channel"`
	Message   string `json:"message"`
}

func searchCheck(t *testing.T, f *fixtureState) {
	t.Helper()
	f.cli.doOK(t, "FT.CREATE adm:idx ON HASH PREFIX 1 adm:h: SCHEMA title TEXT")
	list := f.cli.do(t, "FT._LIST")
	if len(list.content) != 1 || list.content[0] != `1) "adm:idx"` {
		t.Fatalf("FT._LIST after create %v", list.content)
	}
	f.cli.doOK(t, "FT.DROPINDEX adm:idx")
	if got := f.cli.do(t, "FT._LIST").text(); got != "" {
		t.Fatalf("FT._LIST after drop %q", got)
	}
}

func clientCheck(t *testing.T, f *fixtureState) {
	t.Helper()
	respCheck(t, services.Browser().OpenDatabase(connName, dbMain), "OpenDatabase db0")
	data := respDataMap(t, services.Browser().GetClientList(connName), "GetClientList")
	clientLi, ok := data["list"].([]map[string]string)
	if !ok || len(clientLi) != 1 {
		t.Fatalf("CLIENT LIST entries %T/%d", data["list"], len(clientLi))
	}
	entry := clientLi[0]
	if entry["name"] != connName || entry["user"] != "default" {
		t.Fatalf("CLIENT LIST identity %v", entry)
	}
	if entry["db"] != strconv.Itoa(dbMain) || entry["resp"] != "2" || entry["flags"] != "N" {
		t.Fatalf("CLIENT LIST state %v", entry)
	}
	if id, err := strconv.ParseInt(entry["id"], 10, 64); err != nil || id <= 0 {
		t.Fatalf("CLIENT LIST id %q", entry["id"])
	}
	f.cli.selectDB(t, dbMain)
	f.cli.doOK(t, "CLIENT SETNAME adm-cli")
	f.cli.doOK(t, "CLIENT SETINFO LIB-NAME anydb-admin-e2e")
	f.cli.doOK(t, "CLIENT SETINFO LIB-VER 1.2.7")
	f.cliID = f.cli.do(t, "CLIENT ID").intOf(t)
	line := f.cli.do(t, "CLIENT INFO").text()
	fieldTbl := map[string]string{}
	for _, item := range strings.Split(line, " ") {
		kv := strings.SplitN(item, "=", 2)
		if len(kv) == 2 {
			fieldTbl[kv[0]] = kv[1]
		}
	}
	if fieldTbl["id"] != strconv.FormatInt(f.cliID, 10) || fieldTbl["name"] != "adm-cli" {
		t.Fatalf("CLIENT INFO identity %v", fieldTbl)
	}
	if fieldTbl["db"] != strconv.Itoa(dbMain) || fieldTbl["resp"] != "2" ||
		fieldTbl["user"] != "default" {
		t.Fatalf("CLIENT INFO state %v", fieldTbl)
	}
	if fieldTbl["cmd"] != "client|info" || fieldTbl["flags"] != "N" {
		t.Fatalf("CLIENT INFO command %v", fieldTbl)
	}
	if fieldTbl["lib-name"] != "anydb-admin-e2e" || fieldTbl["lib-ver"] != "1.2.7" {
		t.Fatalf("CLIENT INFO library %v", fieldTbl)
	}
	if _, err := strconv.Atoi(fieldTbl["age"]); err != nil {
		t.Fatalf("CLIENT INFO age %v", fieldTbl)
	}
	if _, err := strconv.Atoi(fieldTbl["idle"]); err != nil {
		t.Fatalf("CLIENT INFO idle %v", fieldTbl)
	}
	if !regexp.MustCompile(`^\d+\.\d+\.\d+\.\d+:\d+$`).MatchString(fieldTbl["addr"]) {
		t.Fatalf("CLIENT INFO addr %q", fieldTbl["addr"])
	}
	f.cliAddr = fieldTbl["addr"]
	want := fmt.Sprintf(
		"id=%d name=adm-cli user=default db=%d resp=2 flags=N", f.cliID, dbMain)
	if got := f.cli.do(t, "CLIENT LIST").text(); got != want {
		t.Fatalf("CLIENT LIST %q, want %q", got, want)
	}
}

func configCheck(t *testing.T, f *fixtureState) {
	t.Helper()
	policy := f.cli.do(t, "CONFIG GET maxmemory_policy")
	if !equalContent(policy.content, "1) \"maxmemory_policy\"\r", `2) "noeviction"`) {
		t.Fatalf("CONFIG GET maxmemory_policy %v", policy.content)
	}
	maxmemory := f.cli.do(t, "CONFIG GET maxmemory")
	if !equalContent(maxmemory.content, "1) \"maxmemory\"\r", `2) "0"`) {
		t.Fatalf("CONFIG GET maxmemory %v", maxmemory.content)
	}
	all := f.cli.do(t, "CONFIG GET *")
	if !equalContent(all.content,
		"1) \"databases\"\r", `2) "4294967295"`+"\r",
		"3) \"maxmemory\"\r", `4) "0"`+"\r",
		"5) \"maxmemory_policy\"\r", `6) "noeviction"`) {
		t.Fatalf("CONFIG GET * %v", all.content)
	}
	if got := f.cli.do(t, "CONFIG SET maxmemory 0").text(); !strings.Contains(
		got, "CONFIG SET is disabled in stateless cluster mode") {
		t.Fatalf("CONFIG SET reply %q", got)
	}
	usage := f.cli.do(t, "MEMORY USAGE adm:str:00").intOf(t)
	if usage <= int64(len(stringValue(0))) {
		t.Fatalf("MEMORY USAGE %d", usage)
	}
	if missing := f.cli.do(t, "MEMORY USAGE adm:missing"); len(missing.content) != 0 {
		t.Fatalf("MEMORY USAGE missing %v", missing.content)
	}
	stats := cliArrayPairs(t, f.cli.do(t, "MEMORY STATS").content, "MEMORY STATS")
	if stats["keys.count"] != strconv.FormatInt(f.cli.do(t, "DBSIZE").intOf(t), 10) {
		t.Fatalf("MEMORY STATS keys.count %q", stats["keys.count"])
	}
	if stats["used_memory"] != stats["dataset.bytes"] {
		t.Fatalf("MEMORY STATS memory %v", stats)
	}
	if used, err := strconv.ParseInt(stats["used_memory"], 10, 64); err != nil || used <= 0 {
		t.Fatalf("MEMORY STATS used_memory %q", stats["used_memory"])
	}
	for _, row := range [][2]string{
		{"adm:str:00", "embstr"},
		{"adm:int", "int"},
		{"adm:hash", "listpack"},
		{"adm:set", "intset"},
		{"adm:zset", "listpack"},
		{"adm:list", "listpack"},
		{"adm:json", "json"},
		{"adm:stream", "stream"},
	} {
		got := f.cli.do(t, "OBJECT ENCODING "+row[0]).text()
		if got != row[1] {
			t.Fatalf("OBJECT ENCODING %s = %q, want %q", row[0], got, row[1])
		}
	}
	if got := f.cli.do(t, "OBJECT REFCOUNT adm:str:00").intOf(t); got != 1 {
		t.Fatalf("OBJECT REFCOUNT = %d", got)
	}
	if got := f.cli.do(t, "OBJECT IDLETIME adm:str:00").intOf(t); got < 0 {
		t.Fatalf("OBJECT IDLETIME = %d", got)
	}
	if got := f.cli.do(t, "OBJECT FREQ adm:str:00").text(); !strings.Contains(
		got, "LFU maxmemory policy is not selected") {
		t.Fatalf("OBJECT FREQ reply %q", got)
	}
	if missing := f.cli.do(t, "OBJECT ENCODING adm:missing"); len(missing.content) != 0 {
		t.Fatalf("OBJECT missing %v", missing.content)
	}
}

func slowlogCheck(t *testing.T, f *fixtureState) {
	t.Helper()
	f.cli.doOK(t, "SLOWLOG RESET")
	if got := f.cli.do(t, "SLOWLOG LEN").intOf(t); got != 0 {
		t.Fatalf("SLOWLOG LEN after reset %d", got)
	}
	f.cli.doOK(t, "CLIENT SETNAME adm-cli")
	blocked := f.cli.do(t, "BLPOP adm:slowlog:missing 0.02")
	if len(blocked.content) != 0 || blocked.prompt == "" {
		t.Fatalf("BLPOP reply %+v", blocked)
	}
	if got := f.cli.do(t, "SLOWLOG LEN").intOf(t); got < 1 {
		t.Fatalf("SLOWLOG LEN after BLPOP %d", got)
	}
	text := f.cli.do(t, "SLOWLOG GET 1").text()
	if !strings.Contains(text, `"BLPOP"`) ||
		!strings.Contains(text, `"adm:slowlog:missing"`) {
		t.Fatalf("SLOWLOG GET %q", text)
	}
	data := respDataMap(t, services.Browser().GetSlowLogs(connName, 10), "GetSlowLogs")
	var slow slowLogData
	jsonInto(t, data, &slow, "GetSlowLogs")
	if len(slow.List) < 1 {
		t.Fatalf("GetSlowLogs returned no entry")
	}
	found := false
	for _, entry := range slow.List {
		if entry.Timestamp <= 0 || entry.Cost < 0 {
			t.Fatalf("slow log entry %+v", entry)
		}
		if entry.Cmd != "BLPOP adm:slowlog:missing 0.02" {
			continue
		}
		found = true
		if entry.Client != "adm-cli" || entry.Addr != f.cliAddr {
			t.Fatalf("slow log client %+v", entry)
		}
		if entry.Cost < 20 {
			t.Fatalf("slow log cost %+v", entry)
		}
	}
	if !found {
		t.Fatalf("BLPOP missing from slow log %+v", slow.List)
	}
	f.cli.doOK(t, "SLOWLOG RESET")
	if got := f.cli.do(t, "SLOWLOG LEN").intOf(t); got != 0 {
		t.Fatalf("SLOWLOG LEN after second reset %d", got)
	}
}

var monitorLineRe = regexp.MustCompile(
	`^(\d+)\.(\d{6}) \[(\d+) ([^\]]+)\] "SET" "adm:monitor:probe" "1"$`)

func monitorCheck(t *testing.T, f *fixtureState) {
	t.Helper()
	resp := services.Monitor().StartMonitor(connName)
	respCheck(t, resp, "StartMonitor")
	var start eventNameData
	jsonInto(t, resp.Data, &start, "StartMonitor")
	if !regexp.MustCompile(`^monitor:\d+$`).MatchString(start.EventName) {
		t.Fatalf("StartMonitor event name %q", start.EventName)
	}
	sink := f.bridge.capture(start.EventName)
	f.cli.doOK(t, "SET adm:monitor:probe 1")
	line := sink.match(t, "monitor line", func(data any) bool {
		lineLi, ok := data.([]string)
		if !ok {
			return false
		}
		for _, raw := range lineLi {
			if monitorLineRe.MatchString(raw) {
				return true
			}
		}
		return false
	})
	var raw string
	for _, item := range line.([]string) {
		if monitorLineRe.MatchString(item) {
			raw = item
		}
	}
	part := monitorLineRe.FindStringSubmatch(raw)
	if part[3] != strconv.Itoa(dbMain) || part[4] != f.cliAddr {
		t.Fatalf("monitor line %q", raw)
	}
	respCheck(t, services.Monitor().StopMonitor(connName), "StopMonitor")
	sink.drain()
	f.cli.doOK(t, "SET adm:monitor:probe 2")
	time.Sleep(1500 * time.Millisecond)
	if !sink.quiet() {
		t.Fatalf("monitor still emits after StopMonitor")
	}
}

func pubsubCheck(t *testing.T, f *fixtureState) {
	t.Helper()
	resp := services.Pubsub().StartSubscribe(connName)
	respCheck(t, resp, "StartSubscribe")
	var start eventNameData
	jsonInto(t, resp.Data, &start, "StartSubscribe")
	if !regexp.MustCompile(`^sub:\d+$`).MatchString(start.EventName) {
		t.Fatalf("StartSubscribe event name %q", start.EventName)
	}
	sink := f.bridge.capture(start.EventName)
	// PSUBSCRIBE is confirmed asynchronously, so the first publishes may reach
	// no subscriber; retry until the server reports exactly one receiver.
	sent := publishData{}
	deadline := time.Now().Add(eventWait)
	for {
		pub := services.Pubsub().Publish(connName, "adm:chan", "admin-e2e-payload")
		respCheck(t, pub, "Publish")
		sent = publishData{}
		jsonInto(t, pub.Data, &sent, "Publish")
		if sent.Received == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("PUBLISH received %d, want 1", sent.Received)
		}
		time.Sleep(100 * time.Millisecond)
	}
	message := sink.match(t, "pubsub message", func(data any) bool {
		var messageLi []subMessageView
		raw, err := json.Marshal(data)
		if err != nil {
			return false
		}
		if err = json.Unmarshal(raw, &messageLi); err != nil {
			return false
		}
		for _, item := range messageLi {
			if item.Channel == "adm:chan" && item.Message == "admin-e2e-payload" {
				return true
			}
		}
		return false
	})
	var messageLi []subMessageView
	jsonInto(t, message, &messageLi, "pubsub event")
	matched := false
	for _, item := range messageLi {
		if item.Channel == "adm:chan" && item.Message == "admin-e2e-payload" {
			if item.Timestamp <= 0 {
				t.Fatalf("pubsub timestamp %+v", item)
			}
			matched = true
		}
	}
	if !matched {
		t.Fatalf("pubsub event %+v", messageLi)
	}
	respCheck(t, services.Pubsub().StopSubscribe(connName), "StopSubscribe")
	time.Sleep(200 * time.Millisecond)
	pub := services.Pubsub().Publish(connName, "adm:chan", "after-stop")
	respCheck(t, pub, "Publish after stop")
	jsonInto(t, pub.Data, &sent, "Publish after stop")
	if sent.Received != 0 {
		t.Fatalf("PUBLISH after stop received %d, want 0", sent.Received)
	}
}

func equalContent(content []string, want ...string) bool {
	if len(content) != len(want) {
		return false
	}
	for index, item := range want {
		if content[index] != item {
			return false
		}
	}
	return true
}

// cliArrayPairs reads a flat RESP2 map reply rendered as alternating lines.
func cliArrayPairs(t *testing.T, content []string, what string) map[string]string {
	t.Helper()
	if len(content)%2 != 0 {
		t.Fatalf("%s reply has odd length %d", what, len(content))
	}
	out := map[string]string{}
	for index := 0; index < len(content); index += 2 {
		name := arrayItem(t, content[index], what)
		out[name] = arrayItem(t, content[index+1], what)
	}
	return out
}

func arrayItem(t *testing.T, line, what string) string {
	t.Helper()
	split := strings.Index(line, ") ")
	if split < 0 {
		t.Fatalf("%s entry %q", what, line)
	}
	return strings.Trim(strings.TrimSpace(line[split+2:]), `"`)
}
