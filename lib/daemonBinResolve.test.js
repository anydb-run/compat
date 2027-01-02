import { describe, expect, test } from 'bun:test'
import {
  ANYDB_DIR,
  DEFAULT_BIN,
  REPO_ROOT,
  cleanEnvText,
  configResolve,
  optParse,
  resolveDefaultBin
} from './daemon.js'

describe('daemon binary and env normalization helpers', () => {
  test('cleanEnvText trims non-empty strings and ignores blank values', () => {
    expect(cleanEnvText(undefined)).toBeUndefined()
    expect(cleanEnvText('')).toBeUndefined()
    expect(cleanEnvText('   \t\n ')).toBeUndefined()
    expect(cleanEnvText(' /etc/anydb ')).toBe('/etc/anydb')
  })

  test('resolveDefaultBin prioritizes ANYDB_BIN_DIR without silent fallback', () => {
    expect(
      resolveDefaultBin(
        'anydbd',
        (p) => p.endsWith('/anydb/app/target/debug/anydbd') || p === '/usr/local/bin/anydbd',
        {
          ANYDB_BIN_DIR: '/srv/anydb/bin',
          CARGO_TARGET_DIR: '/tmp/cargo-target',
          PATH: '/usr/local/bin'
        },
        () => '/usr/local/bin/anydbd'
      )
    ).toBe('/srv/anydb/bin/anydbd')
  })

  test('resolveDefaultBin checks workspace debug, CARGO_TARGET_DIR, workspace perf/release, repo target, and PATH', () => {
    expect(
      resolveDefaultBin('anydbd', (p) => p === `${ANYDB_DIR}/app/target/debug/anydbd`, {
        CARGO_TARGET_DIR: '/tmp/cargo-target'
      })
    ).toBe(`${ANYDB_DIR}/app/target/debug/anydbd`)

    expect(
      resolveDefaultBin('anydbd', (p) => p === `${ANYDB_DIR}/target/debug/anydbd`, {
        CARGO_TARGET_DIR: '/tmp/cargo-target'
      })
    ).toBe(`${ANYDB_DIR}/target/debug/anydbd`)

    expect(
      resolveDefaultBin(
        'anydbd',
        (p) => p === '/tmp/target/perf/anydbd' || p === '/tmp/target/debug/anydbd',
        { CARGO_TARGET_DIR: '/tmp/target' }
      )
    ).toBe('/tmp/target/perf/anydbd')

    expect(
      resolveDefaultBin(
        'anydbd',
        (p) => p === '/tmp/target/release/anydbd' || p === '/tmp/target/debug/anydbd',
        { CARGO_TARGET_DIR: '/tmp/target' }
      )
    ).toBe('/tmp/target/release/anydbd')

    expect(
      resolveDefaultBin('anydbd', (p) => p === `${REPO_ROOT}/target/release/anydbd`, {})
    ).toBe(`${REPO_ROOT}/target/release/anydbd`)

    expect(
      resolveDefaultBin(
        'anydbd',
        (p) => p === '/opt/path/anydbd',
        { PATH: '/opt/path' },
        () => '/opt/path/anydbd'
      )
    ).toBe('/opt/path/anydbd')

    expect(resolveDefaultBin('anydbd', () => false, {}, () => null, { fallback: DEFAULT_BIN })).toBe(
      DEFAULT_BIN
    )
  })

  test('configResolve honours ANYDB_BIN_DIR and --no-build binary discovery', () => {
    expect(configResolve(optParse({}, []), { ANYDB_BIN_DIR: '/srv/anydb/bin' }).bin).toBe(
      '/srv/anydb/bin/anydbd'
    )
    expect(
      configResolve(
        optParse({}, ['--no-build']),
        { CARGO_TARGET_DIR: '/tmp/target' },
        (p) => p === '/tmp/target/release/anydbd'
      ).bin
    ).toBe('/tmp/target/release/anydbd')
  })
})
