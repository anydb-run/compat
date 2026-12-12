// End-to-end Asynq checks against a live anydbd Valkey listener.
//
// The checks drive the real upstream client, server, scheduler and inspector
// over go-redis v9 (RESP3 plus CLIENT SETINFO), then call the upstream
// internal/rdb scripts directly so Lua features such as table.getn,
// string.find/string.sub and redis.status_reply/redis.error_reply run on the
// server. Raw protocol checks cover LPUSH/LMOVE/BLMOVE, KEYS/SCAN and the
// blocking list wakeup path.

package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/hibiken/asynq"
	"github.com/hibiken/asynq/internal/base"
	"github.com/hibiken/asynq/internal/rdb"
	"github.com/hibiken/asynq/internal/testutil"
	"github.com/redis/go-redis/v9"
)

const pollStep = 50 * time.Millisecond

// suite owns the shared raw connection and the resolved connection option.
type suite struct {
	opt  option
	conn asynq.RedisClientOpt
	raw  *redis.Client
}

// checkRun pairs one check name with its body.
type checkRun struct {
	name string
	run  func(context.Context) error
}

// newSuite dials the listener and verifies it answers before any check runs.
func newSuite(ctx context.Context, opt *option) (*suite, error) {
	raw := redis.NewClient(&redis.Options{
		Addr:         opt.addr,
		Password:     opt.password,
		ReadTimeout:  10 * time.Second,
		WriteTimeout: 10 * time.Second,
	})
	if err := raw.Ping(ctx).Err(); err != nil {
		raw.Close()
		return nil, fmt.Errorf("connect %s: %w", opt.addr, err)
	}
	return &suite{
		opt:  *opt,
		conn: asynq.RedisClientOpt{Addr: opt.addr, Password: opt.password},
		raw:  raw,
	}, nil
}

// close releases the raw pool.
func (s *suite) close() { s.raw.Close() }

// queueName isolates one check from every other check and process.
func (s *suite) queueName(label string) string {
	return fmt.Sprintf("e2e-%s-%d", label, os.Getpid())
}

// reset drops every key of one logical queue so a rerun of the same process
// id starts empty. The published queue name is withdrawn too, so a stale
// entry cannot make the inspector believe the queue still exists.
func (s *suite) reset(ctx context.Context, qname string) error {
	pattern := base.QueueKeyPrefix(qname) + "*"
	var cursor uint64
	for {
		keyList, next, err := s.raw.Scan(ctx, cursor, pattern, 100).Result()
		if err != nil {
			return fmt.Errorf("scan %s: %w", pattern, err)
		}
		if len(keyList) > 0 {
			if err := s.raw.Del(ctx, keyList...).Err(); err != nil {
				return fmt.Errorf("delete queue keys: %w", err)
			}
		}
		cursor = next
		if cursor == 0 {
			break
		}
	}
	if err := s.raw.SRem(ctx, base.AllQueues, qname).Err(); err != nil {
		return fmt.Errorf("unpublish queue: %w", err)
	}
	return nil
}

// newRDB builds an RDB over the shared pool.
func (s *suite) newRDB() *rdb.RDB { return rdb.NewRDB(s.raw) }

// checkList runs every check in declaration order.
func (s *suite) checkList(ctx context.Context) []checkResult {
	entryList := []checkRun{
		{"handshake", s.handshakeCheck},
		{"proto_binary", s.protoBinaryCheck},
		{"client_server", s.clientServerCheck},
		{"scheduler", s.schedulerCheck},
		{"scheduled_retry", s.scheduledRetryCheck},
		{"lua_feature", s.luaFeatureCheck},
		{"script_cache", s.scriptCacheCheck},
		{"list_blocking", s.listBlockingCheck},
		{"keys_scan", s.keysScanCheck},
	}
	resultList := make([]checkResult, 0, len(entryList))
	for _, entry := range entryList {
		resultList = append(resultList, checkResult{name: entry.name, err: entry.run(ctx)})
	}
	return resultList
}

