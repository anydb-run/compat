#!/usr/bin/env -S bun --no-env-file
// Deterministic sqllogictest runner against a live MariaDB endpoint.
//
// The record grammar and result comparison come from the shared PostgreSQL
// sqllogictest module. This file only owns MariaDB lifecycle, one connection
// per `.slt` file and the live SQL loop.

import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  DEFAULT_USER,
  configResolve as daemonConfigResolve,
  daemonEnsure,
  daemonSignalBind,
  daemonStop,
  dsnParse,
  optParse
} from '../../lib/daemon.js'
import {
  conditionRuns,
  errorMatch,
  resultCompare,
  sltParse
} from '../../pg/sqllogictest/slt.js'
import { sltConnect } from './wire.js'

const DIR = import.meta.dirname,
  DEFAULT_SUITE = join(DIR, 'suite'),
  DEFAULT_DB = 'sqllogictest',
  ERROR_KIND_LI = ['any', 'regex', 'sqlstate', 'multiline']

// A per-process, per-port log path keeps concurrent replays apart.
export const logPathOf = (port) =>
  join(tmpdir(), `anydb-slt-anydbd-${process.pid}-${port}.log`)

// Resolves the endpoint, credentials and build/start intent.
export const configResolve = (opt, env = process.env) => {
  const cfg = daemonConfigResolve(opt, env),
    parsed = cfg.external
      ? dsnParse(
          cfg.dsn,
          {
            user: opt.user,
            password: cfg.password,
            database: opt.db
          },
          cfg.engine
        )
      : null
  return {
    ...cfg,
    user: parsed?.user ?? opt.user ?? DEFAULT_USER,
    password: parsed?.password ?? cfg.password,
    database: parsed?.database ?? opt.db,
    suite_dir: opt.suite ?? env.MARIADB_SLT_SUITE ?? DEFAULT_SUITE,
    filter: opt.filter ?? ''
  }
}

export const parse = (arg_li = Bun.argv.slice(2)) =>
  optParse(
    {
      engine: { type: 'string', default: 'mariadb' },
      user: { type: 'string', default: DEFAULT_USER },
      db: { type: 'string', default: DEFAULT_DB },
      suite: { type: 'string' },
      filter: { type: 'string' },
      list: { type: 'boolean', default: false },
      'fail-fast': { type: 'boolean', default: false }
    },
    arg_li
  )

// Discovers `.slt` files under one directory in deterministic order.
export const sltFileList = (suite_dir, filter = '') => {
  if (!existsSync(suite_dir)) return []
  return [...new Bun.Glob('**/*.slt').scanSync({ cwd: suite_dir })]
    .filter((file) => !filter || file.includes(filter))
    .sort()
}

// Loads one `.slt` file, expanding includes relative to its directory.
// sqllogictest-rs accepts a glob in an include target, so the loader expands
// one pattern to its sorted matches and keeps a missing match an error rather
// than a silent skip.
export const fileRecordLoad = (path, seen_li = []) => {
  if (seen_li.includes(path)) throw new Error(`include cycle at ${path}`)
  const text = readFileSync(path, 'utf8')
  return sltParse(text, path, (target) => {
    const pattern = join(dirname(path), target),
      match_li = target.includes('*')
        ? [...new Bun.Glob(pattern).scanSync({ cwd: '/' })].sort()
        : [pattern]
    if (match_li.length === 0)
      throw new Error(`${path}: include matched nothing: ${target}`)
    return match_li.flatMap((next) =>
      fileRecordLoad(next, [...seen_li, path])
    )
  })
}

// Renders the first differing expected/actual line.
const resultDiff = (compare) => {
  const len = Math.max(compare.expected_li.length, compare.actual_li.length),
    line_li = []
  for (let index = 0; index < len; ++index)
    if (compare.expected_li[index] !== compare.actual_li[index])
      line_li.push(
        `  [${index + 1}] expected: ${compare.expected_li[index] ?? '<none>'}`,
        `       actual: ${compare.actual_li[index] ?? '<none>'}`
      )
  return line_li.join('\n')
}

