import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  MANIFEST_PATH,
  SKIP_ACTION,
  collectParse,
  manifestCheck,
  manifestCover,
  manifestDeselect,
  nodeParse,
  pytestArgv,
  pytestEnv,
  suiteMeta
} from './config.js'
import { cfgResolve } from './runner.js'

const NODE_LI = [
    'test_basic.py::TestBasic::test_one',
    'test_basic.py::TestBasic::test_two[param]',
    'test_more.py::TestMore::test_three'
  ],
  MANIFEST = {
    json: {
      'test_basic.py': {
        action: 'run',
        run_test_li: [{ name: 'TestBasic::test_one', reason: 'covered' }],
        skip_test_li: [{ name: 'test_two[param]', reason: 'parameter is skipped' }]
      },
      'test_more.py': { action: SKIP_ACTION, reason: 'needs module RDB data' }
    }
  }

describe('nodeParse', () => {
  test('splits the file from the test suffix', () => {
    expect(nodeParse(NODE_LI[0])).toEqual(['test_basic.py', 'TestBasic::test_one'])
    expect(nodeParse('plain_file.py')).toEqual(['plain_file.py', ''])
  })
})

describe('suiteMeta', () => {
  test('rejects an unknown suite', () => {
    expect(() => suiteMeta('sql')).toThrow('unknown suite')
  })

  test('returns the integration directory', () => {
    expect(suiteMeta('search').integration.endsWith('valkey_search/integration')).toBe(true)
  })
})

describe('manifestCheck', () => {
  test('accepts the committed manifest', () => {
    expect(manifestCheck(JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')))).toEqual([])
  })

  test('reports a missing action and reason', () => {
    const error_li = manifestCheck({
      json: { 'test_basic.py': { action: 'skip' } },
      search: {}
    })
    expect(error_li.some((text) => text.includes('skip has no reason'))).toBe(true)
  })

  test('reports a selector without a reason', () => {
    const error_li = manifestCheck({
      json: {
        'test_basic.py': { action: 'run', skip_test_li: [{ name: 'test_one' }] }
      },
      search: {}
    })
    expect(error_li.some((text) => text.includes('has no reason'))).toBe(true)
  })
})

describe('manifestCover', () => {
  test('accepts a run list that covers every node id', () => {
    const [uncovered_li, unknown_li] = manifestCover(MANIFEST, 'json', NODE_LI)
    expect(uncovered_li).toEqual([])
    expect(unknown_li).toEqual([])
  })

  test('reports an unlisted test of a run list', () => {
    const [uncovered_li] = manifestCover(MANIFEST, 'json', [
      ...NODE_LI,
      'test_basic.py::TestBasic::test_four'
    ])
    expect(uncovered_li).toEqual(['test_basic.py::TestBasic::test_four'])
  })

  test('reports a file that was never collected', () => {
    const [, unknown_li] = manifestCover(MANIFEST, 'json', NODE_LI.slice(0, 1))
    expect(unknown_li.some((text) => text.startsWith('test_more.py'))).toBe(true)
  })

  test('reports a selector that matches no test', () => {
    const manifest = {
      json: { 'test_basic.py': { action: 'run', skip_test_li: [{ name: 'missing', reason: 'x' }] } }
    }
    const [, unknown_li] = manifestCover(manifest, 'json', NODE_LI.slice(0, 1))
    expect(unknown_li).toEqual(['test_basic.py::missing'])
  })
})

describe('manifestDeselect', () => {
  test('deselects every node id of a skipped file', () => {
    const li = manifestDeselect(MANIFEST.json['test_more.py'], NODE_LI, 'test_more.py')
    expect(li).toEqual(['test_more.py::TestMore::test_three'])
  })

  test('keeps only run-listed tests and drops skipped ones', () => {
    const li = manifestDeselect(MANIFEST.json['test_basic.py'], NODE_LI, 'test_basic.py')
    expect(li).toEqual(['test_basic.py::TestBasic::test_two[param]'])
  })

  test('deselects only explicit skips when no run list exists', () => {
    const entry = { action: 'run', skip_test_li: [{ name: 'test_two[param]', reason: 'x' }] }
    expect(manifestDeselect(entry, NODE_LI, 'test_basic.py')).toEqual([
      'test_basic.py::TestBasic::test_two[param]'
    ])
  })
})

describe('pytestArgv', () => {
  test('passes the file and the timeout', () => {
    const arg_li = pytestArgv({
      file: 'test_basic.py',
      deselect_li: ['test_basic.py::TestBasic::test_two'],
      timeout_s: 12
    })
    expect(arg_li).toContain('test_basic.py')
    expect(arg_li).toContain('--timeout')
    expect(arg_li).toContain('12')
    expect(arg_li).not.toContain('--deselect')
  })

  test('carries the exact deselect list in the environment', () => {
    const env = pytestEnv({}, { host: '127.0.0.1', port: '6379', password: 'secret' }, 'json', [
      'test_basic.py::TestBasic::test_two'
    ])
    expect(JSON.parse(env.MODULE_SUITE_DESELECT)).toEqual(['test_basic.py::TestBasic::test_two'])
  })
})

describe('collectParse', () => {
  test('keeps node ids and drops summary lines', () => {
    const text = [
      'test_basic.py::TestBasic::test_one',
      'test_basic.py::TestBasic::test_two[param]',
      '',
      '2 tests collected in 0.01s'
    ].join('\n')
    expect(collectParse(text)).toEqual([
      'test_basic.py::TestBasic::test_one',
      'test_basic.py::TestBasic::test_two[param]'
    ])
  })
})

describe('module_suite cfgResolve', () => {
  test('preserves password from --dsn and honors --password override', () => {
    const from_dsn = cfgResolve({ dsn: 'redis://:dsn-pass@10.0.0.5:6379' }, {})
    expect(from_dsn.external).toBe(true)
    expect(from_dsn.host).toBe('10.0.0.5')
    expect(from_dsn.port).toBe('6379')
    expect(from_dsn.password).toBe('dsn-pass')

    const overridden = cfgResolve(
      { dsn: 'redis://:dsn-pass@10.0.0.5:6379', password: 'cli-pass' },
      { ANYDB_VALKEY_PASSWORD: 'env-pass' }
    )
    expect(overridden.password).toBe('cli-pass')

    const env_fallback = cfgResolve(
      { dsn: 'valkey://10.0.0.5:6379' },
      { ANYDB_VALKEY_PASSWORD: 'env-pass' }
    )
    expect(env_fallback.password).toBe('env-pass')
  })
})
