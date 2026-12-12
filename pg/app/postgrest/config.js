// Pure helpers of the PostgREST end-to-end runner.
//
// The binary resolution contract is strict: an explicit `--postgrest-bin` or
// `POSTGREST_BIN` must name an executable file, otherwise the run fails before
// any fallback. Only an unspecified binary walks the cache, `PATH` and verified
// download chain.

import { createHmac } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_DB,
  DEFAULT_HOST,
  DEFAULT_PASSWORD,
  DEFAULT_PORT,
  DEFAULT_USER,
  dsnParse,
  freePort,
  optParse
} from '../../../lib/daemon.js'

export const VERSION = 'v13.0.8',
  CACHE_DIR = join(
    import.meta.dirname,
    '..',
    '..',
    '..',
    '.cache',
    'postgrest',
    VERSION
  ),
  CACHE_BIN = join(CACHE_DIR, 'postgrest'),
  ARCHIVE_NAME = 'postgrest-v13.0.8-linux-static-x86-64.tar.xz',
  ARCHIVE_URL =
    'https://github.com/PostgREST/postgrest/releases/download/' +
    VERSION +
    '/' +
    ARCHIVE_NAME,
  // SHA-256 of the published linux-static-x86-64 archive.
  ARCHIVE_SHA256 =
    'eb4471a7b8112a54e103539f2348c4d7f1c5b9b390649700ad62836e9211e279',
  // PostgREST rejects HS256 secrets shorter than 32 characters.
  DEFAULT_JWT_SECRET = 'postgrest-e2e-secret-0123456789abcdef',
  AUTHENTICATOR = 'authenticator',
  AUTH_PASSWORD = 'authpass',
  ANON_ROLE = 'web_anon',
  API_ROLE = 'api_user',
  API_SCHEMA = 'public',
  READY_PATH = '/ready',
  READY_TIMEOUT_MS = 30_000,
  READY_STEP_MS = 100,
  DB_CHANNEL = 'pgrst',
  // Ordered CLI options of the runner.
  parse = (arg_li = Bun.argv.slice(2)) =>
    optParse(
      {
        db: { type: 'string', default: DEFAULT_DB },
        user: { type: 'string', default: DEFAULT_USER },
        'postgrest-bin': { type: 'string' },
        'postgrest-port': { type: 'string' },
        'admin-port': { type: 'string' },
        'jwt-secret': { type: 'string', default: DEFAULT_JWT_SECRET },
        'no-fixture': { type: 'boolean', default: false }
      },
      arg_li
    )

// One executable file, or a hard failure naming the rejected path.
export const executableCheck = (path, source) => {
  if (!existsSync(path)) {
    throw new Error(`${source} points to a missing file: ${path}`)
  }
  if (!statSync(path).isFile() || (statSync(path).mode & 0o111) === 0) {
    throw new Error(`${source} must name an executable file: ${path}`)
  }
  return path
}

// Resolves an explicitly configured binary and never falls back.
export const explicitBinResolve = (cli_bin, env_bin) => {
  if (cli_bin !== undefined) return executableCheck(cli_bin, '--postgrest-bin')
  if (env_bin !== undefined && env_bin !== '')
    return executableCheck(env_bin, 'POSTGREST_BIN')
  return undefined
}

// Connection URL of one database on the target endpoint.
export const postgresUrl = (
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  user = DEFAULT_USER,
  password = DEFAULT_PASSWORD,
  dbname = DEFAULT_DB
) => {
  return (
    `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}` +
    `@${host}:${port}/${encodeURIComponent(dbname)}?sslmode=disable`
  )
}

// Bun SQL URL of the database named by a libpq or URI DSN.
export const dsnSqlUrl = (dsn, dbname = DEFAULT_DB) => {
  const field = dsnParse(dsn, {}, 'pg')
  return postgresUrl(
    field.host,
    field.port,
    field.user,
    field.password,
    dbname
  )
}

// Resolves the admin and authenticated connection fields.
export const connectionResolve = (opt, env = process.env) => {
  const dsn = opt.dsn ?? env.ANYDB_DSN,
    field = dsn
      ? dsnParse(dsn, { database: opt.db }, 'pg')
      : {
          host: opt.host ?? DEFAULT_HOST,
          port: opt.port ?? DEFAULT_PORT,
          user: opt.user ?? DEFAULT_USER,
          password: opt.password ?? env.ANYDB_PASSWORD ?? DEFAULT_PASSWORD,
          database: opt.db ?? DEFAULT_DB
        }
  return {
    dsn,
    host: field.host,
    port: field.port,
    user: field.user,
    password: field.password,
    database: field.database,
    adminUrl: postgresUrl(
      field.host,
      field.port,
      field.user,
      field.password,
      field.database
    )
  }
}

// PostgreSQL configuration handed to PostgREST.
export const postgrestConfigText = (
  dsn,
  server_port,
  admin_port,
  jwt_secret
) => {
  return [
    `db-uri = "${dsn}"`,
    `db-schemas = "${API_SCHEMA}"`,
    `db-anon-role = "${ANON_ROLE}"`,
    `jwt-secret = "${jwt_secret}"`,
    `db-extra-search-path = "${API_SCHEMA}"`,
    `db-channel = "${DB_CHANNEL}"`,
    'db-channel-enabled = true',
    'db-prepared-statements = true',
    'db-plan-enabled = true',
    'db-tx-end = "commit-allow-override"',
    'openapi-mode = "follow-privileges"',
    `server-host = "${DEFAULT_HOST}"`,
    `server-port = ${server_port}`,
    `admin-server-port = ${admin_port}`,
    ''
  ].join('\n')
}

// PostgREST DSN for the authenticator role.
export const authenticatorDsn = (host, port, dbname) =>
  `postgresql://${AUTHENTICATOR}:${AUTH_PASSWORD}@${host}:${port}/${dbname}`

// Base64url without padding, as JWT requires.
export const base64UrlEncode = (value) =>
  Buffer.from(value).toString('base64url')

// HS256 token with the PostgREST role claim in `role`.
export const jwtSign = (secret, payload, now_ms = Date.now()) => {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })),
    body = base64UrlEncode(
      JSON.stringify({
        ...payload,
        exp: Math.floor(now_ms / 1000) + 3_600
      })
    ),
    data = header + '.' + body,
    signature = createHmac('sha256', secret)
      .update(data)
      .digest('base64url')
  return data + '.' + signature
}

// Role token used by the RLS phase.
export const roleToken = (secret, role, subject) =>
  jwtSign(secret, subject === undefined ? { role } : { role, sub: subject })

// Picks the PostgREST HTTP and admin ports unless the caller fixed them.
export const portResolve = (server_raw, admin_raw) => {
  const server_port =
      server_raw === undefined ? freePort() : Number(server_raw),
    admin_port =
      admin_raw === undefined ? freePort() : Number(admin_raw)
  if (server_port === admin_port) {
    throw new Error('PostgREST and admin ports must differ')
  }
  return [server_port, admin_port]
}
