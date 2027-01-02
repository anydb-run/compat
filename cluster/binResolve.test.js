import { describe, expect, test } from 'bun:test'
import { REPO_ROOT } from '../lib/daemon.js'
import {
  assertLocalBinExists,
  resolveDefaultAnydbdBin,
  resolveDefaultBin,
  resolveDefaultCliBin,
  resolveDefaultCompactBin
} from './binResolve.js'
import { parseCliArgs, runCli } from './run.js'

describe('cluster binary resolution and validation', () => {
  test('resolveDefaultBin supports ANYDB_BIN_DIR, CARGO_TARGET_DIR, repo target, and PATH', () => {
    // Explicit ANYDB_BIN_DIR binds directly and never silently falls back to target/debug or PATH.
    expect(
      resolveDefaultBin(
        'anydbd',
        (p) => p.endsWith('/anydb/app/target/debug/anydbd') || p === '/usr/local/bin/anydbd',
        {
          ANYDB_BIN_DIR: '/opt/anydb-bins',
          CARGO_TARGET_DIR: '/tmp/cargo-target',
          PATH: '/usr/local/bin'
        },
        () => '/usr/local/bin/anydbd'
      )
    ).toBe('/opt/anydb-bins/anydbd')

    // CARGO_TARGET_DIR checks perf -> release -> debug when workspace debug targets are absent.
    expect(
      resolveDefaultBin(
        'anydbd',
        (p) => p === '/tmp/cargo-target/perf/anydbd' || p === '/tmp/cargo-target/release/anydbd',
        { CARGO_TARGET_DIR: '/tmp/cargo-target' }
      )
    ).toBe('/tmp/cargo-target/perf/anydbd')
    expect(
      resolveDefaultBin(
        'anydbd',
        (p) => p === '/tmp/cargo-target/release/anydbd' || p === '/tmp/cargo-target/debug/anydbd',
        { CARGO_TARGET_DIR: '/tmp/cargo-target' }
      )
    ).toBe('/tmp/cargo-target/release/anydbd')

    // Blank ANYDB_BIN_DIR / CARGO_TARGET_DIR are ignored cleanly and <repo>/target/{perf,release,debug} is checked.
    expect(
      resolveDefaultBin('anydb-compactd', (p) => p === `${REPO_ROOT}/target/perf/anydb-compactd`, {
        ANYDB_BIN_DIR: '  ',
        CARGO_TARGET_DIR: ''
      })
    ).toBe(`${REPO_ROOT}/target/perf/anydb-compactd`)

    // PATH lookup is used only when workspace and repo targets lack the binary.
    expect(
      resolveDefaultBin(
        'anydbd',
        (p) => p === '/usr/local/bin/anydbd',
        { PATH: '/usr/local/bin' },
        (name, envMap) => (envMap.PATH === '/usr/local/bin' ? `/usr/local/bin/${name}` : null)
      )
    ).toBe('/usr/local/bin/anydbd')
  })

  test('parseCliArgs forwards env and whichFn to default binary resolvers', () => {
    const cfg = parseCliArgs(
      [],
      { PATH: '/opt/bin' },
      (p) => p.startsWith('/opt/bin/'),
      (name, envMap) => (envMap.PATH === '/opt/bin' ? `/opt/bin/${name}` : null)
    )
    expect(cfg.bin).toBe('/opt/bin/anydbd')
    expect(cfg.compactBin).toBe('/opt/bin/anydb-compactd')
    expect(cfg.cliBin).toBe('/opt/bin/anydb')

    expect(resolveDefaultAnydbdBin(() => false, {}, () => null).endsWith('/anydb/app/target/debug/anydbd')).toBe(
      true
    )
    expect(
      resolveDefaultCompactBin(() => false, {}, () => null).endsWith('/anydb/app/target/debug/anydb-compactd')
    ).toBe(true)
    expect(resolveDefaultCliBin(() => false, {}, () => null).endsWith('/anydb/app/target/debug/anydb')).toBe(
      true
    )
  })

  test('assertLocalBinExists uses injected whichFn for bare names and reports missing paths cleanly', () => {
    let seenWhich = null
    expect(() =>
      assertLocalBinExists(
        'anydbd',
        'anydbd',
        'ANYDBD_BIN',
        (p) => p === '/opt/bin/anydbd',
        { PATH: '/opt/bin' },
        (name, envMap) => {
          seenWhich = [name, envMap.PATH]
          return '/opt/bin/anydbd'
        }
      )
    ).not.toThrow()
    expect(seenWhich).toEqual(['anydbd', '/opt/bin'])

    expect(() =>
      assertLocalBinExists('anydbd', 'anydbd', 'ANYDBD_BIN', () => false, { PATH: '' }, () => null)
    ).toThrow('missing anydbd binary "anydbd" on PATH')

    expect(() =>
      assertLocalBinExists('/opt/missing/anydb-compactd', 'anydb-compactd', 'ANYDB_COMPACTD_BIN', () => false)
    ).toThrow('missing anydb-compactd binary at /opt/missing/anydb-compactd')
  })

  test('runCli uses injected whichFn and reports missing local binary cleanly without silent fallback', async () => {
    await expect(
      runCli(['--nodes', '1', '--compactors', '0'], {
        env: { ANYDB_BIN_DIR: '/nonexistent/anydb-bin-dir' },
        existsFn: () => false
      })
    ).rejects.toThrow('missing anydbd binary at /nonexistent/anydb-bin-dir/anydbd')

    await expect(
      runCli(['--nodes', '1', '--compactors', '0', '--bin', 'anydbd'], {
        env: { PATH: '/custom/path' },
        existsFn: () => false,
        whichFn: () => null
      })
    ).rejects.toThrow('missing anydbd binary "anydbd" on PATH')
  })
})
