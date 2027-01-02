#!/usr/bin/env -S bun --no-env-file
// Live E2E entry point.
//
// Usage:
//   bun pg/pgadmin_e2e/runner.js
//   bun pg/pgadmin_e2e/runner.js --pgadmin --json
//   bun pg/pgadmin_e2e/runner.js --repl
//   bun pg/pgadmin_e2e/runner.js --dsn "host=127.0.0.1 port=5432 user=anydb"
//
// The default run builds `anydb_srv` and starts `anydbd`, then executes
// the direct pgAdmin catalog/SQL suite. The logical replication suite stays
// opt-in because it needs a stock PostgreSQL 19 container.

import {
  DEFAULT_BIN,
  DEFAULT_HOST,
  DEFAULT_PASSWORD,
  configResolve as daemonConfigResolve,
  daemonEnsure,
  daemonLogOffset,
  daemonSignalBind,
  daemonStop,
  freePort,
  optParse
} from '../../lib/daemon.js'
import { cfgBuild, envLoad, DEFAULT_ENV_FILE } from './db.js'
import { pgadminRun } from './pgadmin_spec.js'
import { replRun } from './repl_verify.js'

const HELP = `anydb pgAdmin / logical replication E2E

Options:
  --pgadmin         run the direct pgAdmin catalog/SQL suite (default)
  --repl            run the bidirectional logical replication suite
  --all             run both suites
  --json            print the full report as JSON
  --chunk <rows>    rows per comparison chunk (default 2000)
  --dml <n>         mixed DML operation budget (default 50000)
  --no-reconnect    skip the stop/start checkpoint recovery step
  --env <file>      environment file (default ../docker/.env)
  --dsn <dsn>               external anydbd connection string; skips build and start
  --host <host>             anydbd host (default ANYDBD_HOST or 127.0.0.1)
  --port <port>             anydbd port (default ANYDBD_PORT or a free port)
  --password <pass>         login password (also ANYDB_PG_PASSWORD / ANYDB_PASSWORD)
  --pg19-host <host>        PostgreSQL 19 container host (default PG19_HOST or 127.0.0.1)
  --pg19-port <port>        PostgreSQL 19 container port (default PG19_PORT or 15432)
  --pg19-sub-host <host>    host anydbd uses to subscribe to pg19 (default PG19_SUB_HOST)
  --pg19-sub-port <port>    port anydbd uses to subscribe to pg19 (default PG19_SUB_PORT)
  --anydbd-sub-host <host>  host pg19 uses to subscribe to anydbd (default ANYDBD_SUB_HOST)
  --anydbd-sub-port <port>  port pg19 uses to subscribe to anydbd (default ANYDBD_SUB_PORT)
  --bin <path>      anydbd binary (default anydb/target/debug/anydbd)
  --log <file>      anydbd log file for the zero-ERROR scan
  --config <dir>           anydbd directory containing node.nt (or ANYDB_CONFIG)
  --no-build        reuse the existing anydbd binary
  --no-start        connect to an already running anydbd
  --help            show this help
`

/**
 * Parses a positive-integer CLI option.
 *
 * `Number()` would accept `1.5`, `0`, `NaN` and `''`; every one of those would
 * silently change the comparison budget, so they are rejected with a clean
 * message before any SQL is built.
 */
export const positiveIntegerArg = (name, value) => {
  if (typeof value === 'string' && value.trim() === '')
    throw new Error(`--${name} must be a positive integer, got ${JSON.stringify(value)}`)
  const num = typeof value === 'number' ? value : Number(String(value).trim())
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < 1)
    throw new Error(`--${name} must be a positive integer, got ${JSON.stringify(value)}`)
  return num
}

export const parse = (arg_li = Bun.argv.slice(2)) =>
  optParse(
    {
      pgadmin: { type: 'boolean', default: false },
      repl: { type: 'boolean', default: false },
      all: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      reconnect: { type: 'boolean', default: true },
      'no-reconnect': { type: 'boolean', default: false },
      chunk: { type: 'string' },
      dml: { type: 'string' },
      env: { type: 'string' },
      log: { type: 'string' },
      // A live E2E must not claim the default 5432 listener by accident, so
      // the shared default port is replaced with a free-port default below.
      host: { type: 'string' },
      port: { type: 'string' },
      'pg19-host': { type: 'string' },
      'pg19-port': { type: 'string' },
      'pg19-sub-host': { type: 'string' },
      'pg19-sub-port': { type: 'string' },
      'anydbd-sub-host': { type: 'string' },
      'anydbd-sub-port': { type: 'string' }
    },
    arg_li
  )

