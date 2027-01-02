#!/usr/bin/env -S bun --no-env-file
// Deterministic bounded-seed SQLsmith runner against anydbd.
//
// Two deployment modes:
//
// - Local node: `bun pg/sqlsmith/run.js` rebuilds `anydb_srv` and starts
//   `anydbd` on `--host:--port`.
// - External endpoint: pass `--dsn` (or set `ANYDB_DSN`). The runner probes
//   the host and port from the DSN and never builds or starts a local daemon.
//
// The upstream SQLsmith binary is used when it is supplied with
// `--sqlsmith-bin`; otherwise the bundled generator replays the same seed
// range through `psql`, which speaks the PostgreSQL v3 wire protocol. A replay
// fails only when the server crashes or the connection breaks: ordinary SQL
// errors are the expected fuzzing output.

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
import {
  MAX_DEPTH_DEFAULT,
  MAX_QUERY_DEFAULT,
  SCHEMA_SQL,
  queryGen,
  seedListGen
} from './generator.js'

// A per-process, per-port log path keeps concurrent replays from truncating
// each other's daemon output.
export const logPathOf = (port) =>
  join(tmpdir(), `anydb-sqlsmith-anydbd-${process.pid}-${port}.log`)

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
    user: parsed?.user ?? opt.user ?? DEFAULT_USER,
    password: parsed?.password ?? cfg.password,
    db: parsed?.database ?? opt.db ?? DEFAULT_DB
  }
}

export const parse = (arg_li = Bun.argv.slice(2)) =>
  optParse(
    {
      seed: { type: 'string', default: '1' },
      'seed-count': { type: 'string', default: '4' },
      'max-queries': { type: 'string', default: String(MAX_QUERY_DEFAULT) },
      'max-depth': { type: 'string', default: String(MAX_DEPTH_DEFAULT) },
      user: { type: 'string', default: DEFAULT_USER },
      db: { type: 'string', default: DEFAULT_DB },
      'sqlsmith-bin': { type: 'string' },
      'dry-run': { type: 'boolean', default: false }
    },
    arg_li
  )

// Argument vector for one psql replay. Schema setup stops on the first error;
// the fuzz replay keeps going because SQL errors are the expected output.
export const psqlArgv = (conn, on_error_stop) => [
  'psql',
  conn,
  '-X',
  '-q',
  '-v',
  `ON_ERROR_STOP=${on_error_stop ? 1 : 0}`,
  '-f',
  '-'
]