// waitFor polls the predicate until it succeeds or the budget expires.
func waitFor(ctx context.Context, budget time.Duration, predicate func() (bool, error)) error {
	timer := time.NewTimer(budget)
	defer timer.Stop()
	ticker := time.NewTicker(pollStep)
	defer ticker.Stop()
	for {
		ok, err := predicate()
		if err != nil {
			return err
		}
		if ok {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-timer.C:
			return fmt.Errorf("timeout after %s", budget)
		case <-ticker.C:
		}
	}
}

// handshakeCheck verifies the RESP3 upgrade and the CLIENT SETINFO identity.
func (s *suite) handshakeCheck(ctx context.Context) error {
	conn := s.raw.Conn()
	defer conn.Close()
	info, err := conn.ClientInfo(ctx).Result()
	if err != nil {
		return fmt.Errorf("client info: %w", err)
	}
	if info.Resp != 3 {
		return fmt.Errorf("expected RESP3, got resp=%d", info.Resp)
	}
	if info.LibVer != redis.Version() {
		return fmt.Errorf("expected lib-ver=%q, got %q", redis.Version(), info.LibVer)
	}
	if !strings.HasPrefix(info.LibName, "go-redis(") {
		return fmt.Errorf("expected go-redis lib-name, got %q", info.LibName)
	}
	if err := conn.ClientSetInfo(ctx, redis.WithLibraryName("asynq-e2e")).Err(); err != nil {
		return fmt.Errorf("client setinfo: %w", err)
	}
	info, err = conn.ClientInfo(ctx).Result()
	if err != nil {
		return fmt.Errorf("client info after setinfo: %w", err)
	}
	if !strings.Contains(info.LibName, "asynq-e2e") {
		return fmt.Errorf("CLIENT SETINFO not applied, got lib-name %q", info.LibName)
	}
	return nil
}

// protoBinaryCheck stores a protobuf task whose payload carries NUL and 0xFF
// bytes and reads the raw ARGV back from the task hash.
func (s *suite) protoBinaryCheck(ctx context.Context) error {
	qname := s.queueName("proto")
	if err := s.reset(ctx, qname); err != nil {
		return err
	}
	client := asynq.NewClient(s.conn)
	defer client.Close()
	inspector := asynq.NewInspector(s.conn)
	defer inspector.Close()
	payload := []byte{0x00, 0xff, 0x0a, 0x05, 'a', 0x00, 'b', 0xfe, 0x7f, 0xc3, 0x28}
	taskID := fmt.Sprintf("binary-%d", os.Getpid())
	if _, err := client.Enqueue(
		asynq.NewTask("binary", payload),
		asynq.Queue(qname),
		asynq.TaskID(taskID),
		asynq.Retention(time.Hour),
	); err != nil {
		return fmt.Errorf("enqueue: %w", err)
	}
	stored, err := s.raw.HGet(ctx, base.TaskKey(qname, taskID), "msg").Bytes()
	if err != nil {
		return fmt.Errorf("read encoded message: %w", err)
	}
	if !bytes.Contains(stored, payload) {
		return errors.New("encoded protobuf ARGV lost the raw payload bytes")
	}
	if bytes.IndexByte(stored, 0x00) < 0 {
		return errors.New("encoded ARGV is not binary safe")
	}
	info, err := inspector.GetTaskInfo(qname, taskID)
	if err != nil {
		return fmt.Errorf("get task info: %w", err)
	}
	if !bytes.Equal(info.Payload, payload) {
		return fmt.Errorf("payload roundtrip mismatch: %x != %x", info.Payload, payload)
	}
	return nil
}

