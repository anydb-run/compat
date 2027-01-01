import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ARCHIVE_SHA256,
  authenticatorDsn,
  connectionResolve,
  explicitBinResolve,
  jwtSign,
  postgresUrl,
  postgrestConfigText,
  roleToken
} from './config.js'

describe('postgrest config', () => {
  test('explicit binary must exist and be executable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'postgrest-bin-')),
      missing = join(dir, 'missing'),
      plain = join(dir, 'plain'),
      executable = join(dir, 'postgrest')
    try {
      writeFileSync(plain, '')
      writeFileSync(executable, '')
      chmodSync(executable, 0o755)
      expect(() => explicitBinResolve(missing, undefined)).toThrow(
        '--postgrest-bin points to a missing file'
      )
      expect(() => explicitBinResolve(plain, undefined)).toThrow('must name an executable file')
      expect(() => explicitBinResolve(undefined, missing)).toThrow(
        'POSTGREST_BIN points to a missing file'
      )
      expect(explicitBinResolve(executable, '/ignored')).toBe(executable)
      expect(explicitBinResolve(undefined, '')).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('archive digest is one fixed sha256', () => {
    expect(ARCHIVE_SHA256).toMatch(/^[0-9a-f]{64}$/)
  })

  test('connection fields follow the DSN', () => {
    const cfg = connectionResolve({ dsn: 'postgres://alice:pw@db:6000/app', db: 'ignored' }, {})
    expect(cfg.host).toBe('db')
    expect(cfg.port).toBe('6000')
    expect(cfg.user).toBe('alice')
    expect(cfg.password).toBe('pw')
    expect(cfg.database).toBe('app')
    expect(cfg.adminUrl).toBe('postgres://alice:pw@db:6000/app?sslmode=disable')
  })

  test('keyword DSN keeps its fields', () => {
    const cfg = connectionResolve(
      { dsn: "host=127.0.0.1 port=5433 user=u password='p w' dbname=d" },
      {}
    )
    expect(cfg).toMatchObject({
      host: '127.0.0.1',
      port: '5433',
      user: 'u',
      password: 'p w',
      database: 'd'
    })
  })

  test('config text names every PostgREST setting', () => {
    const text = postgrestConfigText(
      authenticatorDsn('127.0.0.1', '5432', 'anydb'),
      '3000',
      '3001',
      'secret'
    )
    expect(text).toContain('db-uri = "postgresql://authenticator:authpass@')
    expect(text).toContain('db-schemas = "public"')
    expect(text).toContain('db-anon-role = "web_anon"')
    expect(text).toContain('db-channel = "pgrst"')
    expect(text).toContain('server-port = 3000')
    expect(text).toContain('admin-server-port = 3001')
  })

  test('JWT carries an HS256 signature and the role claim', () => {
    const token = jwtSign('secret', { role: 'api_user', sub: 'alice' }, 0),
      [header, body, signature] = token.split('.'),
      decoded = JSON.parse(Buffer.from(body, 'base64url').toString())
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({
      alg: 'HS256',
      typ: 'JWT'
    })
    expect(decoded).toMatchObject({ role: 'api_user', sub: 'alice' })
    expect(signature.length).toBeGreaterThan(20)
    const anon = roleToken('secret', 'web_anon').split('.')[1],
      anon_payload = JSON.parse(Buffer.from(anon, 'base64url').toString())
    expect(anon_payload).toMatchObject({ role: 'web_anon' })
  })

  test('database URL encodes credential characters', () => {
    expect(postgresUrl('h', '1', 'a:b', 'p@ss', 'd b')).toBe(
      'postgres://a%3Ab:p%40ss@h:1/d%20b?sslmode=disable'
    )
  })

  test('password resolution aligns with daemon env fallback and respects embedded DSN credentials', () => {
    const pgEnv = connectionResolve(
      {},
      { ANYDB_POSTGRESQL_PASSWORD: 'pg-env-pass', ANYDB_PASSWORD: 'legacy-pass' }
    )
    expect(pgEnv.password).toBe('pg-env-pass')

    const legacyEnv = connectionResolve({}, { ANYDB_PASSWORD: 'legacy-pass' })
    expect(legacyEnv.password).toBe('legacy-pass')

    const cliOverridesEnv = connectionResolve(
      { password: 'cli-pass' },
      { ANYDB_POSTGRESQL_PASSWORD: 'pg-env-pass' }
    )
    expect(cliOverridesEnv.password).toBe('cli-pass')

    const dsnWithoutPass = connectionResolve(
      { dsn: 'postgres://alice@db:6000/app' },
      { ANYDB_POSTGRESQL_PASSWORD: 'pg-env-pass' }
    )
    expect(dsnWithoutPass.password).toBe('pg-env-pass')

    const dsnWithPass = connectionResolve(
      { dsn: 'postgres://alice:dsn-pass@db:6000/app', password: 'cli-pass' },
      { ANYDB_POSTGRESQL_PASSWORD: 'pg-env-pass' }
    )
    expect(dsnWithPass.password).toBe('dsn-pass')
  })
})
