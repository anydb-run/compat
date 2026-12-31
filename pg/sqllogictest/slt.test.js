import { describe, expect, test } from 'bun:test'
import { SORT_ROW, conditionRuns, errorMatch, resultCompare, sltParse } from './slt.js'

describe('sqllogictest parser', () => {
  test('parses statements, queries, comments and controls', () => {
    const record_li = sltParse(`
# setup
statement ok
create table t(a int)

statement count 2
insert into t values (1), (2)

control sortmode rowsort

query IT rowsort
select a, 'x' from t
----
1 x
2 x

hash-threshold 10

statement error duplicate key
insert into t values (1)
`)
    expect(record_li.map((record) => record.kind)).toEqual([
      'statement',
      'statement',
      'sortmode',
      'query',
      'hash',
      'statement'
    ])
    expect(record_li[0].expect).toEqual({ kind: 'ok' })
    expect(record_li[1].expect).toEqual({ kind: 'count', value: 2 })
    expect(record_li[2].mode).toBe(SORT_ROW)
    expect(record_li[3].sort_mode).toBe(SORT_ROW)
    expect(record_li[3].type_li).toEqual(['I', 'T'])
    expect(record_li[3].expect.result_li).toEqual(['1 x', '2 x'])
    expect(record_li[4].threshold).toBe(10)
    expect(record_li[5].expect).toEqual({
      kind: 'regex',
      value: 'duplicate key'
    })
  })

  test('parses SQLSTATE and multiline error expectations', () => {
    const record_li = sltParse(`
statement error (42P01)
select * from missing

statement error
select * from missing
----
relation "missing" does not exist
`)
    expect(record_li[0].expect).toEqual({ kind: 'sqlstate', value: '42P01' })
    expect(record_li[1].expect).toEqual({
      kind: 'multiline',
      value: 'relation "missing" does not exist'
    })
  })

  test('parses query error records and skip conditions', () => {
    const record_li = sltParse(`
onlyif anydb
query error division by zero
select 1 / 0
`)
    expect(record_li[0].expect).toEqual({
      kind: 'regex',
      value: 'division by zero'
    })
    expect(conditionRuns(record_li[0].conditions)).toBe(true)
    expect(conditionRuns([{ kind: 'onlyif', label: 'risinglight' }])).toBe(false)
    expect(conditionRuns([{ kind: 'skipif', label: 'anydb' }])).toBe(false)
  })

  test('rejects unknown directives and missing query types', () => {
    expect(() => sltParse('nonsense ok\nselect 1')).toThrow()
    expect(() => sltParse('query\nselect 1')).toThrow()
  })

  test('handles CRLF line endings without leaking carriage returns into results', () => {
    const record_li = sltParse(
      'query I\r\nselect 1\r\n----\r\n1\r\n\r\nstatement ok\r\nselect 2\r\n'
    )
    expect(record_li).toHaveLength(2)
    expect(record_li[0].expect.result_li).toEqual(['1'])
    expect(record_li[1].sql).toBe('select 2')
  })
})

