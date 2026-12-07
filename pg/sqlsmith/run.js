#!/usr/bin/env -S bun --no-env-file
// Deterministic bounded-seed SQLsmith runner against anydbd.
//
// Two deployment modes:
//
// - Standalone mock (default): `bun pg/sqlsmith/run.js` rebuilds `anydb_srv`
//   and starts `anydbd --mock` on `--host:--port`. The mock backend is
//   deterministic and needs no TiKV cluster.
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
  DEFAULT_PASSWORD,
  DEFAULT_PORT,
  DEFAULT_USER,
  configResolve,
  daemonCrashIn,
  daemonEnsure,
  daemonLogText,
  daemonSignalBind,
  daemonStop,
  optParse
} from '../../lib/daemon.js'
import {
  MAX_DEPTH_DEFAULT,
  MAX_QUERY_DEFAULT,
  SCHEMA_SQL,
  queryGen,
  seedListGen
} from './generator.js'

const LOG_PATH = join(tmpdir(), 'anydb-sqlsmith-anydbd.log')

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

const psqlScript = async (conn, sql) => {
    const child = Bun.spawn(
        ['psql', conn, '-X', '-q', '-v', 'ON_ERROR_STOP=0', '-f', '-'],
        {
          stdin: 'pipe',
          stdout: 'ignore',
          stderr: 'pipe',
          env: {
            ...process.env,
            PGPASSWORD: process.env.ANYDB_PASSWORD ?? DEFAULT_PASSWORD
          }
        }
      ),
      stderr = new Response(child.stderr).text()
    child.stdin.write(sql)
    child.stdin.end()
    const code = await child.exited
    return { code, stderr: await stderr }
  },
  // Connection string accepted by psql and libpq.
  connInfo = (cfg) =>
    cfg.dsn ??
    `host=${cfg.host} port=${cfg.port} user=${cfg.user} password=${cfg.password} dbname=${cfg.db}`,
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
      console.error(
        'seed, seed-count, max-queries and max-depth must be integers'
      )
      return 2
    }
    const seed_li = seedListGen(seed, seed_count),
      query_li = seed_li.flatMap((item) =>
        queryGen(item, max_queries, max_depth)
      )
    if (argv['dry-run']) {
      console.log(query_li.join('\n'))
      return 0
    }
    if (!Bun.which('psql')) {
      console.error('psql is required for the bundled generator backend')
      return 2
    }
    const cfg = configResolve(argv),
      conn = connInfo({
        dsn: cfg.dsn,
        host: cfg.host,
        port: cfg.port,
        user: argv.user,
        password: process.env.ANYDB_PASSWORD ?? DEFAULT_PASSWORD,
        db: argv.db
      }),
      upstream = argv['sqlsmith-bin'] ?? process.env.SQLSMITH_BIN
    let daemon = null
    const unbind = daemonSignalBind(() => daemon)
    try {
      daemon = (
        await daemonEnsure({
          host: cfg.host,
          port: cfg.port,
          bin: cfg.bin,
          build: cfg.build,
          start: cfg.start,
          password: process.env.ANYDB_PASSWORD ?? DEFAULT_PASSWORD,
          log_path: LOG_PATH
        })
      ).daemon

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
        console.log(
          `seed ${item}: ${out.query_cnt} statements, exit ${out.code}`
        )
        if (daemon && daemon.child.exitCode !== null) {
          crash = `anydbd exited during seed ${item}`
          break
        }
        if (daemon) {
          crash = daemonCrashIn(await daemonLogText(LOG_PATH))
          if (crash) break
        }
        if (
          out.code !== 0 &&
          /connection|server closed|terminating connection/i.test(out.stderr)
        ) {
          crash = `connection lost during seed ${item}`
          break
        }
      }

      if (crash) {
        console.error(`fuzz replay failed: ${crash}`)
        return 1
      }
      console.log(
        `sqlsmith replay passed: ${seed_li.length} seeds x ${max_queries} statements`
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
