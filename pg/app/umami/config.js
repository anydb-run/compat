// Pure configuration helpers for the Umami migration and introspection runner.
//
// The upstream Prisma project stays read-only: every run copies `schema.prisma`
// and `migrations` into `compat/.cache/umami/prisma` and rewrites only the
// generator output path there. The migration executor and the schema validator
// share these constants so no path or timeout is duplicated.

import { join } from 'node:path'
import {
  DEFAULT_DB,
  DEFAULT_HOST,
  DEFAULT_PASSWORD,
  DEFAULT_PORT,
  DEFAULT_USER,
  configResolve as daemonConfigResolve,
  dsnParse,
  dsnUriCheck,
  optParse
} from '../../../lib/daemon.js'

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..')
export const REF_PRISMA_DIR = join(REPO_ROOT, 'ref', 'eco', 'app', 'umami', 'prisma'),
  CACHE_DIR = join(REPO_ROOT, 'compat', '.cache', 'umami'),
  PRISMA_DIR = join(CACHE_DIR, 'prisma'),
  SCHEMA_PATH = join(PRISMA_DIR, 'schema.prisma'),
  MIGRATION_DIR = join(PRISMA_DIR, 'migrations'),
  CONFIG_WRITE_PATH = join(CACHE_DIR, 'prisma.config.ts'),
  NODE_MODULES_DIR = join(CACHE_DIR, 'node_modules'),
  PRISMA_CLI_PATH = join(NODE_MODULES_DIR, 'prisma', 'build', 'index.js'),
  GENERATOR_OUTPUT = '../generated/prisma',
  DEFAULT_DB_NAME = 'umami',
  MIGRATION_CNT = 27,
  MODEL_CNT = 29,
  STATEMENT_TIMEOUT = '30s',
  LOCK_TIMEOUT = '5s',
  MIGRATION_BUDGET_MS = 30 * 60 * 1000
const DB_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
export const PRISMA_VERSION = '7.10.1',
  GENERATED_DIR = join(CACHE_DIR, 'generated', 'prisma'),
  GENERATED_CLIENT_PATH = join(GENERATED_DIR, 'client.ts'),
  QUERY_STAMP_PATH = join(CACHE_DIR, 'query.stamp'),
  // Runtime closure the upstream query and Prisma modules need. The migration
  // runner materializes only the Prisma CLI; the query suite adds these.
  QUERY_DEPENDENCY_LI = [
    ['prisma', PRISMA_VERSION],
    ['@prisma/client', PRISMA_VERSION],
    ['@prisma/adapter-pg', PRISMA_VERSION],
    ['@prisma/extension-read-replicas', '0.5.0'],
    ['date-fns', '4.1.0'],
    ['date-fns-tz', '3.2.0'],
    ['debug', '4.4.3'],
    ['punycode', '2.3.1'],
    ['uuid', '14.0.3'],
    ['zod', '4.6.6']
  ],
  PRISMA_CONFIG_TEXT = [
    "import { defineConfig, env } from 'prisma/config'",
    '',
    'export default defineConfig({',
    "  datasource: { url: env('DATABASE_URL') }",
    '})',
    ''
  ].join('\n')

// Rejects a database name that would need quoting or could escape a statement.
export const dbNameCheck = (name) => {
  if (!DB_NAME_RE.test(name)) {
    throw new Error(`invalid database name "${name}"`)
  }
  return name
}

// Rewrites only the generator output path of a copied schema.
export const generatorOutputRewrite = (text) => {
  const re = /(generator\s+client\s*\{[^}]*?output\s*=\s*)"[^"]*"/
  if (!re.test(text)) {
    throw new Error('schema.prisma has no generator client output line')
  }
  return text.replace(re, `$1"${GENERATOR_OUTPUT}"`)
}

// libpq/pg connection string of one database on the target endpoint.
export const postgresUrl = (
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  user = DEFAULT_USER,
  password = DEFAULT_PASSWORD,
  dbname = DEFAULT_DB_NAME
) =>
  `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}` +
  `@${host}:${port}/${encodeURIComponent(dbname)}?sslmode=disable`

