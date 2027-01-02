#!/usr/bin/env -S bun --no-env-file
// Minimal pg_regress fixture runner against a live anydbd.
//
// Reads `pg/tool/pg_manifest.json` and `pg/tool/pg_fixture/regress/*.json`,
// runs safe pure-INSERT base-table setup statements from `test_setup.json` on
// demand, and executes each selected suite on its own PostgreSQL v3 simple-query
// connection.

import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_DB,
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_USER,
  configResolve as daemonConfigResolve,
  daemonCrashIn,
  daemonEnsure,
  daemonLogText,
  daemonSignalBind,
  daemonStop,
  dsnParse,
  optParse
} from '../../lib/daemon.js'
import { pgConnect } from '../sqllogictest/wire.js'
import { caseCompare, psetNullParse, setupPlan, stmtResultMerge, summaryBuild } from './compare.js'

const DIR = import.meta.dirname,
  TOOL_DIR = join(DIR, '..', 'tool'),
  MANIFEST_PATH = join(TOOL_DIR, 'pg_manifest.json'),
  FIXTURE_DIR = join(TOOL_DIR, 'pg_fixture', 'regress'),
  MAX_FAIL_SAMPLE = 5,
  COPY_FROM_VAR_RE = /\bCOPY\b[\s\S]*\bFROM\s+:'/i,
  TABLESPACE_RE = /^\s*(?:CREATE\s+TABLESPACE|SET\s+allow_in_place_tablespaces)\b/i,
  CREATE_TABLE_RE = /^\s*CREATE\s+TABLE\b/i,
  INSERT_VALUES_RE = /^\s*INSERT\s+INTO\b[\s\S]*\bVALUES\b/i

const logPathOf = (port) => join(tmpdir(), `anydb-pg-regress-anydbd-${process.pid}-${port}.log`)

const pct = (rate) => `${(rate * 100).toFixed(1)}%`

const manifestLoad = () => JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'))

const fixtureLoad = (name) => JSON.parse(readFileSync(join(FIXTURE_DIR, `${name}.json`), 'utf8'))

const manifestEntryMap = (manifest) => {
  const map = new Map()
  for (const entry of [
    ...(manifest.tier1_li ?? []),
    ...(manifest.tier2_li ?? []),
    ...(manifest.excluded_li ?? [])
  ]) {
    map.set(entry.name, entry)
  }
  return map
}

// Selects suites from `--suite`, `--tier1`, or `--group` (default 1), then
// applies optional `--filter` substring matching.
const suiteSelect = (manifest, opt) => {
  const entry_map = manifestEntryMap(manifest),
    filter = opt.filter ?? ''
  let selected_li
  if (opt.suite) {
    selected_li = opt.suite
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean)
      .map((name) => entry_map.get(name) ?? { name, tier: 'unknown', schedule: {} })
  } else if (opt.tier1) {
    selected_li = [...(manifest.tier1_li ?? [])]
  } else {
    const group_index = Number(opt.group ?? 1),
      group = (manifest.schedule?.group_li ?? []).find((item) => item.index === group_index)
    if (!group) throw new Error(`schedule group ${group_index} not found in pg_manifest.json`)
    selected_li = group.suite_li.map(
      (name) => entry_map.get(name) ?? { name, tier: 'unknown', schedule: { group: group_index } }
    )
  }
  return selected_li.filter((entry) => !filter || entry.name.includes(filter))
}

const setupCaseRunnable = (item) => {
  if (item.kind !== 'sql' || item.supported === false || item.skip_reason) return false
  const sql = item.sql ?? ''
  if (COPY_FROM_VAR_RE.test(sql) || TABLESPACE_RE.test(sql)) return false
  if (/\bINHERITS\b/i.test(sql)) return false
  return CREATE_TABLE_RE.test(sql) || INSERT_VALUES_RE.test(sql)
}

