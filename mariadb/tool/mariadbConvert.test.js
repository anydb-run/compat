import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { categoryOf, tier1Read } from './mariadbConvert.js'

describe('MTR conversion helpers', () => {
  test('classifies tier-1 coverage buckets', () => {
    expect(categoryOf('create_table')).toBe('ddl')
    expect(categoryOf('insert_select')).toBe('dml')
    expect(categoryOf('subquery_sj')).toBe('query')
    expect(categoryOf('bigint')).toBe('type')
    expect(categoryOf('func_concat')).toBe('func')
    expect(categoryOf('grant_binlog')).toBe('privilege')
    expect(categoryOf('unknown_feature')).toBe('other')
  })

  test('reads names and ignores comments and extensions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'anydb-tier1-')),
      path = join(dir, 'tier1.txt')
    writeFileSync(
      path,
      ['# comment', 'alpha.test', '', 'beta # trailing', 'gamma'].join('\n')
    )
    expect(tier1Read(path)).toEqual(['alpha', 'beta', 'gamma'])
  })
})
