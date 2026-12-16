#!/usr/bin/env -S bun --no-env-file
// Reproducible sqllogictest runner against a live anydbd.
//
// Two deployment modes:
//
// - Local TiKV (set ANYDB_PD_ENDPOINT_LI): `bun pg/sqllogictest/run.js` rebuilds
//   `anydb_srv` and starts `anydbd` on `--host:--port`, then runs the
//   local `suite/` and the checked-out upstream `sqllogictest-rs` PostgreSQL
//   corpus.
// - External endpoint: pass `--dsn` (or set `ANYDB_DSN`) for an anydbd that
//   already runs against TiKV. No local build or process is started.
//
// The runner connects over the PostgreSQL v3 simple-query protocol, keeps one
// connection per `.slt` file, and reports the first mismatch of every record
// with a stable expected/actual diff.

import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import {
  DEFAULT_DB,
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_USER,
  REPO_ROOT,
  configResolve as daemonConfigResolve,
  daemonEnsure,
  daemonSignalBind,
  daemonStop,
  dsnParse,
  optParse,
  sleep
} from '../../lib/daemon.js'
import { conditionRuns, errorMatch, resultCompare, sltParse } from './slt.js'
import { pgConnect } from './wire.js'

const DIR = import.meta.dirname,
  DEFAULT_SUITE = join(DIR, 'suite'),
  // Upstream `sqllogictest-rs` PostgreSQL corpus checked out beside this repo.
  UPSTREAM_SUITE = join(
    REPO_ROOT,
    'ref',
    'suite',
    'sqllogictest_rs',
    'sqllogictest-engines',
    'src',
    'postgres'
  ),
  DEFAULT_SUITE_LI = [DEFAULT_SUITE, UPSTREAM_SUITE],
  ERROR_KIND_LI = ['any', 'regex', 'sqlstate', 'multiline']

// A per-process, per-port log path keeps concurrent replays apart.
export const logPathOf = (port) =>
  join(tmpdir(), `anydb-sqllogictest-anydbd-${process.pid}-${port}.log`)

// Resolves the probe endpoint, connection fields and build/start intent.
// `start` decides whether a local daemon is spawned, so `build` only applies to
// such runs.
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
      : null
  return {
    ...cfg,
    user: parsed?.user ?? opt.user,
    password: parsed?.password ?? cfg.password,
    database: parsed?.database ?? opt.db,
    suite_li: opt.suite
      ? [opt.suite]
      : env.SQLLOGICTEST_SUITE
        ? [env.SQLLOGICTEST_SUITE]
        : DEFAULT_SUITE_LI,
    filter: opt.filter ?? ''
  }
}

export const parse = (arg_li = Bun.argv.slice(2)) =>
  optParse(
    {
      user: { type: 'string', default: DEFAULT_USER },
      db: { type: 'string', default: DEFAULT_DB },
      suite: { type: 'string' },
      filter: { type: 'string' },
      list: { type: 'boolean', default: false }
    },
    arg_li
  )

// Discovers `.slt` files under one directory in deterministic order.
export const sltFileList = (suite_dir, filter = '') =>
  [...new Bun.Glob('**/*.slt').scanSync({ cwd: suite_dir })]
    .filter((file) => !filter || file.includes(filter))
    .sort()

// Discovers `.slt` files across suite directories. Missing optional
// directories are skipped so a standalone `compat` checkout still runs.
export const suiteFileList = (suite_li, filter = '') =>
  suite_li.flatMap((suite) =>
    existsSync(suite)
      ? sltFileList(suite, filter).map((file) => ({
          suite,
          file,
          path: join(suite, file)
        }))
      : []
  )

