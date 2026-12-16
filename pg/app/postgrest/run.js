#!/usr/bin/env -S bun --no-env-file
// Builds and starts anydbd when needed, resolves the official PostgREST
// binary, writes its configuration, then runs the headless suite.
//
// Usage:
//   bun pg/app/postgrest/run.js
//   bun pg/app/postgrest/run.js --postgrest-bin /usr/local/bin/postgrest
//   bun pg/app/postgrest/run.js --no-start --no-build --port 5432
//   POSTGREST_BIN=/opt/postgrest bun pg/app/postgrest/run.js

import write from '@3-/write'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  configResolve as daemonConfigResolve,
  daemonCrashIn,
  daemonEnsure,
  daemonLogOffset,
  daemonLogText,
  daemonSignalBind,
  daemonStop
} from '../../../lib/daemon.js'
import {
  ARCHIVE_NAME,
  ARCHIVE_SHA256,
  ARCHIVE_URL,
  CACHE_BIN,
  CACHE_DIR,
  authenticatorDsn,
  connectionResolve,
  explicitBinResolve,
  parse,
  portResolve,
  postgrestConfigText
} from './config.js'

const DIR = import.meta.dirname

export const sha256Of = async (path) => {
  const bytes = await Bun.file(path).arrayBuffer(),
    hasher = new Bun.CryptoHasher('sha256')
  hasher.update(bytes)
  return hasher.digest('hex')
}

// Verifies the downloaded archive before extracting anything.
const archiveVerify = async (path) => {
  const digest = await sha256Of(path)
  if (digest !== ARCHIVE_SHA256) {
    throw new Error(`postgrest archive checksum mismatch: ${digest}`)
  }
}

// Downloads, verifies and extracts the official static binary once.
const downloadBin = async () => {
  console.log('downloading ' + ARCHIVE_URL)
  const response = await fetch(ARCHIVE_URL)
  if (!response.ok) {
    throw new Error('cannot download ' + ARCHIVE_URL + ': ' + response.status)
  }
  const dir = mkdtempSync(join(tmpdir(), 'postgrest-download-')),
    archive = join(dir, ARCHIVE_NAME),
    extracted = join(dir, 'postgrest')
  try {
    await Bun.write(archive, response)
    await archiveVerify(archive)
    const child = Bun.spawn(['tar', '-xJf', archive, '-C', dir, 'postgrest'], {
      stdout: 'inherit',
      stderr: 'inherit'
    })
    if ((await child.exited) !== 0) {
      throw new Error('cannot extract ' + ARCHIVE_NAME)
    }
    mkdirSync(CACHE_DIR, { recursive: true })
    const staged = CACHE_BIN + '.' + process.pid + '.tmp'
    try {
      renameSync(extracted, staged)
      renameSync(staged, CACHE_BIN)
    } catch (error) {
      rmSync(staged, { force: true })
      throw error
    }
    return CACHE_BIN
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// Cache, then PATH, then the verified download.
export const binResolve = async (explicit) => {
  if (explicit !== undefined) return explicit
  if (existsSync(CACHE_BIN)) return CACHE_BIN
  const found = Bun.which('postgrest')
  if (found) return found
  return downloadBin()
}

const runInherit = async (argv, cwd, env) => {
  const child = Bun.spawn(argv, {
    cwd,
    env: env ?? process.env,
    stdout: 'inherit',
    stderr: 'inherit'
  })
  return child.exited
}

const help = () => {
  console.log(`PostgREST end-to-end suite

Options:
  --dsn <dsn>             external anydbd connection string; skips build and start
  --host <host>           listener host (default: 127.0.0.1)
  --port <port>           PostgreSQL port (default: 5432)
  --db <db>               database name (default: anydb)
  --user <user>           login role (default: anydb)
  --password <pass>       login password (default: secret)
  --bin <path>            anydbd binary (default: anydb/target/debug/anydbd)
  --postgrest-bin <path>  explicit PostgREST binary; never falls back
  --postgrest-port <n>    PostgREST HTTP port (default: an ephemeral port)
  --admin-port <n>        PostgREST admin port (default: an ephemeral port)
  --jwt-secret <secret>   HS256 secret (default: postgrest-e2e-secret)
  --no-fixture            reuse the existing database objects
  --pd-endpoint-li <list>  test PD endpoints (or ANYDB_PD_ENDPOINT_LI)
  --config <path>          anydbd configuration (or ANYDB_CONFIG)
  --no-build              reuse the existing anydbd binary
  --no-start              connect to an already running anydbd
  --help                  show this help

POSTGREST_BIN is the environment fallback of --postgrest-bin.
`)
}

const run = async () => {
  const opt = parse()
  if (opt.help) {
    help()
    return 0
  }
  const explicit = explicitBinResolve(
      opt['postgrest-bin'],
      process.env.POSTGREST_BIN
    ),
    postgrest_bin = await binResolve(explicit),
    cfg = connectionResolve(opt),
    life = daemonConfigResolve(opt),
    [server_port, admin_port] = portResolve(
      opt['postgrest-port'],
      opt['admin-port']
    ),
    config_path = join(
      mkdtempSync(join(tmpdir(), 'postgrest-config-')),
      'postgrest.conf'
    ),
    dsn = authenticatorDsn(cfg.host, cfg.port, cfg.database)
  write(
    config_path,
    postgrestConfigText(
      dsn,
      String(server_port),
      String(admin_port),
      opt['jwt-secret']
    )
  )
  let daemon = null
  const unbind = daemonSignalBind(() => daemon)
  try {
    const started = await daemonEnsure({
      pd_endpoint_li: life.pd_endpoint_li,
      config: life.config,
      host: cfg.host,
      port: cfg.port,
      bin: life.bin,
      build: life.build,
      start: life.start,
      password: cfg.password
    })
    daemon = started.daemon
    const log_offset = daemonLogOffset(started.log_path),
      code = await runInherit(
        [process.execPath, join(DIR, 'suite.js'), '--config', config_path],
        DIR,
        {
          ...process.env,
          POSTGREST_BIN: postgrest_bin,
          POSTGREST_SERVER_PORT: String(server_port),
          POSTGREST_ADMIN_PORT: String(admin_port),
          POSTGREST_JWT_SECRET: opt['jwt-secret'],
          POSTGREST_SKIP_FIXTURE: opt['no-fixture'] ? '1' : '0',
          ANYDB_SQL_URL: cfg.adminUrl
        }
      )
    if (code !== 0 && started.log_path) {
      const text = await daemonLogText(started.log_path, log_offset),
        crash = daemonCrashIn(text)
      if (crash) console.error(`anydbd crash signature: ${crash}`)
    }
    return code
  } catch (error) {
    console.error(error.message)
    return 1
  } finally {
    unbind()
    await daemonStop(daemon)
    rmSync(dirname(config_path), { recursive: true, force: true })
  }
}

const main = async () => {
  try {
    return await run()
  } catch (error) {
    console.error(error.message)
    return 1
  }
}

if (import.meta.main) process.exit(await main())
