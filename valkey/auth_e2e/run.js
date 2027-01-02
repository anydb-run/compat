#!/usr/bin/env -S bun --no-env-file
// Headless E2E runner for Valkey token auth, ACL key prefixing, QUIT, and anydb.token_revoke.
//
// Starts a dual-listener anydbd (PG + Valkey) when local, or connects to
// already running endpoints via `--dsn` + `--pg-dsn` (or `--no-start`).

import { closeSync, openSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ANYDB_DIR,
  DEFAULT_DB,
  DEFAULT_HOST,
  DEFAULT_PASSWORD,
  DEFAULT_USER,
  childStop,
  daemonBuild,
  listening,
  waitReady
} from '../../lib/daemon.js'
import {
  DEFAULT_PG_PORT,
  DEFAULT_REFRESH_TIMEOUT_MS,
  DEFAULT_VALKEY_PORT,
  configResolve,
  dualDaemonArgv,
  parse
} from './config.js'
import { runAuthRevokeSuite } from './suite.js'

const READY_TIMEOUT_MS = 30_000

export const help = () => {
  console.log(`Valkey auth & anydb.token_revoke E2E suite

Options:
  --dsn <dsn>                  external Valkey URI (valkey:// or redis://)
  --pg-dsn <dsn>               external PostgreSQL DSN (postgres:// or keyword DSN)
  --host <host>                Valkey listener host (default: ${DEFAULT_HOST})
  --port <port>                Valkey port (default: ${DEFAULT_VALKEY_PORT} external, ephemeral local)
  --password <password>        Valkey password (default: ${DEFAULT_PASSWORD})
  --pg-host <host>             PostgreSQL host (default: Valkey host)
  --pg-port <port>             PostgreSQL port (default: ${DEFAULT_PG_PORT} external, ephemeral local)
  --pg-user <user>             PostgreSQL user (default: ${DEFAULT_USER})
  --pg-password <password>     PostgreSQL password (default: ${DEFAULT_PASSWORD})
  --pg-db <db>                 PostgreSQL database (default: ${DEFAULT_DB})
  --config <dir>               anydbd directory containing node.nt (or ANYDB_CONFIG)
  --bin <path>                 anydbd binary path
  --no-build                   reuse existing anydbd binary
  --no-start                   connect to already running PG and Valkey listeners
  --refresh-timeout-ms <ms>    live connection revocation poll window (default: ${DEFAULT_REFRESH_TIMEOUT_MS}; 0 skips)
  --json                       emit structured JSON report
  --help                       show this help
`)
}

export const dualDaemonEnv = (cfg, base_env = process.env) => ({
  ...base_env,
  ANYDB_INIT_USER: cfg.pg.user,
  ANYDB_INIT_PASSWORD: cfg.pg.password,
  ANYDB_PASSWORD: cfg.pg.password,
  ANYDB_POSTGRESQL_PASSWORD: cfg.pg.password,
  ANYDB_VALKEY_PASSWORD: cfg.valkey.password
})

