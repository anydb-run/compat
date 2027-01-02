// Configuration and dual-listener daemon wiring for the Valkey auth/token_revoke E2E suite.

import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  DEFAULT_BIN,
  DEFAULT_DB,
  DEFAULT_HOST,
  DEFAULT_PASSWORD,
  DEFAULT_USER,
  adminPort,
  dsnParse,
  engineMeta,
  freePort,
  resolveDefaultBin
} from '../../lib/daemon.js'

export const DEFAULT_VALKEY_PORT = engineMeta('valkey').port,
  DEFAULT_PG_PORT = engineMeta('pg').port,
  DEFAULT_REFRESH_TIMEOUT_MS = 18_000,
  ENGINE_MASK_VALKEY = 8,
  CAP_MASK_VALKEY_ALL = 7

const OPTION = {
    dsn: { type: 'string' },
    'pg-dsn': { type: 'string' },
    host: { type: 'string' },
    port: { type: 'string' },
    password: { type: 'string' },
    'pg-host': { type: 'string' },
    'pg-port': { type: 'string' },
    'pg-user': { type: 'string' },
    'pg-password': { type: 'string' },
    'pg-db': { type: 'string' },
    config: { type: 'string' },
    bin: { type: 'string' },
    'no-build': { type: 'boolean', default: false },
    'no-start': { type: 'boolean', default: false },
    'refresh-timeout-ms': { type: 'string' },
    json: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false }
  },
  DISABLED_ENGINE_FLAGS = ['--mariadb-enabled', '--oracle-enabled', '--s3-enabled']

const cleanText = (raw) => {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed === '' ? undefined : trimmed
}

const uriHost = (host) => (host.includes(':') && !host.startsWith('[') ? `[${host}]` : host)

// Parses a non-negative integer port string or number.
const portCheck = (label, raw) => {
  const num = Number(raw)
  if (!Number.isInteger(num) || num < 1 || num > 65_535)
    throw new Error(`--${label} must be a TCP port in 1..65535, got ${raw}`)
  return String(num)
}

// Parses a non-negative millisecond timeout (0 skips the live-connection refresh poll).
const nonNegativeMs = (label, raw) => {
  const num = Number(raw)
  if (!Number.isSafeInteger(num) || num < 0)
    throw new Error(`--${label} must be a non-negative integer, got ${raw}`)
  return num
}

// Parses CLI flags without touching the filesystem or network.
export const parse = (arg_li = Bun.argv.slice(2)) =>
  parseArgs({
    args: arg_li,
    options: OPTION,
    strict: true
  }).values

