#!/usr/bin/env -S bun --no-env-file
// Umami analytics query end-to-end suite.
//
// Builds and starts anydbd when needed, applies the 27 upstream migrations with
// the 07g2a runner, materializes the runtime dependency closure and generated
// Prisma client, then runs every upstream query module imported through the
// tsconfig aliases. Each query asserts its shape and key values; a failure
// prints the query name and SQLSTATE.

import { join } from 'node:path'
import {
  daemonCrashIn,
  daemonEnsure,
  daemonLogOffset,
  daemonLogText,
  daemonSignalBind,
  daemonStop
} from '../../../lib/daemon.js'
import { configResolve, parse, targetUrl } from './config.js'
import { queryPrepare } from './prepare.js'

const DIR = import.meta.dirname

const runInherit = async (argv, cwd, env) => {
    const child = Bun.spawn(argv, {
      cwd,
      env,
      stdout: 'inherit',
      stderr: 'inherit'
    })
    return child.exited
  },
  migrateArgv = (cfg, opt) => {
    const arg_li = [process.execPath, join(DIR, 'migrate.js')]
    if (cfg.external) {
      arg_li.push('--dsn', cfg.dsn)
    } else {
      arg_li.push('--host', cfg.host, '--port', String(cfg.port))
    }
    arg_li.push(
      '--no-start',
      '--no-build',
      '--db',
      cfg.admin_db,
      '--dbname',
      cfg.dbname,
      '--user',
      cfg.user,
      '--password',
      cfg.password
    )
    if (opt['prisma-cli']) arg_li.push('--prisma-cli', opt['prisma-cli'])
    if (opt['no-prepare']) arg_li.push('--no-prepare')
    return arg_li
  },
  help = () => {
    console.log(`Umami analytics query E2E suite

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
    const log_offset = daemonLogOffset(started.log_path)
    const migrate_code = await runInherit(
      migrateArgv(cfg, opt),
      DIR,
      process.env
    )
    if (migrate_code !== 0) return migrate_code
    const target_url = targetUrl(cfg)
    await queryPrepare(target_url, cfg.cli, !cfg.no_prepare)
    console.log('running Umami analytics queries')
    const suite_code = await runInherit(
      [
        process.execPath,
        '--tsconfig-override',
        join(DIR, 'tsconfig.json'),
        join(DIR, 'suite.js')
      ],
      DIR,
      { ...process.env, DATABASE_URL: target_url }
    )
    if (suite_code !== 0 && started.log_path) {
      const text = await daemonLogText(started.log_path, log_offset),
        crash = daemonCrashIn(text)
      if (crash) console.error(`anydbd crash signature: ${crash}`)
    }
    return suite_code
  } catch (error) {
    console.error(error.message)
    return 1
  } finally {
    unbind()
    await daemonStop(daemon)
  }
}

if (import.meta.main) process.exit(await main())
