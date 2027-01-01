import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_DB,
  DEFAULT_PASSWORD,
  DEFAULT_PORT,
  DEFAULT_USER,
  adminPort,
  daemonArgv
} from '../../lib/daemon.js'
import { JAR_NAME, configResolve, jdbcEnv, jdbcUrl, jarCandidateList, parse } from './config.js'

const configOf = (arg_li, env = {}) => configResolve(parse(arg_li), env)

describe('pgjdbc run configuration', () => {
  test('admin port never collides with the PostgreSQL port', () => {
    expect(adminPort(DEFAULT_PORT)).toBe(6432)
    expect(adminPort('59999')).toBe(60999)
    expect(adminPort('60000')).toBe(19187)
    expect(adminPort('65535')).toBe(24722)
  })

  test('daemon argv pins the listener and admin endpoint', () => {
    expect(
      daemonArgv('/bin/anydbd', '127.0.0.1', '5432', 'pg', {
        config: '/test-conf'
      })
    ).toEqual([
      '/bin/anydbd',
      '--pg-plain-listen',
      '127.0.0.1:5432',
      '--admin-listen',
      '127.0.0.1:6432',
      '--pg-enabled',
      'true',
      '--mariadb-enabled',
      'false',
      '--oracle-enabled',
      'false',
      '--valkey-enabled',
      'false',
      '--s3-enabled',
      'false',
      '--conf-dir',
      '/test-conf'
    ])
  })

  test('JDBC url and environment match the selected endpoint', () => {
    expect(jdbcUrl('db.local', '5433', 'app')).toBe('jdbc:postgresql://db.local:5433/app')
    expect(jdbcEnv('db.local', '5433', 'app', 'user', 'pass')).toEqual({
      ANYDB_JDBC_HOST: 'db.local',
      ANYDB_JDBC_PORT: '5433',
      ANYDB_JDBC_DB: 'app',
      ANYDB_JDBC_USER: 'user',
      ANYDB_JDBC_PASSWORD: 'pass'
    })
  })

  test('defaults keep the documented local connection fields', () => {
    expect(configOf([])).toMatchObject({
      host: '127.0.0.1',
      port: DEFAULT_PORT,
      user: DEFAULT_USER,
      password: DEFAULT_PASSWORD,
      database: DEFAULT_DB,
      external: false,
      start: true,
      build: true
    })
  })

  test('--password overrides --dsn and ANYDB_PG_PASSWORD / ANYDB_PASSWORD', () => {
    expect(configOf(['--password', 'flag-pw'], { ANYDB_PASSWORD: 'env-pw' }).password).toBe(
      'flag-pw'
    )
    expect(configOf([], { ANYDB_PG_PASSWORD: 'pg-env-pw' }).password).toBe('pg-env-pw')
    expect(
      configOf(
        ['--dsn', 'postgresql://alice:dsn-pw@db.example.com:6543/app', '--password', 'flag-pw'],
        { ANYDB_PG_PASSWORD: 'pg-env-pw' }
      ).password
    ).toBe('flag-pw')
    expect(configOf([], { ANYDB_PASSWORD: 'env-pw' }).password).toBe('env-pw')
    expect(configOf([]).password).toBe(DEFAULT_PASSWORD)
  })

  test('--dsn supplies database, user and password to the jdbc environment', () => {
    expect(
      configOf(['--dsn', 'postgresql://alice:s%20cret@db.example.com:6543/app'])
    ).toMatchObject({
      host: 'db.example.com',
      port: '6543',
      user: 'alice',
      password: 's cret',
      database: 'app',
      external: true,
      start: false,
      build: false
    })
  })

  test('keyword DSNs expose every connection field', () => {
    const cfg = configOf(['--dsn', 'host=10.0.0.5 port=6432 user=bob password=pw dbname=test'])
    expect(cfg).toMatchObject({
      host: '10.0.0.5',
      port: '6432',
      user: 'bob',
      password: 'pw',
      database: 'test',
      external: true
    })
  })

  test('flag credentials fill a DSN that omits them', () => {
    expect(
      configOf([
        '--dsn',
        'host=10.0.0.5 port=15432',
        '--password',
        'realpw',
        '--user',
        'alice',
        '--db',
        'mydb'
      ])
    ).toMatchObject({
      host: '10.0.0.5',
      port: '15432',
      user: 'alice',
      password: 'realpw',
      database: 'mydb'
    })
  })

  test('ANYDB_DSN fills the connection fields when no flag is given', () => {
    expect(configOf([], { ANYDB_DSN: 'postgresql://env:pw@env-host:6543/env' })).toMatchObject({
      host: 'env-host',
      port: '6543',
      user: 'env',
      password: 'pw',
      database: 'env',
      external: true
    })
  })

  test('explicit jars win and the local cache precedes the reference build', () => {
    const rel_li = jarCandidateList('/compat/pg/pgjdbc', '/repo', ['/tmp/a.jar'])
    expect(rel_li[0]).toBe('/tmp/a.jar')
    expect(rel_li[1]).toBe('/compat/pg/pgjdbc/lib/' + JAR_NAME)
    expect(rel_li[2]).toBe('/repo/ref/eco/app/pgjdbc/pgjdbc/build/libs/' + JAR_NAME)
    expect(jarCandidateList('/compat/pg/pgjdbc', '/repo').length).toBe(2)
  })
})
