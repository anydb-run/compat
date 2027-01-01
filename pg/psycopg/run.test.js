import { describe, expect, test } from 'bun:test'
import { dsnBuild, dsnEndpoint } from '../../lib/daemon.js'
import { configResolve, parse, psycopgDir, suiteDsn } from './run.js'

const configOf = (arg_li, env = {}) => configResolve(parse(arg_li), env)

describe('psycopg runner arguments', () => {
  test('defaults select the local daemon and enable the build', () => {
    const { host, port, dsn, external, start, build, python } = configOf([])
    expect(host).toBe('127.0.0.1')
    expect(port).toBe('5432')
    expect(dsn).toBe(dsnBuild('127.0.0.1', '5432'))
    expect(external).toBe(false)
    expect(start).toBe(true)
    expect(build).toBe(true)
    expect(python).toBe('python3')
  })

  test('--no-build keeps the local launch but skips cargo', () => {
    const { start, build } = configOf(['--no-build'])
    expect(start).toBe(true)
    expect(build).toBe(false)
  })

  test('--no-start connects to an existing daemon without building', () => {
    const { start, build } = configOf(['--no-start'])
    expect(start).toBe(false)
    expect(build).toBe(false)
  })

  test('--dsn switches to external mode', () => {
    const dsn = 'host=10.0.0.5 port=5432 user=anydb dbname=anydb'
    const cfg = configOf(['--dsn', dsn])
    expect(cfg.dsn).toBe(dsn)
    expect(cfg.external).toBe(true)
    expect(cfg.start).toBe(false)
    expect(cfg.build).toBe(false)
  })

  test('host and port flow into the default DSN', () => {
    const { dsn } = configOf(['--host', '0.0.0.0', '--port', '6432'])
    expect(dsn).toBe(dsnBuild('0.0.0.0', '6432'))
  })

  test('--user, --password and --db shape the default DSN', () => {
    const cfg = configOf(['--user', 'alice', '--password', 'p w', '--db', 'app'])
    expect(cfg).toMatchObject({
      user: 'alice',
      password: 'p w',
      database: 'app'
    })
    expect(cfg.dsn).toBe(dsnBuild('127.0.0.1', '5432', 'alice', 'p w', 'app'))
  })

  test('an external URI keeps its DSN and exposes its credentials', () => {
    const dsn = 'postgresql://alice:p%20w@db.example.com:6543/app',
      cfg = configOf(['--dsn', dsn])
    expect(cfg.dsn).toBe(dsn)
    expect(cfg.user).toBe('alice')
    expect(cfg.password).toBe('p w')
    expect(cfg.database).toBe('app')
  })

  test('flag credentials fill a DSN that omits them', () => {
    const dsn = 'host=10.0.0.5 port=15432',
      cfg = configOf(['--dsn', dsn, '--password', 'realpw', '--user', 'alice', '--db', 'mydb'])
    expect(cfg).toMatchObject({
      dsn,
      user: 'alice',
      password: 'realpw',
      database: 'mydb'
    })
  })

  test('--password overrides --dsn, ANYDB_PG_PASSWORD, and ANYDB_PASSWORD', () => {
    expect(configOf(['--password', 'flag-pw'], { ANYDB_PASSWORD: 'env-pw' }).password).toBe(
      'flag-pw'
    )
    expect(configOf([], { ANYDB_PG_PASSWORD: 'pg-env-pw' }).password).toBe('pg-env-pw')
    const overridden = configOf(
      ['--dsn', 'postgresql://alice:dsn-pw@db.example.com:6543/app', '--password', 'flag-pw'],
      { ANYDB_PG_PASSWORD: 'pg-env-pw' }
    )
    expect(overridden.password).toBe('flag-pw')
    expect(suiteDsn(overridden, 'flag-pw')).toBe(
      'postgresql://alice:flag-pw@db.example.com:6543/app'
    )
    expect(configOf([], { ANYDB_PASSWORD: 'env-pw' }).password).toBe('env-pw')
  })

  test('environment fallbacks apply when flags are absent', () => {
    const env = {
      ANYDB_DSN: 'host=db port=5432 user=u dbname=d',
      ANYDBD_BIN: '/opt/anydbd',
      PSYCOPG_PYTHON: '/opt/python'
    }
    const cfg = configOf([], env)
    expect(cfg.dsn).toBe(env.ANYDB_DSN)
    expect(cfg.external).toBe(true)
    expect(cfg.bin).toBe(env.ANYDBD_BIN)
    expect(cfg.python).toBe(env.PSYCOPG_PYTHON)
  })

  test('explicit flags override the environment', () => {
    const env = {
      ANYDB_DSN: 'host=env port=5432 user=u dbname=d',
      ANYDBD_BIN: '/opt/env-anydbd',
      PSYCOPG_PYTHON: '/opt/env-python'
    }
    const cfg = configOf(
      [
        '--dsn',
        'host=flag port=5432 user=u dbname=d',
        '--bin',
        '/opt/flag-anydbd',
        '--python',
        '/opt/flag-python'
      ],
      env
    )
    expect(cfg.dsn).toBe('host=flag port=5432 user=u dbname=d')
    expect(cfg.bin).toBe('/opt/flag-anydbd')
    expect(cfg.python).toBe('/opt/flag-python')
  })

  test('--help parses without touching runtime state', () => {
    expect(parse(['--help']).help).toBe(true)
  })

  test('unknown options are rejected', () => {
    expect(() => parse(['--bogus'])).toThrow()
  })

  test('PSYCOPG_PATH selects the package root', () => {
    expect(psycopgDir({ PSYCOPG_PATH: '/tmp/psycopg' })).toBe('/tmp/psycopg')
  })
})

