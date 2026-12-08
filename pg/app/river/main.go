// Command river_e2e drives the upstream River job queue against a live anydbd.
//
// The suite applies real riverpgxv5 migrations and exercises enqueue, dequeue,
// retry and cancellation through the upstream River client. It also checks the
// PostgreSQL features River depends on directly: enum job states, composite
// primary keys, SELECT ... FOR UPDATE SKIP LOCKED, advisory locks,
// LISTEN/NOTIFY and pgx binary COPY batch inserts.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	defaultSchema  = "river_e2e"
	defaultTimeout = 2 * time.Minute
)

// options holds the command-line configuration of one run.
type options struct {
	dsn     string
	schema  string
	timeout time.Duration
	keep    bool
}

// checkResult records one named assertion and its failure.
type checkResult struct {
	name string
	err  error
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "river_e2e:", err)
		os.Exit(1)
	}
}

// parseFlags resolves CLI arguments and environment fallbacks.
func parseFlags(argList []string) (*options, error) {
	flagSet := flag.NewFlagSet("river_e2e", flag.ContinueOnError)
	dsn := flagSet.String("dsn", os.Getenv("ANYDB_DSN"), "PostgreSQL connection string")
	schema := flagSet.String("schema", defaultSchema, "isolated schema for the River tables")
	timeout := flagSet.Duration("timeout", defaultTimeout, "overall suite timeout")
	keep := flagSet.Bool("keep", false, "keep the isolated schema after the run")
	if err := flagSet.Parse(argList); err != nil {
		return nil, err
	}
	if *dsn == "" {
		return nil, errors.New("missing --dsn or ANYDB_DSN")
	}
	if *timeout <= 0 {
		return nil, errors.New("--timeout must be positive")
	}
	if *schema == "" {
		return nil, errors.New("--schema must not be empty")
	}
	return &options{dsn: *dsn, schema: *schema, timeout: *timeout, keep: *keep}, nil
}

// run executes the whole suite and returns a non-nil error when any check fails.
func run() error {
	opt, err := parseFlags(os.Args[1:])
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), opt.timeout)
	defer cancel()

	pool, err := pgxpool.New(ctx, opt.dsn)
	if err != nil {
		return err
	}
	defer pool.Close()
	if err := pool.Ping(ctx); err != nil {
		return fmt.Errorf("connect: %w", err)
	}

	suite := &e2e{pool: pool, schema: opt.schema}
	if err := suite.schemaReset(ctx); err != nil {
		return err
	}
	if !opt.keep {
		defer suite.schemaDrop(context.WithoutCancel(ctx))
	}

	suite.checkList = append(suite.checkList,
		checkResult{"migrations", suite.migrationsRun(ctx)},
		checkResult{"enum_states", suite.enumStatesCheck(ctx)},
		checkResult{"composite_pk", suite.compositePkCheck(ctx)},
		checkResult{"enqueue_dequeue", suite.enqueueDequeueRun(ctx)},
		checkResult{"retry", suite.retryRun(ctx)},
		checkResult{"cancel", suite.cancelRun(ctx)},
		checkResult{"skip_locked", suite.skipLockedRun(ctx)},
		checkResult{"advisory_lock", suite.advisoryLockRun(ctx)},
		checkResult{"listen_notify", suite.listenNotifyRun(ctx)},
		checkResult{"batch_copy", suite.batchCopyRun(ctx)},
		checkResult{"unique_opts", suite.uniqueOptsRun(ctx)},
	)

	failed := 0
	for _, result := range suite.checkList {
		if result.err != nil {
			failed++
			fmt.Printf("FAIL %-16s %v\n", result.name, result.err)
			continue
		}
		fmt.Printf("PASS %-16s\n", result.name)
	}
	if failed > 0 {
		return fmt.Errorf("%d check(s) failed", failed)
	}
	fmt.Printf("all %d checks passed\n", len(suite.checkList))
	return nil
}
