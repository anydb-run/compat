import { describe, expect, test } from 'bun:test'
import { daemonArgv } from '../../../lib/daemon.js'
import {
  ASYNQ_MODULE,
  REF_TAG,
  goAddr,
  suiteArgv
} from './config.js'

describe('asynq e2e config', () => {
  test('address joins the listener host and port', () => {
    expect(goAddr()).toBe('127.0.0.1:6379')
    expect(goAddr('10.0.0.5', '6380')).toBe('10.0.0.5:6380')
  })

  test('suite argv carries the connection and timeout', () => {
    expect(suiteArgv('127.0.0.1:6379', 'secret', '30s')).toEqual([
      '--addr',
      '127.0.0.1:6379',
      '--password',
      'secret',
      '--timeout',
      '30s'
    ])
  })

  test('upstream tag and module stay pinned to the replace', () => {
    expect(REF_TAG).toBe('v0.26.0')
    expect(ASYNQ_MODULE).toBe('github.com/hibiken/asynq')
  })

  test('valkey daemon argv enables only the queue listener', () => {
    expect(
      daemonArgv('/bin/anydbd', '127.0.0.1', '6379', 'valkey')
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
      '--s3-enabled',
      'false'
    ])
  })
})