// clientServerCheck processes a concurrent batch through the upstream server
// and verifies completed task hashes, results and the server registry.
func (s *suite) clientServerCheck(ctx context.Context) error {
	qname := s.queueName("roundtrip")
	if err := s.reset(ctx, qname); err != nil {
		return err
	}
	client := asynq.NewClient(s.conn)
	defer client.Close()
	inspector := asynq.NewInspector(s.conn)
	defer inspector.Close()
	const taskCount = 12
	recordCh := make(chan [2]string, taskCount)
	mux := asynq.NewServeMux()
	mux.HandleFunc("echo", func(ctx context.Context, task *asynq.Task) error {
		if _, err := task.ResultWriter().Write([]byte("ok")); err != nil {
			return err
		}
		recordCh <- [2]string{task.ResultWriter().TaskID(), string(task.Payload())}
		return nil
	})
	srv := asynq.NewServer(s.conn, asynq.Config{
		Concurrency: 4,
		Queues:      map[string]int{qname: 1},
	})
	if err := srv.Start(mux); err != nil {
		return fmt.Errorf("start server: %w", err)
	}
	defer srv.Shutdown()
	if err := waitFor(ctx, 10*time.Second, func() (bool, error) {
		serverList, err := inspector.Servers()
		if err != nil {
			return false, err
		}
		for _, server := range serverList {
			if server.Queues[qname] == 1 {
				return true, nil
			}
		}
		return false, nil
	}); err != nil {
		return fmt.Errorf("wait for server metadata: %w", err)
	}
	want := make(map[string][]byte, taskCount)
	for idx := 0; idx < taskCount; idx++ {
		id := fmt.Sprintf("rt-%d-%02d", os.Getpid(), idx)
		payload := []byte(fmt.Sprintf("payload-%02d", idx))
		want[id] = payload
		if _, err := client.Enqueue(
			asynq.NewTask("echo", payload),
			asynq.Queue(qname),
			asynq.TaskID(id),
			asynq.Retention(time.Hour),
		); err != nil {
			return fmt.Errorf("enqueue %s: %w", id, err)
		}
	}
	deadline := time.NewTimer(30 * time.Second)
	defer deadline.Stop()
	seen := make(map[string]string, taskCount)
	for done := 0; done < taskCount; done++ {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-deadline.C:
			return fmt.Errorf("only %d/%d tasks were processed", done, taskCount)
		case record := <-recordCh:
			seen[record[0]] = record[1]
		}
	}
	// Stop the workers before reading the queue counters: the upstream stats
	// script issues several separate reads, so an idle queue keeps the snapshot
	// consistent while the server metadata has already been validated live.
	srv.Shutdown()
	info, err := inspector.GetQueueInfo(qname)
	if err != nil {
		return fmt.Errorf("queue info: %w", err)
	}
	if info.Completed < taskCount || info.Pending != 0 || info.Active != 0 {
		return fmt.Errorf("queue counters completed=%d pending=%d active=%d", info.Completed, info.Pending, info.Active)
	}
	for id, payload := range want {
		info, err := inspector.GetTaskInfo(qname, id)
		if err != nil {
			return fmt.Errorf("task %s: %w", id, err)
		}
		if info.State != asynq.TaskStateCompleted {
			return fmt.Errorf("task %s state %d, want completed", id, info.State)
		}
		if !bytes.Equal(info.Payload, payload) {
			return fmt.Errorf("task %s payload mismatch", id)
		}
		if string(info.Result) != "ok" {
			return fmt.Errorf("task %s result %q", id, info.Result)
		}
	}
	if len(seen) != taskCount {
		return fmt.Errorf("handler saw %d tasks, want %d", len(seen), taskCount)
	}
	for id, payload := range want {
		if seen[id] != string(payload) {
			return fmt.Errorf("handler payload for %s was %q", id, seen[id])
		}
	}
	return nil
}

