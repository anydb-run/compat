#!/usr/bin/env -S bun --no-env-file
// Deterministic bounded-seed SQLancer NoREC/TLP/PQS runner against anydbd.
//
// Two deployment modes:
//
// - Standalone mock (default): `bun pg/sqlancer/run.js` rebuilds `anydb_srv`
//   and starts `anydbd --mock` on `--host:--port`.
// - External endpoint: pass `--dsn` (or set `ANYDB_DSN`). The runner parses the
//   host and port from the DSN and never builds or starts a local daemon.
//
// The upstream SQLancer jar is used when it is supplied with `--sqlancer-jar`;
// otherwise the bundled generator replays the same seed range through `psql`
// and checks the NoREC/TLP/PQS oracle invariants directly.

import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import {
  MAX_CASE_DEFAULT,
  ORACLE_LI,
  SCHEMA_SQL,
  caseGen,
  pqsBuild,
  seedListGen
} from './generator.js'

const DIR = import.meta.dirname,
  REPO_ROOT = join(DIR, '..', '..', '..'),
  ANYDB_DIR = join(REPO_ROOT, 'anydb'),
  DEFAULT_BIN = join(ANYDB_DIR, 'target', 'debug', 'anydbd'),
  DEFAULT_HOST = '127.0.0.1',
  DEFAULT_PORT = '5432',
  DEFAULT_USER = 'anydb',
  DEFAULT_PASSWORD = 'secret',
  DEFAULT_DB = 'anydb',
  NULL_TEXT = '\\N',
  READY_TIMEOUT_MS = 30_000,
  READY_STEP_MS = 200,
  PANIC_RE = /\bpanicked at\b|fatal runtime error|stack overflow|SIGSEGV|SIGABRT|core dumped/,
  LOG_PATH = join(tmpdir(), 'anydb-sqlancer-anydbd.log'),
  URI_DSN_RE = /^postgres(ql)?:\/\//i,
  CONNINFO_RE = /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:'((?:[^'\\]|\\.)*)'|(\S+))/g,
  // Parses one libpq key-value connection string into a plain object.
  conninfoParse = (dsn) => {
    const kv = {}
    for (const [, key, quoted, bare] of dsn.matchAll(CONNINFO_RE)) {
      kv[key] = quoted === undefined ? bare : quoted.replace(/\\(.)/g, '$1')
    }
    return kv
  }

// Extracts the probed host and port from a libpq DSN in URI or key-value form.
export const dsnEndpoint = (dsn) => {
    if (URI_DSN_RE.test(dsn)) {
      const url = new URL(dsn),
        host = url.hostname.replace(/^\[(.*)\]$/, '$1')
      return { host: host || DEFAULT_HOST, port: url.port || DEFAULT_PORT }
    }
    const kv = conninfoParse(dsn)
    return {
      host: kv.hostaddr || kv.host || DEFAULT_HOST,
      port: kv.port || DEFAULT_PORT
    }
  },
  // Resolves the probe endpoint and the build/start intent.
  configResolve = (opt, env = process.env) => {
    const dsn = opt.dsn ?? env.ANYDB_DSN,
      external = dsn !== undefined,
      endpoint = external ? dsnEndpoint(dsn) : { host: opt.host, port: opt.port },
      start = !opt['no-start'] && !external
    return {
      host: endpoint.host,
      port: endpoint.port,
      dsn,
      external,
      start,
      build: start && !opt['no-build'],
      bin: opt.bin ?? env.ANYDBD_BIN ?? DEFAULT_BIN,
      jar: opt['sqlancer-jar'] ?? env.SQLANCER_JAR
    }
  },
  parse = (arg_li = Bun.argv.slice(2)) => {
    const { values: opt } = parseArgs({
      args: arg_li,
      options: {
        seed: { type: 'string', default: '1' },
        'seed-count': { type: 'string', default: '4' },
        'max-cases': { type: 'string', default: String(MAX_CASE_DEFAULT) },
        oracle: { type: 'string', default: 'mixed' },
        dsn: { type: 'string' },
        host: { type: 'string', default: DEFAULT_HOST },
        port: { type: 'string', default: DEFAULT_PORT },
        user: { type: 'string', default: DEFAULT_USER },
        db: { type: 'string', default: DEFAULT_DB },
        bin: { type: 'string' },
        'sqlancer-jar': { type: 'string' },
        'no-build': { type: 'boolean', default: false },
        'no-start': { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        verbose: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false }
      },
      strict: true
    })
    return opt
  }