const dualDaemonStart = async (cfg) => {
  const vkBusy = await listening(cfg.valkey.host, cfg.valkey.port),
    pgBusy = await listening(cfg.pg.host, cfg.pg.port)
  if (vkBusy || pgBusy)
    throw new Error(
      `endpoint already listening (valkey=${cfg.valkey.host}:${cfg.valkey.port}, pg=${cfg.pg.host}:${cfg.pg.port}); pass --no-start or --dsn/--pg-dsn`
    )
  if (cfg.build) await daemonBuild({ engine: 'valkey' })
  if (cfg.config !== undefined && !statSync(cfg.config, { throwIfNoEntry: false })?.isDirectory())
    throw new Error('--config requires a directory containing node.nt')

  const log_path = join(tmpdir(), `anydbd-valkey-auth-${process.pid}-${cfg.valkey.port}.log`)
  writeFileSync(log_path, '')
  const log_fd = openSync(log_path, 'a'),
    arg_li = dualDaemonArgv(cfg.bin, cfg)
  let child
  try {
    child = Bun.spawn(arg_li, {
      cwd: ANYDB_DIR,
      env: dualDaemonEnv(cfg),
      stdout: log_fd,
      stderr: log_fd
    })
  } catch (error) {
    closeSync(log_fd)
    throw error
  }
  const daemon = { child, log_fd, log_path }
  try {
    const vkReady = await waitReady(
        cfg.valkey.host,
        cfg.valkey.port,
        READY_TIMEOUT_MS,
        child,
        log_path
      ),
      pgReady = await waitReady(cfg.pg.host, cfg.pg.port, READY_TIMEOUT_MS, child, log_path)
    if (!vkReady || !pgReady)
      throw new Error(`anydbd listeners did not become ready; see ${log_path}`)
  } catch (error) {
    await dualDaemonStop(daemon)
    throw error
  }
  return daemon
}

const dualDaemonStop = async (daemon) => {
  if (!daemon) return
  const fd = daemon.log_fd
  daemon.log_fd = undefined
  await childStop(daemon.child)
  if (fd !== undefined) closeSync(fd)
}

const checkPrint = (check_li) => {
  for (const [id, ok, detail] of check_li)
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${detail === '' ? '' : ': ' + detail}`)
}

export const main = async (arg_li = Bun.argv.slice(2), env = process.env) => {
  let argv
  try {
    argv = parse(arg_li)
  } catch (error) {
    console.error(`auth_e2e: ${error.message}`)
    return 1
  }
  if (argv.help) {
    help()
    return 0
  }
  let cfg
  try {
    cfg = configResolve(argv, env)
  } catch (error) {
    console.error(`auth_e2e: ${error.message}`)
    return 1
  }

  let daemon = null,
    failed = false
  const check_li = [],
    cleanup = async () => {
      await dualDaemonStop(daemon)
      daemon = null
    },
    onSigInt = () => {
      void cleanup().finally(() => process.exit(130))
    },
    onSigTerm = () => {
      void cleanup().finally(() => process.exit(143))
    }

  process.once('SIGINT', onSigInt)
  process.once('SIGTERM', onSigTerm)
  try {
    if (cfg.start) {
      daemon = await dualDaemonStart(cfg)
    } else {
      if (!(await listening(cfg.valkey.host, cfg.valkey.port)))
        throw new Error(`no Valkey listener on ${cfg.valkey.host}:${cfg.valkey.port}`)
      if (!(await listening(cfg.pg.host, cfg.pg.port)))
        throw new Error(`no PostgreSQL listener on ${cfg.pg.host}:${cfg.pg.port}`)
    }

    const result_li = await runAuthRevokeSuite({
      pg: cfg.pg,
      valkey: cfg.valkey,
      refreshTimeoutMs: cfg.refresh_timeout_ms
    })
    check_li.push(...result_li)
    failed = check_li.length === 0 || check_li.some(([, ok]) => !ok)
    if (!cfg.json) {
      console.log(`valkey : ${cfg.valkey.host}:${cfg.valkey.port}`)
      console.log(`pg     : ${cfg.pg.host}:${cfg.pg.port}`)
      console.log('\nvalkey auth & token_revoke checks:')
      checkPrint(check_li)
      console.log(`\nresult: ${failed ? 'FAILED' : 'passed'}`)
    }
  } catch (error) {
    if (cfg.json) check_li.push(['runner:error', false, error.message])
    else console.error(`auth_e2e: ${error.message}`)
    failed = true
  } finally {
    process.off('SIGINT', onSigInt)
    process.off('SIGTERM', onSigTerm)
    await cleanup()
  }

  if (cfg.json) console.log(JSON.stringify({ ok: !failed, checks: check_li }))
  return failed ? 1 : 0
}

if (import.meta.main) process.exit(await main())
