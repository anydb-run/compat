#!/usr/bin/env -S bun --no-env-file
// Builds anydbd, starts a TiKV-backed instance when needed, then runs the
// psycopg 3 wire suite.
//
// Two deployment modes:
//
// - Local TiKV (set ANYDB_PD_ENDPOINT_LI): `bun pg/psycopg/run.js` rebuilds
//   `anydb_srv` and starts `anydbd` on `--host:--port`. Set ANYDB_PD_ENDPOINT_LI.
// - External cluster: pass `--dsn` (or set `ANYDB_DSN`) for an anydbd that
//   already runs against TiKV. No local build or process is started; the
//   caller owns daemon freshness, and the readiness probe targets the host
//   and port carried by the connection string.
//
// Usage:
//   bun pg/psycopg/run.js
//   bun pg/psycopg/run.js --no-build
//   bun pg/psycopg/run.js --no-start --no-build
//   bun pg/psycopg/run.js --dsn "host=127.0.0.1 port=5432 user=anydb password=secret dbname=anydb"

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_DB,
  DEFAULT_USER,
  REPO_ROOT,
  configResolve as daemonConfigResolve,
  daemonEnsure,
  daemonSignalBind,
  daemonStop,
  dsnBuild,
  dsnParse,
  optParse
} from '../../lib/daemon.js'

const DIR = import.meta.dirname,
  SUITE = join(DIR, 'suite.py')

// Resolves pure runtime configuration from parsed arguments and environment.
// An external DSN carries its own user, password and database.
export const configResolve = (opt, env = process.env) => {
  const cfg = daemonConfigResolve(opt, env),
    // The caller already resolved the fallbacks, so hand them to dsnParse
    // instead of letting its own defaults shadow --user/--password/--db.
    parsed = cfg.external
      ? dsnParse(cfg.dsn, {
          user: opt.user,
          password: cfg.password,
          database: opt.db
        })
      : null,
    user = parsed?.user ?? opt.user ?? DEFAULT_USER,
    password = parsed?.password ?? cfg.password,
    database = parsed?.database ?? opt.db ?? DEFAULT_DB
  return {
    ...cfg,
    user,
    password,
    database,
    dsn: cfg.dsn ?? dsnBuild(cfg.host, cfg.port, user, password, database),
    python: opt.python ?? env.PSYCOPG_PYTHON ?? 'python3'
  }
}

export const parse = (arg_li = Bun.argv.slice(2)) =>
  optParse(
    {
      user: { type: 'string', default: DEFAULT_USER },
      db: { type: 'string', default: DEFAULT_DB },
      python: { type: 'string' }
    },
    arg_li
  )

// Returns the directory that contains the importable `psycopg` package. The
// reference checkout nests the package under `psycopg/psycopg`; a pip source
// tree keeps it at the repository root. Both layouts are supported.
export const psycopgDir = (env = process.env) => {
  const path = env.PSYCOPG_PATH
  if (path) return path
  const outer = join(REPO_ROOT, 'ref', 'eco', 'app', 'psycopg'),
    inner = join(outer, 'psycopg')
  return existsSync(join(inner, 'psycopg', '__init__.py')) ? inner : outer
}

const help = () => {
  console.log(`psycopg 3 wire suite

Local TiKV (set ANYDB_PD_ENDPOINT_LI): rebuilds anydbd and starts \`anydbd\`.
The default run refuses an endpoint that already serves another daemon, so
it never validates a process it did not build.
External cluster: pass --dsn for an anydbd already running against TiKV;
run.js then skips both the build and process start, and probes the host and
port carried by the DSN. Reuse an existing local daemon with --no-start.

Options:
  --dsn <dsn>      connection string for an external cluster
                   (default: local anydbd on 127.0.0.1:5432)
  --host <host>      local listener host (default: 127.0.0.1)
  --port <port>      local listener port (default: 5432)
  --user <user>      login role (default: ${DEFAULT_USER})
  --password <pass>  login password (also ANYDB_PASSWORD)
  --db <db>          database (default: ${DEFAULT_DB})
  --bin <path>       anydbd binary (default: anydb/target/debug/anydbd)
  --python <path>    Python interpreter (default: python3)
  --pd-endpoint-li <list>  test PD endpoints (or ANYDB_PD_ENDPOINT_LI)
  --config <path>          anydbd configuration (or ANYDB_CONFIG)
  --no-build       skip the default \`cargo build -p anydb_srv\`
  --no-start       connect to an already running anydbd
  --help           show this help
`)
}

const main = async () => {
  const argv = parse()
  if (argv.help) {
    help()
    return 0
  }
  const cfg = configResolve(argv)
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
    const py_path = psycopgDir(),
      existing = process.env.PYTHONPATH,
      child = Bun.spawn([cfg.python, SUITE], {
        cwd: DIR,
        env: {
          ...process.env,
          ANYDB_DSN: cfg.dsn,
          PGPASSWORD: cfg.password,
          PYTHONPATH: existing ? `${py_path}:${existing}` : py_path
        },
        stdout: 'inherit',
        stderr: 'inherit'
      })
    return await child.exited
  } catch (error) {
    console.error(error.message)
    return 1
  } finally {
    unbind()
    await daemonStop(daemon)
  }
}

if (import.meta.main) process.exit(await main())