// Resolves Valkey and PostgreSQL endpoints, credentials, and daemon lifecycle intent.
export const configResolve = (opt = {}, env = process.env, freePortFn = freePort) => {
  const valkey_dsn =
      cleanText(opt.dsn) ?? cleanText(env.ANYDB_DSN) ?? cleanText(env.ANYDB_VALKEY_DSN),
    pg_dsn = cleanText(opt['pg-dsn']) ?? cleanText(env.ANYDB_PG_DSN),
    no_start = opt['no-start'] === true,
    external = valkey_dsn !== undefined || pg_dsn !== undefined,
    start = !no_start && !external,
    build = start && opt['no-build'] !== true,
    config = cleanText(opt.config) ?? cleanText(env.ANYDB_CONFIG) ?? cleanText(env.ANYDB_CONF_DIR),
    explicit_bin_dir = cleanText(env.ANYDB_BIN_DIR),
    bin =
      cleanText(opt.bin) ??
      cleanText(env.ANYDBD_BIN) ??
      (explicit_bin_dir !== undefined || !build
        ? resolveDefaultBin('anydbd', existsSync, env, undefined, { fallback: DEFAULT_BIN })
        : DEFAULT_BIN)

  const valkey_default_pw =
      opt.password ??
      cleanText(env.ANYDB_VALKEY_PASSWORD) ??
      cleanText(env.ANYDB_INIT_PASSWORD) ??
      cleanText(env.ANYDB_PASSWORD) ??
      DEFAULT_PASSWORD,
    valkey_parsed = valkey_dsn
      ? dsnParse(
          valkey_dsn,
          { host: DEFAULT_HOST, port: DEFAULT_VALKEY_PORT, password: valkey_default_pw },
          'valkey'
        )
      : null

  const valkey_host = cleanText(opt.host) ?? valkey_parsed?.host ?? DEFAULT_HOST,
    valkey_port = portCheck(
      'port',
      cleanText(opt.port) ??
        valkey_parsed?.port ??
        (start ? freePortFn(valkey_host) : DEFAULT_VALKEY_PORT)
    ),
    valkey_password = opt.password ?? valkey_parsed?.password ?? valkey_default_pw

  const pg_default_pw =
      opt['pg-password'] ??
      cleanText(env.ANYDB_POSTGRESQL_PASSWORD) ??
      cleanText(env.ANYDB_PG_PASSWORD) ??
      cleanText(env.ANYDB_INIT_PASSWORD) ??
      cleanText(env.ANYDB_PASSWORD) ??
      DEFAULT_PASSWORD,
    pg_parsed = pg_dsn
      ? dsnParse(
          pg_dsn,
          {
            host: valkey_host,
            port: DEFAULT_PG_PORT,
            user: DEFAULT_USER,
            password: pg_default_pw,
            database: DEFAULT_DB
          },
          'pg'
        )
      : null

  const pg_host = cleanText(opt['pg-host']) ?? pg_parsed?.host ?? valkey_host
  let pg_port = cleanText(opt['pg-port']) ?? pg_parsed?.port
  if (pg_port === undefined) {
    if (start) {
      let picked = String(freePortFn(pg_host))
      for (
        let attempt = 0;
        attempt < 8 && (picked === valkey_port || Number(picked) === adminPort(valkey_port));
        ++attempt
      )
        picked = String(freePortFn(pg_host))
      pg_port = picked
    } else {
      pg_port = DEFAULT_PG_PORT
    }
  }
  pg_port = portCheck('pg-port', pg_port)

  if (valkey_host === pg_host && valkey_port === pg_port)
    throw new Error(
      `Valkey and PG ports must differ on ${valkey_host} (both resolved to ${valkey_port})`
    )

  const pg_user =
      cleanText(opt['pg-user']) ??
      pg_parsed?.user ??
      cleanText(env.ANYDB_PG_USER) ??
      cleanText(env.ANYDB_INIT_USER) ??
      cleanText(env.ANYDB_USER) ??
      DEFAULT_USER,
    pg_password = opt['pg-password'] ?? pg_parsed?.password ?? pg_default_pw,
    pg_database =
      cleanText(opt['pg-db']) ?? pg_parsed?.database ?? cleanText(env.ANYDB_PG_DB) ?? DEFAULT_DB,
    refresh_timeout_ms =
      opt['refresh-timeout-ms'] !== undefined
        ? nonNegativeMs('refresh-timeout-ms', opt['refresh-timeout-ms'])
        : env.ANYDB_VALKEY_REFRESH_TIMEOUT_MS !== undefined
          ? nonNegativeMs('refresh-timeout-ms', env.ANYDB_VALKEY_REFRESH_TIMEOUT_MS)
          : DEFAULT_REFRESH_TIMEOUT_MS

  return {
    valkey: {
      host: valkey_host,
      port: valkey_port,
      password: valkey_password,
      dsn: valkey_dsn
    },
    pg: {
      host: pg_host,
      port: pg_port,
      user: pg_user,
      password: pg_password,
      database: pg_database,
      dsn: pg_dsn
    },
    start,
    build,
    external,
    config,
    bin,
    refresh_timeout_ms,
    json: opt.json === true
  }
}

// Builds the anydbd CLI argv enabling both PG (for anydb.token_revoke) and Valkey.
export const dualDaemonArgv = (bin, cfg) => {
  const arg_li = [bin.includes('/') ? resolve(bin) : bin]
  arg_li.push(
    '--pg-enabled',
    'true',
    '--pg-plain-listen',
    `${uriHost(cfg.pg.host)}:${cfg.pg.port}`,
    '--valkey-enabled',
    'true',
    '--valkey-plain-listen',
    `${uriHost(cfg.valkey.host)}:${cfg.valkey.port}`,
    '--admin-listen',
    `${uriHost(cfg.valkey.host)}:${adminPort(cfg.valkey.port)}`
  )
  for (const flag of DISABLED_ENGINE_FLAGS) arg_li.push(flag, 'false')
  if (cfg.config !== undefined) arg_li.push('--conf-dir', resolve(cfg.config))
  return arg_li
}

// Quotes a PostgreSQL identifier safely.
export const sqlIdent = (name) => `"${String(name).replaceAll('"', '""')}"`

// Quotes a PostgreSQL single-quoted string literal safely.
export const sqlQuote = (text) => `'${String(text).replaceAll("'", "''")}'`

// Parses the single JSON text cell returned by `SELECT anydb.*::text`.
export const jsonCellParse = (row_li, label) => {
  const raw = row_li?.[0]?.[0]
  if (typeof raw !== 'string' || raw.trim() === '')
    throw new Error(`${label} returned an empty SQL payload`)
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new Error(`${label} returned invalid JSON: ${error.message}`, { cause: error })
  }
}
