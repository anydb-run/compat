#!/usr/bin/env -S bun --no-env-file
// Deterministic MTR conversion runner against a live MariaDB endpoint.
//
// Default mode rebuilds and starts `anydbd`. `--dsn`/`ANYDB_DSN` or
// `--no-start` target an existing listener instead. Each file runs in a fresh
// `mtr` database so one test cannot leak tables into the next.

import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import {
  DEFAULT_HOST,
  DEFAULT_USER,
  REPO_ROOT,
  configResolve as daemonConfigResolve,
  daemonEnsure,
  daemonSignalBind,
  daemonStop,
  dsnParse,
  optParse
} from '../../lib/daemon.js'
import { mysqlConnect } from './mysqlWire.js'
import {
  actualFormat,
  compareProjection,
  expectedKind
} from './mtrResult.js'

const REGRESS_DIR = join(import.meta.dirname, '..', 'regress'),
  INDEX_PATH = join(REGRESS_DIR, 'index.json'),
  DEFAULT_DB = 'mtr',
  DEFAULT_FILTER = ''

export const logPathOf = (port) =>
  join(tmpdir(), `anydb-mtr-anydbd-${process.pid}-${port}.log`)

export const configResolve = (opt, env = process.env) => {
  const cfg = daemonConfigResolve(opt, env),
    parsed = cfg.external
      ? dsnParse(cfg.dsn, {
          user: opt.user,
          password: cfg.password,
          database: opt.db
        }, cfg.engine)
      : null
  return {
    ...cfg,
    user: parsed?.user ?? opt.user ?? DEFAULT_USER,
    password: parsed?.password ?? cfg.password,
    database: parsed?.database ?? opt.db,
    filter: opt.filter ?? DEFAULT_FILTER
  }
}

export const parse = (arg_li = Bun.argv.slice(2)) =>
  optParse(
    {
      engine: { type: 'string', default: 'mariadb' },
      user: { type: 'string', default: DEFAULT_USER },
      db: { type: 'string', default: DEFAULT_DB },
      filter: { type: 'string' },
      list: { type: 'boolean', default: false },
      'fail-fast': { type: 'boolean', default: false }
    },
    arg_li
  )

// Loads every fixture listed by the deterministic index.
export const fixtureList = (filter = '') => {
  if (!existsSync(INDEX_PATH)) return []
  const index = JSON.parse(readFileSync(INDEX_PATH, 'utf8'))
  return index.file_li
    .filter((name) => !filter || name.includes(filter))
    .map((name) => ({
      name,
      path: join(REGRESS_DIR, `${name}.json`)
    }))
}

// Ensures a database exists before a `USE` statement selects it.
const useEnsure = async (conn, sql) => {
  const match = /^\s*USE\s+`?([A-Za-z0-9_$]+)`?\s*$/i.exec(sql)
  if (!match) return
  await conn.query(`CREATE DATABASE IF NOT EXISTS \`${match[1]}\``)
}

// Resets the working database between files.
export const databaseReset = async (conn, database) => {
  await conn.query(`DROP DATABASE IF EXISTS \`${database}\``)
  await conn.query(`CREATE DATABASE \`${database}\``)
  await conn.query(`CREATE DATABASE IF NOT EXISTS test`)
  await conn.use(database)
}

// Runs one converted fixture and returns its failure list.
export const fixtureRun = async (conn, fixture) => {
  const fail_li = []
  for (const [index, record] of fixture.statement_li.entries()) {
    await useEnsure(conn, record.sql)
    const result = await conn.query(record.sql),
      expected = expectedKind(fixture.expected_li[index] ?? []),
      actual = actualFormat(result, record),
      detail = compareProjection(expected, actual, record)
    if (detail !== null)
      fail_li.push({
        index,
        line: record.line,
        sql: record.sql,
        detail
      })
    if (result.error?.code === 2013 || result.error?.code === 2006)
      throw new Error(`server dropped the connection at statement ${index + 1}`)
  }
  return fail_li
}

const help = () => {
  console.log(`MTR compatibility runner

Local TiKV (set ANYDB_PD_ENDPOINT_LI): rebuilds anydbd and starts it.
External endpoint: pass --dsn (or ANYDB_DSN) to reuse a running server.

Options:
  --dsn <dsn>       mysql:// DSN (also ANYDB_DSN)
  --host <host>     listener host (default: ${DEFAULT_HOST})
  --port <port>     listener port (default: 3306)
  --user <user>     login role (default: ${DEFAULT_USER})
  --password <pw>   login password (also ANYDB_PASSWORD)
  --db <db>         per-file database (default: ${DEFAULT_DB})
  --filter <text>   run fixtures whose name contains the text
  --list            print fixture names without connecting
  --fail-fast       stop at the first failing fixture
  --pd-endpoint-li <list>  test PD endpoints (or ANYDB_PD_ENDPOINT_LI)
  --config <path>          anydbd configuration (or ANYDB_CONFIG)
  --no-build        skip \`cargo build -p anydb_srv\`
  --no-start        connect to an already running anydbd
  --help            show this help
`)
}

const main = async () => {
  const argv = parse()
  if (argv.help) {
    help()
    return 0
  }
  const cfg = configResolve(argv),
    fixture_li = fixtureList(cfg.filter)
  if (fixture_li.length === 0) {
    console.error(`no fixtures under ${relative(REPO_ROOT, REGRESS_DIR)}`)
    return 1
  }
  if (argv.list) {
    console.log(fixture_li.map((item) => item.name).join('\n'))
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
        engine: 'mariadb',
        log_path: logPathOf(cfg.port)
      })
    ).daemon
    const conn = await mysqlConnect({
      host: cfg.host,
      port: cfg.port,
      user: cfg.user,
      password: cfg.password,
      database: ''
    })
    let file_cnt = 0,
      statement_cnt = 0,
      fail_cnt = 0,
      fail_file_cnt = 0
    for (const item of fixture_li) {
      const fixture = JSON.parse(readFileSync(item.path, 'utf8'))
      await databaseReset(conn, cfg.database)
      const fail_li = await fixtureRun(conn, fixture)
      ++file_cnt
      statement_cnt += fixture.statement_li.length
      if (fail_li.length === 0) {
        console.log(`ok   ${item.name} (${fixture.statement_li.length} statements)`)
        continue
      }
      ++fail_file_cnt
      fail_cnt += fail_li.length
      console.log(`FAIL ${item.name} (${fail_li.length} failures)`)
      for (const failure of fail_li.slice(0, 12))
        console.log(
          `  line ${failure.line} #${failure.index + 1}: ${failure.detail}\n` +
            `    ${failure.sql.replaceAll('\n', '\n    ')}`
        )
      if (argv['fail-fast']) break
    }
    conn.close()
    console.log(
      `${file_cnt} files, ${statement_cnt} statements, ` +
        `${fail_file_cnt} failed files, ${fail_cnt} failed statements`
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