// schedulerCheck runs a real scheduler entry and reads its hash metadata back.
func (s *suite) schedulerCheck(ctx context.Context) error {
	qname := s.queueName("cron")
	if err := s.reset(ctx, qname); err != nil {
		return err
	}
	client := asynq.NewClient(s.conn)
	defer client.Close()
	inspector := asynq.NewInspector(s.conn)
	defer inspector.Close()
	tickCh := make(chan struct{}, 4)
	mux := asynq.NewServeMux()
	mux.HandleFunc("tick", func(ctx context.Context, task *asynq.Task) error {
		select {
		case tickCh <- struct{}{}:
		default:
		}
		return nil
	})
	srv := asynq.NewServer(s.conn, asynq.Config{
		Concurrency: 2,
		Queues:      map[string]int{qname: 1},
	})
	if err := srv.Start(mux); err != nil {
		return fmt.Errorf("start server: %w", err)
	}
	defer srv.Shutdown()
	scheduler := asynq.NewScheduler(s.conn, &asynq.SchedulerOpts{
		HeartbeatInterval: time.Second,
		Location:          time.UTC,
	})
	entryID, err := scheduler.Register(
		"@every 1s",
		asynq.NewTask("tick", []byte("cron")),
		asynq.Queue(qname),
		asynq.Retention(time.Hour),
	)
	if err != nil {
		return fmt.Errorf("register: %w", err)
	}
	if err := scheduler.Start(); err != nil {
		return fmt.Errorf("start scheduler: %w", err)
	}
	defer scheduler.Shutdown()
	deadline := time.NewTimer(30 * time.Second)
	defer deadline.Stop()
	for got := 0; got < 2; got++ {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-deadline.C:
			return fmt.Errorf("only %d scheduled tasks ran", got)
		case <-tickCh:
		}
	}
	var entry *asynq.SchedulerEntry
	if err := waitFor(ctx, 15*time.Second, func() (bool, error) {
		entryList, err := inspector.SchedulerEntries()
		if err != nil {
			return false, err
		}
		for _, item := range entryList {
			if item.ID == entryID {
				entry = item
				return true, nil
			}
		}
		return false, nil
	}); err != nil {
		return fmt.Errorf("wait for scheduler entry: %w", err)
	}
	if entry.Spec != "@every 1s" {
		return fmt.Errorf("entry spec %q", entry.Spec)
	}
	if entry.Task.Type() != "tick" {
		return fmt.Errorf("entry task type %q", entry.Task.Type())
	}
	if entry.Prev.IsZero() || entry.Next.IsZero() {
		return errors.New("scheduler entry heartbeat times were not recorded")
	}
	queueFound := false
	for _, opt := range entry.Opts {
		if value, ok := opt.Value().(string); ok && value == qname {
			queueFound = true
		}
	}
	if !queueFound {
		return errors.New("scheduler entry queue option was not recorded")
	}
	return nil
}

