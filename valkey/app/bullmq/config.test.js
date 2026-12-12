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

describe('bullmq e2e config', () => {
  test('redis url carries the password verbatim', () => {
    expect(redisUrl('127.0.0.1', '6379', 'p@ss word')).toBe(
      'redis://:p%40ss%20word@127.0.0.1:6379'
    )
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
    expect(
      daemonArgv('/bin/anydbd', '127.0.0.1', '6379', 'valkey', false, {
        pd_endpoint_li: '127.0.0.1:12379'
      })
    ).toEqual([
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
      '--pd-endpoint-li',
      '127.0.0.1:12379'
    ])
  })
})