/**
 * Merges the file environment into the process environment without overriding
 * real variables, so libpq and the daemon see the same values as `cfgBuild`.
 */
export const envMerge = (file_env) => {
  for (const [key, value] of Object.entries(file_env))
    if (process.env[key] === undefined) process.env[key] = value
}

/** Resolves the daemon lifecycle and suite selection for one invocation. */
export const configResolve = async (argv) => {
  const env_file = argv.env ?? DEFAULT_ENV_FILE,
    file_env = await envLoad(env_file)
  envMerge(file_env)
  const env = { ...file_env, ...process.env, ENV_FILE: env_file }
  if (argv.dsn !== undefined) env.ANYDB_DSN = argv.dsn
  if (argv.host !== undefined) env.ANYDBD_HOST = argv.host
  if (argv.port !== undefined) env.ANYDBD_PORT = argv.port
  if (argv['pg19-host'] !== undefined) env.PG19_HOST = argv['pg19-host']
  if (argv['pg19-port'] !== undefined) env.PG19_PORT = argv['pg19-port']
  if (argv['pg19-sub-host'] !== undefined) env.PG19_SUB_HOST = argv['pg19-sub-host']
  if (argv['pg19-sub-port'] !== undefined) env.PG19_SUB_PORT = argv['pg19-sub-port']
  if (argv['anydbd-sub-host'] !== undefined) env.ANYDBD_SUB_HOST = argv['anydbd-sub-host']
  if (argv['anydbd-sub-port'] !== undefined) env.ANYDBD_SUB_PORT = argv['anydbd-sub-port']
  if (argv.log !== undefined) env.ANYDBD_LOG_FILE = argv.log
  // --password beats ANYDB_PG_PASSWORD / ANYDB_POSTGRESQL_PASSWORD / ANYDB_PASSWORD,
  // which beats ANYDBD_PASSWORD and the shared default.
  const password =
      argv.password ??
      env.ANYDB_PG_PASSWORD ??
      env.ANYDB_POSTGRESQL_PASSWORD ??
      env.ANYDB_INIT_PASSWORD ??
      env.ANYDB_PASSWORD ??
      env.ANYDBD_PASSWORD ??
      DEFAULT_PASSWORD,
    cfg = cfgBuild(env),
    repl_run = argv.repl || argv.all,
    host_kind = cfg.tikvd.kind === 'host',
    daemon_cfg = daemonConfigResolve(
      {
        ...argv,
        'no-start': argv['no-start'] || repl_run || !host_kind,
        host: argv.host ?? env.ANYDBD_HOST,
        port: argv.port ?? env.ANYDBD_PORT,
        password
      },
      env
    ),
    external = daemon_cfg.external,
    admin_run = argv.pgadmin || argv.all || !repl_run,
    start = admin_run && !repl_run && host_kind && !argv['no-start'] && !external,
    port_given = argv.port ?? env.ANYDBD_PORT
  cfg.tikvd.host = daemon_cfg.host
  if (daemon_cfg.port !== undefined) cfg.tikvd.port = Number(daemon_cfg.port)
  if (start && port_given === undefined) {
    cfg.tikvd.port = freePort(cfg.tikvd.host || DEFAULT_HOST)
    daemon_cfg.port = String(cfg.tikvd.port)
  }
  // An external DSN owns its password unless --password or engine password env
  // overrides it explicitly.
  if (
    !external ||
    argv.password !== undefined ||
    env.ANYDB_PG_PASSWORD !== undefined ||
    env.ANYDB_POSTGRESQL_PASSWORD !== undefined ||
    env.ANYDB_PASSWORD !== undefined
  )
    cfg.tikvd.password = password
  return {
    cfg,
    admin_run,
    repl_run,
    start,
    build: start && !argv['no-build'],
    config: daemon_cfg.config,
    bin: daemon_cfg.bin ?? DEFAULT_BIN,
    log_path: env.ANYDBD_LOG_FILE ?? '',
    env_file
  }
}

const printCheckLi = (label, check_li) => {
  console.log(`\n== ${label} ==`)
  for (const item of check_li)
    console.log(`  ${item.ok ? 'ok  ' : 'FAIL'} ${item.id}${item.detail ? ': ' + item.detail : ''}`)
}