// scheduledRetryCheck drives the scheduled and retry ZSets through internal
// rdb, then forwards the due entries into the pending list.
func (s *suite) scheduledRetryCheck(ctx context.Context) error {
	qname := s.queueName("retry")
	if err := s.reset(ctx, qname); err != nil {
		return err
	}
	r := s.newRDB()
	inspector := asynq.NewInspector(s.conn)
	defer inspector.Close()
	retryMsg := testutil.NewTaskMessageWithQueue("retryable", []byte("payload"), qname)
	if err := r.Enqueue(ctx, retryMsg); err != nil {
		return fmt.Errorf("enqueue retry task: %w", err)
	}
	got, _, err := r.Dequeue(qname)
	if err != nil {
		return fmt.Errorf("dequeue retry task: %w", err)
	}
	if got.ID != retryMsg.ID {
		return fmt.Errorf("dequeued %s, want %s", got.ID, retryMsg.ID)
	}
	if err := r.Retry(ctx, got, time.Now().Add(-time.Second), "boom", true); err != nil {
		return fmt.Errorf("retry: %w", err)
	}
	retryList, err := inspector.ListRetryTasks(qname)
	if err != nil {
		return fmt.Errorf("list retry: %w", err)
	}
	if len(retryList) != 1 || retryList[0].ID != retryMsg.ID {
		return fmt.Errorf("retry zset holds %d entries", len(retryList))
	}
	info, err := inspector.GetTaskInfo(qname, retryMsg.ID)
	if err != nil {
		return fmt.Errorf("retry task info: %w", err)
	}
	if info.State != asynq.TaskStateRetry || info.LastErr != "boom" || info.Retried != 1 {
		return fmt.Errorf("retry metadata state=%d lastErr=%q retried=%d", info.State, info.LastErr, info.Retried)
	}
	if err := r.ForwardIfReady(qname); err != nil {
		return fmt.Errorf("forward retry: %w", err)
	}
	info, err = inspector.GetTaskInfo(qname, retryMsg.ID)
	if err != nil {
		return fmt.Errorf("forwarded task info: %w", err)
	}
	if info.State != asynq.TaskStatePending {
		return fmt.Errorf("forwarded state %d, want pending", info.State)
	}
	scheduledMsg := testutil.NewTaskMessageWithQueue("scheduled", []byte("later"), qname)
	if err := r.Schedule(ctx, scheduledMsg, time.Now().Add(-time.Second)); err != nil {
		return fmt.Errorf("schedule: %w", err)
	}
	scheduledList, err := inspector.ListScheduledTasks(qname)
	if err != nil {
		return fmt.Errorf("list scheduled: %w", err)
	}
	if len(scheduledList) != 1 || scheduledList[0].ID != scheduledMsg.ID {
		return fmt.Errorf("scheduled zset holds %d entries", len(scheduledList))
	}
	if err := r.ForwardIfReady(qname); err != nil {
		return fmt.Errorf("forward scheduled: %w", err)
	}
	info, err = inspector.GetTaskInfo(qname, scheduledMsg.ID)
	if err != nil {
		return fmt.Errorf("scheduled task info: %w", err)
	}
	if info.State != asynq.TaskStatePending {
		return fmt.Errorf("scheduled state %d, want pending", info.State)
	}
	return nil
}

// luaFeatureCheck exercises the Lua builtins Asynq depends on through both
// direct EVAL and the upstream scripts that call them.
func (s *suite) luaFeatureCheck(ctx context.Context) error {
	qname := s.queueName("lua")
	if err := s.reset(ctx, qname); err != nil {
		return err
	}
	r := s.newRDB()
	evalList := []struct {
		script string
		want   any
	}{
		{"return table.getn({1,2,3})", int64(3)},
		{"return string.find('hello world','wor')", int64(7)},
		{"return string.sub('abcdef',2,4)", "bcd"},
		{"return redis.status_reply('OK')", "OK"},
	}
	for _, item := range evalList {
		got, err := s.raw.Eval(ctx, item.script, nil).Result()
		if err != nil {
			return fmt.Errorf("eval %q: %w", item.script, err)
		}
		if got != item.want {
			return fmt.Errorf("eval %q = %v, want %v", item.script, got, item.want)
		}
	}
	if _, err := s.raw.Eval(ctx, "return redis.error_reply('bad')", nil).Result(); err == nil {
		return errors.New("redis.error_reply did not return an error")
	} else if !strings.Contains(err.Error(), "bad") {
		return fmt.Errorf("error_reply message %q", err.Error())
	}
	msg := testutil.NewTaskMessageWithQueue("scripted", []byte("lua"), qname)
	if err := r.Enqueue(ctx, msg); err != nil {
		return fmt.Errorf("enqueue: %w", err)
	}
	got, _, err := r.Dequeue(qname)
	if err != nil {
		return fmt.Errorf("dequeue: %w", err)
	}
	if err := r.Done(ctx, got); err != nil {
		return fmt.Errorf("done status reply: %w", err)
	}
	if err := r.Done(ctx, got); err == nil {
		return errors.New("second done did not return the NOT FOUND error reply")
	}
	pendingMsg := testutil.NewTaskMessageWithQueue("sampled", []byte("memory"), qname)
	if err := r.Enqueue(ctx, pendingMsg); err != nil {
		return fmt.Errorf("enqueue sampled: %w", err)
	}
	stats, err := r.CurrentStats(qname)
	if err != nil {
		return fmt.Errorf("current stats: %w", err)
	}
	if stats.MemoryUsage <= 0 {
		return fmt.Errorf("MEMORY USAGE sample returned %d", stats.MemoryUsage)
	}
	groupKey := base.GroupKey(qname, "g1")
	setKey := base.AggregationSetKey(qname, "g1", "stale-1")
	now := time.Now().Unix()
	if err := s.raw.ZAdd(ctx, base.AllAggregationSets(qname), redis.Z{
		Score:  float64(now - 60),
		Member: setKey,
	}).Err(); err != nil {
		return fmt.Errorf("stage stale aggregation set: %w", err)
	}
	if err := s.raw.ZAdd(ctx, setKey, redis.Z{Score: 1, Member: "stale-id"}).Err(); err != nil {
		return fmt.Errorf("stage stale member: %w", err)
	}
	if err := r.ReclaimStaleAggregationSets(qname); err != nil {
		return fmt.Errorf("reclaim stale sets: %w", err)
	}
	if size, err := s.raw.ZCard(ctx, groupKey).Result(); err != nil {
		return fmt.Errorf("group zcard: %w", err)
	} else if size != 1 {
		return fmt.Errorf("reclaimed group holds %d members", size)
	}
	groupMsg := testutil.NewTaskMessageWithQueue("grouped", []byte("agg"), qname)
	if err := r.AddToGroup(ctx, groupMsg, "g2"); err != nil {
		return fmt.Errorf("add to group: %w", err)
	}
	setID, err := r.AggregationCheck(qname, "g2", time.Now(), 0, 0, 10)
	if err != nil {
		return fmt.Errorf("aggregation check: %w", err)
	}
	if setID == "" {
		return errors.New("aggregation check did not create a set")
	}
	msgList, _, err := r.ReadAggregationSet(qname, "g2", setID)
	if err != nil {
		return fmt.Errorf("read aggregation set: %w", err)
	}
	if len(msgList) != 1 || msgList[0].ID != groupMsg.ID {
		return fmt.Errorf("aggregation set holds %d entries", len(msgList))
	}
	return nil
}

