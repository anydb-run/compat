import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { daemonArgv } from '../../../lib/daemon.js'
import {
  DEFAULT_TIMEOUT,
  ENV_BACKEND,
  ENV_BROKER,
  ENV_REF_DIR,
  REF_DIR,
  REF_TAG,
  VENV_PYTHON,
  dependencyStamp,
  pythonPath,
  redisUrl,
  suiteEnv
} from './config.js'
import { parse, targetResolve } from './run.js'

describe('celery e2e config', () => {
  test('redis url carries the encoded password and database', () => {
    expect(redisUrl('127.0.0.1', '6379', 'p@ss word', 3)).toBe(
      'redis://:p%40ss%20word@127.0.0.1:6379/3'
    )
    expect(redisUrl()).toBe('redis://:secret@127.0.0.1:6379/0')
  })

  test('python path prepends the pinned checkout', () => {
    expect(pythonPath('/ref/celery')).toBe('/ref/celery')
    expect(pythonPath('/ref/celery', '/existing')).toBe('/ref/celery:/existing')
    expect(REF_DIR.endsWith(join('ref', 'eco', 'app', 'celery'))).toBe(true)
  })

  test('suite environment carries both endpoints and the timeout', () => {
    const pair_li = suiteEnv(
      'redis://:secret@127.0.0.1:6379/0',
      'redis://:secret@127.0.0.1:6379/0',
      '/ref/celery',
      '90',
      '/existing'
    )
    expect(Object.fromEntries(pair_li)).toEqual({
      [ENV_BROKER]: 'redis://:secret@127.0.0.1:6379/0',
      [ENV_BACKEND]: 'redis://:secret@127.0.0.1:6379/0',
      [ENV_REF_DIR]: '/ref/celery',
      ANYDB_CELERY_TIMEOUT: '90',
      PYTHONPATH: '/ref/celery:/existing'
    })
    expect(DEFAULT_TIMEOUT).toBe('180')
    expect(VENV_PYTHON.endsWith(join('celery_venv', 'bin', 'python'))).toBe(true)
  })

  test('dependency stamp pins celery, its redis extra and python', () => {
    expect(JSON.parse(dependencyStamp())).toEqual({
      ref: '5.7.0',
      spec: 'celery[redis]==5.7.0',
      python: '3.12'
    })
    expect(REF_TAG).toBe('5.7.0')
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
