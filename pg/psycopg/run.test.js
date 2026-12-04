import { describe, expect, test } from 'bun:test'
import { configResolve, defaultDsn, parse, psycopgDir } from './run.js'

const configOf = (arg_li, env = {}) => configResolve(parse(arg_li), env)

describe('psycopg runner arguments', () => {
  test('defaults select the standalone mock and enable the build', () => {
    const { host, port, dsn, external, start, build, python } = configOf([])
    expect(host).toBe('127.0.0.1')
    expect(port).toBe('5432')
    expect(dsn).toBe(defaultDsn('127.0.0.1', '5432'))
    expect(external).toBe(false)
    expect(start).toBe(true)
    expect(build).toBe(true)
    expect(python).toBe('python3')
  })

  test('--no-build keeps the mock launch but skips cargo', () => {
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
    expect(dsn).toBe(defaultDsn('0.0.0.0', '6432'))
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
