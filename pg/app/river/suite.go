package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/riverdriver/riverpgxv5"
	"github.com/riverqueue/river/rivermigrate"
	"github.com/riverqueue/river/rivertype"
)

const (
	latestVersion = 8
	pollStep      = 50 * time.Millisecond
)

// e2e owns the shared pool, the isolated schema and the check accumulator.
type e2e struct {
	pool      *pgxpool.Pool
	schema    string
	checkList []checkResult
}

// echoArgs is the payload used by the happy-path worker.
type echoArgs struct {
	Value string `json:"value"`
}

// Kind returns the River job kind.
func (echoArgs) Kind() string { return "river_e2e_echo" }

// echoWorker completes every job immediately.
type echoWorker struct {
	river.WorkerDefaults[echoArgs]
}

// Work records the payload and succeeds.
func (w *echoWorker) Work(_ context.Context, _ *river.Job[echoArgs]) error { return nil }

// retryArgs is the payload used by the retry worker.
type retryArgs struct {
	Value string `json:"value"`
}

// Kind returns the River job kind.
func (retryArgs) Kind() string { return "river_e2e_retry" }

// failBeforeAttempt makes the job fail until it reaches its third attempt.
const failBeforeAttempt = 3

// retryWorker fails twice, then succeeds on the third attempt.
type retryWorker struct {
	river.WorkerDefaults[retryArgs]
}

// Work returns a transient error until the third attempt.
func (w *retryWorker) Work(_ context.Context, job *river.Job[retryArgs]) error {
	if job.Attempt < failBeforeAttempt {
		return fmt.Errorf("transient failure on attempt %d", job.Attempt)
	}
	return nil
}

// immediateRetry schedules every retry without backoff so the suite stays fast.
type immediateRetry struct{}

// NextRetry returns the current time.
func (immediateRetry) NextRetry(*rivertype.JobRow) time.Time { return time.Now() }

// countArgs is the payload used by the concurrent workers.
type countArgs struct {
	Seq int `json:"seq"`
}

// Kind returns the River job kind.
func (countArgs) Kind() string { return "river_e2e_count" }

// countWorker sleeps briefly so concurrent fetches contend on row locks.
type countWorker struct {
	river.WorkerDefaults[countArgs]
	worked *atomic.Int64
}

// Work records one successful execution.
func (w *countWorker) Work(ctx context.Context, _ *river.Job[countArgs]) error {
	select {
	case <-time.After(10 * time.Millisecond):
	case <-ctx.Done():
		return ctx.Err()
	}
	w.worked.Add(1)
	return nil
}

// table renders one schema-qualified table name.
func (s *e2e) table(name string) string {
	return pgx.Identifier{s.schema, name}.Sanitize()
}

// schemaReset recreates the isolated schema from scratch.
func (s *e2e) schemaReset(ctx context.Context) error {
	schema := pgx.Identifier{s.schema}.Sanitize()
	if _, err := s.pool.Exec(ctx, "DROP SCHEMA IF EXISTS "+schema+" CASCADE"); err != nil {
		return fmt.Errorf("drop schema: %w", err)
	}
	if _, err := s.pool.Exec(ctx, "CREATE SCHEMA "+schema); err != nil {
		return fmt.Errorf("create schema: %w", err)
	}
	return nil
}

// schemaDrop removes the isolated schema.
func (s *e2e) schemaDrop(ctx context.Context) {
	_, _ = s.pool.Exec(ctx, "DROP SCHEMA IF EXISTS "+pgx.Identifier{s.schema}.Sanitize()+" CASCADE")
}

// newClient builds one River client bound to the isolated schema.
func (s *e2e) newClient(config *river.Config) (*river.Client[pgx.Tx], error) {
	config.Schema = s.schema
	return river.NewClient[pgx.Tx](riverpgxv5.New(s.pool), config)
}

