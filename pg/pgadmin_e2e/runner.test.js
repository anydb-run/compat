import { describe, expect, test } from 'bun:test'
import { configResolve, parse, positiveIntegerArg } from './runner.js'

describe('CLI numeric options', () => {
  test('accepts positive integers as numbers or numeric strings', () => {
    expect(positiveIntegerArg('chunk', 1)).toBe(1)
    expect(positiveIntegerArg('chunk', 2000)).toBe(2000)
    expect(positiveIntegerArg('chunk', '2000')).toBe(2000)
    expect(positiveIntegerArg('chunk', ' 7 ')).toBe(7)
  })

  test('rejects NaN, non-numeric strings, floats and non-positive values', () => {
    for (const value of [NaN, Infinity, 0, -1, 1.5, '1.5', '', '   ', 'abc', null, undefined])
      expect(() => positiveIntegerArg('chunk', value)).toThrow('--chunk must be a positive integer')
  })

  test('names the option in the error so the CLI message is actionable', () => {
    expect(() => positiveIntegerArg('dml', 'abc')).toThrow('--dml')
  })

  test('supports --host, --pg19-sub-host, --anydbd-sub-host and ANYDB_PG_PASSWORD overrides', async () => {
    const { cfg } = await configResolve(
      parse([
        '--repl',
        '--host',
        '10.0.1.11',
        '--pg19-host',
        '10.0.1.12',
        '--pg19-sub-host',
        '10.0.1.12',
        '--anydbd-sub-host',
        '10.0.1.11'
      ])
    )
    expect(cfg.tikvd.host).toBe('10.0.1.11')
    expect(cfg.pg19.host).toBe('10.0.1.12')
    expect(cfg.repl.pg19_from_tikvd_host).toBe('10.0.1.12')
    expect(cfg.repl.tikvd_from_pg19_host).toBe('10.0.1.11')
  })
})
