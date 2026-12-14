import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MtrUnsupported,
  controlFlowStrip,
  mtrParse,
  statementSplit
} from './mtr.js'

const suiteDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'anydb-mtr-'))
  return dir
}

describe('MTR statement splitter', () => {
  test('honors quotes, comments and a custom delimiter', () => {
    expect(statementSplit("select ';'; select 2;")).toEqual([
      "select ';'",
      'select 2'
    ])
    expect(statementSplit('select 1 /* ; */; select 2;')).toEqual([
      'select 1 /* ; */',
      'select 2'
    ])
    expect(statementSplit('select 1 -- ;\n;')).toEqual(['select 1 -- ;'])
    expect(statementSplit('select 1$$select 2$$', '$$')).toEqual([
      'select 1',
      'select 2'
    ])
  })
})

describe('MTR control flow stripping', () => {
  test('drops conditional blocks while keeping line numbers', () => {
    const text = ['select 1;', 'if ($FLAG)', '{', 'select 2;', '}', 'select 3;'].join(
      '\n'
    )
    expect(controlFlowStrip(text)).toBe(
      ['select 1;', '', '', '', '', 'select 3;'].join('\n')
    )
  })

  test('rejects an unbalanced block', () => {
    expect(() => controlFlowStrip('if (1)\n{\nselect 1;')).toThrow()
  })
})

describe('MTR parser', () => {
  test('expands variables, includes and per-statement directives', () => {
    const dir = suiteDir()
    writeFileSync(join(dir, 'include.inc'), 'select $x;\n')
    writeFileSync(
      join(dir, 'case.test'),
      [
        '--let $x = 7',
        '--source include.inc',
        '--sorted_result',
        '--error 1064',
        'select "a;b";',
        '--delimiter $$',
        'select 1$$',
        '--delimiter ;'
      ].join('\n')
    )
    const record_li = mtrParse(join(dir, 'case.test'), { roots: [dir] })
    expect(record_li.map((record) => record.sql)).toEqual([
      'select 7',
      'select "a;b"',
      'select 1'
    ])
    expect(record_li[1].sorted).toBe(true)
    expect(record_li[1].error_li).toEqual([1064])
  })

  test('skips statements under --skip-if and rejects unknown directives', () => {
    const dir = suiteDir(),
      path = join(dir, 'skip.test')
    writeFileSync(
      path,
      ['--skip-if galera', 'select 1;', '--skip-if anydb', 'select 2;'].join('\n')
    )
    expect(mtrParse(path).map((record) => record.sql)).toEqual(['select 2'])
    writeFileSync(path, '--system rm -rf /\n')
    expect(() => mtrParse(path)).toThrow(MtrUnsupported)
  })

  test('tracks the query log so un-echoed statements are not aligned', () => {
    const dir = suiteDir(),
      path = join(dir, 'log.test')
    writeFileSync(
      path,
      ['--disable_query_log', 'insert into t values (1);', '--enable_query_log', 'select 1;'].join('\n')
    )
    const record_li = mtrParse(path)
    expect(record_li[0].echo).toBe(false)
    expect(record_li[1].echo).toBe(true)
  })
})