// migrationsRun applies real riverpgxv5 migrations in two steps and verifies
// the resulting metadata table.
func (s *e2e) migrationsRun(ctx context.Context) error {
	migrator, err := rivermigrate.New(riverpgxv5.New(s.pool), &rivermigrate.Config{Schema: s.schema})
	if err != nil {
		return fmt.Errorf("new migrator: %w", err)
	}
	first, err := migrator.Migrate(ctx, rivermigrate.DirectionUp, &rivermigrate.MigrateOpts{TargetVersion: 2})
	if err != nil {
		return fmt.Errorf("migrate to version 2: %w", err)
	}
	if len(first.Versions) != 2 {
		return fmt.Errorf("expected 2 applied versions, got %d", len(first.Versions))
	}
	versionList, err := s.migrationVersionList(ctx)
	if err != nil {
		return err
	}
	if len(versionList) != 2 || versionList[0] != 1 || versionList[1] != 2 {
		return fmt.Errorf("migration versions after first step = %v", versionList)
	}
	rest, err := migrator.Migrate(ctx, rivermigrate.DirectionUp, nil)
	if err != nil {
		return fmt.Errorf("migrate to latest: %w", err)
	}
	if want := latestVersion - 2; len(rest.Versions) != want {
		return fmt.Errorf("expected %d remaining versions, got %d", want, len(rest.Versions))
	}
	versionList, err = s.migrationVersionList(ctx)
	if err != nil {
		return err
	}
	if len(versionList) != latestVersion || versionList[latestVersion-1] != latestVersion {
		return fmt.Errorf("migration versions after latest step = %v", versionList)
	}
	again, err := migrator.Migrate(ctx, rivermigrate.DirectionUp, nil)
	if err != nil {
		return fmt.Errorf("idempotent migrate: %w", err)
	}
	if len(again.Versions) != 0 {
		return fmt.Errorf("idempotent migrate applied %d versions", len(again.Versions))
	}
	return nil
}

// migrationVersionList reads the applied versions in ascending order.
func (s *e2e) migrationVersionList(ctx context.Context) ([]int, error) {
	rowList, err := s.pool.Query(ctx, "SELECT version FROM "+s.table("river_migration")+" ORDER BY version")
	if err != nil {
		return nil, fmt.Errorf("query migrations: %w", err)
	}
	defer rowList.Close()
	var versionList []int
	for rowList.Next() {
		var version int
		if err := rowList.Scan(&version); err != nil {
			return nil, err
		}
		versionList = append(versionList, version)
	}
	return versionList, rowList.Err()
}

// enumStatesCheck verifies the river_job_state ENUM carries every River state.
func (s *e2e) enumStatesCheck(ctx context.Context) error {
	row, err := s.pool.Query(ctx,
		"SELECT e.enumlabel FROM pg_enum e "+
			"JOIN pg_type t ON t.oid = e.enumtypid "+
			"JOIN pg_namespace n ON n.oid = t.typnamespace "+
			"WHERE t.typname = 'river_job_state' AND n.nspname = $1 "+
			"ORDER BY e.enumsortorder", s.schema)
	if err != nil {
		return fmt.Errorf("query pg_enum: %w", err)
	}
	defer row.Close()
	seen := map[string]bool{}
	for row.Next() {
		var label string
		if err := row.Scan(&label); err != nil {
			return err
		}
		seen[label] = true
	}
	if err := row.Err(); err != nil {
		return err
	}
	wantList := []string{"available", "cancelled", "completed", "discarded", "pending", "retryable", "running", "scheduled"}
	for _, want := range wantList {
		if !seen[want] {
			return fmt.Errorf("missing enum label %q in %v", want, seen)
		}
	}
	return nil
}

// compositePkCheck proves river_migration uses the (line, version) primary key.
func (s *e2e) compositePkCheck(ctx context.Context) error {
	_, err := s.pool.Exec(ctx,
		"INSERT INTO "+s.table("river_migration")+" (line, version) VALUES ($1, $2)", "main", 1)
	if err == nil {
		return errors.New("duplicate (line, version) insert unexpectedly succeeded")
	}
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != "23505" {
		return fmt.Errorf("expected unique violation 23505, got %v", err)
	}
	return nil
}

