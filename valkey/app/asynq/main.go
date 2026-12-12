// Command asynq_e2e drives the real upstream Asynq v0.26.0 queue stack
// against a live anydbd Valkey listener.
//
// The module path lives below github.com/hibiken/asynq so the suite can also
// call the upstream internal/rdb scripts directly; the go.mod replace keeps
// ref/eco/app/asynq read-only.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"time"
)

const defaultTimeout = 3 * time.Minute

// option holds one resolved run configuration.
type option struct {
	addr     string
	password string
	timeout  time.Duration
}

// checkResult records one named assertion and its failure.
type checkResult struct {
	name string
	err  error
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "asynq_e2e:", err)
		os.Exit(1)
	}
}

// envOr returns the environment value or the fallback when it is empty.
func envOr(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

// parseFlag resolves the CLI arguments and their environment fallbacks.
func parseFlag(argList []string) (*option, error) {
	set := flag.NewFlagSet("asynq_e2e", flag.ContinueOnError)
	addr := set.String("addr", envOr("ANYDB_VALKEY_ADDR", "127.0.0.1:6379"), "Valkey listener address")
	password := set.String("password", envOr("ANYDB_VALKEY_PASSWORD", "secret"), "Valkey password")
	timeout := set.Duration("timeout", defaultTimeout, "overall suite timeout")
	if err := set.Parse(argList); err != nil {
		return nil, err
	}
	if *addr == "" {
		return nil, errors.New("--addr must not be empty")
	}
	if *timeout <= 0 {
		return nil, errors.New("--timeout must be positive")
	}
	return &option{addr: *addr, password: *password, timeout: *timeout}, nil
}

// run executes every check and returns a non-nil error when any check fails.
func run(argList []string) error {
	opt, err := parseFlag(argList)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), opt.timeout)
	defer cancel()
	suite, err := newSuite(ctx, opt)
	if err != nil {
		return err
	}
	defer suite.close()
	resultList := suite.checkList(ctx)
	failed := 0
	for _, result := range resultList {
		if result.err != nil {
			failed++
			fmt.Printf("FAIL %-20s %v\n", result.name, result.err)
			continue
		}
		fmt.Printf("PASS %-20s\n", result.name)
	}
	if failed > 0 {
		return fmt.Errorf("%d check(s) failed", failed)
	}
	fmt.Printf("all %d checks passed\n", len(resultList))
	return nil
}
