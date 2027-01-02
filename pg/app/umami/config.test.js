import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_DB_NAME,
  GENERATOR_OUTPUT,
  QUERY_DEPENDENCY_LI,
  configResolve,
  dbNameCheck,
  dependencyStamp,
  dsnUriBuild,
  generatorOutputRewrite,
  parse,
  postgresUrl,
  targetUrl
} from './config.js'
import { help as migrateHelp, main as migrateMain } from './migrate.js'

const SCHEMA = `generator client {
  provider = "prisma-client"
  output   = "../src/generated/prisma"
}

model User {
  id String @id
}
`

describe('umami migration configuration', () => {
  test('the copied schema only changes the generator output', () => {
    const rewritten = generatorOutputRewrite(SCHEMA)
    expect(rewritten).toContain(`output   = "${GENERATOR_OUTPUT}"`)
    expect(rewritten.replace(GENERATOR_OUTPUT, '../src/generated/prisma')).toBe(SCHEMA)
    expect(() => generatorOutputRewrite('model User {}')).toThrow('generator client output')
  })

  test('database names are restricted to plain identifiers', () => {
    expect(dbNameCheck('umami_e2e')).toBe('umami_e2e')
    expect(() => dbNameCheck('umami;drop')).toThrow('invalid database name')
    expect(() => dbNameCheck('1umami')).toThrow('invalid database name')
  })

  test('the local URL disables TLS and encodes every field', () => {
    expect(postgresUrl('127.0.0.1', '5432', 'any', 'p@ss', 'umami')).toBe(
      'postgres://any:p%40ss@127.0.0.1:5432/umami?sslmode=disable'
    )
  })

  test('a DSN database is replaced and keyword form becomes a URI', () => {
    expect(dsnUriBuild('postgres://anydb:secret@host:5432/anydb', 'umami')).toBe(
      'postgres://anydb:secret@host:5432/umami'
    )
    expect(
      dsnUriBuild('host=h user=anydb password=pw dbname=anydb', 'umami', {
        host: 'h',
        port: '5432'
      })
    ).toBe('postgres://anydb:pw@h:5432/umami?sslmode=prefer')
    expect(dsnUriBuild('host=h port=6432 user=anydb password=pw sslmode=require', 'umami')).toBe(
      'postgres://anydb:pw@h:6432/umami?sslmode=require'
    )
  })

  test('local defaults target the dedicated umami database', () => {
    const cfg = configResolve(parse([]), {})
    expect(cfg.dbname).toBe(DEFAULT_DB_NAME)
    expect(cfg.admin_db).toBe('postgres')
    expect(cfg.external).toBe(false)
    expect(cfg.user).toBe('root')
  })

  test('an external DSN derives the target URL and admin database', () => {
    const cfg = configResolve(parse(['--dsn', 'postgres://anydb:secret@db:5432/anydb']), {})
    expect(cfg.external).toBe(true)
    expect(cfg.admin_db).toBe('postgres')
    expect(cfg.admin_dsn).toBe('postgres://anydb:secret@db:5432/postgres')
    expect(cfg.target_dsn).toBe('postgres://anydb:secret@db:5432/umami')
  })

  test('the target URL follows the local or external mode', () => {
    const local = configResolve(parse([]), {})
    expect(targetUrl(local)).toBe('postgres://root:secret@127.0.0.1:5432/umami?sslmode=disable')
    const external = configResolve(parse(['--dsn', 'postgres://anydb:secret@db:5432/anydb']), {})
    expect(targetUrl(external)).toBe('postgres://anydb:secret@db:5432/umami')
  })

  test('the query dependency stamp covers every pinned package', () => {
    const stamp = dependencyStamp('/cache')
    for (const [name, version] of QUERY_DEPENDENCY_LI) {
      expect(stamp).toContain(`${name}@${version}\n`)
    }
    expect(stamp.endsWith('/cache\n')).toBe(true)
    expect(QUERY_DEPENDENCY_LI.map(([name]) => name)).toContain('prisma')
    expect(QUERY_DEPENDENCY_LI.map(([name]) => name)).toContain('@prisma/client')
  })

  test('resolves password precedence and injects missing password into URI DSN', () => {
    const env_filled = configResolve(parse(['--dsn', 'postgres://anydb@db:5432/anydb']), {
      ANYDB_PG_PASSWORD: 'pg-env-pw'
    })
    expect(env_filled.password).toBe('pg-env-pw')
    expect(env_filled.target_dsn).toBe('postgres://anydb:pg-env-pw@db:5432/umami')

    const cli_override = configResolve(
      parse(['--dsn', 'postgres://anydb:dsn-pw@db:5432/anydb', '--password', 'cli-pw']),
      { ANYDB_PG_PASSWORD: 'pg-env-pw' }
    )
    expect(cli_override.password).toBe('cli-pw')
    expect(cli_override.target_dsn).toBe('postgres://anydb:cli-pw@db:5432/umami')
  })

  test('resolves --user > ANYDB_INIT_USER > default root and forwards user to migrate daemonEnsure', async () => {
    expect(configResolve(parse([]), { ANYDB_INIT_USER: 'init_admin' }).user).toBe('init_admin')
    expect(
      configResolve(parse(['--user', 'cli_admin']), { ANYDB_INIT_USER: 'init_admin' }).user
    ).toBe('cli_admin')

    const seen = [],
      orig_log = console.log,
      orig_err = console.error,
      lines = []
    console.log = (...args) => lines.push(args.join(' '))
    console.error = () => {}
    try {
      migrateHelp()
      expect(await migrateMain(['--help'], {})).toBe(0)
      const help_text = lines.join('\n')
      expect(help_text).toContain('--db <db>          admin database (default: postgres)')
      expect(help_text).toContain('--user <user>      login role (default: root)')

      const stop_sentinel = new Error('stop after daemonEnsure')
      await migrateMain(
        ['--user', 'cli_u', '--password', 'cli_pw'],
        {},
        {
          daemonEnsure: async (opts) => {
            seen.push(opts)
            throw stop_sentinel
          },
          daemonStop: async () => {},
          daemonSignalBind: () => () => {}
        }
      )
      await migrateMain(
        [],
        { ANYDB_INIT_USER: 'env_u', ANYDB_INIT_PASSWORD: 'env_pw' },
        {
          daemonEnsure: async (opts) => {
            seen.push(opts)
            throw stop_sentinel
          },
          daemonStop: async () => {},
          daemonSignalBind: () => () => {}
        }
      )
    } finally {
      console.log = orig_log
      console.error = orig_err
    }
    expect(seen).toHaveLength(2)
    expect(seen[0]).toMatchObject({ user: 'cli_u', password: 'cli_pw' })
    expect(seen[1]).toMatchObject({ user: 'env_u', password: 'env_pw' })
  })
})
