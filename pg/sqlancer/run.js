#!/usr/bin/env -S bun --no-env-file
// Deterministic bounded-seed upstream SQLancer runner against anydbd.
//
// Default mode rebuilds `anydb_srv`, starts `anydbd`, ensures the
// compatibility `test` database, builds/caches the real upstream
// `ref/suite/sqlancer` jar and runs its PostgreSQL `NoREC`, `QUERY_PARTITIONING`
// (`TLP`) and `PQS` oracles. `--dsn`/`ANYDB_DSN` switch to an external endpoint
// and skip every build and local process start.
//
// The runner fails loudly: a non-zero upstream exit, a daemon panic or an
// unreachable endpoint is reported instead of being converted into a skip.

import {
  cpSync,
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_DB,
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_USER,
  REPO_ROOT,
  configResolve as daemonConfigResolve,
  daemonCrashIn,
  daemonEnsure,
  daemonLogText,
  daemonSignalBind,
  daemonStop,
  dsnBuild,
  dsnParse,
  dsnUriCheck,
  optParse
} from '../../lib/daemon.js'

const SQLANCER_SRC = join(REPO_ROOT, 'ref', 'suite', 'sqlancer'),
  SQLANCER_CACHE = join(REPO_ROOT, 'compat', '.cache', 'sqlancer'),
  SQLANCER_JAR_NAME = 'sqlancer-2.0.0.jar',
  DEFAULT_TEST_DB = 'test',
  DEFAULT_SEED = '5',
  DEFAULT_SEED_COUNT = '1',
  DEFAULT_NUM_QUERIES = '200',
  DEFAULT_TIMEOUT_SECONDS = '60',
  // Per-process, per-port daemon log path.
  logPathOf = (port) =>
    join(tmpdir(), `anydb-sqlancer-anydbd-${process.pid}-${port}.log`),
  // One upstream log per round so a later oracle never overwrites it.
  sqlancerLogPathOf = (seed, oracle) =>
    join(
      tmpdir(),
      `anydb-sqlancer-upstream-${process.pid}-${seed}-` +
        `${oracle.replaceAll(/[^a-z0-9]+/gi, '_')}.log`
    ),
  // Upstream PostgreSQL oracle names; `PQS` is paired with each target oracle
  // so SQLancer constrains generated table types to its known set.
  ORACLE_CONFIG_MAP = new Map([
    ['mixed', ['PQS,NOREC', 'PQS,QUERY_PARTITIONING']],
    ['norec', ['PQS,NOREC']],
    ['tlp', ['PQS,QUERY_PARTITIONING']],
    ['pqs', ['PQS']]
  ])

export { logPathOf, sqlancerLogPathOf }

// Replaces the database name of a URI or key-value DSN.
const dsnWithDb = (dsn, db) => {
  if (dsnUriCheck(dsn)) {
    const url = new URL(dsn)
    url.pathname = '/' + db
    return url.toString()
  }
  if (/(^|\s)dbname\s*=/.test(dsn)) {
    return dsn.replace(
      /(^|\s)dbname\s*=\s*(?:'((?:[^'\\]|\\.)*)'|(\S+))/,
      `$1dbname=${db}`
    )
  }
  return `${dsn} dbname=${db}`
}

// Resolves the upstream jar and the connection fields on top of the shared
// lifecycle configuration. An external DSN carries its own credentials.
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
    db: parsed?.database ?? opt.db,
    jar: opt['sqlancer-jar'] ?? env.SQLANCER_JAR
  }
}

export const parse = (arg_li = Bun.argv.slice(2)) =>
  optParse(
    {
      seed: { type: 'string', default: DEFAULT_SEED },
      'seed-count': { type: 'string', default: DEFAULT_SEED_COUNT },
      'num-queries': { type: 'string', default: DEFAULT_NUM_QUERIES },
      'timeout-seconds': { type: 'string', default: DEFAULT_TIMEOUT_SECONDS },
      oracle: { type: 'string', default: 'mixed' },
      user: { type: 'string', default: DEFAULT_USER },
      db: { type: 'string', default: DEFAULT_DB },
      'sqlancer-jar': { type: 'string' },
      'no-sqlancer-build': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      verbose: { type: 'boolean', default: false }
    },
    arg_li
  )

// Expands the requested oracle name into the upstream configurations to run.
export const oracleConfigGen = (oracle) => ORACLE_CONFIG_MAP.get(oracle) ?? null

