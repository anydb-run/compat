#!/usr/bin/env -S bun --no-env-file
// Deterministic bounded-seed upstream SQLancer runner against anydbd.
//
// Default mode rebuilds `anydb_srv`, starts `anydbd --mock`, ensures the
// compatibility `test` database, builds/caches the real upstream
// `ref/suite/sqlancer` jar and runs its PostgreSQL `NoREC`, `QUERY_PARTITIONING`
// (`TLP`) and `PQS` oracles. `--dsn`/`ANYDB_DSN` switch to an external endpoint
// and skip every build and local process start.
//
// The runner fails loudly: a non-zero upstream exit, a daemon panic or an
// unreachable endpoint is reported instead of being converted into a skip.

import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

const DIR = import.meta.dirname,
  REPO_ROOT = join(DIR, '..', '..', '..'),
  ANYDB_DIR = join(REPO_ROOT, 'anydb'),
  SQLANCER_SRC = join(REPO_ROOT, 'ref', 'suite', 'sqlancer'),
  SQLANCER_CACHE = join(REPO_ROOT, 'compat', '.cache', 'sqlancer'),
  SQLANCER_JAR_NAME = 'sqlancer-2.0.0.jar',
  DEFAULT_BIN = join(ANYDB_DIR, 'target', 'debug', 'anydbd'),
  DEFAULT_HOST = '127.0.0.1',
  DEFAULT_PORT = '5432',
  DEFAULT_USER = 'anydb',
  DEFAULT_PASSWORD = 'secret',
  DEFAULT_DB = 'anydb',
  DEFAULT_TEST_DB = 'test',
  DEFAULT_SEED = '5',
  DEFAULT_SEED_COUNT = '1',
  DEFAULT_NUM_QUERIES = '200',
  DEFAULT_TIMEOUT_SECONDS = '60',
  READY_TIMEOUT_MS = 30_000,
  READY_STEP_MS = 200,
  PANIC_RE = /\bpanicked at\b|fatal runtime error|stack overflow|SIGSEGV|SIGABRT|core dumped/,
  LOG_PATH = join(tmpdir(), 'anydb-sqlancer-anydbd.log'),
  SQLANCER_LOG_PATH = join(tmpdir(), 'anydb-sqlancer-upstream.log'),
  URI_DSN_RE = /^postgres(ql)?:\/\//i,
  CONNINFO_RE = /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:'((?:[^'\\]|\\.)*)'|(\S+))/g,
  // Upstream PostgreSQL oracle names; `PQS` is paired with each target oracle
  // so SQLancer constrains generated table types to its known set.
  ORACLE_CONFIG_MAP = new Map([
    ['mixed', ['PQS,NOREC', 'PQS,QUERY_PARTITIONING']],
    ['norec', ['PQS,NOREC']],
    ['tlp', ['PQS,QUERY_PARTITIONING']],
    ['pqs', ['PQS']]
  ]),
  // Parses one libpq key-value connection string into a plain object.
  conninfoParse = (dsn) => {
    const kv = {}
    for (const [, key, quoted, bare] of dsn.matchAll(CONNINFO_RE)) {
      kv[key] = quoted === undefined ? bare : quoted.replace(/\\(.)/g, '$1')
    }
    return kv
  },
  // Replaces the database name of a URI or key-value DSN.
  dsnWithDb = (dsn, db) => {
    if (URI_DSN_RE.test(dsn)) {
      const url = new URL(dsn)
      url.pathname = '/' + db
      return url.toString()
    }
    if (/(^|\s)dbname\s*=/.test(dsn)) {
      return dsn.replace(/(^|\s)dbname\s*=\s*(?:'((?:[^'\\]|\\.)*)'|(\S+))/, `$1dbname=${db}`)
    }
    return `${dsn} dbname=${db}`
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
  // Expands the requested oracle name into the upstream configurations to run.
  oracleConfigGen = (oracle) => ORACLE_CONFIG_MAP.get(oracle) ?? null,
  parse = (arg_li = Bun.argv.slice(2)) => {
    const { values: opt } = parseArgs({
      args: arg_li,
      options: {
        seed: { type: 'string', default: DEFAULT_SEED },
        'seed-count': { type: 'string', default: DEFAULT_SEED_COUNT },
        'num-queries': { type: 'string', default: DEFAULT_NUM_QUERIES },
        'timeout-seconds': { type: 'string', default: DEFAULT_TIMEOUT_SECONDS },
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
        'no-sqlancer-build': { type: 'boolean', default: false },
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
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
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
  // Stops one daemon and closes its log descriptor.
  daemonStop = async (daemon) => {
    if (!daemon) return
    daemon.child.kill()
    await daemon.child.exited
    closeSync(daemon.log_fd)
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
  // Creates the compatibility database when the endpoint does not have it.
  testDbEnsure = async (conn, test_conn, test_db) => {
    const probe = await sqlRun(test_conn, 'SELECT 1')
    if (probe.code === 0) return
    if (!/does not exist|InvalidCatalogName|3D000/i.test(probe.stderr)) {
      throw new Error(`cannot connect to database ${test_db}: ${probe.stderr.trim()}`)
    }
    const created = await sqlRun(conn, `CREATE DATABASE ${test_db}`)
    if (created.code !== 0) {
      throw new Error(`cannot create database ${test_db}: ${created.stderr.trim()}`)
    }
  },
  // Builds the upstream SQLancer jar into the untracked compat cache.
  sqlancerJarBuild = async () => {
    if (!existsSync(SQLANCER_SRC)) {
      throw new Error(`upstream SQLancer source is missing at ${SQLANCER_SRC}`)
    }
    const cache_src = join(SQLANCER_CACHE, 'src'),
      jar = join(cache_src, 'target', SQLANCER_JAR_NAME)
    if (existsSync(jar)) return jar
    console.log(`building SQLancer from ${SQLANCER_SRC}`)
    rmSync(cache_src, { recursive: true, force: true })
    mkdirSync(cache_src, { recursive: true })
    cpSync(realpathSync(SQLANCER_SRC), cache_src, {
      recursive: true,
      filter: (src) => !src.includes('/.git') && !src.includes('/target') && !src.includes('/logs')
    })
    // `mise` may expose an unconfigured `mvn` shim, so probe the explicit tool
    // invocation before falling back to a PATH `mvn`.
    const candidates_li = [
      ...(Bun.which('mise') ? [['mise', 'x', 'maven@3.9.16', '--', 'mvn']] : []),
      ...(Bun.which('mvn') ? [['mvn']] : [])
    ]
    let mvn_li = null
    for (const candidate of candidates_li) {
      const probe = Bun.spawn([...candidate, '-v'], { stdout: 'ignore', stderr: 'ignore' })
      if ((await probe.exited) === 0) {
        mvn_li = candidate
        break
      }
    }
    if (!mvn_li) {
      throw new Error('maven is required to build ref/suite/sqlancer; install mvn or mise')
    }
    const child = Bun.spawn([...mvn_li, '-B', '-DskipTests', 'package'], {
      cwd: cache_src,
      stdout: 'inherit',
      stderr: 'inherit'
    })
    if ((await child.exited) !== 0) throw new Error('SQLancer build failed')
    if (!existsSync(jar)) throw new Error(`SQLancer build produced no ${SQLANCER_JAR_NAME}`)
    return jar
  },
  // Runs one upstream SQLancer configuration for one seed.
  upstreamRun = async (jar, cfg, seed, oracle, query_cnt, timeout_seconds, password) => {
    const work_dir = join(SQLANCER_CACHE, 'work')
    mkdirSync(work_dir, { recursive: true })
    const child = Bun.spawn(
        [
          'java',
          '-jar',
          jar,
          '--num-threads',
          '1',
          '--random-seed',
          String(seed),
          '--num-tries',
          '1',
          '--num-queries',
          String(query_cnt),
          '--timeout-seconds',
          String(timeout_seconds),
          '--exit-code-error',
          '1',
          '--print-progress-information',
          'false',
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
          `postgresql://${cfg.host}:${cfg.port}/${DEFAULT_TEST_DB}`
        ],
        { cwd: work_dir, stdout: 'pipe', stderr: 'pipe' }
      ),
      stdout = new Response(child.stdout).text(),
      stderr = new Response(child.stderr).text()
    const code = await child.exited
    return { code, stdout: await stdout, stderr: await stderr }
  },
  // Scans the daemon log for a crash signature.
  crashIn = (text) => PANIC_RE.exec(text)?.[0] ?? '',
  // Expands a base seed into its deterministic list.
  seedListGen = (seed, count) => {
    const seed_li = []
    for (let i = 0; i < count; i += 1) seed_li.push(seed + i)
    return seed_li
  },
  help = () => {
    console.log(`Upstream SQLancer bounded-seed runner

Standalone mock (default): rebuilds anydbd, starts \`anydbd --mock\`, creates
the compatibility \`test\` database, builds/caches the real upstream
\`ref/suite/sqlancer\` jar and runs the PostgreSQL NoREC, TLP and PQS oracles.
External endpoint: pass --dsn (or set ANYDB_DSN) for an already running
server; the runner probes its host and port and skips every local build/start.

Options:
  --seed <n>               base seed (default: ${DEFAULT_SEED})
  --seed-count <n>         deterministic seed count (default: ${DEFAULT_SEED_COUNT})
  --num-queries <n>        upstream queries per seed (default: ${DEFAULT_NUM_QUERIES})
  --timeout-seconds <n>    upstream per-seed timeout (default: ${DEFAULT_TIMEOUT_SECONDS})
  --oracle <name>          mixed, norec, tlp or pqs (default: mixed)
  --dsn <dsn>              libpq connection string (also ANYDB_DSN)
  --host <host>            mock listener host (default: ${DEFAULT_HOST})
  --port <port>            mock listener port (default: ${DEFAULT_PORT})
  --user <user>            login role (default: ${DEFAULT_USER})
  --db <db>                admin database (default: ${DEFAULT_DB})
  --bin <path>             anydbd binary (default: anydb/target/debug/anydbd)
  --sqlancer-jar <path>    use an existing upstream jar (also SQLANCER_JAR)
  --no-build               skip the default \`cargo build -p anydb_srv\`
  --no-start               connect to an already running anydbd
  --no-sqlancer-build      require the cached upstream jar instead of building
  --dry-run                print the upstream commands without connecting
  --verbose                echo upstream output for successful runs
  --help                   show this help
`)
  },
  main = async () => {
    const argv = parse()
    if (argv.help) {
      help()
      return 0
    }
    const oracle_cfg_li = oracleConfigGen(argv.oracle)
    if (oracle_cfg_li === null) {
      console.error(`unknown oracle ${argv.oracle}; expected mixed, norec, tlp or pqs`)
      return 2
    }
    const seed = Number(argv.seed),
      seed_count = Number(argv['seed-count']),
      query_cnt = Number(argv['num-queries']),
      timeout_seconds = Number(argv['timeout-seconds'])
    if (![seed, seed_count, query_cnt, timeout_seconds].every(Number.isInteger)) {
      console.error('seed, seed-count, num-queries and timeout-seconds must be integers')
      return 2
    }
    if (seed_count < 1 || seed_count > 1_000 || query_cnt < 1 || timeout_seconds < 1) {
      console.error('seed-count must be 1..1000; num-queries and timeout-seconds must be positive')
      return 2
    }
    const seed_li = seedListGen(seed, seed_count)
    if (argv['dry-run']) {
      for (const item of seed_li) {
        for (const oracle of oracle_cfg_li) {
          console.log(
            `java -jar <sqlancer> --num-threads 1 --random-seed ${item} ` +
              `--num-queries ${query_cnt} --timeout-seconds ${timeout_seconds} ` +
              `postgres --oracle ${oracle} --connection-url postgresql://<host>:<port>/${DEFAULT_TEST_DB}`
          )
        }
      }
      return 0
    }
    if (!Bun.which('java')) {
      console.error('java is required to run upstream SQLancer')
      return 2
    }
    if (!Bun.which('psql')) {
      console.error('psql is required to probe and prepare the endpoint')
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
      test_conn = dsn
        ? connInfo({
            dsn: dsnWithDb(dsn, DEFAULT_TEST_DB),
            host,
            port,
            user: argv.user,
            password,
            db: DEFAULT_TEST_DB
          })
        : connInfo({
            dsn: undefined,
            host,
            port,
            user: argv.user,
            password,
            db: DEFAULT_TEST_DB
          }),
      running = await listening(host, port)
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
    let jar_path = jar ?? (argv['no-sqlancer-build'] ? null : await sqlancerJarBuild())
    if (jar_path === null) {
      const cached = join(SQLANCER_CACHE, 'src', 'target', SQLANCER_JAR_NAME)
      if (!existsSync(cached)) {
        console.error('no cached SQLancer jar; drop --no-sqlancer-build or pass --sqlancer-jar')
        return 1
      }
      jar_path = cached
    }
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
        await daemonStop(daemon)
        return 1
      }
    }
    try {
      await testDbEnsure(conn, test_conn, DEFAULT_TEST_DB)
    } catch (err) {
      console.error(err.message)
      await daemonStop(daemon)
      return 1
    }
    let failed = ''
    for (const item of seed_li) {
      if (failed) break
      for (const oracle of oracle_cfg_li) {
        if (daemon && daemon.child.exitCode !== null) {
          failed = `anydbd exited during seed ${item}`
          break
        }
        console.log(`upstream seed ${item} oracle ${oracle}`)
        const out = await upstreamRun(
          jar_path,
          { ...argv, host, port },
          item,
          oracle,
          query_cnt,
          timeout_seconds,
          password
        )
        writeFileSync(SQLANCER_LOG_PATH, out.stdout + out.stderr)
        if (out.code !== 0) {
          console.error(out.stderr.trim() || out.stdout.trim())
          failed = `upstream SQLancer failed for seed ${item} oracle ${oracle}`
          break
        }
        if (argv.verbose) console.log(out.stdout.trim())
      }
    }
    if (daemon) {
      failed = failed || crashIn(readFileSync(LOG_PATH, 'utf8'))
      await daemonStop(daemon)
    }
    if (failed) {
      console.error(`sqlancer replay failed: ${failed}; upstream log ${SQLANCER_LOG_PATH}`)
      return 1
    }
    console.log(
      `sqlancer replay passed: ${seed_li.length} seeds x ${oracle_cfg_li.length} oracles ` +
        `(${oracle_cfg_li.join(', ')})`
    )
    return 0
  }

if (import.meta.main) process.exit(await main())
