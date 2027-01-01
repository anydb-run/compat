import { describe, expect, test } from 'bun:test'
import { daemonArgv } from '../../../lib/daemon.js'
import {
  BATCH_ARG_CNT,
  REF_TAG,
  connectionOf,
  dependencyStamp,
  keyPrefixOf,
  queueNameOf,
  redisUrl,
  scenarioIncluded
} from './config.js'
import { parse, targetResolve } from './run.js'

describe('bullmq e2e config', () => {
  test('redis url carries the password verbatim', () => {
    expect(redisUrl('127.0.0.1', '6379', 'p@ss word')).toBe('redis://:p%40ss%20word@127.0.0.1:6379')
  })

  test('connection keeps a numeric port and disables retry limits', () => {
    expect(connectionOf('10.0.0.5', '6380', 'secret')).toEqual({
      host: '10.0.0.5',
      port: 6380,
      password: 'secret',
      maxRetriesPerRequest: null
    })
  })

  test('queue names isolate one scenario per process', () => {
    expect(queueNameOf('flow', 42)).toBe('bullmq-e2e-flow-42')
    expect(keyPrefixOf('flow')).toBe('bullmq-e2e-flow')
  })

  test('scenario filter accepts everything when empty', () => {
    expect(scenarioIncluded([], 'flow')).toBe(true)
    expect(scenarioIncluded(['flow'], 'flow')).toBe(true)
    expect(scenarioIncluded(['flow'], 'delay')).toBe(false)
  })

  test('batch fixture exceeds the BullMQ unpack limit', () => {
    expect(BATCH_ARG_CNT).toBeGreaterThan(6_999)
    expect(REF_TAG).toBe('v6.7.13')
  })

  test('dependency stamp names every runtime package', () => {
    const parsed = JSON.parse(dependencyStamp())
    expect(parsed['cron-parser']).toBe('5.10.7')
    expect(parsed.ioredis).toBe('5.7.0')
    expect(parsed.minimatch).toBe('11.0.9')
    expect(Object.keys(parsed).length).toBe(8)
  })

  test('valkey daemon argv enables only the queue listener', () => {
    expect(daemonArgv('/bin/anydbd', '127.0.0.1', '6379', 'valkey')).toEqual([
      '/bin/anydbd',
      '--valkey-plain-listen',
      '127.0.0.1:6379',
      '--admin-listen',
      '127.0.0.1:7379',
      '--pg-enabled',
      'false',
      '--mariadb-enabled',
      'false',
      '--oracle-enabled',
      'false',
      '--valkey-enabled',
      'true',
      '--s3-enabled',
      'false'
    ])
  })

  test('resolves valkey and redis DSNs with embedded credentials and env fallback', () => {
    const valkeyRun = targetResolve(parse(['--dsn', 'valkey://:dsn-pass@10.0.0.9:6380']), {})
    expect(valkeyRun.cfg.engine).toBe('valkey')
    expect(valkeyRun.cfg.external).toBe(true)
    expect(valkeyRun.cfg.start).toBe(false)
    expect(valkeyRun.cfg.build).toBe(false)
    expect(valkeyRun.conn.host).toBe('10.0.0.9')
    expect(valkeyRun.conn.port).toBe('6380')
    expect(valkeyRun.conn.password).toBe('dsn-pass')

    const redisRun = targetResolve(parse(['--dsn', 'redis://user:rpass@10.0.0.9:6381']), {})
    expect(redisRun.conn.host).toBe('10.0.0.9')
    expect(redisRun.conn.port).toBe('6381')
    expect(redisRun.conn.password).toBe('rpass')

    const dsnWithEnv = targetResolve(parse(['--dsn', 'valkey://10.0.0.9:6382']), {
      ANYDB_VALKEY_PASSWORD: 'env-valkey-pass'
    })
    expect(dsnWithEnv.conn.host).toBe('10.0.0.9')
    expect(dsnWithEnv.conn.port).toBe('6382')
    expect(dsnWithEnv.conn.password).toBe('env-valkey-pass')

    const localWithEnv = targetResolve(parse([]), {
      ANYDB_VALKEY_PASSWORD: 'env-valkey-pass'
    })
    expect(localWithEnv.cfg.engine).toBe('valkey')
    expect(localWithEnv.cfg.start).toBe(true)
    expect(localWithEnv.conn.password).toBe('env-valkey-pass')

    const flagOverDsn = targetResolve(
      parse(['--dsn', 'valkey://:dsn-pass@10.0.0.9:6380', '--password', 'cli-pass']),
      { ANYDB_VALKEY_PASSWORD: 'env-valkey-pass' }
    )
    expect(flagOverDsn.conn.password).toBe('cli-pass')
  })
})