// enqueueDequeueRun inserts jobs through the client and waits for completion.
func (s *e2e) enqueueDequeueRun(ctx context.Context) error {
	queue := "river_e2e_main"
	worker := river.NewWorkers()
	river.AddWorker(worker, &echoWorker{})
	client, err := s.newClient(&river.Config{
		Queues:  map[string]river.QueueConfig{queue: {MaxWorkers: 4}},
		Workers: worker,
	})
	if err != nil {
		return err
	}
	eventChan, eventCancel := client.Subscribe(river.EventKindJobCompleted)
	defer eventCancel()
	if err := client.Start(ctx); err != nil {
		return fmt.Errorf("start client: %w", err)
	}
	defer func() { _ = client.Stop(context.WithoutCancel(ctx)) }()

	idList := make([]int64, 0, 3)
	for _, value := range []string{"alpha", "beta", "gamma"} {
		inserted, err := client.Insert(ctx, echoArgs{Value: value}, &river.InsertOpts{Queue: queue})
		if err != nil {
			return fmt.Errorf("insert %q: %w", value, err)
		}
		idList = append(idList, inserted.Job.ID)
	}
	if err := waitCompleted(ctx, eventChan, len(idList)); err != nil {
		return err
	}
	for _, id := range idList {
		job, err := client.JobGet(ctx, id)
		if err != nil {
			return fmt.Errorf("job %d: %w", id, err)
		}
		if job.State != rivertype.JobStateCompleted {
			return fmt.Errorf("job %d state = %s", id, job.State)
		}
		if job.FinalizedAt == nil || job.Attempt != 1 {
			return fmt.Errorf("job %d finalized_at=%v attempt=%d", id, job.FinalizedAt, job.Attempt)
		}
		var args echoArgs
		if err := json.Unmarshal(job.EncodedArgs, &args); err != nil {
			return fmt.Errorf("job %d args: %w", id, err)
		}
		if args.Value == "" {
			return fmt.Errorf("job %d lost its args", id)
		}
	}
	return nil
}

// retryRun verifies failed jobs are retried and eventually complete.
func (s *e2e) retryRun(ctx context.Context) error {
	queue := "river_e2e_retry"
	worker := river.NewWorkers()
	river.AddWorker(worker, &retryWorker{})
	client, err := s.newClient(&river.Config{
		Queues:      map[string]river.QueueConfig{queue: {MaxWorkers: 2}},
		RetryPolicy: immediateRetry{},
		Workers:     worker,
	})
	if err != nil {
		return err
	}
	eventChan, eventCancel := client.Subscribe(river.EventKindJobCompleted)
	defer eventCancel()
	if err := client.Start(ctx); err != nil {
		return fmt.Errorf("start client: %w", err)
	}
	defer func() { _ = client.Stop(context.WithoutCancel(ctx)) }()

	inserted, err := client.Insert(ctx, retryArgs{Value: "retry"}, &river.InsertOpts{
		MaxAttempts: 5,
		Queue:       queue,
	})
	if err != nil {
		return fmt.Errorf("insert: %w", err)
	}
	if err := waitCompleted(ctx, eventChan, 1); err != nil {
		return err
	}
	job, err := client.JobGet(ctx, inserted.Job.ID)
	if err != nil {
		return err
	}
	if job.State != rivertype.JobStateCompleted {
		return fmt.Errorf("state = %s", job.State)
	}
	if job.Attempt != failBeforeAttempt {
		return fmt.Errorf("attempt = %d, want %d", job.Attempt, failBeforeAttempt)
	}
	if len(job.Errors) != failBeforeAttempt-1 {
		return fmt.Errorf("errors = %d, want %d", len(job.Errors), failBeforeAttempt-1)
	}
	return nil
}