// Returns the admin endpoint that never collides with the PostgreSQL port.
const adminPort = (port) => (Number(port) < 60000 ? Number(port) + 1000 : 19187),
  // Whether a TCP endpoint accepts connections.
  listening = async (host, port) => {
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
  // Starts anydbd on the requested endpoint and returns its process handle.
  startDaemon = (bin, host, port) => {
    writeFileSync(LOG_PATH, '')
    const log_fd = openSync(LOG_PATH, 'a'),
      child = Bun.spawn(
        [
          bin,
          '--mock',
          '--pg-plain-listen',
          `${host}:${port}`,
          '--admin-listen',
          `${host}:${adminPort(port)}`
        ],
        {
          cwd: ANYDB_DIR,
          env: {
            ...process.env,
            ANYDB_PASSWORD: process.env.ANYDB_PASSWORD ?? DEFAULT_PASSWORD
          },
          stdout: log_fd,
          stderr: log_fd
        }
      )
    return { child, log_fd }
  },
  // Connection string accepted by psql and libpq.
  connInfo = (cfg) =>
    cfg.dsn ??
    `host=${cfg.host} port=${cfg.port} user=${cfg.user} password=${cfg.password} dbname=${cfg.db}`,
  psqlArg = (conn, sql) => [
    'psql',
    conn,
    '-X',
    '-q',
    '-A',
    '-t',
    '-v',
    'ON_ERROR_STOP=1',
    '-P',
    `null=${NULL_TEXT}`,
    '-F',
    '\t',
    '-c',
    sql
  ],
  // Runs one statement through psql and returns stdout, stderr and exit code.
  sqlRun = async (conn, sql) => {
    const child = Bun.spawn(psqlArg(conn, sql), {
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, PGPASSWORD: process.env.ANYDB_PASSWORD ?? DEFAULT_PASSWORD }
      }),
      stdout = new Response(child.stdout).text(),
      stderr = new Response(child.stderr).text()
    const code = await child.exited
    return { code, stdout: await stdout, stderr: await stderr }
  },
  // Splits psql's aligned-tuple output into rows of columns.
  rowParse = (stdout) =>
    stdout
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => line.split('\t')),
  // Runs one statement and reports either its rows or the SQL error text.
  queryRun = async (conn, sql) => {
    const out = await sqlRun(conn, sql)
    if (out.code !== 0) return { ok: false, stderr: out.stderr, sql }
    return { ok: true, row_li: rowParse(out.stdout), sql }
  },
  // Runs a setup script through psql stdin.
  scriptRun = async (conn, sql) => {
    const child = Bun.spawn(
        [
          'psql',
          conn,
          '-X',
          '-q',
          '-v',
          'ON_ERROR_STOP=1',
          '-f',
          '-'
        ],
        {
          stdin: 'pipe',
          stdout: 'ignore',
          stderr: 'pipe',
          env: { ...process.env, PGPASSWORD: process.env.ANYDB_PASSWORD ?? DEFAULT_PASSWORD }
        }
      ),
      stderr = new Response(child.stderr).text()
    child.stdin.write(sql)
    child.stdin.end()
    const code = await child.exited
    return { code, stderr: await stderr }
  },
  firstColumn = (row_li) => row_li.map((row) => row[0]),
  // Compares two result lists with the SQLancer cardinality plus set rule.
  setCompare = (left_li, right_li) => {
    if (left_li.length !== right_li.length) {
      return `cardinality ${left_li.length} != ${right_li.length}`
    }
    const left = new Set(left_li),
      right = new Set(right_li)
    if (left.size !== right.size) return `distinct cardinality ${left.size} != ${right.size}`
    for (const value of left) if (!right.has(value)) return `missing ${JSON.stringify(value)}`
    return ''
  },
  // Materializes a PQS pivot row into a column-name map.
  pivotMap = (row) => ({
    c0: row[0] === NULL_TEXT ? null : row[0],
    c1: row[1] === NULL_TEXT ? null : row[1],
    c2: row[2] === NULL_TEXT ? null : row[2],
    c3: row[3] === NULL_TEXT ? null : row[3],
    c4: row[4] === NULL_TEXT ? null : row[4],
    c5: row[5] === NULL_TEXT ? null : row[5]
  }),
  // Runs one oracle case. Returns 'pass', 'skip' or a mismatch description.
  oracleRun = async (conn, test_case) => {
    switch (test_case.kind) {
      case 'norec': {
        const optimized = await queryRun(conn, test_case.optimized)
        if (!optimized.ok) return { status: 'skip', stderr: optimized.stderr }
        const unoptimized = await queryRun(conn, test_case.unoptimized)
        if (!unoptimized.ok) return { status: 'skip', stderr: unoptimized.stderr }
        const expected = Number(unoptimized.row_li[0]?.[0] ?? 0),
          actual = optimized.row_li.length
        return actual === expected
          ? { status: 'pass' }
          : {
              status: 'mismatch',
              detail: `NoREC count ${actual} != ${expected}\n${test_case.optimized}\n${test_case.unoptimized}`
            }
      }
      case 'tlp_where':
      case 'tlp_having': {
        const original = await queryRun(conn, test_case.original)
        if (!original.ok) return { status: 'skip', stderr: original.stderr }
        const left_li = firstColumn(original.row_li)
        let right_li
        if (test_case.union) {
          const combined = await queryRun(conn, test_case.partition_li.join(' UNION ALL '))
          if (!combined.ok) return { status: 'skip', stderr: combined.stderr }
          right_li = firstColumn(combined.row_li)
        } else {
          right_li = []
          for (const sql of test_case.partition_li) {
            const out = await queryRun(conn, sql)
            if (!out.ok) return { status: 'skip', stderr: out.stderr }
            right_li.push(...firstColumn(out.row_li))
          }
        }
        const diff = setCompare(left_li, right_li)
        return diff
          ? {
              status: 'mismatch',
              detail: `TLP ${diff}\n${test_case.original}\n${test_case.partition_li.join('\n')}`
            }
          : { status: 'pass' }
      }
      case 'tlp_aggregate': {
        const original = await queryRun(conn, test_case.original)
        if (!original.ok) return { status: 'skip', stderr: original.stderr }
        const metamorphic = `SELECT ${test_case.outer}(agg0) FROM (${test_case.partition_li.join(' UNION ALL ')}) AS asdf`,
          combined = await queryRun(conn, metamorphic)
        if (!combined.ok) return { status: 'skip', stderr: combined.stderr }
        const left = original.row_li[0]?.[0] ?? NULL_TEXT,
          right = combined.row_li[0]?.[0] ?? NULL_TEXT
        return left === right
          ? { status: 'pass' }
          : {
              status: 'mismatch',
              detail: `TLP aggregate ${left} != ${right}\n${test_case.original}\n${metamorphic}`
            }
      }
      default: {
        const pivot_sql = `SELECT a.c0, a.c1, a.c2, a.c3, a.c4, a.c5 FROM sqlancer.${test_case.table} AS a ORDER BY a.c0 LIMIT 1 OFFSET ${test_case.offset}`,
          pivot = await queryRun(conn, pivot_sql)
        if (!pivot.ok || pivot.row_li.length === 0) {
          return { status: 'skip', stderr: pivot.stderr ?? 'empty pivot' }
        }
        const built = pqsBuild(test_case, pivotMap(pivot.row_li[0]))
        if (built === null) return { status: 'skip', stderr: 'pivot value not expressible' }
        const query = await queryRun(conn, built.query)
        if (!query.ok) return { status: 'skip', stderr: query.stderr }
        const contain = await queryRun(conn, built.containment)
        if (!contain.ok) return { status: 'skip', stderr: contain.stderr }
        const hit = Number(contain.row_li[0]?.[0] ?? 0)
        return hit > 0
          ? { status: 'pass' }
          : {
              status: 'mismatch',
              detail: `PQS pivot missing from its own result\n${built.query}\n${built.containment}`
            }
      }
    }
  },
  // Runs the upstream SQLancer jar for one seed.
  upstreamRun = async (jar, cfg, seed, oracle, password) => {
    const child = Bun.spawn(
        [
          'java',
          '-jar',
          jar,
          '--num-threads',
          '1',
          '--num-tries',
          '1',
          '--random-seed',
          String(seed),
          '--timeout-seconds',
          '10',
          '--host',
          cfg.host,
          '--port',
          String(cfg.port),
          '--username',
          cfg.user,
          '--password',
          password,
          'postgres',
          '--oracle',
          oracle,
          '--connection-url',
          `postgresql://${cfg.host}:${cfg.port}/${cfg.db}`
        ],
        { stdout: 'pipe', stderr: 'pipe' }
      ),
      stdout = new Response(child.stdout).text(),
      stderr = new Response(child.stderr).text()
    const code = await child.exited
    return { code, stdout: await stdout, stderr: await stderr }
  },
  // Renders one oracle case for verbose and failure reports.
  caseSql = (test_case) => {
    if (test_case.kind === 'pqs') {
      return `-- pqs ${test_case.table} offset ${test_case.offset} cond ${JSON.stringify(test_case.cond_li)} expr ${test_case.expr}`
    }
    if (test_case.partition_li) return [test_case.original, ...test_case.partition_li].join('\n')
    return `${test_case.optimized}\n${test_case.unoptimized}`
  },
  // Scans the daemon log for a crash signature.
  crashIn = (text) => PANIC_RE.exec(text)?.[0] ?? '',
  connectionLost = (stderr) =>
    /connection|server closed|terminating connection|broken pipe/i.test(stderr),
  help = () => {
    console.log(`SQLancer bounded-seed replay

Standalone mock (default): rebuilds anydbd and starts \`anydbd --mock\`.
External endpoint: pass --dsn (or set ANYDB_DSN) for an already running
server; run.js parses its host and port and skips the build and process start.
Reuse an existing local daemon with --no-start.

Options:
  --seed <n>            base seed (default: 1)
  --seed-count <n>      deterministic seed count (default: 4)
  --max-cases <n>       oracle cases per seed (default: ${MAX_CASE_DEFAULT})
  --oracle <name>       mixed, norec, tlp or pqs (default: mixed)
  --dsn <dsn>           libpq connection string (also ANYDB_DSN)
  --host <host>         mock listener host (default: ${DEFAULT_HOST})
  --port <port>         mock listener port (default: ${DEFAULT_PORT})
  --user <user>         login role (default: ${DEFAULT_USER})
  --db <db>             database (default: ${DEFAULT_DB})
  --bin <path>          anydbd binary (default: anydb/target/debug/anydbd)
  --sqlancer-jar <path> upstream SQLancer jar; omit to use the bundled oracles
  --no-build            skip the default \`cargo build -p anydb_srv\`
  --no-start            connect to an already running anydbd
  --dry-run             print every generated oracle case without connecting
  --help                show this help
`)
  },
  main = async () => {
    const argv = parse()
    if (argv.help) {
      help()
      return 0
    }
    if (!ORACLE_LI.includes(argv.oracle) && argv.oracle !== 'mixed') {
      console.error(`unknown oracle ${argv.oracle}; expected mixed, ${ORACLE_LI.join(', ')}`)
      return 2
    }
    const seed = Number(argv.seed),
      seed_count = Number(argv['seed-count']),
      max_cases = Number(argv['max-cases'])
    if (![seed, seed_count, max_cases].every(Number.isInteger)) {
      console.error('seed, seed-count and max-cases must be integers')
      return 2
    }
    const seed_li = seedListGen(seed, seed_count),
      case_li = seed_li.map((item) => [item, caseGen(item, max_cases, argv.oracle)])
    if (argv['dry-run']) {
      for (const [item, list] of case_li) {
        console.log(`-- seed ${item}`)
        for (const test_case of list) {
          if (test_case.kind === 'pqs') console.log(`-- pqs ${test_case.table} offset ${test_case.offset}`)
          else if (test_case.partition_li) console.log(test_case.partition_li.join('\n'))
          else console.log(`${test_case.optimized}\n${test_case.unoptimized}`)
        }
      }
      return 0
    }
    if (!Bun.which('psql')) {
      console.error('psql is required for the bundled oracle backend')
      return 2
    }
    const { host, port, dsn, bin, external, build, start, jar } = configResolve(argv),
      password = process.env.ANYDB_PASSWORD ?? DEFAULT_PASSWORD,
      conn = connInfo({
        dsn,
        host,
        port,
        user: argv.user,
        password,
        db: argv.db
      }),
      running = await listening(host, port)
    // Reusing an already listening endpoint would test a process run.js did
    // not build, so require the caller to opt in explicitly.
    if (running && start) {
      console.error(
        `${host}:${port} already serves a daemon; pass --no-start to reuse ` +
          `it, --dsn for an external endpoint, or --port for another endpoint`
      )
      return 1
    }
    if (!running && !start) {
      console.error(
        external
          ? `no anydbd listening at ${host}:${port} from --dsn`
          : `no anydbd listening on ${host}:${port}; start one or drop --no-start`
      )
      return 1
    }
    if (build) await buildDaemon()

    let daemon = null
    if (!running) {
      if (await listening(host, port)) {
        console.error(`${host}:${port} became occupied while building`)
        return 1
      }
      console.log(`starting ${bin} on ${host}:${port}`)
      daemon = startDaemon(bin, host, port)
      if (!(await waitReady(host, port))) {
        console.error(`anydbd did not become ready; see ${LOG_PATH}`)
        daemon.child.kill()
        await daemon.child.exited
        closeSync(daemon.log_fd)
        return 1
      }
    }

    const setup = await scriptRun(conn, `${SCHEMA_SQL}\n`)
    if (setup.code !== 0) {
      console.error(`schema setup failed:\n${setup.stderr}`)
      if (daemon) {
        daemon.child.kill()
        await daemon.child.exited
        closeSync(daemon.log_fd)
      }
      return 1
    }

    let crash = '',
      skip_cnt = 0,
      pass_cnt = 0
    const mismatch_li = []
    if (jar) {
      for (const item of seed_li) {
        const oracle =
          argv.oracle === 'mixed' || argv.oracle === 'tlp'
            ? 'QUERY_PARTITIONING'
            : argv.oracle.toUpperCase()
        const out = await upstreamRun(jar, { ...argv, host, port }, item, oracle, password)
        console.log(`upstream seed ${item}: exit ${out.code}`)
        if (out.code !== 0) {
          console.error(out.stderr.trim())
          crash = `upstream SQLancer failed for seed ${item}`
          break
        }
      }
    }
    for (const [item, list] of case_li) {
      if (crash) break
      for (const [index, test_case] of list.entries()) {
        if (daemon && daemon.child.exitCode !== null) {
          crash = `anydbd exited during seed ${item} case ${index}`
          break
        }
        const out = await oracleRun(conn, test_case)
        if (out.status === 'pass') pass_cnt += 1
        else if (out.status === 'skip') {
          skip_cnt += 1
          if (argv.verbose) {
            console.log(
              `skip seed ${item} case ${index}: ${out.stderr?.trim().split('\n')[0] ?? ''}\n` +
                caseSql(test_case)
            )
          }
          if (out.stderr && connectionLost(out.stderr)) {
            crash = `connection lost during seed ${item} case ${index}: ${out.stderr.trim()}`
            break
          }
        } else {
          mismatch_li.push(`seed ${item} case ${index}: ${out.detail}`)
        }
      }
      console.log(
        `seed ${item}: ${list.length} cases, ${pass_cnt} passed, ${skip_cnt} skipped, ` +
          `${mismatch_li.length} mismatches`
      )
    }

    if (daemon) {
      crash = crash || crashIn(readFileSync(LOG_PATH, 'utf8'))
      daemon.child.kill()
      await daemon.child.exited
      closeSync(daemon.log_fd)
    }
    if (crash) {
      console.error(`sqlancer replay failed: ${crash}`)
      return 1
    }
    if (mismatch_li.length > 0) {
      for (const detail of mismatch_li) console.error(`oracle mismatch: ${detail}`)
      return 1
    }
    console.log(
      `sqlancer replay passed: ${seed_li.length} seeds x ${max_cases} cases ` +
        `(${pass_cnt} passed, ${skip_cnt} skipped)`
    )
    return 0
  }

if (import.meta.main) process.exit(await main())