// Formats one record failure with its file and line.
export const failText = (path, record, detail) =>
  `${path}:${record.line}: ${record.sql.split('\n')[0]}\n${detail}`

// Runs every record of one file on one connection.
export const fileRun = async (conn, path, fail_fast = false) => {
  const record_li = fileRecordLoad(path),
    fail_li = []
  let sort_mode = 'nosort',
    hash_threshold = 0
  for (const record of record_li) {
    if (!conditionRuns(record.conditions)) continue
    if (record.kind === 'sortmode') {
      sort_mode = record.mode
      continue
    }
    if (record.kind === 'hash') {
      hash_threshold = record.threshold
      continue
    }
    if (record.kind === 'halt') break
    if (record.kind === 'sleep') {
      await Bun.sleep(record.duration_ms)
      continue
    }
    if (record.kind === 'connection')
      throw new Error(`${path}:${record.line}: connection switching is unsupported`)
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
      if (fail_fast && fail_li.length) break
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
      if (fail_fast && fail_li.length) break
      continue
    }
    if (out.error) {
      fail_li.push(
        failText(path, record, `  unexpected error: ${out.error.message}`)
      )
      if (fail_fast) break
      continue
    }
    const compare = resultCompare(
      out.rows,
      record.sort_mode ?? sort_mode,
      hash_threshold,
      record.expect.result_li,
      record.type_li
    )
    if (!compare.ok) fail_li.push(failText(path, record, resultDiff(compare)))
    if (fail_fast && fail_li.length) break
  }
  return { fail_li, record_cnt: record_li.length }
}

// Runs every discovered suite file and prints a summary.
export const suiteRun = async (cfg) => {
  const file_li = sltFileList(cfg.suite_dir, cfg.filter),
    fail_li = []
  if (file_li.length === 0)
    throw new Error(`no .slt files under ${cfg.suite_dir}`)
  const conn = await sltConnect({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database
  })
  let record_cnt = 0
  try {
    // A replay starts from an empty database so reruns are byte-stable.
    await conn.query(`DROP DATABASE IF EXISTS \`${cfg.database}\``)
    await conn.query(`CREATE DATABASE \`${cfg.database}\``)
    await conn.query(`USE \`${cfg.database}\``)
    for (const file of file_li) {
      const path = join(cfg.suite_dir, file)
      const out = await fileRun(conn, path, cfg.fail_fast ?? false)
      record_cnt += out.record_cnt
      fail_li.push(...out.fail_li)
      if (cfg.fail_fast && fail_li.length) break
    }
  } finally {
    conn.close()
  }
  return { file_cnt: file_li.length, record_cnt, fail_li }
}

const main = async () => {
  const opt = parse(),
    cfg = configResolve(opt)
  if (opt.list) {
    for (const file of sltFileList(cfg.suite_dir, cfg.filter))
      console.log(file)
    return 0
  }
  let daemon = null
  const unbind = daemonSignalBind(() => daemon)
  try {
    if (cfg.start)
      daemon = (
        await daemonEnsure({
          pd_endpoint_li: cfg.pd_endpoint_li,
          config: cfg.config,
          engine: cfg.engine,
          host: cfg.host,
          port: cfg.port,
          password: cfg.password,
          build: cfg.build,
          start: cfg.start,
          log_path: logPathOf(cfg.port)
        })
      ).daemon
    const out = await suiteRun({ ...cfg, fail_fast: opt['fail-fast'] })
    for (const text of out.fail_li) console.error(`FAIL ${text}`)
    console.log(
      `${out.file_cnt} files, ${out.record_cnt} records, ` +
        `${out.fail_li.length} failures`
    )
    return out.fail_li.length === 0 ? 0 : 1
  } finally {
    unbind()
    await daemonStop(daemon)
  }
}

if (import.meta.main) process.exit(await main())