// cancelRun verifies a scheduled job is cancelled before it runs.
func (s *e2e) cancelRun(ctx context.Context) error {
	queue := "river_e2e_cancel"
	worker := river.NewWorkers()
	river.AddWorker(worker, &echoWorker{})
	client, err := s.newClient(&river.Config{
		Queues:  map[string]river.QueueConfig{queue: {MaxWorkers: 1}},
		Workers: worker,
	})
	if err != nil {
		return err
	}
	defer func() { _ = client.Stop(context.WithoutCancel(ctx)) }()

	inserted, err := client.Insert(ctx, echoArgs{Value: "cancel"}, &river.InsertOpts{
		Queue:       queue,
		ScheduledAt: time.Now().Add(time.Hour),
	})
	if err != nil {
		return fmt.Errorf("insert: %w", err)
	}
	cancelled, err := client.JobCancel(ctx, inserted.Job.ID)
	if err != nil {
		return fmt.Errorf("cancel: %w", err)
	}
	if cancelled.State != rivertype.JobStateCancelled {
		return fmt.Errorf("state = %s", cancelled.State)
	}
	if cancelled.FinalizedAt == nil {
		return errors.New("cancelled job has no finalized_at")
	}
	return nil
}

// skipLockedRun runs two clients against one queue and verifies exactly-once
// processing under SELECT ... FOR UPDATE SKIP LOCKED contention.
func (s *e2e) skipLockedRun(ctx context.Context) error {
	queue := "river_e2e_concurrent"
	total := 48
	var worked atomic.Int64
	var clientList []*river.Client[pgx.Tx]
	for index := 0; index < 2; index++ {
		worker := river.NewWorkers()
		river.AddWorker(worker, &countWorker{worked: &worked})
		client, err := s.newClient(&river.Config{
			Queues:  map[string]river.QueueConfig{queue: {MaxWorkers: 3}},
			Workers: worker,
		})
		if err != nil {
			return err
		}
		clientList = append(clientList, client)
	}
	for _, client := range clientList {
		if err := client.Start(ctx); err != nil {
			return fmt.Errorf("start client: %w", err)
		}
	}
	defer func() {
		for _, client := range clientList {
			_ = client.Stop(context.WithoutCancel(ctx))
		}
	}()
	paramList := make([]river.InsertManyParams, 0, total)
	for seq := 0; seq < total; seq++ {
		paramList = append(paramList, river.InsertManyParams{
			Args:       countArgs{Seq: seq},
			InsertOpts: &river.InsertOpts{Queue: queue},
		})
	}
	if _, err := clientList[0].InsertMany(ctx, paramList); err != nil {
		return fmt.Errorf("insert many: %w", err)
	}
	if err := waitCompletedCount(ctx, s, queue, total); err != nil {
		return err
	}
	if got := worked.Load(); got != int64(total) {
		return fmt.Errorf("workers processed %d jobs, want %d", got, total)
	}
	return nil
}

// advisoryLockRun checks that a transaction-scoped advisory lock excludes a
// second session until commit.
func (s *e2e) advisoryLockRun(ctx context.Context) error {
	const key = int64(0x5249564552)
	holder, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = holder.Rollback(context.WithoutCancel(ctx)) }()
	if _, err := holder.Exec(ctx, "SELECT pg_advisory_xact_lock($1)", key); err != nil {
		return fmt.Errorf("acquire holder lock: %w", err)
	}
	waitCtx, waitCancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer waitCancel()
	contender, err := s.pool.Begin(waitCtx)
	if err != nil {
		return err
	}
	defer func() { _ = contender.Rollback(context.WithoutCancel(ctx)) }()
	if _, err := contender.Exec(waitCtx, "SET LOCAL lock_timeout = '250ms'"); err != nil {
		return err
	}
	if _, err := contender.Exec(waitCtx, "SELECT pg_advisory_xact_lock($1)", key); err == nil {
		return errors.New("contending session acquired a held advisory lock")
	} else {
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "55P03" {
			return fmt.Errorf("expected lock_not_available 55P03, got %v", err)
		}
	}
	_ = contender.Rollback(context.WithoutCancel(ctx))
	if err := holder.Commit(ctx); err != nil {
		return err
	}
	after, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = after.Rollback(context.WithoutCancel(ctx)) }()
	if _, err := after.Exec(ctx, "SELECT pg_advisory_xact_lock($1)", key); err != nil {
		return fmt.Errorf("acquire after release: %w", err)
	}
	return nil
}