// scriptCacheCheck verifies SCRIPT LOAD/EVALSHA across connections and the
// client-side NOSCRIPT recovery Asynq relies on.
func (s *suite) scriptCacheCheck(ctx context.Context) error {
	sha, err := s.raw.ScriptLoad(ctx, "return redis.status_reply('OK')").Result()
	if err != nil {
		return fmt.Errorf("script load: %w", err)
	}
	other := redis.NewClient(&redis.Options{
		Addr:         s.opt.addr,
		Password:     s.opt.password,
		ReadTimeout:  10 * time.Second,
		WriteTimeout: 10 * time.Second,
	})
	defer other.Close()
	value, err := other.EvalSha(ctx, sha, nil).Result()
	if err != nil {
		return fmt.Errorf("evalsha on another connection: %w", err)
	}
	if value != "OK" {
		return fmt.Errorf("evalsha returned %v", value)
	}
	existsList, err := s.raw.ScriptExists(ctx, sha).Result()
	if err != nil {
		return fmt.Errorf("script exists: %w", err)
	}
	if len(existsList) != 1 || !existsList[0] {
		return fmt.Errorf("script cache lost sha %s", sha)
	}
	if _, err := other.EvalSha(ctx, strings.Repeat("0", 40), nil).Result(); err == nil {
		return errors.New("unknown sha did not return NOSCRIPT")
	} else if !strings.HasPrefix(err.Error(), "NOSCRIPT") {
		return fmt.Errorf("unknown sha error %q", err.Error())
	}
	script := redis.NewScript("return redis.status_reply('OK2')")
	value, err = script.Run(ctx, other, nil).Result()
	if err != nil {
		return fmt.Errorf("script fallback: %w", err)
	}
	if value != "OK2" {
		return fmt.Errorf("script fallback returned %v", value)
	}
	return nil
}

