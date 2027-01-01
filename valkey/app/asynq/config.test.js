import { describe, expect, test } from 'bun:test'
import { daemonArgv } from '../../../lib/daemon.js'
import { ASYNQ_MODULE, REF_TAG, goAddr, suiteArgv } from './config.js'
import { parse, targetResolve } from './run.js'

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

  test('resolves valkey and redis DSNs with embedded credentials and password fallback', () => {
    const explicit = targetResolve(
      parse(['--dsn', 'valkey://:dsn-pass@10.0.0.9:6380', '--password', 'cli-pass']),
      { ANYDB_VALKEY_PASSWORD: 'env-valkey-pass' }
    )
    expect(explicit.conn.host).toBe('10.0.0.9')
    expect(explicit.conn.port).toBe('6380')
    expect(explicit.conn.password).toBe('dsn-pass')

    const dsnWithEnv = targetResolve(parse(['--dsn', 'valkey://10.0.0.9:6382']), {
      ANYDB_VALKEY_PASSWORD: 'env-valkey-pass'
    })
    expect(dsnWithEnv.conn.password).toBe('env-valkey-pass')

    const dsnWithCli = targetResolve(
      parse(['--dsn', 'redis://10.0.0.9:6383', '--password', 'cli-pass']),
      {}
    )
    expect(dsnWithCli.conn.password).toBe('cli-pass')
  })
})
