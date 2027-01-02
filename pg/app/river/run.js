#!/usr/bin/env -S bun --no-env-file
// Builds anydbd when needed, then runs the River job queue E2E suite.
//
// Usage:
//   bun pg/app/river/run.js
//   bun pg/app/river/run.js --no-build
//   bun pg/app/river/run.js --no-start --no-build
//   bun pg/app/river/run.js --dsn "host=127.0.0.1 port=5432 user=anydb password=secret dbname=anydb"

import {
  DEFAULT_DB,
  DEFAULT_USER,
  configResolve,
  daemonEnsure,
  daemonSignalBind,
  daemonStop,
  dsnBuild,
  dsnPairParse,
  dsnParse,
  dsnUriCheck,
  optParse
} from '../../../lib/daemon.js'
import { DEFAULT_SCHEMA, DEFAULT_TIMEOUT, suiteArgv } from './config.js'

const DIR = import.meta.dirname

export const parse = (arg_li = Bun.argv.slice(2)) =>
  optParse(
    {
      db: { type: 'string', default: DEFAULT_DB },
      user: { type: 'string', default: DEFAULT_USER },
      schema: { type: 'string', default: DEFAULT_SCHEMA },
      timeout: { type: 'string', default: DEFAULT_TIMEOUT },
      go: { type: 'string', default: 'go' },
      keep: { type: 'boolean', default: false }
    },
    arg_li
  )

export const targetResolve = (argv, env = process.env) => {
  const cfg = configResolve(argv, env),
    fallback_password =
      argv.password ??
      env.ANYDB_PG_PASSWORD ??
      env.ANYDB_POSTGRESQL_PASSWORD ??
      env.ANYDB_INIT_PASSWORD ??
      env.ANYDB_PASSWORD ??
      cfg.password,
    parsed = cfg.external
      ? dsnParse(cfg.dsn, {
          host: cfg.host,
          port: cfg.port,
          user: argv.user,
          password: fallback_password,
          database: argv.db
        })
      : null,
    password = argv.password ?? parsed?.password ?? fallback_password,
    user = parsed?.user ?? argv.user,
    database = parsed?.database ?? argv.db
  let dsn
  if (cfg.external) {
    const raw_has_password = dsnUriCheck(cfg.dsn)
      ? Boolean(new URL(cfg.dsn).password)
      : dsnPairParse(cfg.dsn).some(([k]) => k === 'password')
    if (argv.password !== undefined || !raw_has_password) {
      if (dsnUriCheck(cfg.dsn)) {
        const url = new URL(cfg.dsn)
        url.password = password
        dsn = url.toString()
      } else {
        const sslmode = /(^|\s)sslmode\s*=\s*'?([A-Za-z0-9_-]+)'?/.exec(cfg.dsn)?.[2]
        dsn =
          dsnBuild(parsed.host, parsed.port, user, password, database) +
          (sslmode ? ` sslmode=${sslmode}` : '')
      }
    } else {
      dsn = cfg.dsn
    }
  } else {
    dsn = dsnBuild(cfg.host, cfg.port, user, password, database)
  }
  return {
    cfg: { ...cfg, password, user, database },
    dsn
  }
}

const runInherit = async (argv, cwd) => {
    const child = Bun.spawn(argv, { cwd, stdout: 'inherit', stderr: 'inherit' })
    return child.exited
  },
  help = () => {
    console.log(`River job queue E2E suite

Options:
  --dsn <dsn>        external anydbd connection string; skips build and start
  --host <host>      local listener host (default: 127.0.0.1)
  --port <port>      PostgreSQL port (default: 5432)
  --db <db>          database name (default: ${DEFAULT_DB})
  --user <user>      login role (default: ${DEFAULT_USER})
  --password <pass>  login password (default: secret)
  --schema <name>    isolated River schema (default: river_e2e)
  --timeout <dur>    suite timeout (default: 2m)
  --bin <path>       anydbd binary (default: anydb/target/debug/anydbd)
  --go <path>        Go launcher (default: go)
  --keep             keep the isolated schema after the run
  --config <dir>           anydbd directory containing node.nt (or ANYDB_CONFIG)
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
    const { cfg, dsn } = targetResolve(argv)
    let daemon = null
    const unbind = daemonSignalBind(() => daemon)
    try {
      daemon = (
        await daemonEnsure({
          config: cfg.config,
          host: cfg.host,
          port: cfg.port,
          bin: cfg.bin,
          build: cfg.build,
          start: cfg.start,
          user: cfg.user,
          password: cfg.password
        })
      ).daemon
      return await runInherit(
        [argv.go, 'run', ...suiteArgv(dsn, argv.schema, argv.timeout, argv.keep)],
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