const replReportPrint = (report) => {
  printCheckLi('replication', [
    ...(report.session ?? []).map((item) => ({
      id: `session-${item.label}`,
      ok: item.ok,
      detail: item.error ? item.error : `TimeZone=${item.timezone} DateStyle=${item.datestyle}`
    })),
    ...(report.pg19_metadata ?? []),
    ...(report.log_checks ?? []),
    ...report.outbound.checks,
    ...report.inbound.checks,
    ...report.bidirectional.checks
  ])
  if (report.pg_log_error_li.length) {
    console.log('\nPostgreSQL 19 ERROR lines:')
    for (const line of report.pg_log_error_li) console.log('  ' + line)
  }
}

const main = async () => {
  let argv
  try {
    argv = parse()
  } catch (error) {
    console.error(`runner: ${error.message}`)
    return 1
  }
  if (argv.help) {
    console.log(HELP)
    return 0
  }
  let chunk, dml
  try {
    if (argv.chunk !== undefined) chunk = positiveIntegerArg('chunk', argv.chunk)
    if (argv.dml !== undefined) dml = positiveIntegerArg('dml', argv.dml)
  } catch (error) {
    console.error(`runner: ${error.message}`)
    return 1
  }
  const resolved = await configResolve(argv),
    { cfg, admin_run, repl_run, start, build, bin } = resolved
  if (chunk !== undefined) cfg.repl.chunk = chunk
  if (dml !== undefined) cfg.repl.dml = dml
  if (!argv.reconnect || argv['no-reconnect']) cfg.repl.reconnect = false
  const report = {}
  let daemon = null,
    failed = false
  const unbind = daemonSignalBind(() => daemon),
    cleanup = async () => {
      await daemonStop(daemon)
      daemon = null
    }

  try {
    if (admin_run) {
      if (start) {
        const ensured = await daemonEnsure({
          config: resolved.config,
          host: cfg.tikvd.host,
          port: cfg.tikvd.port,
          bin,
          build,
          start,
          user: cfg.tikvd.user,
          password: cfg.tikvd.password,
          log_path: resolved.log_path || undefined
        })
        daemon = ensured.daemon
        cfg.admin.log_file = ensured.log_path
        cfg.admin.log_offset = 0
      } else {
        if (cfg.tikvd.kind === 'host')
          await daemonEnsure({
            host: cfg.tikvd.host,
            port: cfg.tikvd.port,
            bin,
            build: false,
            start: false,
            password: cfg.tikvd.password
          })
        if (cfg.admin.log_file) cfg.admin.log_offset = daemonLogOffset(cfg.admin.log_file)
      }
      console.log(`pgAdmin  : direct catalog/SQL on ${cfg.tikvd.host}:${cfg.tikvd.port}`)
      try {
        report.pgadmin = await pgadminRun(cfg)
        printCheckLi('pgAdmin', report.pgadmin.checks)
        if (report.pgadmin.error) console.error(`pgAdmin error: ${report.pgadmin.error}`)
        if (!report.pgadmin.ok) failed = true
      } catch (error) {
        report.pgadmin = { ok: false, error: error.message }
        console.error(`pgAdmin E2E failed: ${error.message}`)
        failed = true
      }
    }

    if (repl_run) {
      console.log(`anydbd : ${cfg.tikvd.kind} ${cfg.tikvd.host}:${cfg.tikvd.port}`)
      console.log(`pg19     : docker ${cfg.pg_container} (${cfg.pg19.host}:${cfg.pg19.port})`)
      try {
        report.repl = await replRun(cfg)
        replReportPrint(report.repl)
        if (!report.repl.ok) failed = true
      } catch (error) {
        report.repl = { ok: false, error: error.message }
        console.error(`replication E2E failed: ${error.message}`)
        failed = true
      }
    }
  } finally {
    unbind()
    await cleanup()
  }

  if (argv.json) console.log(JSON.stringify(report, null, 2))
  else {
    const elapsed = report.pgadmin?.elapsed_ms ?? report.repl?.elapsed_ms ?? 0
    console.log(`\nresult: ${failed ? 'FAILED' : 'passed'} (${elapsed} ms)`)
  }
  return failed ? 1 : 0
}

if (import.meta.main) process.exit(await main())