describe('psycopg runner probe endpoint', () => {
  test('--dsn keyword/value resolves the external host and port', () => {
    const cfg = configOf(['--dsn', 'host=10.0.0.5 port=5433 user=anydb dbname=anydb'])
    expect(cfg.external).toBe(true)
    expect(cfg.host).toBe('10.0.0.5')
    expect(cfg.port).toBe('5433')
  })

  test('ANYDB_DSN URI resolves the external host and port', () => {
    const cfg = configOf([], {
      ANYDB_DSN: 'postgresql://anydb:secret@db.example.com:6432/anydb'
    })
    expect(cfg.external).toBe(true)
    expect(cfg.host).toBe('db.example.com')
    expect(cfg.port).toBe('6432')
  })

  test('--dsn takes precedence over --host and --port for the probe', () => {
    const cfg = configOf([
      '--dsn',
      'host=10.0.0.5 port=5433',
      '--host',
      '127.0.0.2',
      '--port',
      '7777'
    ])
    expect(cfg.host).toBe('10.0.0.5')
    expect(cfg.port).toBe('5433')
  })

  test('--no-start without a DSN probes the requested listener', () => {
    const cfg = configOf(['--no-start', '--host', '192.0.2.10', '--port', '6432'])
    expect(cfg.external).toBe(false)
    expect(cfg.host).toBe('192.0.2.10')
    expect(cfg.port).toBe('6432')
  })

  test('keyword DSN keeps quoted values and escapes', () => {
    expect(dsnEndpoint("host='db host' port=6432")).toEqual({
      host: 'db host',
      port: '6432'
    })
    expect(dsnEndpoint('host=db\\ host port=6432')).toEqual({
      host: 'db host',
      port: '6432'
    })
  })

  test('keyword DSN without host and port falls back to local defaults', () => {
    expect(dsnEndpoint('user=u dbname=d')).toEqual({
      host: '127.0.0.1',
      port: '5432'
    })
  })

  test('URI without a port falls back to 5432', () => {
    expect(dsnEndpoint('postgres://db.example.com/anydb')).toEqual({
      host: 'db.example.com',
      port: '5432'
    })
  })

  test('URI ignores credentials, database and query', () => {
    expect(
      dsnEndpoint('postgresql://anydb:secret@db.example.com:6432/anydb?sslmode=require')
    ).toEqual({ host: 'db.example.com', port: '6432' })
  })

  test('URI IPv6 authority resolves host and port', () => {
    expect(dsnEndpoint('postgresql://[::1]:6432/anydb')).toEqual({
      host: '::1',
      port: '6432'
    })
  })

  test('URI multi-host authority probes the first host', () => {
    expect(dsnEndpoint('postgresql://h1:5433,h2:5434/anydb')).toEqual({
      host: 'h1',
      port: '5433'
    })
  })
})
