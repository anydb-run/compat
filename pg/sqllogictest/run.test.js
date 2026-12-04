import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { configResolve, dsnParse, parse, sltFileList } from './run.js'

const configOf = (arg_li, env = {}) => configResolve(parse(arg_li), env)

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
  test('defaults rebuild and start the standalone mock', () => {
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

  test('--no-build keeps the mock launch but skips cargo', () => {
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
})
