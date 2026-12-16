#!/usr/bin/env -S bun --no-env-file
// Runs the 27 upstream Umami Prisma migrations one by one, then validates the
// introspected schema.
//
// Every migration owns one transaction with a 30 s statement timeout and a 5 s
// lock timeout. A failure prints the migration directory, the statement digest
// and the SQLSTATE, then exits non-zero; nothing is retried and no migration is
// skipped. After the schema settles, `prisma db pull --print` must return the
// 29 upstream models with matching fields, indexes and enums.

import { SQL } from 'bun'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  daemonCrashIn,
  daemonEnsure,
  daemonLogOffset,
  daemonLogText,
  daemonSignalBind,
  daemonStop
} from '../../../lib/daemon.js'
import {
  CACHE_DIR,
  LOCK_TIMEOUT,
  MIGRATION_BUDGET_MS,
  MIGRATION_CNT,
  MIGRATION_DIR,
  MODEL_CNT,
  REF_PRISMA_DIR,
  STATEMENT_TIMEOUT,
  configResolve,
  parse,
  postgresUrl
} from './config.js'
import { prismaPrepare } from './prepare.js'
import { pulledSchemaExtract, schemaCompare } from './schemaDiff.js'
import { sqlStatementSplit, statementSummary } from './sqlSplit.js'

// Ordered upstream migration directories.
const migrationDirList = (dir) => {
  if (!existsSync(dir)) throw new Error(`migration directory is missing: ${dir}`)
  const dir_li = readdirSync(dir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        existsSync(join(dir, entry.name, 'migration.sql'))
    )
    .map((entry) => entry.name)
    .sort()
  if (dir_li.length !== MIGRATION_CNT) {
    throw new Error(
      `expected ${MIGRATION_CNT} migrations, found ${dir_li.length} in ${dir}`
    )
  }
  return dir_li
}

// Recreates the target database so every run starts from an empty catalog.
const databaseReset = async (admin_url, dbname) => {
  const sql = new SQL({ url: admin_url, max: 1 })
  try {
    await sql.unsafe(`DROP DATABASE IF EXISTS "${dbname}"`)
    await sql.unsafe(`CREATE DATABASE "${dbname}"`)
  } finally {
    await sql.close()
  }
}

// Executes one migration inside one transaction and returns `[status, ms]`.
const migrationRun = async (url, dir_li, budget_ms) => {
  const sql = new SQL({ url, max: 1 }),
    started = performance.now()
  try {
    for (let index = 0; index < dir_li.length; ++index) {
      const name = dir_li[index],
        path = join(MIGRATION_DIR, name, 'migration.sql'),
        stmt_li = sqlStatementSplit(readFileSync(path, 'utf8'))
      if (stmt_li.length === 0) {
        console.error(`migration ${name} contains no executable statement`)
        return [1, 0]
      }
      const begin = performance.now()
      let current = '',
        current_idx = 0
      try {
        await sql.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`)
          await tx.unsafe(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`)
          for (let stmt_idx = 0; stmt_idx < stmt_li.length; ++stmt_idx) {
            current_idx = stmt_idx + 1
            current = stmt_li[stmt_idx]
            await tx.unsafe(current)
          }
        })
      } catch (error) {
        const code = error.errno ?? error.code ?? 'unknown',
          ms = Math.round(performance.now() - begin)
        console.error(
          `\nmigration ${name} failed at statement ` +
            `${current_idx}/${stmt_li.length} after ${ms} ms`
        )
        console.error(`  SQLSTATE ${code}: ${error.message}`)
        console.error(`  statement: ${statementSummary(current)}`)
        return [1, ms]
      }
      const ms = Math.round(performance.now() - begin)
      console.log(`[${index + 1}/${dir_li.length}] ${name} ${ms} ms`)
      if (performance.now() - started > budget_ms) {
        console.error(
          `migration budget exceeded after ${Math.round(
            performance.now() - started
          )} ms`
        )
        return [1, ms]
      }
    }
    return [0, Math.round(performance.now() - started)]
  } finally {
    await sql.close()
  }
}