// Runs pure INSERT base-table statements from `test_setup.json` once before
// dependent suites execute. Skips COPY FROM :'filename', CREATE TABLESPACE,
// VACUUM, C UDFs, and psql metacommands. Throws if any statement fails so
// prerequisite setup failures cannot be silently swallowed.
export const setupRun = async (cfg, opt = {}) => {
  const fixture = opt.fixture ?? fixtureLoad('test_setup'),
    connect = opt.connect ?? pgConnect,
    conn = await connect({ ...cfg, raw_rows: true }),
    stat = { ok: true, executed: 0, skipped: 0, failed: 0, error_li: [] },
    copy_table_set = new Set()
  for (const item of fixture.case_li ?? []) {
    if (item.kind === 'sql' && COPY_FROM_VAR_RE.test(item.sql ?? '')) {
      const match = /^\s*COPY\s+([^\s(]+)/i.exec(item.sql ?? '')
      if (match) copy_table_set.add(match[1].toLowerCase())
    }
  }
  try {
    for (const item of fixture.case_li ?? []) {
      if (!setupCaseRunnable(item)) {
        ++stat.skipped
        continue
      }
      const sql = item.sql ?? '',
        create_match = /^\s*CREATE\s+TABLE\s+([^\s(]+)/i.exec(sql),
        insert_match = /^\s*INSERT\s+INTO\s+([^\s(]+)/i.exec(sql)
      if (create_match && copy_table_set.has(create_match[1].toLowerCase())) {
        ++stat.skipped
        continue
      }
      if (insert_match && copy_table_set.has(insert_match[1].toLowerCase())) {
        ++stat.skipped
        continue
      }
      if (/\bAS\s+SELECT\b/i.test(sql)) {
        ++stat.skipped
        continue
      }
      ++stat.executed
      const stmt_li =
        item.statement_count > 1 && Array.isArray(item.statement_li) && item.statement_li.length > 0
          ? item.statement_li
          : [sql]
      for (const stmt of stmt_li) {
        const res = await conn.query(stmt)
        if (res.error) {
          ++stat.failed
          stat.ok = false
          stat.error_li.push({ id: item.id, code: res.error.code, message: res.error.message })
          break
        }
      }
    }
  } finally {
    conn.close()
  }
  if (!stat.ok) {
    const first = stat.error_li[0],
      err = new Error(
        `test_setup failed (${stat.failed} case(s)): #${first.id} ${first.code || ''} ${first.message}`.trim()
      )
    err.setup = stat
    throw err
  }
  return stat
}

const caseSkipReason = (item) => {
  if (item.kind === 'copy_stdin') return item.skip_reason || 'copy_stdin not supported'
  if (item.kind === 'meta') return item.skip_reason || 'psql metacommand'
  if (item.supported === false) return item.skip_reason || 'unsupported case'
  return ''
}

const suiteRun = async (cfg, name) => {
  const fixture = fixtureLoad(name),
    conn = await pgConnect({ ...cfg, raw_rows: true }),
    case_result_li = [],
    fail_sample_li = []
  let null_display = ''
  try {
    for (const item of fixture.case_li ?? []) {
      if (item.kind === 'meta') {
        const pset = psetNullParse(item.sql)
        if (pset) null_display = pset.value
        case_result_li.push({
          id: item.id,
          source_line: item.source_line,
          status: 'skip',
          match_kind: 'skip',
          detail: pset ? `applied \\pset null ${JSON.stringify(pset.value)}` : caseSkipReason(item)
        })
        continue
      }
      const skip_reason = caseSkipReason(item)
      if (skip_reason) {
        case_result_li.push({
          id: item.id,
          source_line: item.source_line,
          status: 'skip',
          match_kind: 'skip',
          detail: skip_reason
        })
        continue
      }
      const stmt_li =
        item.statement_count > 1 && Array.isArray(item.statement_li) && item.statement_li.length > 0
          ? item.statement_li
          : [item.sql]
      let actual = null
      for (const stmt of stmt_li) {
        const res = await conn.query(stmt)
        actual = stmtResultMerge(actual, res)
        if (res.error) break
      }
      const cmp = caseCompare(item.expected, actual, {
          null_display,
          ignore_colnames: cfg.ignore_colnames,
          raw_result_li: item.raw_result_li
        }),
        result = {
          id: item.id,
          source_line: item.source_line,
          status: cmp.status,
          match_kind: cmp.match_kind,
          detail: cmp.detail
        }
      case_result_li.push(result)
      if (cmp.status === 'fail' && fail_sample_li.length < MAX_FAIL_SAMPLE) {
        fail_sample_li.push({
          id: item.id,
          source_line: item.source_line,
          sql: item.sql.replaceAll('\n', ' ').slice(0, 120),
          detail: cmp.detail
        })
      }
    }
  } finally {
    conn.close()
  }
  return { suite: name, case_result_li, fail_sample_li }
}

const parse = (arg_li = Bun.argv.slice(2)) =>
  optParse(
    {
      user: { type: 'string', default: DEFAULT_USER },
      db: { type: 'string', default: DEFAULT_DB },
      suite: { type: 'string' },
      group: { type: 'string', default: '1' },
      tier1: { type: 'boolean', default: false },
      filter: { type: 'string' },
      list: { type: 'boolean', default: false },
      'ignore-colnames': { type: 'boolean', default: false },
      json: { type: 'string' }
    },
    arg_li
  )

const configResolve = (opt, env = process.env) => {
  const cfg = daemonConfigResolve(opt, env),
    parsed = cfg.external
      ? dsnParse(cfg.dsn, {
          user: opt.user,
          password: cfg.password,
          database: opt.db
        })
      : null
  return {
    ...cfg,
    user: parsed?.user ?? opt.user,
    password: parsed?.password ?? cfg.password,
    database: parsed?.database ?? opt.db,
    ignore_colnames: opt['ignore-colnames'] === true
  }
}

const help = () => {
  console.log(`pg_regress fixture runner

Options:
  --dsn <dsn>        libpq connection string (also ANYDB_DSN)
  --host <host>      local listener host (default: ${DEFAULT_HOST})
  --port <port>      local listener port (default: ${DEFAULT_PORT})
  --user <user>      login role (default: ${DEFAULT_USER})
  --password <pw>    login password (also ANYDB_PASSWORD)
  --db <db>          database (default: ${DEFAULT_DB})
  --bin <path>       anydbd binary (default: anydb/target/debug/anydbd)
  --config <dir>     anydbd directory containing node.nt (or ANYDB_CONFIG)
  --no-build         skip the default cargo build
  --no-start         connect to an already running anydbd
  --suite <a,b>      comma-separated suite names
  --group <n>        parallel_schedule group index (default: 1)
  --tier1            select all tier1 suites from pg_manifest.json
  --filter <text>    keep suites whose name contains the text
  --list             print selected suites without connecting
  --ignore-colnames  ignore RowDescription column name mismatches
  --json <path>      write structured JSON summary to the path
  --help             show this help
`)
}

const main = async () => {
  const argv = parse()
  if (argv.help) {
    help()
    return 0
  }
  const manifest = manifestLoad(),
    selected_li = suiteSelect(manifest, argv)
  if (selected_li.length === 0) {
    console.error('no suites matched selection')
    return 1
  }
  if (argv.list) {
    for (const entry of selected_li) {
      const group = entry.schedule?.group ?? '-',
        cases = entry.totals?.cases ?? '-'
      console.log(`${entry.name}\ttier=${entry.tier}\tgroup=${group}\tcases=${cases}`)
    }
    console.log(`total: ${selected_li.length} suites`)
    return 0
  }

  const cfg = configResolve(argv),
    log_path = logPathOf(cfg.port),
    unbind = daemonSignalBind(() => daemon)
  let daemon = null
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
        password: cfg.password,
        log_path
      })
    ).daemon

    const { needs_setup, run_li } = setupPlan(selected_li)
    let setup_stat = null
    if (needs_setup) {
      const setup_t0 = Date.now()
      process.stderr.write('[regress] start test_setup\n')
      try {
        setup_stat = await setupRun(cfg)
      } catch (error) {
        if (error?.setup) {
          setup_stat = error.setup
          process.stderr.write(
            `[regress] FAIL test_setup (executed=${setup_stat.executed} failed=${setup_stat.failed}, ${Date.now() - setup_t0}ms)\n`
          )
          console.log(
            `setup test_setup: executed=${setup_stat.executed} skipped=${setup_stat.skipped} failed=${setup_stat.failed}`
          )
          for (const item of setup_stat.error_li) {
            console.error(`  [test_setup #${item.id}] ${item.code || ''} ${item.message}`.trim())
          }
          if (argv.json) {
            writeFileSync(
              argv.json,
              JSON.stringify(
                { setup: setup_stat, summary: summaryBuild([]), suites: [] },
                null,
                2
              ) + '\n'
            )
          }
          return 1
        }
        throw error
      }
      process.stderr.write(
        `[regress] done test_setup (executed=${setup_stat.executed} failed=${setup_stat.failed}, ${Date.now() - setup_t0}ms)\n`
      )
    }
    if (setup_stat) {
      console.log(
        `setup test_setup: executed=${setup_stat.executed} skipped=${setup_stat.skipped} failed=${setup_stat.failed}`
      )
    }

    const suite_result_li = []
    for (const entry of run_li) {
      const suite_t0 = Date.now()
      process.stderr.write(`[regress] start ${entry.name}\n`)
      const res = await suiteRun(cfg, entry.name)
      let fail_cnt = 0
      for (const item of res.case_result_li) {
        if (item.status === 'fail') ++fail_cnt
      }
      process.stderr.write(
        `[regress] done ${entry.name} (${res.case_result_li.length} cases, ${fail_cnt} fail, ${Date.now() - suite_t0}ms)\n`
      )
      suite_result_li.push(res)
    }

    const summary = summaryBuild(suite_result_li)
    for (let index = 0; index < summary.suite_li.length; ++index) {
      const stat = summary.suite_li[index],
        samples = suite_result_li[index].fail_sample_li
      console.log(
        `${stat.fail === 0 ? 'ok  ' : 'FAIL'} ${stat.suite.padEnd(18)} ` +
          `pass=${stat.pass} (strict=${stat.pass_strict}, sqlstate=${stat.pass_sqlstate}) ` +
          `fail=${stat.fail} skip=${stat.skip} rate=${pct(stat.pass_rate)}`
      )
      for (const sample of samples) {
        console.log(`  [#${sample.id} L${sample.source_line}] ${sample.sql}\n    ${sample.detail}`)
      }
    }
    const { total } = summary
    console.log(
      `TOTAL: ${summary.suite_li.length} suites, ` +
        `pass=${total.pass} (strict=${total.pass_strict}, sqlstate=${total.pass_sqlstate}) ` +
        `fail=${total.fail} skip=${total.skip} total=${total.total} rate=${pct(total.pass_rate)}`
    )

    if (argv.json) {
      const payload = {
        setup: setup_stat,
        summary,
        suites: suite_result_li
      }
      writeFileSync(argv.json, JSON.stringify(payload, null, 2) + '\n')
    }

    if (daemon) {
      const crash = daemonCrashIn(await daemonLogText(log_path))
      if (crash) {
        console.error(`pg_regress daemon crashed: ${crash}`)
        return 1
      }
    }
    return total.fail === 0 ? 0 : 1
  } catch (error) {
    console.error(error.message)
    return 1
  } finally {
    unbind()
    await daemonStop(daemon)
  }
}

if (import.meta.main) process.exit(await main())
