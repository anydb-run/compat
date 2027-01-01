import { describe, expect, test } from 'bun:test'
import { cargoTestArgv, configResolve, help, main, parse, regressEnv } from './run.js'

const configOf = (arg_li, env = {}) => configResolve(parse(arg_li), env)

describe('valkey regress runner configuration', () => {
  test('defaults to local loopback 6379 and secret placeholder', () => {
    const cfg = configOf([])
    expect(cfg.engine).toBe('valkey')
    expect(cfg.host).toBe('127.0.0.1')
    expect(cfg.port).toBe('6379')
    expect(cfg.endpoint).toBe('127.0.0.1:6379')
    expect(cfg.password).toBe('secret')
    expect(cfg.external).toBe(false)
    expect(cfg.start).toBe(true)
    expect(cfg.build).toBe(true)
  })

  test('resolves password precedence: --password > --dsn > ANYDB_VALKEY_PASSWORD > default', () => {
    expect(
      configOf(['--dsn', 'redis://:dsn-pass@10.0.0.5:6380'], {
        ANYDB_VALKEY_PASSWORD: 'env-pass'
      })
    ).toMatchObject({
      host: '10.0.0.5',
      port: '6380',
      endpoint: '10.0.0.5:6380',
      password: 'dsn-pass',
      external: true,
      start: false,
      build: false
    })

    expect(
      configOf(['--dsn', 'redis://:dsn-pass@10.0.0.5:6380', '--password', 'cli-pass'], {
        ANYDB_VALKEY_PASSWORD: 'env-pass'
      }).password
    ).toBe('cli-pass')

    expect(
      configOf(['--dsn', 'valkey://10.0.0.5:6380'], {
        ANYDB_VALKEY_PASSWORD: 'env-pass'
      }).password
    ).toBe('env-pass')
  })

  test('accepts ANYDB_VALKEY_ENDPOINT fallback when --dsn is omitted', () => {
    const cfg = configOf([], {
      ANYDB_VALKEY_ENDPOINT: '10.0.0.8:16379',
      ANYDB_VALKEY_PASSWORD: 'ep-pw'
    })
    expect(cfg.external).toBe(true)
    expect(cfg.endpoint).toBe('10.0.0.8:16379')
    expect(cfg.password).toBe('ep-pw')
  })

  test('builds cargo test argv and injects ANYDB_VALKEY_* env vars', () => {
    const cfg = configOf([
      '--dsn',
      'valkey://:pw@[::1]:6380',
      '--file',
      'expire.tcl',
      '--case',
      'EXPIRE',
      '--trace',
      '--test',
      'valkey_unit_suite_2'
    ])
    expect(cargoTestArgv(cfg)).toEqual(['cargo', 'test', 'valkey_unit_suite_2'])
    const env = regressEnv(cfg, { PATH: '/usr/bin' })
    expect(env.ANYDB_VALKEY_ENDPOINT).toBe('[::1]:6380')
    expect(env.ANYDB_VALKEY_PASSWORD).toBe('pw')
    expect(env.VALKEY_REGRESS_FILE).toBe('expire.tcl')
    expect(env.VALKEY_REGRESS_CASE).toBe('EXPIRE')
    expect(env.VALKEY_REGRESS_TRACE).toBe('1')
  })

  test('handles --help without spawning cargo', async () => {
    const orig = console.log
    console.log = () => {}
    try {
      help()
      expect(await main(['--help'], {})).toBe(0)
    } finally {
      console.log = orig
    }
  })
})
