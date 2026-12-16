import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { dsnParse } from '../../lib/daemon.js'
import { configResolve, parse, sltFileList, suiteFileList } from './run.js'

const configOf = (arg_li, env = {}) =>
  configResolve(parse(arg_li), {
    ANYDB_PD_ENDPOINT_LI: '127.0.0.1:2379',
    ...env
  })

describe('sqllogictest DSN parsing', () => {
  test('key-value DSNs expose every connection field', () => {
    expect(
      dsnParse(
        "host=10.0.0.5 port=6432 user=alice password='se cret' dbname=test"
      )
    ).toEqual({
      host: '10.0.0.5',
      port: '6432',
      user: 'alice',
      password: 'se cret',
      database: 'test'
    })
  })

  test('URI DSNs decode credentials and defaults', () => {
    expect(dsnParse('postgresql://anydb:pw@db.example.com:6543/anydb')).toEqual(
      {
        host: 'db.example.com',
        port: '6543',
        user: 'anydb',
        password: 'pw',
        database: 'anydb'
      }
    )
    expect(dsnParse('postgres://db.example.com')).toMatchObject({
      host: 'db.example.com',
      port: '5432',
      user: 'anydb',
      database: 'anydb'
    })
  })
})

describe('sqllogictest run configuration', () => {
  test('defaults rebuild and start the TiKV daemon', () => {
    expect(configOf([])).toMatchObject({
      host: '127.0.0.1',
      port: '5432',
      user: 'anydb',
      database: 'anydb',
      external: false,
      start: true,
      build: true
    })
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

  test('--dsn switches to external mode and parses its endpoint', () => {
    const dsn = 'host=10.0.0.5 port=6432 user=bob password=pw dbname=db'
    expect(configOf(['--dsn', dsn])).toMatchObject({
      host: '10.0.0.5',
      port: '6432',
      user: 'bob',
      password: 'pw',
      database: 'db',
      external: true,
      start: false,
      build: false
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

  test('ANYDB_DSN is used when no flag is present', () => {
    expect(
      configOf([], { ANYDB_DSN: 'postgresql://env:pw@env-host:6543/env' })
    ).toMatchObject({
      host: 'env-host',
      port: '6543',
      user: 'env',
      external: true
    })
  })

  test('defaults run the local suite and the upstream corpus', () => {
    const { suite_li } = configOf([])
    expect(suite_li.length).toBe(2)
    expect(suite_li[0].endsWith(join('sqllogictest', 'suite'))).toBe(true)
    expect(suite_li[1].endsWith(join('postgres'))).toBe(true)
  })

  test('--suite overrides the default suite list', () => {
    expect(configOf(['--suite', '/tmp/corpus']).suite_li).toEqual([
      '/tmp/corpus'
    ])
  })

  test('--help parses without touching runtime state', () => {
    expect(parse(['--help']).help).toBe(true)
  })

  test('unknown options are rejected', () => {
    expect(() => parse(['--bogus'])).toThrow()
  })
})

describe('sqllogictest suite discovery', () => {
  test('lists suite files in deterministic order', () => {
    const file_li = sltFileList(join(import.meta.dirname, 'suite'))
    expect(file_li.length).toBeGreaterThanOrEqual(8)
    expect([...file_li].sort()).toEqual(file_li)
    expect(file_li[0]).toBe('01_ddl.slt')
  })

  test('filters files by relative path text', () => {
    const file_li = sltFileList(join(import.meta.dirname, 'suite'), 'null')
    expect(file_li).toEqual(['07_null.slt'])
  })

  test('suiteFileList merges existing directories and skips absent ones', () => {
    const local = join(import.meta.dirname, 'suite'),
      missing = join(import.meta.dirname, 'missing-suite'),
      entry_li = suiteFileList([local, missing])
    expect(entry_li.length).toBeGreaterThanOrEqual(8)
    expect(entry_li.every((item) => item.suite === local)).toBe(true)
  })

  test('the default suite list includes the checked-out upstream corpus', () => {
    const { suite_li } = configOf([]),
      upstream = suite_li[1],
      entry_li = suiteFileList([upstream])
    if (!existsSync(upstream)) return
    expect(entry_li.map((item) => item.file)).toEqual([
      'postgres_extended_test.slt',
      'postgres_simple_test.slt'
    ])
  })
})
