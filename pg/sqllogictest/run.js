#!/usr/bin/env -S bun --no-env-file
// Reproducible sqllogictest runner against a live anydbd.
//
// Two deployment modes:
//
// - Standalone mock (default): `bun pg/sqllogictest/run.js` rebuilds
//   `anydb_srv` and starts `anydbd --mock` on `--host:--port`, then runs the
//   local `suite/` and the checked-out upstream `sqllogictest-rs` PostgreSQL
//   corpus. The mock backend is deterministic and needs no TiKV cluster.
// - External endpoint: pass `--dsn` (or set `ANYDB_DSN`) for an anydbd that
//   already runs against TiKV. No local build or process is started.
//
// The runner connects over the PostgreSQL v3 simple-query protocol, keeps one
// connection per `.slt` file, and reports the first mismatch of every record
// with a stable expected/actual diff.

import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { conditionRuns, errorMatch, resultCompare, sltParse } from './slt.js'
import { pgConnect } from './wire.js'

const DIR = import.meta.dirname,
  REPO_ROOT = join(DIR, '..', '..', '..'),
  ANYDB_DIR = join(REPO_ROOT, 'anydb'),
  DEFAULT_BIN = join(ANYDB_DIR, 'target', 'debug', 'anydbd'),
  DEFAULT_HOST = '127.0.0.1',
  DEFAULT_PORT = '5432',
  DEFAULT_USER = 'anydb',
  DEFAULT_PASSWORD = 'secret',
  DEFAULT_DB = 'anydb',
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
  READY_TIMEOUT_MS = 30_000,
  READY_STEP_MS = 200,
  LOG_PATH = join(tmpdir(), 'anydb-sqllogictest-anydbd.log'),
  URI_DSN_RE = /^postgres(ql)?:\/\//i,
  CONNINFO_RE = /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:'((?:[^'\\]|\\.)*)'|(\S+))/g,
  ERROR_KIND_LI = ['any', 'regex', 'sqlstate', 'multiline']

// Parses one libpq key-value connection string into a plain object.
const conninfoParse = (dsn) => {
  const kv = {}
  for (const [, key, quoted, bare] of dsn.matchAll(CONNINFO_RE))
    kv[key] = quoted === undefined ? bare : quoted.replace(/\\(.)/g, '$1')
  return kv
}

// Parses a DSN in URI or key-value form into connection fields.
export const dsnParse = (dsn) => {
  if (URI_DSN_RE.test(dsn)) {
    const url = new URL(dsn),
      host = url.hostname.replace(/^\[(.*)\]$/, '$1')
    return {
      host: host || DEFAULT_HOST,
      port: url.port || DEFAULT_PORT,
      user: decodeURIComponent(url.username) || DEFAULT_USER,
      password: decodeURIComponent(url.password) || DEFAULT_PASSWORD,
      database: url.pathname.replace(/^\//, '') || DEFAULT_DB
    }
  }
  const kv = conninfoParse(dsn)
  return {
    host: kv.hostaddr || kv.host || DEFAULT_HOST,
    port: kv.port || DEFAULT_PORT,
    user: kv.user || DEFAULT_USER,
    password: kv.password || DEFAULT_PASSWORD,
    database: kv.dbname || DEFAULT_DB
  }
}

// Resolves the probe endpoint and the build/start intent. `start` decides
// whether a local mock is spawned, so `build` only applies to such runs.
export const configResolve = (opt, env = {}) => {
  const dsn = opt.dsn ?? env.ANYDB_DSN,
    external = dsn !== undefined,
    parsed = external ? dsnParse(dsn) : null,
    host = parsed?.host ?? opt.host,
    port = parsed?.port ?? opt.port,
    start = !opt['no-start'] && !external
  return {
    host,
    port,
    user: parsed?.user ?? opt.user,
    password: parsed?.password ?? env.ANYDB_PASSWORD ?? DEFAULT_PASSWORD,
    database: parsed?.database ?? opt.db,
    dsn,
    external,
    start,
    build: start && !opt['no-build'],
    bin: opt.bin ?? env.ANYDBD_BIN ?? DEFAULT_BIN,
    suite_li: opt.suite
      ? [opt.suite]
      : env.SQLLOGICTEST_SUITE
        ? [env.SQLLOGICTEST_SUITE]
        : DEFAULT_SUITE_LI,
    filter: opt.filter ?? ''
  }
}

export const parse = (arg_li = Bun.argv.slice(2)) => {
  const { values: opt } = parseArgs({
    args: arg_li,
    options: {
      dsn: { type: 'string' },
      host: { type: 'string', default: DEFAULT_HOST },
      port: { type: 'string', default: DEFAULT_PORT },
      user: { type: 'string', default: DEFAULT_USER },
      db: { type: 'string', default: DEFAULT_DB },
      bin: { type: 'string' },
      suite: { type: 'string' },
      filter: { type: 'string' },
      'no-build': { type: 'boolean', default: false },
      'no-start': { type: 'boolean', default: false },
      list: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false }
    },
    strict: true
  })
  return opt
}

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

