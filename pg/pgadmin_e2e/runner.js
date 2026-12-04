#!/usr/bin/env -S bun
// Live E2E entry point.
//
// Usage:
//   bun tool/pgadmin_e2e/runner.js --repl
//   bun tool/pgadmin_e2e/runner.js --gui
//   bun tool/pgadmin_e2e/runner.js --repl --gui --json

import { parseArgs } from 'node:util'
import { cfgBuild, envLoad, DEFAULT_ENV_FILE } from './db.js'
import { pgadminRun } from './pgadmin_spec.js'
import { replRun } from './repl_verify.js'

const HELP = `anydb pgAdmin / logical replication E2E

Options:
  --repl            run the bidirectional logical replication suite
  --gui             run the Playwright pgAdmin suite
  --json            print the full report as JSON
  --chunk <rows>    rows per comparison chunk (default 2000)
  --dml <n>         mixed DML operation budget (default 50000)
  --no-reconnect    skip the stop/start checkpoint recovery step
  --env <file>      environment file (default docker/.env)
  --help            show this help

Both suites are opt-in; with neither flag the replication suite runs.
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
    throw new Error(
      `--${name} must be a positive integer, got ${JSON.stringify(value)}`
    )
  const num = typeof value === 'number' ? value : Number(String(value).trim())
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < 1)
    throw new Error(
      `--${name} must be a positive integer, got ${JSON.stringify(value)}`
    )
  return num
}

const parse = () => {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      repl: { type: 'boolean', default: false },
      gui: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      reconnect: { type: 'boolean', default: true },
      'no-reconnect': { type: 'boolean', default: false },
      chunk: { type: 'string' },
      dml: { type: 'string' },
      env: { type: 'string' },
      help: { type: 'boolean', default: false }
    },
    strict: true
  })
  return values
}

const printCheckLi = (label, check_li) => {
  console.log(`\n== ${label} ==`)
  for (const item of check_li)
    console.log(
      `  ${item.ok ? 'ok  ' : 'FAIL'} ${item.id}${item.detail ? ': ' + item.detail : ''}`
    )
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
    if (argv.chunk !== undefined)
      chunk = positiveIntegerArg('chunk', argv.chunk)
    if (argv.dml !== undefined) dml = positiveIntegerArg('dml', argv.dml)
  } catch (error) {
    console.error(`runner: ${error.message}`)
    return 1
  }
  const env_file = argv.env ?? DEFAULT_ENV_FILE,
    file_env = await envLoad(env_file)
  // The log helpers read `process.env` directly (ANYDBD_LOG_FILE,
  // PG_E2E_ALLOW_PG_ERROR); expose --env values there too, without overriding
  // the real environment.
  for (const [key, value] of Object.entries(file_env))
    if (process.env[key] === undefined) process.env[key] = value
  const cfg = cfgBuild({ ...file_env, ...process.env, ENV_FILE: env_file })
  if (chunk !== undefined) cfg.repl.chunk = chunk
  if (dml !== undefined) cfg.repl.dml = dml
  if (!argv.reconnect || argv['no-reconnect']) cfg.repl.reconnect = false
  const run_repl = argv.repl || (!argv.repl && !argv.gui),
    run_gui = argv.gui,
    report = {}
  let failed = false

  if (run_repl) {
    console.log(
      `anydbd : ${cfg.tikvd.kind} ${cfg.tikvd.host}:${cfg.tikvd.port}`
    )
    console.log(
      `pg19     : docker ${cfg.pg_container} (127.0.0.1:${cfg.pg19.port})`
    )
    try {
      report.repl = await replRun(cfg)
      printCheckLi('replication', [
        ...(report.repl.session ?? []).map((item) => ({
          id: `session-${item.label}`,
          ok: item.ok,
          detail: item.error
            ? item.error
            : `TimeZone=${item.timezone} DateStyle=${item.datestyle}`
        })),
        ...(report.repl.pg19_metadata ?? []),
        ...(report.repl.log_checks ?? []),
        ...report.repl.outbound.checks,
        ...report.repl.inbound.checks,
        ...report.repl.bidirectional.checks
      ])
      if (report.repl.pg_log_error_li.length) {
        console.log('\nPostgreSQL 19 ERROR lines:')
        for (const line of report.repl.pg_log_error_li) console.log('  ' + line)
        failed = true
      }
      if (!report.repl.ok) failed = true
    } catch (error) {
      report.repl = { ok: false, error: error.message }
      console.error(`replication E2E failed: ${error.message}`)
      failed = true
    }
  }

  if (run_gui) {
    console.log(`\npgAdmin  : ${cfg.pgadmin.url}`)
    try {
      report.gui = await pgadminRun(cfg)
      printCheckLi('pgAdmin', report.gui.checks)
      if (report.gui.error) console.error(`pgAdmin error: ${report.gui.error}`)
      if (!report.gui.ok) failed = true
    } catch (error) {
      report.gui = { ok: false, error: error.message }
      console.error(`pgAdmin E2E failed: ${error.message}`)
      failed = true
    }
  }

  if (argv.json) console.log(JSON.stringify(report, null, 2))
  else {
    const elapsed = report.repl?.elapsed_ms ?? report.gui?.elapsed_ms ?? 0
    console.log(`\nresult: ${failed ? 'FAILED' : 'passed'} (${elapsed} ms)`)
  }
  return failed ? 1 : 0
}

if (import.meta.main) process.exit(await main())