const dsnValueQuote = (value) => {
  const text = String(value)
  if (text !== '' && !/[\s'\\]/.test(text)) return text
  return `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`
}

// Connection string accepted by psql and libpq without any embedded password;
// credentials are passed strictly via PGPASSWORD in the child environment.
export const connInfo = (cfg) =>
  [
    ['host', cfg.host],
    ['port', cfg.port],
    ['user', cfg.user],
    ['dbname', cfg.db ?? cfg.database]
  ]
    .map(([key, value]) => `${key}=${dsnValueQuote(value)}`)
    .join(' ')

export const psqlSpawnSpec = (conn, on_error_stop, password, env = process.env) => ({
  argv: psqlArgv(conn, on_error_stop),
  env: { ...env, PGPASSWORD: password }
})

export const upstreamArgv = (bin, conn, seed, count) => [
  bin,
  `--seed=${seed}`,
  `--max-queries=${count}`,
  `--target=${conn}`
]

export const upstreamSpawnSpec = (bin, conn, seed, count, password, env = process.env) => ({
  argv: upstreamArgv(bin, conn, seed, count),
  env: {
    ...env,
    PGPASSWORD: password,
    PGOPTIONS: '-c search_path=sqlsmith'
  }
})

// Redacts URI or keyword/value passwords before any error text is logged.
export const secretRedact = (text) =>
  String(text)
    .replaceAll(/([A-Za-z][A-Za-z0-9+.-]*:\/\/[^:/@\s]+):[^@/\s]+@/g, '$1:***@')
    .replaceAll(/\bpassword\s*=\s*(?:'(?:\\.|[^'])*'|\S+)/gi, 'password=***')
    .replaceAll(/\bPGPASSWORD\s*=\s*\S+/g, 'PGPASSWORD=***')

// Detects a replay that failed outside the ordinary SQL-error path. A broken
// connection and any other non-zero exit both abort the run.
export const seedFailureDetect = (out, seed) =>
  out.code === 0
    ? ''
    : /connection|server closed|terminating connection/i.test(out.stderr)
      ? `connection lost during seed ${seed}`
      : `seed ${seed} exited with code ${out.code}: ${secretRedact(out.stderr.trim())}`

const psqlScript = async (conn, sql, on_error_stop, password) => {
    const spec = psqlSpawnSpec(conn, on_error_stop, password),
      child = Bun.spawn(spec.argv, {
        stdin: 'pipe',
        stdout: 'ignore',
        stderr: 'pipe',
        env: spec.env
      }),
      stderr = new Response(child.stderr).text()
    child.stdin.write(sql)
    child.stdin.end()
    const code = await child.exited
    return { code, stderr: await stderr }
  },
  // Replays one seed with the bundled deterministic generator.
  runBuiltin = async (conn, seed, count, depth, password) => {
    const query_li = queryGen(seed, count, depth),
      script = `SET statement_timeout = '1s';\nSET search_path = sqlsmith;\n${query_li.join('\n')}\n`,
      out = await psqlScript(conn, script, false, password)
    return { query_cnt: query_li.length, code: out.code, stderr: out.stderr }
  },
  // Replays one seed with the upstream SQLsmith binary when it is available.
  runUpstream = async (bin, conn, seed, count, password) => {
    const spec = upstreamSpawnSpec(bin, conn, seed, count, password),
      child = Bun.spawn(spec.argv, {
        stdout: 'ignore',
        stderr: 'pipe',
        env: spec.env
      }),
      stderr = await new Response(child.stderr).text()
    return { query_cnt: count, code: await child.exited, stderr }
  },
  help = () => {
    console.log(`SQLsmith bounded-seed replay

Local node: rebuilds anydbd and starts \`anydbd\`.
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
  --host <host>         local listener host (default: ${DEFAULT_HOST})
  --port <port>         local listener port (default: ${DEFAULT_PORT})
  --user <user>         login role (default: ${DEFAULT_USER})
  --password <pass>     login password (also ANYDB_PASSWORD)
  --db <db>             database (default: ${DEFAULT_DB})
  --bin <path>          anydbd binary (default: anydb/target/debug/anydbd)
  --sqlsmith-bin <path> upstream SQLsmith binary; omit to use the bundled generator
  --config <dir>           anydbd directory containing node.nt (or ANYDB_CONFIG)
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
    const cfg = configResolve(argv),
      password = cfg.password,
      conn = connInfo(cfg),
      upstream = argv['sqlsmith-bin'] ?? process.env.SQLSMITH_BIN,
      log_path = logPathOf(cfg.port)
    let daemon = null
    const unbind = daemonSignalBind(() => daemon)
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
          password,
          log_path
        })
      ).daemon

      const setup = await psqlScript(conn, `${SCHEMA_SQL}\n`, true, password)
      if (setup.code !== 0) {
        console.error(`schema setup failed:\n${secretRedact(setup.stderr)}`)
        return 1
      }

      let crash = ''
      for (const item of seed_li) {
        const out = upstream
          ? await runUpstream(upstream, conn, item, max_queries, password)
          : await runBuiltin(conn, item, max_queries, max_depth, password)
        console.log(`seed ${item}: ${out.query_cnt} statements, exit ${out.code}`)
        if (daemon && daemon.child.exitCode !== null) {
          crash = `anydbd exited during seed ${item}`
          break
        }
        if (daemon) {
          crash = daemonCrashIn(await daemonLogText(log_path))
          if (crash) break
        }
        crash = seedFailureDetect(out, item)
        if (crash) break
      }

      if (crash) {
        console.error(`fuzz replay failed: ${crash}`)
        return 1
      }
      console.log(`sqlsmith replay passed: ${seed_li.length} seeds x ${max_queries} statements`)
      return 0
    } catch (error) {
      console.error(secretRedact(error.message))
      return 1
    } finally {
      unbind()
      await daemonStop(daemon)
    }
  }

if (import.meta.main) process.exit(await main())