describe('sqllogictest result comparison', () => {
  test('normalizes horizontal ASCII whitespace and compares rows', () => {
    const compare = resultCompare([[' a ', 'b\tc']], null, 0, ['a b c'])
    expect(compare.ok).toBe(true)
    expect(resultCompare([[' a ', 'b\tc']], null, 0, ['a b c'], ['T', 'T']).ok).toBe(true)
  })

  test('preserves newlines, blank lines, whitespace-only cells and non-ASCII spaces in T columns', () => {
    expect(resultCompare([['a\n\nb']], null, 0, ['a b'], ['T']).ok).toBe(false)
    expect(resultCompare([['a\nb']], null, 0, ['a b'], ['T']).ok).toBe(false)
    expect(resultCompare([['\na\n']], null, 0, ['a'], ['T']).ok).toBe(false)
    expect(resultCompare([['a\r\nb']], null, 0, ['a b'], ['T']).ok).toBe(false)
    expect(resultCompare([['a\u00a0b']], null, 0, ['a b'], ['T']).ok).toBe(false)
    expect(resultCompare([['a\u3000b']], null, 0, ['a b'], ['T']).ok).toBe(false)
    expect(resultCompare([['   ']], null, 0, [''], ['T']).ok).toBe(false)
    expect(resultCompare([['a'], ['   '], ['b']], null, 0, ['a', '', 'b'], ['T']).ok).toBe(false)
    expect(resultCompare([['a'], [''], ['b']], null, 0, ['a', 'b'], ['T']).ok).toBe(false)
    expect(resultCompare([['   ']], null, 0, ['   '], ['T']).ok).toBe(true)
  })

  test('normalizes representation-only float and timezone differences', () => {
    expect(resultCompare([['1.0']], null, 0, ['1'], ['R']).ok).toBe(true)
    expect(resultCompare([['0.0'], ['-42.00']], null, 0, ['0', '-42'], ['R']).ok).toBe(true)
    expect(
      resultCompare([['17.5000000000000000']], null, 0, ['17.5000000000000000'], ['R']).ok
    ).toBe(true)
    expect(
      resultCompare([['{"2018-01-01 04:00:00+00","2018-01-01 04:00:01+00"}']], null, 0, [
        '{"2017-12-31 23:00:00-05","2017-12-31 23:00:01-05"}'
      ]).ok
    ).toBe(true)
    expect(resultCompare([['2.5']], null, 0, ['2'], ['R']).ok).toBe(false)
    expect(
      resultCompare([['2018-01-01 04:00:01+00']], null, 0, ['2018-01-01 04:00:00+00']).ok
    ).toBe(false)
  })

  test('float normalization rejects non-scalar, prefixed or leading-zero formats in R columns', () => {
    expect(resultCompare([['01.0']], null, 0, ['01'], ['R']).ok).toBe(false)
    expect(resultCompare([['+1.0']], null, 0, ['+1'], ['R']).ok).toBe(false)
    expect(resultCompare([['$1.0']], null, 0, ['$1'], ['R']).ok).toBe(false)
    expect(resultCompare([['1.0%']], null, 0, ['1%'], ['R']).ok).toBe(false)
    expect(resultCompare([['{1.0,2.0}']], null, 0, ['{1,2}'], ['R']).ok).toBe(false)
    expect(resultCompare([['1.0-2.0']], null, 0, ['1-2.0'], ['R']).ok).toBe(false)
    expect(resultCompare([['1.0 2.0']], null, 0, ['1 2'], ['R']).ok).toBe(false)
    expect(resultCompare([['1.0\n']], null, 0, ['1'], ['R']).ok).toBe(false)
    expect(resultCompare([['1', '2.0', '3.0']], null, 0, ['1 2 3'], ['I', 'R']).ok).toBe(false)
  })

  test('float normalization never touches numeric or text cells', () => {
    expect(resultCompare([['1.0']], null, 0, ['1'], ['T']).ok).toBe(false)
    expect(resultCompare([['10.00']], null, 0, ['10'], ['I']).ok).toBe(false)
    expect(resultCompare([['1.0']], null, 0, ['1'], ['?']).ok).toBe(false)
  })

  test('valuesort keeps the raw value because column types are flattened', () => {
    expect(resultCompare([['1.0', 'x']], 'valuesort', 0, ['1', 'x'], ['R', 'T']).ok).toBe(false)
  })

  test('timezone normalization preserves fractional seconds', () => {
    expect(
      resultCompare([['2018-01-01 04:00:00.123456+00']], null, 0, ['2017-12-31 23:00:00.123456-05'])
        .ok
    ).toBe(true)
    expect(
      resultCompare([['2018-01-01 04:00:00.123+00']], null, 0, ['2018-01-01 04:00:00.124+00']).ok
    ).toBe(false)
  })

  test('rowsort orders rows and valuesort flattens values', () => {
    const rows = [
      ['2', 'b'],
      ['1', 'a']
    ]
    expect(resultCompare(rows, SORT_ROW, 0, ['1 a', '2 b']).ok).toBe(true)
    expect(resultCompare(rows, 'valuesort', 0, ['1', '2', 'a', 'b']).ok).toBe(true)
  })

  test('hash threshold collapses sorted values deterministically', () => {
    const compare = resultCompare(
      [
        ['2', 'b'],
        ['1', 'a']
      ],
      SORT_ROW,
      2,
      ['4 values hashing to dcb405d9ab483907f29736a07728fa2d']
    )
    expect(compare.ok).toBe(true)
    expect(compare.actual_li).toEqual(['4 values hashing to dcb405d9ab483907f29736a07728fa2d'])
  })

  test('reports differing lines for the diff view', () => {
    const compare = resultCompare([['1'], ['3']], null, 0, ['1', '2'])
    expect(compare.ok).toBe(false)
    expect(compare.actual_li).toEqual(['1', '3'])
    expect(compare.expected_li).toEqual(['1', '2'])
  })
})

describe('sqllogictest error matching', () => {
  const error = { message: 'relation "missing" does not exist', code: '42P01' }
  test('matches regex, SQLSTATE and multiline patterns', () => {
    expect(errorMatch({ kind: 'regex', value: 'does not exist' }, error)).toBe(true)
    expect(errorMatch({ kind: 'regex', value: '(?i)RELATION' }, error)).toBe(true)
    expect(errorMatch({ kind: 'sqlstate', value: '42P01' }, error)).toBe(true)
    expect(errorMatch({ kind: 'sqlstate', value: '42601' }, error)).toBe(false)
    expect(errorMatch({ kind: 'any' }, error)).toBe(true)
    expect(
      errorMatch({ kind: 'multiline', value: 'relation "missing" does not exist' }, error)
    ).toBe(true)
  })

  test('a missing error never matches', () => {
    expect(errorMatch({ kind: 'any' }, null)).toBe(false)
  })
})
