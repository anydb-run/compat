#!/usr/bin/env -S bun --no-env-file
// Deterministic bounded-seed SQLsmith runner against anydbd.
//
// Two deployment modes:
//
// - Standalone mock (default): `bun pg/sqlsmith/run.js` rebuilds `anydb_srv`
//   and starts `anydbd --mock` on `--host:--port`. The mock backend is
//   deterministic and needs no TiKV cluster.
// - External endpoint: pass `--dsn` (or set `ANYDB_DSN`). The runner parses
//   the host and port from the DSN and never builds or starts a local daemon.
//
// The upstream SQLsmith binary is used when it is supplied with
// `--sqlsmith-bin`; otherwise the bundled generator replays the same seed
// range through `psql`, which speaks the PostgreSQL v3 wire protocol. A replay
// fails only when the server crashes or the connection breaks: ordinary SQL
// errors are the expected fuzzing output.

import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { MAX_DEPTH_DEFAULT, MAX_QUERY_DEFAULT, SCHEMA_SQL, queryGen, seedListGen } from './generator.js'

const DIR = import.meta.dirname,
  REPO_ROOT = join(DIR, '..', '..', '..'),
  ANYDB_DIR = join(REPO_ROOT, 'anydb'),
  DEFAULT_BIN = join(ANYDB_DIR, 'target', 'debug', 'anydbd'),
  DEFAULT_HOST = '127.0.0.1',
  DEFAULT_PORT = '5432',
  DEFAULT_USER = 'anydb',
  DEFAULT_PASSWORD = 'secret',
  DEFAULT_DB = 'anydb',
  READY_TIMEOUT_MS = 30_000,
  READY_STEP_MS = 200,
  PANIC_RE = /\bpanicked at\b|fatal runtime error|stack overflow|SIGSEGV|SIGABRT|core dumped/,
  LOG_PATH = join(tmpdir(), 'anydb-sqlsmith-anydbd.log'),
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
  // Resolves the probe endpoint and the build/start intent. `start` decides
  // whether a local mock is spawned, so `build` only applies to such runs.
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
      bin: opt.bin ?? env.ANYDBD_BIN ?? DEFAULT_BIN
    }
  },
  parse = (arg_li = Bun.argv.slice(2)) => {
    const { values: opt } = parseArgs({
      args: arg_li,
      options: {
        seed: { type: 'string', default: '1' },
        'seed-count': { type: 'string', default: '4' },
        'max-queries': { type: 'string', default: String(MAX_QUERY_DEFAULT) },
        'max-depth': { type: 'string', default: String(MAX_DEPTH_DEFAULT) },
        dsn: { type: 'string' },
        host: { type: 'string', default: DEFAULT_HOST },
        port: { type: 'string', default: DEFAULT_PORT },
        user: { type: 'string', default: DEFAULT_USER },
        db: { type: 'string', default: DEFAULT_DB },
        bin: { type: 'string' },
        'sqlsmith-bin': { type: 'string' },
        'no-build': { type: 'boolean', default: false },
        'no-start': { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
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
  // Runs one SQL script through psql and reports the client exit code.
  psqlScript = async (conn, sql) => {
    const child = Bun.spawn(['psql', conn, '-X', '-q', '-v', 'ON_ERROR_STOP=0', '-f', '-'], {
        stdin: 'pipe',
        stdout: 'ignore',
        stderr: 'pipe',
        env: { ...process.env, PGPASSWORD: process.env.ANYDB_PASSWORD ?? DEFAULT_PASSWORD }
      }),
      stderr = new Response(child.stderr).text()
    child.stdin.write(sql)
    child.stdin.end()
    const code = await child.exited
    return { code, stderr: await stderr }
  },
  // Replays one seed with the bundled deterministic generator.
  runBuiltin = async (conn, seed, count, depth) => {
    const query_li = queryGen(seed, count, depth),
      script = `SET statement_timeout = '1s';\nSET search_path = sqlsmith;\n${query_li.join('\n')}\n`,
      out = await psqlScript(conn, script)
    return { query_cnt: query_li.length, code: out.code, stderr: out.stderr }
  },
  // Replays one seed with the upstream SQLsmith binary when it is available.
  runUpstream = async (bin, conn, seed, count) => {
    const child = Bun.spawn(
        [bin, `--seed=${seed}`, `--max-queries=${count}`, `--target=${conn}`],
        {
          stdout: 'ignore',
          stderr: 'pipe',
          env: { ...process.env, PGOPTIONS: '-c search_path=sqlsmith' }
        }
      ),
      stderr = await new Response(child.stderr).text()
    return { query_cnt: count, code: await child.exited, stderr }
  },
  // Scans the daemon log for a crash signature.
  crashIn = (text) => PANIC_RE.exec(text)?.[0] ?? '',
  help = () => {
    console.log(`SQLsmith bounded-seed replay

Standalone mock (default): rebuilds anydbd and starts \`anydbd --mock\`.
External endpoint: pass --dsn (or set ANYDB_DSN) for an already running
server; run.js parses its host and port and skips the build and process start.
Reuse an existing local daemon with --no-start.

Options:
  --seed <n>            base seed (default: 1)
  --seed-count <n>      deterministic seed count (default: 4)
  --max-queries <n>     statements per seed (default: ${MAX_QUERY_DEFAULT})
  --max-depth <n>       generated AST height (default: ${MAX_DEPTH_DEFAULT})
  --dsn <dsn>           libpq connection string (also ANYDB_DSN), overrides
                        host/port/user/db
  --host <host>         mock listener host (default: ${DEFAULT_HOST})
  --port <port>         mock listener port (default: ${DEFAULT_PORT})
  --user <user>         login role (default: ${DEFAULT_USER})
  --db <db>             database (default: ${DEFAULT_DB})
  --bin <path>          anydbd binary (default: anydb/target/debug/anydbd)
  --sqlsmith-bin <path> upstream SQLsmith binary; omit to use the bundled generator
  --no-build            skip the default \`cargo build -p anydb_srv\`
  --no-start            connect to an already running anydbd
  --dry-run             print the generated statements without connecting
  --help                show this help
`)
  },
  main = async () => {
    const argv = parse()
    if (argv.help) {
      help()
      return 0
    }
    const seed = Number(argv.seed),
      seed_count = Number(argv['seed-count']),
      max_queries = Number(argv['max-queries']),
      max_depth = Number(argv['max-depth'])
    if (![seed, seed_count, max_queries, max_depth].every(Number.isInteger)) {
      console.error('seed, seed-count, max-queries and max-depth must be integers')
      return 2
    }
    const seed_li = seedListGen(seed, seed_count),
      query_li = seed_li.flatMap((item) => queryGen(item, max_queries, max_depth))
    if (argv['dry-run']) {
      console.log(query_li.join('\n'))
      return 0
    }
    if (!Bun.which('psql')) {
      console.error('psql is required for the bundled generator backend')
      return 2
    }
    const { host, port, dsn, bin, external, build, start } = configResolve(argv),
      conn = connInfo({
        dsn,
        host,
        port,
        user: argv.user,
        password: process.env.ANYDB_PASSWORD ?? DEFAULT_PASSWORD,
        db: argv.db
      }),
      upstream = argv['sqlsmith-bin'] ?? process.env.SQLSMITH_BIN,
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

    const setup = await psqlScript(conn, `${SCHEMA_SQL}\n`)
    if (setup.code !== 0) {
      console.error(`schema setup failed:\n${setup.stderr}`)
      return 1
    }

    let crash = ''
    for (const item of seed_li) {
      const out = upstream
        ? await runUpstream(upstream, conn, item, max_queries)
        : await runBuiltin(conn, item, max_queries, max_depth)
      console.log(`seed ${item}: ${out.query_cnt} statements, exit ${out.code}`)
      if (daemon && daemon.child.exitCode !== null) {
        crash = `anydbd exited during seed ${item}`
        break
      }
      if (daemon) {
        crash = crashIn(readFileSync(LOG_PATH, 'utf8'))
        if (crash) break
      }
      if (out.code !== 0 && /connection|server closed|terminating connection/i.test(out.stderr)) {
        crash = `connection lost during seed ${item}`
        break
      }
    }

    if (daemon) {
      daemon.child.kill()
      await daemon.child.exited
      closeSync(daemon.log_fd)
    }
    if (crash) {
      console.error(`fuzz replay failed: ${crash}`)
      return 1
    }
    console.log(`sqlsmith replay passed: ${seed_li.length} seeds x ${max_queries} statements`)
    return 0
  }

if (import.meta.main) process.exit(await main())