// listBlockingCheck covers LPUSH, LMOVE and the BLMOVE wakeup boundary.
func (s *suite) listBlockingCheck(ctx context.Context) error {
	prefix := s.queueName("list")
	srcKey := prefix + ":src"
	dstKey := prefix + ":dst"
	blockKey := prefix + ":block"
	wakeKey := prefix + ":wake"
	if err := s.raw.LPush(ctx, srcKey, "a", "b").Err(); err != nil {
		return fmt.Errorf("lpush: %w", err)
	}
	moved, err := s.raw.LMove(ctx, srcKey, dstKey, "RIGHT", "LEFT").Result()
	if err != nil {
		return fmt.Errorf("lmove: %w", err)
	}
	if moved != "a" {
		return fmt.Errorf("lmove moved %q, want a", moved)
	}
	pushClient := redis.NewClient(&redis.Options{
		Addr:     s.opt.addr,
		Password: s.opt.password,
	})
	defer pushClient.Close()
	pushErr := make(chan error, 1)
	go func() {
		time.Sleep(150 * time.Millisecond)
		pushErr <- pushClient.LPush(context.Background(), blockKey, "wake").Err()
	}()
	started := time.Now()
	blocked, err := s.raw.BLMove(ctx, blockKey, wakeKey, "LEFT", "RIGHT", 5*time.Second).Result()
	if err != nil {
		return fmt.Errorf("blmove: %w", err)
	}
	if err := <-pushErr; err != nil {
		return fmt.Errorf("background push: %w", err)
	}
	if blocked != "wake" {
		return fmt.Errorf("blmove returned %q, want wake", blocked)
	}
	if elapsed := time.Since(started); elapsed > 3*time.Second {
		return fmt.Errorf("blmove wakeup took %s", elapsed)
	}
	return nil
}

// keysScanCheck verifies KEYS and SCAN agree on the created queue keys.
func (s *suite) keysScanCheck(ctx context.Context) error {
	qname := s.queueName("scan")
	if err := s.reset(ctx, qname); err != nil {
		return err
	}
	client := asynq.NewClient(s.conn)
	defer client.Close()
	taskID := fmt.Sprintf("scan-%d", os.Getpid())
	if _, err := client.Enqueue(
		asynq.NewTask("scan", []byte("scan")),
		asynq.Queue(qname),
		asynq.TaskID(taskID),
	); err != nil {
		return fmt.Errorf("enqueue: %w", err)
	}
	keyList, err := s.raw.Keys(ctx, "asynq:*").Result()
	if err != nil {
		return fmt.Errorf("keys: %w", err)
	}
	pendingKey := base.PendingKey(qname)
	if len(keyList) == 0 || !contains(keyList, pendingKey) {
		return fmt.Errorf("KEYS did not return %s", pendingKey)
	}
	seen := make(map[string]bool, len(keyList))
	var cursor uint64
	for {
		batch, next, err := s.raw.Scan(ctx, cursor, "asynq:*", 10).Result()
		if err != nil {
			return fmt.Errorf("scan: %w", err)
		}
		for _, key := range batch {
			seen[key] = true
		}
		cursor = next
		if cursor == 0 {
			break
		}
	}
	for _, key := range keyList {
		if !seen[key] {
			return fmt.Errorf("SCAN missed key %s", key)
		}
	}
	taskType, err := s.raw.Type(ctx, base.TaskKey(qname, taskID)).Result()
	if err != nil {
		return fmt.Errorf("task type: %w", err)
	}
	if taskType != "hash" {
		return fmt.Errorf("task key type %q, want hash", taskType)
	}
	pendingType, err := s.raw.Type(ctx, pendingKey).Result()
	if err != nil {
		return fmt.Errorf("pending type: %w", err)
	}
	if pendingType != "list" {
		return fmt.Errorf("pending key type %q, want list", pendingType)
	}
	return nil
}

// contains reports whether the list holds the value.
func contains(list []string, value string) bool {
	for _, item := range list {
		if item == value {
			return true
		}
	}
	return false
}
