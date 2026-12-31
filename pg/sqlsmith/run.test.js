import { describe, expect, test } from 'bun:test'
import { dsnEndpoint } from '../../lib/daemon.js'
import {
  configResolve,
  connInfo,
  logPathOf,
  parse,
  psqlArgv,
  psqlSpawnSpec,
  secretRedact,
  seedFailureDetect,
  upstreamSpawnSpec
} from './run.js'

const configOf = (arg_li, env = {}) => configResolve(parse(arg_li), env)

describe('sqlsmith setup and replay failures', () => {
  test('schema setup stops on the first SQL error', () => {
    expect(psqlArgv('host=h', true)).toContain('ON_ERROR_STOP=1')
  })

  test('the fuzz replay keeps going after ordinary SQL errors', () => {
    expect(psqlArgv('host=h', false)).toContain('ON_ERROR_STOP=0')
  })

  test('setup failure detection aborts on any non-zero exit', () => {
    expect(seedFailureDetect({ code: 2, stderr: 'connection to server failed' }, 7)).toBe(
      'connection lost during seed 7'
    )
    expect(seedFailureDetect({ code: 139, stderr: 'segmentation fault' }, 7)).toBe(
      'seed 7 exited with code 139: segmentation fault'
    )
    expect(seedFailureDetect({ code: 0, stderr: 'ERROR: expected' }, 7)).toBe('')
  })

  test('error redaction strips embedded DSN passwords', () => {
    expect(
      seedFailureDetect(
        { code: 1, stderr: 'failed on postgresql://alice:s3cr3t@db.example.com:6543/app' },
        3
      )
    ).toBe('seed 3 exited with code 1: failed on postgresql://alice:***@db.example.com:6543/app')
    expect(secretRedact("host=h password='p w' PGPASSWORD=s3cr3t")).toBe(
      'host=h password=*** PGPASSWORD=***'
    )
  })

  test('daemon log paths carry the pid and port', () => {
    const first = logPathOf('15432'),
      second = logPathOf('15433')
    expect(first).toContain(String(process.pid))
    expect(first).toContain('15432')
    expect(first).not.toBe(second)
  })

  test('--password resolves before ANYDB_PASSWORD', () => {
    expect(configOf(['--password', 'flag-pw'], { ANYDB_PASSWORD: 'env-pw' }).password).toBe(
      'flag-pw'
    )
    expect(configOf([], { ANYDB_PASSWORD: 'env-pw' }).password).toBe('env-pw')
  })
})

describe('sqlsmith DSN endpoint parsing', () => {
  test('key-value DSNs expose their host and port', () => {
    expect(dsnEndpoint('host=10.0.0.5 port=6432 user=anydb dbname=anydb')).toEqual({
      host: '10.0.0.5',
      port: '6432'
    })
  })

  test('URI DSNs expose their host and port', () => {
    expect(dsnEndpoint('postgresql://anydb:secret@db.example.com:6543/anydb')).toEqual({
      host: 'db.example.com',
      port: '6543'
    })
    expect(dsnEndpoint('postgres://db.example.com/anydb')).toEqual({
      host: 'db.example.com',
      port: '5432'
    })
  })

  test('missing ports fall back to 5432', () => {
    expect(dsnEndpoint('host=10.0.0.5 dbname=anydb').port).toBe('5432')
    expect(dsnEndpoint('postgresql://db.example.com/anydb').port).toBe('5432')
  })

  test('missing hosts fall back to 127.0.0.1', () => {
    expect(dsnEndpoint('port=6432 dbname=anydb').host).toBe('127.0.0.1')
  })

  test('quoted values and hostaddr are decoded', () => {
    expect(dsnEndpoint("host='db.example.com' port='6543'")).toEqual({
      host: 'db.example.com',
      port: '6543'
    })
    expect(dsnEndpoint('hostaddr=10.0.0.7 port=6432')).toEqual({
      host: '10.0.0.7',
      port: '6432'
    })
  })
})

