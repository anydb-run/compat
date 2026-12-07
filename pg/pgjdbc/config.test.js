import { describe, expect, test } from 'bun:test'
import { DEFAULT_PORT, adminPort, daemonArgv } from '../../lib/daemon.js'
import { JAR_NAME, jdbcEnv, jdbcUrl, jarCandidateList } from './config.js'

describe('pgjdbc run configuration', () => {
  test('admin port never collides with the PostgreSQL port', () => {
    expect(adminPort(DEFAULT_PORT)).toBe(6432)
    expect(adminPort('59999')).toBe(60999)
    expect(adminPort('60000')).toBe(19187)
    expect(adminPort('65535')).toBe(19187)
  })

  test('daemon argv pins the mock listener and admin endpoint', () => {
    expect(daemonArgv('/bin/anydbd', '127.0.0.1', '5432')).toEqual([
      '/bin/anydbd',
      '--mock',
      '--pg-plain-listen',
      '127.0.0.1:5432',
      '--admin-listen',
      '127.0.0.1:6432'
    ])
  })

  test('JDBC url and environment match the selected endpoint', () => {
    expect(jdbcUrl('db.local', '5433', 'app')).toBe(
      'jdbc:postgresql://db.local:5433/app'
    )
    expect(jdbcEnv('db.local', '5433', 'app', 'user', 'pass')).toEqual({
      ANYDB_JDBC_HOST: 'db.local',
      ANYDB_JDBC_PORT: '5433',
      ANYDB_JDBC_DB: 'app',
      ANYDB_JDBC_USER: 'user',
      ANYDB_JDBC_PASSWORD: 'pass'
    })
  })

  test('explicit jars win and the local cache precedes the reference build', () => {
    const rel_li = jarCandidateList('/compat/pg/pgjdbc', '/repo', [
      '/tmp/a.jar'
    ])
    expect(rel_li[0]).toBe('/tmp/a.jar')
    expect(rel_li[1]).toBe('/compat/pg/pgjdbc/lib/' + JAR_NAME)
    expect(rel_li[2]).toBe(
      '/repo/ref/eco/app/pgjdbc/pgjdbc/build/libs/' + JAR_NAME
    )
    expect(jarCandidateList('/compat/pg/pgjdbc', '/repo').length).toBe(2)
  })
})