// Connection URL of the migrated database for the local or external mode.
export const targetUrl = (cfg) =>
  cfg.external
    ? cfg.target_dsn
    : postgresUrl(cfg.host, cfg.port, cfg.user, cfg.password, cfg.dbname)

// Stamp that records which dependency closure the query cache holds.
export const dependencyStamp = (cache_dir = '') =>
  QUERY_DEPENDENCY_LI.map(([name, version]) => `${name}@${version}`).join('\n') +
  '\n' +
  cache_dir +
  '\n'

// Rewrites one connection string to a URI naming `dbname`.
//
// Prisma only accepts a URI in `DATABASE_URL` and Bun's SQL client needs one
// as well, so a libpq keyword/value DSN is converted with the same fields.
export const dsnUriBuild = (dsn, dbname, fallback = {}) => {
  if (dsnUriCheck(dsn)) {
    const url = new URL(dsn)
    url.pathname = '/' + encodeURIComponent(dbname)
    if (fallback.override_password !== undefined) {
      url.password = fallback.override_password
    } else if (!url.password && fallback.password !== undefined) {
      url.password = fallback.password
    }
    return url.toString()
  }
  const field = dsnParse(dsn, {
      host: fallback.host ?? DEFAULT_HOST,
      port: fallback.port ?? DEFAULT_PORT,
      user: fallback.user ?? DEFAULT_USER,
      password: fallback.password ?? DEFAULT_PASSWORD
    }),
    password = fallback.override_password ?? field.password,
    sslmode = /(^|\s)sslmode\s*=\s*'?([A-Za-z0-9_-]+)'?/.exec(dsn)?.[2]
  return (
    `postgres://${encodeURIComponent(field.user)}:` +
    `${encodeURIComponent(password)}@${field.host}:${field.port}/` +
    `${encodeURIComponent(dbname)}?sslmode=${sslmode ?? 'prefer'}`
  )
}

// Resolves the daemon lifecycle plus the migration database and Prisma CLI.
export const configResolve = (opt, env = process.env) => {
  const cfg = daemonConfigResolve(opt, env),
    dbname = dbNameCheck(opt.dbname ?? DEFAULT_DB_NAME),
    admin_db = opt.db ?? DEFAULT_DB,
    default_user = opt.user ?? (env.ANYDB_INIT_USER?.trim() || undefined) ?? DEFAULT_USER,
    fallback_password =
      opt.password ??
      env.ANYDB_PG_PASSWORD ??
      env.ANYDB_POSTGRESQL_PASSWORD ??
      env.ANYDB_INIT_PASSWORD ??
      env.ANYDB_PASSWORD ??
      cfg.password,
    parsed = cfg.external
      ? dsnParse(cfg.dsn, {
          host: cfg.host,
          port: cfg.port,
          user: default_user,
          password: fallback_password
        })
      : null,
    user = parsed?.user ?? default_user,
    password = opt.password ?? parsed?.password ?? fallback_password,
    fallback = {
      host: cfg.host,
      port: cfg.port,
      user,
      password: fallback_password,
      ...(opt.password !== undefined ? { override_password: opt.password } : {})
    },
    admin_dsn = cfg.external ? dsnUriBuild(cfg.dsn, admin_db, fallback) : undefined,
    cli = opt['prisma-cli'] ?? env.UMAMI_PRISMA_CLI ?? PRISMA_CLI_PATH
  return {
    ...cfg,
    password,
    dbname,
    admin_db,
    user,
    admin_dsn,
    target_dsn: cfg.external ? dsnUriBuild(cfg.dsn, dbname, fallback) : undefined,
    cli,
    no_prepare: opt['no-prepare'] === true
  }
}

export const parse = (arg_li = Bun.argv.slice(2)) =>
  optParse(
    {
      db: { type: 'string' },
      dbname: { type: 'string', default: DEFAULT_DB_NAME },
      user: { type: 'string' },
      'prisma-cli': { type: 'string' },
      'no-prepare': { type: 'boolean', default: false }
    },
    arg_li
  )
