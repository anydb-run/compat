import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { daemonArgv } from '../../../lib/daemon.js'
import {
  DEFAULT_PD_ENDPOINT,
  MAVEN_SHA512,
  MAVEN_VERSION,
  M2_DIR,
  REDISSON_VERSION,
  REF_DIR,
  dependencyStamp,
  mavenArgv,
  redisAddress,
  suiteEnv
} from './config.js'

describe('redisson e2e config', () => {
  test('redis address joins the listener host and port', () => {
    expect(redisAddress()).toBe('redis://127.0.0.1:6379')
    expect(redisAddress('10.0.0.5', '6380')).toBe('redis://10.0.0.5:6380')
  })

  test('maven argv pins the local repository and enables tests', () => {
    const arg_li = mavenArgv('/app', '/cache/m2', '/cache/mvn', '90')
    expect(arg_li).toEqual([
      '/cache/mvn',
      '-B',
      '-ntp',
      '-Dstyle.color=never',
      '-f',
      join('/app', 'pom.xml'),
      '-Dmaven.repo.local=/cache/m2',
      '-Dmaven.test.skip=false',
      '-Djunit.jupiter.execution.timeout.default=90s',
      'test'
    ])
    expect(M2_DIR.endsWith(join('compat', '.cache', 'm2'))).toBe(true)
  })

  test('suite environment carries the connection and timeout', () => {
    expect(Object.fromEntries(suiteEnv('127.0.0.1', '6379', 'p@ss', '120'))).toEqual(
      {
        ANYDB_REDISSON_HOST: '127.0.0.1',
        ANYDB_REDISSON_PORT: '6379',
        ANYDB_REDISSON_PASSWORD: 'p@ss',
        ANYDB_REDISSON_TIMEOUT: '120'
      }
    )
  })

  test('dependency stamp pins redisson, maven and its digest', () => {
    expect(JSON.parse(dependencyStamp())).toEqual({
      redisson: '4.8.0',
      maven: '3.9.11',
      sha512: MAVEN_SHA512
    })
    expect(MAVEN_VERSION).toBe('3.9.11')
    expect(REDISSON_VERSION).toBe('4.8.0')
    expect(MAVEN_SHA512).toHaveLength(128)
    expect(DEFAULT_PD_ENDPOINT).toBe('127.0.0.1:12379')
    expect(REF_DIR.endsWith(join('ref', 'eco', 'app', 'redisson'))).toBe(true)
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