// Whether a TCP endpoint accepts connections.
const listening = async (host, port) => {
    try {
      const socket = await Bun.connect({
        hostname: host,
        port: Number(port),
        socket: { data() {}, open() {}, close() {}, error() {} }
      })
      socket.end()
      return true
    } catch {
      return false
    }
  },
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  // Waits until anydbd accepts connections or the deadline expires.
  waitReady = async (host, port) => {
    const deadline = Date.now() + READY_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (await listening(host, port)) return true
      await sleep(READY_STEP_MS)
    }
    return false
  },
  // Rebuilds the daemon so a default run never validates a stale binary.
  buildDaemon = async () => {
    console.log('building anydbd')
    const child = Bun.spawn(['cargo', 'build', '-p', 'anydb_srv'], {
      cwd: ANYDB_DIR,
      stdout: 'inherit',
      stderr: 'inherit'
    })
    if ((await child.exited) !== 0) throw new Error('anydbd build failed')
  },
  adminPort = (port) => (Number(port) < 60000 ? Number(port) + 1000 : 19187),
  // Starts anydbd on the requested endpoint and returns its process handle.
  startDaemon = (cfg) => {
    writeFileSync(LOG_PATH, '')
    const log_fd = openSync(LOG_PATH, 'a'),
      child = Bun.spawn(
        [
          cfg.bin,
          '--mock',
          '--pg-plain-listen',
          `${cfg.host}:${cfg.port}`,
          '--admin-listen',
          `${cfg.host}:${adminPort(cfg.port)}`
        ],
        {
          cwd: ANYDB_DIR,
          env: {
            ...process.env,
            ANYDB_PASSWORD: process.env.ANYDB_PASSWORD ?? cfg.password
          },
          stdout: log_fd,
          stderr: log_fd
        }
      )
    return { child, log_fd }
  },
  stopDaemon = async (daemon) => {
    daemon.child.kill()
    await daemon.child.exited
    closeSync(daemon.log_fd)
  },
  // Loads one `.slt` file, expanding includes relative to its directory.
  fileRecordLoad = (path, seen_li = []) => {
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
        record.expect.result_li
      )
      if (!compare.ok) fail_li.push(failText(path, record, resultDiff(compare)))
    }
    return { run_cnt, fail_li }
  },
  help = () => {
    console.log(`sqllogictest corpus runner

Standalone mock (default): rebuilds anydbd and starts \`anydbd --mock\`.
External endpoint: pass --dsn (or set ANYDB_DSN) for an already running
server; run.js skips the build and process start.

Options:
  --dsn <dsn>      libpq connection string (also ANYDB_DSN)
  --host <host>    mock listener host (default: ${DEFAULT_HOST})
  --port <port>    mock listener port (default: ${DEFAULT_PORT})
  --user <user>    login role (default: ${DEFAULT_USER})
  --db <db>        database (default: ${DEFAULT_DB})
  --bin <path>     anydbd binary (default: anydb/target/debug/anydbd)
  --suite <dir>    single suite directory (default: local suite plus the
                   checked-out upstream \`sqllogictest-rs\` PostgreSQL corpus)
  --filter <text>  run files whose relative path contains the text
  --list           print discovered files without connecting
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
    const running = await listening(cfg.host, cfg.port)
    // Reusing an already listening endpoint would test a process run.js did
    // not build, so require the caller to opt in explicitly.
    if (running && cfg.start) {
      console.error(
        `${cfg.host}:${cfg.port} already serves a daemon; pass --no-start to reuse ` +
          `it, --dsn for an external endpoint, or --port for another endpoint`
      )
      return 1
    }
    if (!running && !cfg.start) {
      console.error(
        cfg.external
          ? `no anydbd listening at ${cfg.host}:${cfg.port} from --dsn`
          : `no anydbd listening on ${cfg.host}:${cfg.port}; start one or drop --no-start`
      )
      return 1
    }
    if (cfg.build) await buildDaemon()

    let daemon = null
    if (!running) {
      if (await listening(cfg.host, cfg.port)) {
        console.error(`${cfg.host}:${cfg.port} became occupied while building`)
        return 1
      }
      console.log(`starting ${cfg.bin} on ${cfg.host}:${cfg.port}`)
      daemon = startDaemon(cfg)
      if (!(await waitReady(cfg.host, cfg.port))) {
        console.error(`anydbd did not become ready; see ${LOG_PATH}`)
        await stopDaemon(daemon)
        return 1
      }
    }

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

    if (daemon) await stopDaemon(daemon)
    console.log(
      `${file_cnt} files, ${record_cnt} records, ${fail_cnt} failures`
    )
    return fail_cnt === 0 ? 0 : 1
  }

if (import.meta.main) process.exit(await main())
