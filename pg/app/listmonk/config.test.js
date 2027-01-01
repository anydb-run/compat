import { describe, expect, test } from 'bun:test'
import { adminPort, daemonArgv, dsnBuild } from '../../../lib/daemon.js'
import { DEFAULT_DB_NAME, suiteArgv } from './config.js'
import { parse, targetResolve } from './run.js'

describe('listmonk e2e config', () => {
  test('admin port avoids the PostgreSQL port', () => {
    expect(adminPort('5432')).toBe(6432)
    expect(adminPort('64000')).toBe(23187)
  })

  test('dsn names every connection field', () => {
    expect(dsnBuild('127.0.0.1', '5432', 'anydb', 'secret', 'anydb')).toBe(
      'host=127.0.0.1 port=5432 user=anydb password=secret dbname=anydb'
    )
  })

  test('daemon argv starts a local listener', () => {
    expect(
      daemonArgv('/bin/anydbd', '127.0.0.1', '5432', 'pg', {
        config: '/test-conf'
      })
    ).toEqual([
      '/bin/anydbd',
      '--pg-plain-listen',
      '127.0.0.1:5432',
      '--admin-listen',
      '127.0.0.1:6432',
      '--pg-enabled',
      'true',
      '--mariadb-enabled',
      'false',
      '--oracle-enabled',
      'false',
      '--valkey-enabled',
      'false',
      '--s3-enabled',
      'false',
      '--conf-dir',
      '/test-conf'
    ])
  })

  test('suite argv keeps the database name and --keep', () => {
    expect(suiteArgv('host=h', DEFAULT_DB_NAME, false)).toEqual([
      '.',
      '--dsn',
      'host=h',
      '--dbname',
      'listmonk_e2e'
    ])
    expect(suiteArgv('host=h', DEFAULT_DB_NAME, true)).toEqual([
      '.',
      '--dsn',
      'host=h',
      '--dbname',
      'listmonk_e2e',
      '--keep'
    ])
  })

  test('targetResolve applies --password > --dsn > ANYDB_PG_PASSWORD > default', () => {
    const dsn_only = targetResolve(
      parse(['--dsn', 'host=10.0.0.5 port=5432 user=anydb dbname=anydb']),
      { ANYDB_PG_PASSWORD: 'pg-env-pw' }
    )
    expect(dsn_only.cfg.password).toBe('pg-env-pw')
    expect(dsn_only.dsn).toContain('password=pg-env-pw')

    const cli_wins = targetResolve(
      parse(['--dsn', 'postgres://anydb:dsn-pw@10.0.0.5:5432/anydb', '--password', 'cli-pw']),
      { ANYDB_PG_PASSWORD: 'pg-env-pw' }
    )
    expect(cli_wins.cfg.password).toBe('cli-pw')
    expect(cli_wins.dsn).toBe('postgres://anydb:cli-pw@10.0.0.5:5432/anydb')
  })
})