// listenNotifyRun verifies cross-session LISTEN/NOTIFY delivery.
func (s *e2e) listenNotifyRun(ctx context.Context) error {
	listener, err := s.pool.Acquire(ctx)
	if err != nil {
		return err
	}
	defer listener.Release()
	if _, err := listener.Exec(ctx, "LISTEN river_e2e_notify"); err != nil {
		return fmt.Errorf("listen: %w", err)
	}
	if _, err := s.pool.Exec(ctx, "SELECT pg_notify('river_e2e_notify', 'payload-1')"); err != nil {
		return fmt.Errorf("notify: %w", err)
	}
	waitCtx, waitCancel := context.WithTimeout(ctx, 5*time.Second)
	defer waitCancel()
	notification, err := listener.Conn().WaitForNotification(waitCtx)
	if err != nil {
		return fmt.Errorf("wait notification: %w", err)
	}
	if notification.Payload != "payload-1" {
		return fmt.Errorf("payload = %q", notification.Payload)
	}
	return nil
}

// batchCopyRun verifies both extended-protocol batch inserts and pgx binary
// COPY inserts.
func (s *e2e) batchCopyRun(ctx context.Context) error {
	queue := "river_e2e_batch"
	worker := river.NewWorkers()
	river.AddWorker(worker, &echoWorker{})
	client, err := s.newClient(&river.Config{
		Queues:  map[string]river.QueueConfig{queue: {MaxWorkers: 1}},
		Workers: worker,
	})
	if err != nil {
		return err
	}
	defer func() { _ = client.Stop(context.WithoutCancel(ctx)) }()
	extendedList := make([]river.InsertManyParams, 0, 5)
	for index := 0; index < 5; index++ {
		extendedList = append(extendedList, river.InsertManyParams{
			Args:       echoArgs{Value: fmt.Sprintf("extended-%d", index)},
			InsertOpts: &river.InsertOpts{Queue: queue},
		})
	}
	if _, err := client.InsertMany(ctx, extendedList); err != nil {
		return fmt.Errorf("insert many: %w", err)
	}
	fastList := make([]river.InsertManyParams, 0, 20)
	for index := 0; index < 20; index++ {
		fastList = append(fastList, river.InsertManyParams{
			Args:       echoArgs{Value: fmt.Sprintf("copy-%d", index)},
			InsertOpts: &river.InsertOpts{Queue: queue},
		})
	}
	copied, err := client.InsertManyFast(ctx, fastList)
	if err != nil {
		return fmt.Errorf("insert many fast: %w", err)
	}
	if copied != len(fastList) {
		return fmt.Errorf("copy inserted %d rows, want %d", copied, len(fastList))
	}
	var count int
	if err := s.pool.QueryRow(ctx,
		"SELECT count(*) FROM "+s.table("river_job")+" WHERE queue = $1", queue).Scan(&count); err != nil {
		return err
	}
	if want := len(extendedList) + len(fastList); count != want {
		return fmt.Errorf("river_job count = %d, want %d", count, want)
	}
	var lastID int64
	if err := s.pool.QueryRow(ctx,
		"SELECT max(id) FROM "+s.table("river_job")+" WHERE queue = $1", queue).Scan(&lastID); err != nil {
		return err
	}
	job, err := client.JobGet(ctx, lastID)
	if err != nil {
		return err
	}
	var args echoArgs
	if err := json.Unmarshal(job.EncodedArgs, &args); err != nil {
		return fmt.Errorf("copy args: %w", err)
	}
	if args.Value == "" {
		return errors.New("copy job lost its args")
	}
	return nil
}

