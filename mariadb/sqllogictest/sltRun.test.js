import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { sltFileList, configResolve, parse, fileRecordLoad } from './sltRun.js'

const configOf = (arg_li, env = {}) =>
  configResolve(parse(arg_li), {
    ANYDB_PD_ENDPOINT_LI: '127.0.0.1:2379',
    ...env
  })

describe('MariaDB sqllogictest configuration', () => {
  test('defaults to the MariaDB engine and the local suite', () => {
    expect(configOf([])).toMatchObject({
      engine: 'mariadb',
      host: '127.0.0.1',
      port: '3306',
      user: 'anydb',
      database: 'sqllogictest',
      external: false,
      start: true,
      build: true
    })
  })

  test('--dsn selects an external MySQL endpoint', () => {
    expect(
      configOf(['--dsn', 'mysql://alice:pw@db.example.com:3307/check'])
    ).toMatchObject({
      host: 'db.example.com',
      port: '3307',
      user: 'alice',
      password: 'pw',
      database: 'check',
      external: true,
      start: false,
      build: false
    })
  })

  test('--no-start reuses a local listener', () => {
    expect(configOf(['--no-start'])).toMatchObject({
      start: false,
      build: false
    })
  })
})

describe('MariaDB sqllogictest suite', () => {
  const suite_dir = join(import.meta.dirname, 'suite')

  test('the bounded corpus covers every required category', () => {
    const file_li = sltFileList(suite_dir)
    expect(file_li).toEqual([
      'aggregate.slt',
      'join_subquery.slt',
      'null_logic.slt',
      'string_collation.slt',
      'temporal_json.slt',
      'types.slt'
    ])
  })

  test('every record parses and declares its expectation', () => {
    for (const file of sltFileList(suite_dir)) {
      const record_li = fileRecordLoad(join(suite_dir, file))
      expect(record_li.length).toBeGreaterThan(0)
      for (const record of record_li)
        expect([
          'query',
          'statement',
          'halt',
          'sleep',
          'sortmode',
          'hash'
        ]).toContain(record.kind)
    }
  })
})