describe('sqlsmith build and endpoint resolution', () => {
  test('defaults rebuild and start the daemon', () => {
    const cfg = configOf([])
    expect(cfg).toMatchObject({
      host: '127.0.0.1',
      port: '5432',
      external: false,
      start: true,
      build: true
    })
    expect(cfg.dsn).toBeUndefined()
  })

  test('--no-build keeps the local launch but skips cargo', () => {
    expect(configOf(['--no-build'])).toMatchObject({
      start: true,
      build: false
    })
  })

  test('--no-start connects to an existing daemon without building', () => {
    expect(configOf(['--no-start'])).toMatchObject({
      start: false,
      build: false
    })
  })

  test('--dsn switches to external mode and probes the parsed endpoint', () => {
    const dsn = 'host=10.0.0.5 port=6432 user=anydb dbname=anydb',
      cfg = configOf(['--dsn', dsn])
    expect(cfg).toMatchObject({
      host: '10.0.0.5',
      port: '6432',
      dsn,
      external: true,
      start: false,
      build: false
    })
  })

  test('a URI --dsn also drives the probe endpoint', () => {
    expect(configOf(['--dsn', 'postgresql://anydb@db.example.com:6543/anydb'])).toMatchObject({
      host: 'db.example.com',
      port: '6543',
      external: true,
      build: false
    })
  })

  test('ANYDB_DSN switches to external mode when no flag is present', () => {
    const cfg = configOf([], { ANYDB_DSN: 'host=env-host port=6543' })
    expect(cfg).toMatchObject({
      host: 'env-host',
      port: '6543',
      external: true,
      build: false
    })
  })

  test('an explicit --dsn overrides ANYDB_DSN', () => {
    const cfg = configOf(['--dsn', 'host=flag-host port=7000'], {
      ANYDB_DSN: 'host=env-host port=6543',
      ANYDBD_BIN: '/opt/env-anydbd'
    })
    expect(cfg).toMatchObject({ host: 'flag-host', port: '7000' })
  })

  test('--host and --port drive the local probe when no DSN is given', () => {
    expect(configOf(['--host', '0.0.0.0', '--port', '6432'])).toMatchObject({
      host: '0.0.0.0',
      port: '6432',
      external: false
    })
  })

  test('ANYDBD_BIN is used when --bin is absent', () => {
    expect(configOf([], { ANYDBD_BIN: '/opt/anydbd' }).bin).toBe('/opt/anydbd')
    expect(configOf(['--bin', '/opt/flag-anydbd'], { ANYDBD_BIN: '/opt/anydbd' }).bin).toBe(
      '/opt/flag-anydbd'
    )
  })

  test('--help parses without touching runtime state', () => {
    expect(parse(['--help']).help).toBe(true)
  })

  test('unknown options are rejected', () => {
    expect(() => parse(['--bogus'])).toThrow()
  })
})

describe('sqlsmith password isolation in CLI argv', () => {
  test('non-DSN invocations strip passwords from psql argv and --target while passing PGPASSWORD', () => {
    const cfg = configOf([
        '--host',
        '10.0.0.9',
        '--port',
        '6432',
        '--user',
        'alice',
        '--password',
        'top-secret-pw',
        '--db',
        'fuzzdb'
      ]),
      conn = connInfo(cfg),
      psql = psqlSpawnSpec(conn, true, cfg.password, {}),
      upstream = upstreamSpawnSpec('/usr/local/bin/sqlsmith', conn, 1, 25, cfg.password, {})

    expect(conn).toBe('host=10.0.0.9 port=6432 user=alice dbname=fuzzdb')
    expect(conn).not.toContain('top-secret-pw')
    expect(conn).not.toContain('password')
    expect(psql.argv.join(' ')).not.toContain('top-secret-pw')
    expect(psql.argv.join(' ')).not.toContain('password')
    expect(psql.env.PGPASSWORD).toBe('top-secret-pw')
    expect(upstream.argv).toContain(`--target=${conn}`)
    expect(upstream.argv.join(' ')).not.toContain('top-secret-pw')
    expect(upstream.argv.join(' ')).not.toContain('password')
    expect(upstream.env.PGPASSWORD).toBe('top-secret-pw')
  })

  test('URI --dsn strips embedded passwords from psql argv and --target while passing PGPASSWORD', () => {
    const cfg = configOf(['--dsn', 'postgres://alice:uri-secret@db.example.com:6543/fuzzdb']),
      conn = connInfo(cfg),
      psql = psqlSpawnSpec(conn, false, cfg.password, {}),
      upstream = upstreamSpawnSpec('/usr/local/bin/sqlsmith', conn, 2, 50, cfg.password, {})

    expect(cfg).toMatchObject({
      host: 'db.example.com',
      port: '6543',
      user: 'alice',
      password: 'uri-secret',
      db: 'fuzzdb',
      external: true
    })
    expect(conn).toBe('host=db.example.com port=6543 user=alice dbname=fuzzdb')
    expect(conn).not.toContain('uri-secret')
    expect(conn).not.toContain('password')
    expect(psql.argv.join(' ')).not.toContain('uri-secret')
    expect(psql.env.PGPASSWORD).toBe('uri-secret')
    expect(upstream.argv).toContain(`--target=${conn}`)
    expect(upstream.argv.join(' ')).not.toContain('uri-secret')
    expect(upstream.env.PGPASSWORD).toBe('uri-secret')
  })

  test('keyword-value --dsn strips embedded passwords from psql argv and --target while passing PGPASSWORD', () => {
    const cfg = configOf([
        '--dsn',
        "host=db.internal port=7432 user=bob password='kv secret' dbname=appdb"
      ]),
      conn = connInfo(cfg),
      psql = psqlSpawnSpec(conn, false, cfg.password, {}),
      upstream = upstreamSpawnSpec('/usr/local/bin/sqlsmith', conn, 3, 10, cfg.password, {})

    expect(cfg).toMatchObject({
      host: 'db.internal',
      port: '7432',
      user: 'bob',
      password: 'kv secret',
      db: 'appdb',
      external: true
    })
    expect(conn).toBe('host=db.internal port=7432 user=bob dbname=appdb')
    expect(conn).not.toContain('kv secret')
    expect(conn).not.toContain('password')
    expect(psql.argv.join(' ')).not.toContain('kv secret')
    expect(psql.env.PGPASSWORD).toBe('kv secret')
    expect(upstream.argv.join(' ')).not.toContain('kv secret')
    expect(upstream.env.PGPASSWORD).toBe('kv secret')
  })
})