// uniqueOptsRun exercises River unique jobs, the `bit(8)` unique_states mask
// and the `xmax` distinction between a fresh insert and an upsert.
func (s *e2e) uniqueOptsRun(ctx context.Context) error {
	queue := "river_e2e_unique"
	worker := river.NewWorkers()
	river.AddWorker(worker, &echoWorker{})
	client, err := s.newClient(&river.Config{
		Queues:  map[string]river.QueueConfig{queue: {MaxWorkers: 1}},
		Workers: worker,
	})
	if err != nil {
		return err
	}
	defer func() { _ = client.Stop(context.WithoutCancel(ctx)) }()
	opts := &river.InsertOpts{
		Queue:      queue,
		UniqueOpts: river.UniqueOpts{ByArgs: true},
	}
	first, err := client.Insert(ctx, echoArgs{Value: "unique"}, opts)
	if err != nil {
		return fmt.Errorf("first unique insert: %w", err)
	}
	second, err := client.Insert(ctx, echoArgs{Value: "unique"}, opts)
	if err != nil {
		return fmt.Errorf("second unique insert: %w", err)
	}
	if second.Job.ID != first.Job.ID {
		return fmt.Errorf("unique insert created job %d, want existing %d", second.Job.ID, first.Job.ID)
	}
	var states string
	var inMask bool
	if err := s.pool.QueryRow(ctx,
		"SELECT unique_states::text, "+s.table("river_job_state_in_bitmask")+"(unique_states, state) "+
			"FROM "+s.table("river_job")+" WHERE id = $1", first.Job.ID).Scan(&states, &inMask); err != nil {
		return fmt.Errorf("read unique_states: %w", err)
	}
	if len(states) != 8 {
		return fmt.Errorf("unique_states width = %d (%q), want 8", len(states), states)
	}
	if !inMask {
		return fmt.Errorf("unique_states %q does not contain the current state", states)
	}
	var fresh bool
	if err := s.pool.QueryRow(ctx,
		"INSERT INTO "+s.table("river_job")+" (id, args, kind, max_attempts) VALUES ($1, '{}'::jsonb, 'river_e2e_unique_probe', 1) "+
			"ON CONFLICT (id) DO UPDATE SET attempt = river_job.attempt RETURNING (xmax = 0)",
		first.Job.ID+1_000_000).Scan(&fresh); err != nil {
		return fmt.Errorf("fresh insert returning xmax: %w", err)
	}
	if !fresh {
		return errors.New("fresh insert reported a non-zero xmax")
	}
	var updated bool
	if err := s.pool.QueryRow(ctx,
		"INSERT INTO "+s.table("river_job")+" (id, args, kind, max_attempts) VALUES ($1, '{}'::jsonb, 'river_e2e_unique_probe', 1) "+
			"ON CONFLICT (id) DO UPDATE SET attempt = river_job.attempt RETURNING (xmax != 0)",
		first.Job.ID+1_000_000).Scan(&updated); err != nil {
		return fmt.Errorf("upsert returning xmax: %w", err)
	}
	if !updated {
		return errors.New("ON CONFLICT DO UPDATE reported a zero xmax")
	}
	return nil
}

// waitCompleted waits for want completion events on one client subscription.
func waitCompleted(ctx context.Context, eventChan <-chan *river.Event, want int) error {
	seen := 0
	for seen < want {
		select {
		case event, ok := <-eventChan:
			if !ok {
				return errors.New("event subscription closed")
			}
			if event.Kind == river.EventKindJobCompleted {
				seen++
			}
		case <-ctx.Done():
			return fmt.Errorf("waited for %d/%d completions: %w", seen, want, ctx.Err())
		}
	}
	return nil
}

// waitCompletedCount polls the job table until want jobs of queue complete.
func waitCompletedCount(ctx context.Context, s *e2e, queue string, want int) error {
	for {
		var count int
		err := s.pool.QueryRow(ctx,
			"SELECT count(*) FROM "+s.table("river_job")+
				" WHERE queue = $1 AND state = 'completed'", queue).Scan(&count)
		if err != nil {
			return err
		}
		if count >= want {
			return nil
		}
		select {
		case <-time.After(pollStep):
		case <-ctx.Done():
			return fmt.Errorf("waited for %d/%d completions: %w", count, want, ctx.Err())
		}
	}
}