// Runs `prisma db pull --print` and returns `[status, schema]`.
const prismaPull = async (cli, url) => {
  const runtime = Bun.which('node') ?? process.execPath
  console.log('validating schema with prisma db pull --print')
  const child = Bun.spawn([runtime, cli, 'db', 'pull', '--print'], {
    cwd: CACHE_DIR,
    env: { ...process.env, DATABASE_URL: url },
    stdout: 'pipe',
    stderr: 'pipe'
  })
  const stdout = new Response(child.stdout).text(),
    stderr = new Response(child.stderr).text(),
    code = await child.exited,
    out = await stdout,
    err = await stderr
  if (code !== 0) {
    console.error(`prisma db pull exited with ${code}`)
    if (err.trim()) console.error(err.trim())
    return [code, '']
  }
  const schema = pulledSchemaExtract(out)
  if (!schema) {
    console.error('prisma db pull printed no schema')
    if (err.trim()) console.error(err.trim())
    return [1, '']
  }
  return [0, schema]
}

// Prints one failed migration and the daemon crash signature, when present.
const failureReport = async (log_path, log_offset) => {
  if (!log_path) return
  const text = await daemonLogText(log_path, log_offset),
    crash = daemonCrashIn(text)
  if (crash) console.error(`anydbd crash signature: ${crash}`)
}

const help = () => {
  console.log(`Umami Prisma migration and introspection runner

Options:
  --dsn <dsn>        admin connection string; skips build and start
  --host <host>      listener host (default: 127.0.0.1)
  --port <port>      PostgreSQL port (default: 5432)
  --db <db>          admin database (default: anydb, or postgres with --dsn)
  --dbname <name>    migrated database (default: umami)
  --user <user>      login role (default: anydb)
  --password <pass>  login password (default: secret)
  --bin <path>       anydbd binary (default: anydb/target/debug/anydbd)
  --prisma-cli <p>   existing Prisma CLI entry point
  --no-prepare       reuse compat/.cache/umami without recopying it
  --pd-endpoint-li <list>  test PD endpoints (or ANYDB_PD_ENDPOINT_LI)
  --config <path>          anydbd configuration (or ANYDB_CONFIG)
  --no-build         reuse the existing anydbd binary
  --no-start         connect to an already running anydbd
  --help             show this help
`)
}

const main = async () => {
  const opt = parse()
  if (opt.help) {
    help()
    return 0
  }
  const cfg = configResolve(opt)
  let daemon = null
  const unbind = daemonSignalBind(() => daemon)
  try {
    const started = await daemonEnsure({
      pd_endpoint_li: cfg.pd_endpoint_li,
      config: cfg.config,
      host: cfg.host,
      port: cfg.port,
      bin: cfg.bin,
      build: cfg.build,
      start: cfg.start,
      password: cfg.password
    })
    daemon = started.daemon
    const log_offset = daemonLogOffset(started.log_path),
      admin_url = cfg.external
        ? cfg.admin_dsn
        : postgresUrl(
            cfg.host,
            cfg.port,
            cfg.user,
            cfg.password,
            cfg.admin_db
          ),
      target_url = cfg.external
        ? cfg.target_dsn
        : postgresUrl(
            cfg.host,
            cfg.port,
            cfg.user,
            cfg.password,
            cfg.dbname
          )
    await databaseReset(admin_url, cfg.dbname)
    console.log(`database ${cfg.dbname} recreated from an empty catalog`)
    let cli = cfg.cli
    if (cfg.no_prepare) {
      if (!existsSync(cli)) throw new Error(`Prisma CLI is missing: ${cli}`)
    } else {
      if (!existsSync(cli) && opt['prisma-cli'])
        throw new Error(`Prisma CLI is missing: ${cli}`)
      cli = prismaPrepare(cfg.cli)
    }
    const dir_li = migrationDirList(MIGRATION_DIR),
      [run_code, run_ms] = await migrationRun(
        target_url,
        dir_li,
        MIGRATION_BUDGET_MS
      )
    if (run_code !== 0) {
      await failureReport(started.log_path, log_offset)
      return run_code
    }
    console.log(`${dir_li.length} migrations applied in ${run_ms} ms`)
    const [pull_code, pulled] = await prismaPull(cli, target_url)
    if (pull_code !== 0) {
      await failureReport(started.log_path, log_offset)
      return pull_code
    }
    const upstream = readFileSync(
        join(REF_PRISMA_DIR, 'schema.prisma'),
        'utf8'
      ),
      [model_cnt, enum_cnt, diff_li] = schemaCompare(upstream, pulled)
    if (model_cnt !== MODEL_CNT) {
      console.error(
        `db pull returned ${model_cnt} models, expected ${MODEL_CNT}`
      )
      return 1
    }
    if (diff_li.length !== 0) {
      console.error(`db pull differs from the upstream schema:`)
      for (const line of diff_li) console.error(`  ${line}`)
      return 1
    }
    console.log(
      `schema ok: ${model_cnt} models, ${enum_cnt} enums match upstream`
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
