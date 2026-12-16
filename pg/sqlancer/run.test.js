import { describe, expect, test } from 'bun:test'
import { dsnEndpoint } from '../../lib/daemon.js'
import {
  configResolve,
  logPathOf,
  oracleConfigGen,
  parse,
  sqlancerLogPathOf
} from './run.js'

const configOf = (arg_li, env = {}) =>
  configResolve(parse(arg_li), {
    ANYDB_PD_ENDPOINT_LI: '127.0.0.1:2379',
    ...env
  })

describe('sqlancer DSN endpoint parsing', () => {
  test('key-value DSNs expose their host and port', () => {
    expect(
      dsnEndpoint('host=10.0.0.5 port=6432 user=anydb dbname=anydb')
    ).toEqual({
      host: '10.0.0.5',
      port: '6432'
    })
  })

  test('URI DSNs expose their host and port', () => {
    expect(
      dsnEndpoint('postgresql://anydb:secret@db.example.com:6543/anydb')
    ).toEqual({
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

describe('sqlancer build and endpoint resolution', () => {
  test('defaults rebuild and start the TiKV daemon on 5432', () => {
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

  test('ANYDB_DSN switches to external mode when no flag is present', () => {
    const cfg = configOf([], { ANYDB_DSN: 'host=env-host port=6543' })
    expect(cfg).toMatchObject({
      host: 'env-host',
      port: '6543',
      external: true,
      build: false
    })
  })

  test('an explicit --dsn overrides ANYDB_DSN and ANYDBD_BIN still drives --bin', () => {
    const cfg = configOf(['--dsn', 'host=flag-host port=7000'], {
      ANYDB_DSN: 'host=env-host port=6543',
      ANYDBD_BIN: '/opt/env-anydbd'
    })
    expect(cfg).toMatchObject({
      host: 'flag-host',
      port: '7000',
      bin: '/opt/env-anydbd'
    })
  })

  test('an external DSN supplies the user, password and database', () => {
    expect(
      configOf(['--dsn', 'postgresql://alice:p%20w@db.example.com:6543/app'])
    ).toMatchObject({
      user: 'alice',
      password: 'p w',
      db: 'app',
      external: true
    })
    expect(
      configOf([
        '--dsn',
        'host=10.0.0.5 port=6432 user=bob password=pw dbname=testdb'
      ])
    ).toMatchObject({ user: 'bob', password: 'pw', db: 'testdb' })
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
      db: 'mydb'
    })
  })

  test('daemon and per-round upstream logs never overwrite each other', () => {
    expect(logPathOf('15432')).toContain(String(process.pid))
    expect(logPathOf('15432')).not.toBe(logPathOf('15433'))
    expect(sqlancerLogPathOf(3, 'PQS,NOREC')).not.toBe(
      sqlancerLogPathOf(3, 'PQS,QUERY_PARTITIONING')
    )
    expect(sqlancerLogPathOf(3, 'PQS,NOREC')).toContain('PQS_NOREC')
  })

  test('SQLANCER_JAR and --sqlancer-jar select the upstream binary', () => {
    expect(configOf([], { SQLANCER_JAR: '/opt/sqlancer.jar' }).jar).toBe(
      '/opt/sqlancer.jar'
    )
    expect(
      configOf(['--sqlancer-jar', '/opt/flag.jar'], {
        SQLANCER_JAR: '/opt/env.jar'
      }).jar
    ).toBe('/opt/flag.jar')
  })

  test('--oracle accepts the documented names', () => {
    expect(parse(['--oracle', 'norec']).oracle).toBe('norec')
    expect(parse(['--oracle', 'pqs']).oracle).toBe('pqs')
  })

  test('--help parses without touching runtime state', () => {
    expect(parse(['--help']).help).toBe(true)
  })

  test('unknown options are rejected', () => {
    expect(() => parse(['--bogus'])).toThrow()
  })

  test('upstream oracle configurations stay bounded and real', () => {
    expect(oracleConfigGen('mixed')).toEqual([
      'PQS,NOREC',
      'PQS,QUERY_PARTITIONING'
    ])
    expect(oracleConfigGen('norec')).toEqual(['PQS,NOREC'])
    expect(oracleConfigGen('tlp')).toEqual(['PQS,QUERY_PARTITIONING'])
    expect(oracleConfigGen('pqs')).toEqual(['PQS'])
    expect(oracleConfigGen('bogus')).toBeNull()
    expect(parse([]).seed).toBe('5')
    expect(parse([])['num-queries']).toBe('200')
  })
})
