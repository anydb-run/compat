import { describe, expect, test } from 'bun:test'
import { configResolve, fixtureList, parse } from './mtrRun.js'

const configOf = (arg_li, env = {}) =>
  configResolve(parse(arg_li), {
    ANYDB_PD_ENDPOINT_LI: '127.0.0.1:2379',
    ...env
  })

describe('MTR runner configuration', () => {
  test('defaults to the MariaDB engine and a local TiKV daemon', () => {
    expect(configOf([])).toMatchObject({
      engine: 'mariadb',
      host: '127.0.0.1',
      port: '3306',
      user: 'anydb',
      database: 'mtr',
      external: false,
      start: true,
      build: true
    })
  })

  test('--dsn selects an external endpoint', () => {
    expect(
      configOf(['--dsn', 'mysql://alice:pw@db.example.com:3307/check'])
    ).toMatchObject({
      host: 'db.example.com',
      port: '3307',
      user: 'alice',
      password: 'pw',
      database: 'check',
      external: true,
      start: false,
      build: false
    })
  })

  test('--no-start reuses a local listener', () => {
    expect(configOf(['--no-start'])).toMatchObject({
      start: false,
      build: false
    })
  })

  test('the frozen manifest has at least 300 fixtures', () => {
    expect(fixtureList().length).toBeGreaterThanOrEqual(300)
  })
})
