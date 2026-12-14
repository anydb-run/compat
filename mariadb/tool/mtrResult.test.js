import { describe, expect, test } from 'bun:test'
import {
  actualFormat,
  compareProjection,
  expectedBuild,
  expectedKind,
  rowApply,
  warningStrip
} from './mtrResult.js'

describe('MTR expected result projection', () => {
  test('aligns echoed statements and captures rows and errors', () => {
    const record_li = [
        { sql: 'select 1', echo: true, compare: true },
        { sql: 'insert into t values (1)', echo: true, compare: true },
        { sql: 'select * from missing', echo: true, compare: true }
      ],
      result = [
        'select 1;',
        '1',
        '1',
        'insert into t values (1);',
        'select * from missing;',
        "ERROR 42S02: Table 'missing' doesn't exist"
      ].join('\n')
    const expected_li = expectedBuild(record_li, result, 'case')
    expect(expected_li[0]).toEqual(['1', '1'])
    expect(expected_li[1]).toEqual([])
    expect(expectedKind(expected_li[2])).toEqual({
      kind: 'error',
      line: "ERROR 42S02: Table 'missing' doesn't exist"
    })
  })

  test('does not require an echo for a disabled query log', () => {
    const record_li = [{ sql: 'insert into t values (1)', echo: false, compare: true }]
    expect(expectedBuild(record_li, '')).toEqual([[]])
  })

  test('drops version dependent warnings and echoed comments', () => {
    expect(
      warningStrip(['# echo', 'v', 'Warnings:', 'Warning\t1\tmsg', 'Note\t2\tx'])
    ).toEqual(['v'])
  })
})

describe('MTR comparison helpers', () => {
  test('applies column, literal and regex replacements', () => {
    const record = {
      replace_column_li: [{ at: 2, value: '<ts>' }],
      replace_pair_li: [['abc', 'x']],
      replace_regex_li: [{ from: '\\d+', to: 'N' }]
    }
    expect(rowApply(['abc', '12'], record)).toEqual(['x', '<ts>'])
  })

  test('compares rows, sorted rows and errors', () => {
    expect(
      compareProjection(
        { kind: 'rows', rows: ['2', '1'] },
        { kind: 'rows', rows: ['1', '2'] },
        { sorted: true }
      )
    ).toBeNull()
    expect(
      compareProjection(
        { kind: 'rows', rows: ['1'] },
        { kind: 'rows', rows: ['2'] },
        {}
      )
    ).toContain('row 1')
    expect(
      compareProjection(
        { kind: 'empty', rows: [] },
        actualFormat({ error: { sqlstate: '42000', message: 'bad' } }, {})
      )
    ).toContain('unexpected error')
  })
})
