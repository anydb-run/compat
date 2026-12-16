#!/usr/bin/env -S bun --no-env-file
// Builds anydbd, starts a TiKV-backed instance when needed, then runs
// the Listmonk E2E suite.
//
// Usage:
//   bun pg/app/listmonk/run.js
//   bun pg/app/listmonk/run.js --no-build
//   bun pg/app/listmonk/run.js --no-start --no-build
//   bun pg/app/listmonk/run.js --dsn "host=127.0.0.1 port=5432 user=anydb password=secret dbname=anydb"

import {
  DEFAULT_DB,
  DEFAULT_USER,
  configResolve,
  daemonEnsure,
  daemonSignalBind,
  daemonStop,
  dsnBuild,
  optParse
} from '../../../lib/daemon.js'
import { DEFAULT_DB_NAME, suiteArgv } from './config.js'

const DIR = import.meta.dirname

export const parse = (arg_li = Bun.argv.slice(2)) =>
  optParse(
    {
      db: { type: 'string', default: DEFAULT_DB },
      dbname: { type: 'string', default: DEFAULT_DB_NAME },
      user: { type: 'string', default: DEFAULT_USER },
      go: { type: 'string', default: 'go' },
      ref: { type: 'string' },
      keep: { type: 'boolean', default: false }
    },
    arg_li
  )

const runInherit = async (argv, cwd) => {
    const child = Bun.spawn(argv, { cwd, stdout: 'inherit', stderr: 'inherit' })
    return child.exited
  },
  help = () => {
    console.log(`Listmonk E2E suite

Options:
  --dsn <dsn>        admin connection string; skips build and start
  --host <host>      local listener host (default: 127.0.0.1)
  --port <port>      PostgreSQL port (default: 5432)
  --db <db>          admin database name (default: anydb)
  --dbname <name>    test database name (default: listmonk_e2e)
  --user <user>      login role (default: anydb)
  --password <pass>  login password (default: secret)
  --bin <path>       anydbd binary (default: anydb/target/debug/anydbd)
  --go <path>        Go launcher (default: go)
  --ref <path>       listmonk source directory (default: ../../../../ref/eco/app/listmonk)
  --keep             keep the test database after the run
  --pd-endpoint-li <list>  test PD endpoints (or ANYDB_PD_ENDPOINT_LI)
  --config <path>          anydbd configuration (or ANYDB_CONFIG)
  --no-build         reuse the existing anydbd binary
  --no-start         connect to an already running anydbd
  --help             show this help
`)
  },
  main = async () => {
    const argv = parse()
    if (argv.help) {
      help()
      return 0
    }
    const cfg = configResolve(argv),
      // The local listener has no TLS, so the local DSN must disable SSL.
      dsn = cfg.external
        ? cfg.dsn
        : dsnBuild(cfg.host, cfg.port, argv.user, cfg.password, argv.db) +
          ' sslmode=disable'
    let daemon = null
    const unbind = daemonSignalBind(() => daemon)
    try {
      daemon = (
        await daemonEnsure({
          pd_endpoint_li: cfg.pd_endpoint_li,
          config: cfg.config,
          host: cfg.host,
          port: cfg.port,
          bin: cfg.bin,
          build: cfg.build,
          start: cfg.start,
          password: cfg.password
        })
      ).daemon
      return await runInherit(
        [argv.go, 'run', ...suiteArgv(dsn, argv.dbname, argv.keep, argv.ref)],
        DIR
      )
    } catch (error) {
      console.error(error.message)
      return 1
    } finally {
      unbind()
      await daemonStop(daemon)
    }
  }

if (import.meta.main) process.exit(await main())