// Loads one `.slt` file, expanding includes relative to its directory.
const fileRecordLoad = (path, seen_li = []) => {
    if (seen_li.includes(path)) throw new Error(`include cycle at ${path}`)
    const text = readFileSync(path, 'utf8')
    return sltParse(text, path, (target) => {
      const dir = dirname(path),
        file_li = target.includes('*')
          ? [...new Bun.Glob(target).scanSync({ cwd: dir })].sort()
          : [target]
      return file_li.flatMap((file) =>
        fileRecordLoad(resolve(dir, file), [...seen_li, path])
      )
    })
  },
  // Formats one failure with a deterministic expected/actual diff.
  failText = (path, record, detail) =>
    `${path}:${record.line} ${record.kind}\nSQL: ${record.sql.replaceAll('\n', '\n     ')}\n${detail}`,
  resultDiff = (compare) => {
    const len = Math.max(compare.expected_li.length, compare.actual_li.length),
      line_li = []
    for (let index = 0; index < len; ++index)
      if (compare.expected_li[index] !== compare.actual_li[index])
        line_li.push(
          `  [${index + 1}] expected: ${compare.expected_li[index] ?? '<none>'}`,
          `       actual: ${compare.actual_li[index] ?? '<none>'}`
        )
    return line_li.join('\n')
  },
  // Executes one parsed file on one connection.
  fileRun = async (conn, path) => {
    const record_li = fileRecordLoad(path),
      fail_li = []
    let sort_mode = null,
      hash_threshold = 0,
      run_cnt = 0
    for (const record of record_li) {
      if (record.kind === 'sortmode') {
        sort_mode = record.mode
        continue
      }
      if (record.kind === 'hash') {
        hash_threshold = record.threshold
        continue
      }
      if (record.kind === 'sleep') {
        await sleep(record.duration_ms)
        continue
      }
      if (record.kind === 'halt') break
      if (record.kind === 'connection') {
        if (record.name !== 'default')
          fail_li.push(
            failText(path, record, `  unsupported connection: ${record.name}`)
          )
        continue
      }
      if (!conditionRuns(record.conditions)) continue
      ++run_cnt
      const out = await conn.query(record.sql)
      if (record.kind === 'statement') {
        const { expect } = record
        if (expect.kind === 'ok') {
          if (out.error)
            fail_li.push(
              failText(path, record, `  unexpected error: ${out.error.message}`)
            )
        } else if (expect.kind === 'count') {
          if (out.error)
            fail_li.push(
              failText(path, record, `  unexpected error: ${out.error.message}`)
            )
          else if (out.count !== expect.value)
            fail_li.push(
              failText(
                path,
                record,
                `  expected ${expect.value} affected rows, got ${out.count}`
              )
            )
        } else if (!errorMatch(expect, out.error)) {
          fail_li.push(
            failText(
              path,
              record,
              out.error
                ? `  error does not match expectation: ${JSON.stringify(expect.value ?? expect.kind)}`
                : '  expected an error, statement succeeded'
            )
          )
        }
        continue
      }
      if (ERROR_KIND_LI.includes(record.expect.kind)) {
        if (!errorMatch(record.expect, out.error))
          fail_li.push(
            failText(
              path,
              record,
              out.error
                ? `  error does not match expectation: ${JSON.stringify(record.expect.value ?? record.expect.kind)}`
                : '  expected an error, query succeeded'
            )
          )
        continue
      }
      if (out.error) {
        fail_li.push(
          failText(path, record, `  unexpected error: ${out.error.message}`)
        )
        continue
      }
      // `sqllogictest-rs` treats the type string as one default type for
      // every column, so its length is not a column count.
      const compare = resultCompare(
        out.row_li,
        record.sort_mode ?? sort_mode,
        hash_threshold,
        record.expect.result_li,
        record.type_li
      )
      if (!compare.ok) fail_li.push(failText(path, record, resultDiff(compare)))
    }
    return { run_cnt, fail_li }
  },
  help = () => {
    console.log(`sqllogictest corpus runner

Local TiKV (set ANYDB_PD_ENDPOINT_LI): rebuilds anydbd and starts \`anydbd\`.
External endpoint: pass --dsn (or set ANYDB_DSN) for an already running
server; run.js skips the build and process start.

Options:
  --dsn <dsn>      libpq connection string (also ANYDB_DSN)
  --host <host>    local listener host (default: ${DEFAULT_HOST})
  --port <port>    local listener port (default: ${DEFAULT_PORT})
  --user <user>    login role (default: ${DEFAULT_USER})
  --password <pw>  login password (also ANYDB_PASSWORD)
  --db <db>        database (default: ${DEFAULT_DB})
  --bin <path>     anydbd binary (default: anydb/target/debug/anydbd)
  --suite <dir>    single suite directory (default: local suite plus the
                   checked-out upstream \`sqllogictest-rs\` PostgreSQL corpus)
  --filter <text>  run files whose relative path contains the text
  --list           print discovered files without connecting
  --pd-endpoint-li <list>  test PD endpoints (or ANYDB_PD_ENDPOINT_LI)
  --config <path>          anydbd configuration (or ANYDB_CONFIG)
  --no-build       skip the default \`cargo build -p anydb_srv\`
  --no-start       connect to an already running anydbd
  --help           show this help
`)
  },
  main = async () => {
    const argv = parse()
    if (argv.help) {
      help()
      return 0
    }
    const cfg = configResolve(argv),
      file_li = suiteFileList(cfg.suite_li, cfg.filter)
    if (cfg.suite_li.includes(UPSTREAM_SUITE) && !existsSync(UPSTREAM_SUITE))
      console.warn(
        `warning: upstream suite is missing at ${UPSTREAM_SUITE}; ` +
          'running only the local suite'
      )
    if (file_li.length === 0) {
      console.error(`no .slt files under ${cfg.suite_li.join(', ')}`)
      return 1
    }
    if (argv.list) {
      console.log(
        file_li.map((item) => relative(REPO_ROOT, item.path)).join('\n')
      )
      return 0
    }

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
          password: cfg.password,
          log_path: logPathOf(cfg.port)
        })
      ).daemon

      let file_cnt = 0,
        record_cnt = 0,
        fail_cnt = 0
      for (const item of file_li) {
        const label = relative(REPO_ROOT, item.path),
          conn = await pgConnect(cfg),
          { run_cnt, fail_li } = await fileRun(conn, item.path)
        conn.close()
        ++file_cnt
        record_cnt += run_cnt
        if (fail_li.length === 0) {
          console.log(`ok   ${label} (${run_cnt} records)`)
          continue
        }
        fail_cnt += fail_li.length
        console.log(`FAIL ${label} (${fail_li.length}/${run_cnt} records)`)
        console.log(fail_li.join('\n'))
      }

      console.log(
        `${file_cnt} files, ${record_cnt} records, ${fail_cnt} failures`
      )
      return fail_cnt === 0 ? 0 : 1
    } catch (error) {
      console.error(error.message)
      return 1
    } finally {
      unbind()
      await daemonStop(daemon)
    }
  }

if (import.meta.main) process.exit(await main())