// Connection string accepted by psql and libpq.
const connInfo = (cfg) =>
    cfg.dsn ?? dsnBuild(cfg.host, cfg.port, cfg.user, cfg.password, cfg.db),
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
  sqlRun = async (conn, sql, password) => {
    const child = Bun.spawn(psqlArg(conn, sql), {
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, PGPASSWORD: password }
      }),
      stdout = new Response(child.stdout).text(),
      stderr = new Response(child.stderr).text()
    const code = await child.exited
    return { code, stdout: await stdout, stderr: await stderr }
  },
  // Creates the compatibility database when the endpoint does not have it.
  testDbEnsure = async (conn, test_conn, test_db, password) => {
    const probe = await sqlRun(test_conn, 'SELECT 1', password)
    if (probe.code === 0) return
    if (!/does not exist|InvalidCatalogName|3D000/i.test(probe.stderr)) {
      throw new Error(
        `cannot connect to database ${test_db}: ${probe.stderr.trim()}`
      )
    }
    const created = await sqlRun(conn, `CREATE DATABASE ${test_db}`, password)
    if (created.code !== 0) {
      throw new Error(
        `cannot create database ${test_db}: ${created.stderr.trim()}`
      )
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
      filter: (src) =>
        !src.includes('/.git') &&
        !src.includes('/target') &&
        !src.includes('/logs')
    })
    // `mise` may expose an unconfigured `mvn` shim, so probe the explicit tool
    // invocation before falling back to a PATH `mvn`.
    const candidates_li = [
      ...(Bun.which('mise')
        ? [['mise', 'x', 'maven@3.9.16', '--', 'mvn']]
        : []),
      ...(Bun.which('mvn') ? [['mvn']] : [])
    ]
    let mvn_li = null
    for (const candidate of candidates_li) {
      const probe = Bun.spawn([...candidate, '-v'], {
        stdout: 'ignore',
        stderr: 'ignore'
      })
      if ((await probe.exited) === 0) {
        mvn_li = candidate
        break
      }
    }
    if (!mvn_li) {
      throw new Error(
        'maven is required to build ref/suite/sqlancer; install mvn or mise'
      )
    }
    const child = Bun.spawn([...mvn_li, '-B', '-DskipTests', 'package'], {
      cwd: cache_src,
      stdout: 'inherit',
      stderr: 'inherit'
    })
    if ((await child.exited) !== 0) throw new Error('SQLancer build failed')
    if (!existsSync(jar))
      throw new Error(`SQLancer build produced no ${SQLANCER_JAR_NAME}`)
    return jar
  },
  // Runs one upstream SQLancer configuration for one seed.
  upstreamRun = async (jar, cfg, seed, oracle, query_cnt, timeout_seconds) => {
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
          cfg.password,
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
  // Expands a base seed into its deterministic list.
  seedListGen = (seed, count) => {
    const seed_li = []
    for (let index = 0; index < count; ++index) seed_li.push(seed + index)
    return seed_li
  },
  help = () => {
    console.log(`Upstream SQLancer bounded-seed runner

Local TiKV (set ANYDB_PD_ENDPOINT_LI): rebuilds anydbd, starts \`anydbd\`, creates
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
  --host <host>            local listener host (default: ${DEFAULT_HOST})
  --port <port>            local listener port (default: ${DEFAULT_PORT})
  --user <user>            login role (default: ${DEFAULT_USER})
  --password <pass>        login password (also ANYDB_PASSWORD)
  --db <db>                admin database (default: ${DEFAULT_DB})
  --bin <path>             anydbd binary (default: anydb/target/debug/anydbd)
  --sqlancer-jar <path>    use an existing upstream jar (also SQLANCER_JAR)
  --pd-endpoint-li <list>  test PD endpoints (or ANYDB_PD_ENDPOINT_LI)
  --config <path>          anydbd configuration (or ANYDB_CONFIG)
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
      console.error(
        `unknown oracle ${argv.oracle}; expected mixed, norec, tlp or pqs`
      )
      return 2
    }
    const seed = Number(argv.seed),
      seed_count = Number(argv['seed-count']),
      query_cnt = Number(argv['num-queries']),
      timeout_seconds = Number(argv['timeout-seconds'])
    if (
      ![seed, seed_count, query_cnt, timeout_seconds].every(Number.isInteger)
    ) {
      console.error(
        'seed, seed-count, num-queries and timeout-seconds must be integers'
      )
      return 2
    }
    if (
      seed_count < 1 ||
      seed_count > 1_000 ||
      query_cnt < 1 ||
      timeout_seconds < 1
    ) {
      console.error(
        'seed-count must be 1..1000; num-queries and timeout-seconds must be positive'
      )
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
    const cfg = configResolve(argv),
      password = cfg.password,
      log_path = logPathOf(cfg.port),
      conn = connInfo({
        dsn: cfg.dsn,
        host: cfg.host,
        port: cfg.port,
        user: cfg.user,
        password,
        db: cfg.db
      }),
      test_conn = connInfo({
        dsn: cfg.dsn ? dsnWithDb(cfg.dsn, DEFAULT_TEST_DB) : undefined,
        host: cfg.host,
        port: cfg.port,
        user: cfg.user,
        password,
        db: DEFAULT_TEST_DB
      })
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
          password,
          log_path
        })
      ).daemon

      let jar_path =
        cfg.jar ?? (argv['no-sqlancer-build'] ? null : await sqlancerJarBuild())
      if (jar_path === null) {
        const cached = join(SQLANCER_CACHE, 'src', 'target', SQLANCER_JAR_NAME)
        if (!existsSync(cached)) {
          console.error(
            'no cached SQLancer jar; drop --no-sqlancer-build or pass --sqlancer-jar'
          )
          return 1
        }
        jar_path = cached
      }

      await testDbEnsure(conn, test_conn, DEFAULT_TEST_DB, password)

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
              cfg,
              item,
              oracle,
              query_cnt,
              timeout_seconds
            ),
            upstream_log = sqlancerLogPathOf(item, oracle)
          writeFileSync(upstream_log, out.stdout + out.stderr)
          if (out.code !== 0) {
            console.error(out.stderr.trim() || out.stdout.trim())
            failed =
              `upstream SQLancer failed for seed ${item} oracle ${oracle}; ` +
              `upstream log ${upstream_log}`
            break
          }
          if (argv.verbose) console.log(out.stdout.trim())
        }
      }
      if (daemon)
        failed = failed || daemonCrashIn(await daemonLogText(log_path))
      if (failed) {
        console.error(`sqlancer replay failed: ${failed}`)
        return 1
      }
      console.log(
        `sqlancer replay passed: ${seed_li.length} seeds x ${oracle_cfg_li.length} oracles ` +
          `(${oracle_cfg_li.join(', ')})`
      )
      return 0
    } catch (error) {
      console.error(error.message)
      return 1
    } finally {
      unbind()
      await daemonStop(daemon)
    }
  }

if (import.meta.main) process.exit(await main())
