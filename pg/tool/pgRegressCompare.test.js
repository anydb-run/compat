import { describe, expect, test } from 'bun:test'
import {
  caseCompare,
  displayRowFormat,
  errorCompare,
  psetNullParse,
  rawResultBlocksParse,
  setupPlan,
  stmtResultMerge,
  summaryBuild
} from '../regress/compare.js'
import { setupRun } from '../regress/run.js'

describe('psetNullParse', () => {
  test('parses quoted, unquoted, escaped and empty values', () => {
    expect(psetNullParse("\\pset null '(null)'")).toEqual({ value: '(null)' })
    expect(psetNullParse('\\pset null NULL')).toEqual({ value: 'NULL' })
    expect(psetNullParse("\\pset null ''")).toEqual({ value: '' })
    expect(psetNullParse("\\pset null 'NULL'")).toEqual({ value: 'NULL' })
    expect(psetNullParse("\\pset null '\\\\N'")).toEqual({ value: '\\\\N' })
    expect(psetNullParse("\\pset null 'a''b'")).toEqual({ value: "a'b" })
    expect(psetNullParse('\\pset null')).toEqual({ value: '' })
    expect(psetNullParse('\\d foo')).toBeNull()
  })
})

describe('displayRowFormat', () => {
  test('preserves empty string and formats NULL using null_display', () => {
    expect(displayRowFormat(['x', '', null], '')).toEqual(['x', '', ''])
    expect(displayRowFormat(['x', '', null], '(null)')).toEqual(['x', '', '(null)'])
    expect(displayRowFormat([null, ''], 'NULL')).toEqual(['NULL', ''])
  })
})

describe('caseCompare', () => {
  test('matches rows with default NULL and \\pset null display', () => {
    const expected = {
      kind: 'rows',
      columns: ['a', 'b', 'c'],
      row_li: [['v', '', '(null)']]
    }
    const actual = {
      column_li: ['a', 'b', 'c'],
      row_li: [['v', '', null]],
      error: null
    }
    expect(caseCompare(expected, actual, { null_display: '(null)' }).status).toBe('pass')
    expect(caseCompare(expected, actual, { null_display: '' }).status).toBe('fail')
  })

  test('distinguishes empty string from NULL when null_display is set', () => {
    const expected = {
      kind: 'rows',
      columns: ['col'],
      row_li: [['(null)']]
    }
    expect(
      caseCompare(
        expected,
        { column_li: ['col'], row_li: [['']], error: null },
        { null_display: '(null)' }
      ).status
    ).toBe('fail')
  })

  test('enforces column names unless ignore_colnames is true', () => {
    const expected = {
      kind: 'rows',
      columns: ['one'],
      row_li: [['1']]
    }
    const actual = {
      column_li: ['?column?'],
      row_li: [['1']],
      error: null
    }
    expect(caseCompare(expected, actual).status).toBe('fail')
    expect(caseCompare(expected, actual, { ignore_colnames: true }).status).toBe('pass')
  })

  test('supports expanded_rows using the same tabular comparison', () => {
    const expected = {
      kind: 'expanded_rows',
      columns: ['message', 'sql_error_code'],
      row_li: [['bad value', '22P02']]
    }
    const actual = {
      column_li: ['message', 'sql_error_code'],
      row_li: [['bad value', '22P02']],
      error: null
    }
    expect(caseCompare(expected, actual).status).toBe('pass')
  })

  test('grades errors into strict pass, sqlstate pass and mismatch fail', () => {
    const expected = {
      kind: 'error',
      sqlstate: '22P02',
      message: 'invalid input syntax for type boolean: "test"'
    }
    expect(
      errorCompare(expected, {
        code: '22P02',
        message: 'invalid input syntax for type boolean: "test"'
      })
    ).toEqual({ status: 'pass', match_kind: 'strict', detail: '' })

    const lenient = errorCompare(expected, {
      code: '22P02',
      message: 'different wording'
    })
    expect(lenient.status).toBe('pass')
    expect(lenient.match_kind).toBe('sqlstate')

    expect(errorCompare(expected, { code: '42601', message: 'syntax error' }).status).toBe('fail')
    expect(errorCompare(expected, null).status).toBe('fail')
  })

  test('enforces empty results and rejects unexpected rows or errors', () => {
    expect(caseCompare({ kind: 'empty' }, { row_li: [], column_li: [], error: null }).status).toBe(
      'pass'
    )
    expect(
      caseCompare(
        { kind: 'empty' },
        { row_li: [['16777216']], column_li: ['segsize'], error: null }
      ).status
    ).toBe('fail')
    expect(
      caseCompare({ kind: 'empty' }, { row_li: [], error: { code: '42P01', message: 'missing' } })
        .status
    ).toBe('fail')

    const multi_with_rows = stmtResultMerge(
      { row_li: [['1']], column_li: ['?column?'], notice_li: [], error: null },
      { row_li: [], column_li: [], notice_li: [], error: null }
    )
    expect(caseCompare({ kind: 'empty' }, multi_with_rows).status).toBe('fail')
  })

  test('validates command expectations without skipping and rejects errors, wrong tags, or rows', () => {
    expect(
      caseCompare(
        { kind: 'command', tag: 'UPDATE 2', notice_li: [] },
        { tag: 'UPDATE 2', count: 2, row_li: [], error: null, notice_li: [] }
      ).status
    ).toBe('pass')
    expect(
      caseCompare(
        { kind: 'command', tag: 'DROP TRIGGER', notice_li: [] },
        { tag: 'DROP TRIGGER', count: 0, row_li: [], error: null, notice_li: [] }
      ).status
    ).toBe('pass')
    expect(
      caseCompare({ kind: 'command' }, { tag: 'CREATE TABLE', row_li: [], error: null }).status
    ).toBe('pass')

    expect(
      caseCompare(
        { kind: 'command', tag: 'UPDATE 2' },
        { tag: 'UPDATE 0', row_li: [], error: null }
      ).status
    ).toBe('fail')
    expect(
      caseCompare({ kind: 'command', tag: 'UPDATE 0' }, { tag: '', row_li: [], error: null }).status
    ).toBe('fail')
    expect(
      caseCompare(
        { kind: 'command', tag: 'UPDATE 0' },
        { tag: '', row_li: [], error: { code: '42P01', message: 'missing' } }
      ).status
    ).toBe('fail')
    expect(
      caseCompare(
        { kind: 'command', tag: 'SELECT 1' },
        { tag: 'SELECT 1', row_li: [['1']], error: null }
      ).status
    ).toBe('fail')
  })

  test('matches notice responses and rejects missing notices', () => {
    const expected = {
      kind: 'notice',
      notice_li: ['NOTICE:  return type xfloat4 is only a shell']
    }
    expect(
      caseCompare(expected, {
        notice_li: [
          {
            severity: 'NOTICE',
            code: '00000',
            message: 'return type xfloat4 is only a shell',
            detail: ''
          }
        ],
        error: null
      }).status
    ).toBe('pass')
    expect(caseCompare(expected, { notice_li: [], error: null }).status).toBe('fail')
  })

  test('handles raw error lines, leading notices before errors, raw tab lines, and unknown kinds', () => {
    expect(
      caseCompare(
        { kind: 'raw', line_li: ['ERROR:  bad id'] },
        { error: { code: '42601', message: 'bad id' } }
      ).status
    ).toBe('pass')
    expect(
      caseCompare(
        { kind: 'raw', line_li: ['NOTICE:  heads up', 'ERROR:  bad id'] },
        { error: { code: '42601', message: 'bad id' } }
      ).status
    ).toBe('pass')
    expect(
      caseCompare(
        {
          kind: 'raw',
          line_li: ['WARNING:  deprecated syntax', 'NOTICE:  more detail', 'ERROR:  bad id']
        },
        { error: { code: '42601', message: 'bad id' } }
      ).status
    ).toBe('pass')
    expect(
      caseCompare(
        { kind: 'raw', line_li: ['WARNING:  careful', 'ERROR:  bad id'] },
        { error: null, row_li: [] }
      ).status
    ).toBe('fail')
    expect(
      caseCompare(
        { kind: 'raw', line_li: ['NOTICE:  heads up', 'ERROR:  bad id'] },
        { error: { code: '42601', message: 'different error' } }
      ).status
    ).toBe('fail')
    expect(
      caseCompare({ kind: 'raw', line_li: ['1\t2'] }, { row_li: [['1', '2']], error: null }).status
    ).toBe('pass')
    expect(
      caseCompare(
        { kind: 'raw', line_li: ['NOTICE:  ok', '1\t2'] },
        { notice_li: [{ message: 'ok' }], row_li: [['1', '2']], error: null }
      ).status
    ).toBe('pass')
    expect(caseCompare({ kind: 'unknown_kind' }, { error: null }).status).toBe('skip')
  })
})

describe('stmtResultMerge', () => {
  test('preserves all statement results, merges notices, and tracks the latest tabular result or error', () => {
    const first_notice = { severity: 'WARNING', code: '01000', message: 'bad locale', detail: '' },
      second_notice = { severity: 'NOTICE', code: '00000', message: 'dropped', detail: '' }
    const merged_notice = stmtResultMerge(
      { row_li: [], column_li: [], notice_li: [first_notice], error: null },
      { row_li: [], column_li: [], notice_li: [second_notice], error: null }
    )
    expect(merged_notice.notice_li).toEqual([first_notice, second_notice])
    expect(merged_notice.result_li).toHaveLength(2)

    const merged_rows = stmtResultMerge(
      { row_li: [['3']], column_li: ['?column?'], notice_li: [first_notice], error: null },
      { row_li: [['4']], column_li: ['?column?'], notice_li: [second_notice], error: null }
    )
    expect(merged_rows.row_li).toEqual([['4']])
    expect(merged_rows.result_li.map((item) => item.row_li)).toEqual([[['3']], [['4']]])
    expect(merged_rows.notice_li).toEqual([first_notice, second_notice])

    const merged_empty_select = stmtResultMerge(
      { row_li: [], column_li: ['c'], notice_li: [], error: null },
      { row_li: [], column_li: [], notice_li: [second_notice], error: null }
    )
    expect(merged_empty_select.column_li).toEqual(['c'])
    expect(merged_empty_select.notice_li).toEqual([second_notice])

    const err = { code: '42601', message: 'syntax error' }
    const merged_err = stmtResultMerge(
      { row_li: [['0']], column_li: ['?column?'], notice_li: [first_notice], error: null },
      { row_li: [], column_li: [], notice_li: [second_notice], error: err }
    )
    expect(merged_err.error).toEqual(err)
    expect(merged_err.result_li).toHaveLength(2)
    expect(merged_err.result_li[0].row_li).toEqual([['0']])
    expect(merged_err.result_li[1].error).toEqual(err)
    expect(merged_err.notice_li).toEqual([first_notice, second_notice])
  })

  test('compares every result block in multi-statement batches via raw_result_li', () => {
    const raw_result_li = [
      ' ?column? ',
      '----------',
      '        1',
      '(1 row)',
      '',
      ' ?column? ',
      '----------',
      '        2',
      '(1 row)'
    ]
    const parsed = rawResultBlocksParse(raw_result_li)
    expect(parsed.block_li).toHaveLength(2)

    const s1 = { row_li: [['1']], column_li: ['?column?'], notice_li: [], error: null },
      s2_ok = { row_li: [['2']], column_li: ['?column?'], notice_li: [], error: null },
      s2_bad = { row_li: [['99']], column_li: ['?column?'], notice_li: [], error: null }
    expect(
      caseCompare(
        { kind: 'rows', columns: ['?column?'], row_li: [['1']] },
        stmtResultMerge(s1, s2_ok),
        { raw_result_li }
      ).status
    ).toBe('pass')
    expect(
      caseCompare(
        { kind: 'rows', columns: ['?column?'], row_li: [['1']] },
        stmtResultMerge(s1, s2_bad),
        { raw_result_li }
      ).status
    ).toBe('fail')

    const err_raw = [' f1 ', '----', '  1', '  2', '(2 rows)', '', 'ERROR:  division by zero']
    let actual_with_err = stmtResultMerge(null, {
      row_li: [],
      column_li: [],
      notice_li: [],
      error: null
    })
    actual_with_err = stmtResultMerge(actual_with_err, {
      row_li: [['1'], ['2']],
      column_li: ['f1'],
      notice_li: [],
      error: null
    })
    actual_with_err = stmtResultMerge(actual_with_err, {
      row_li: [],
      column_li: [],
      notice_li: [],
      error: { code: '22012', message: 'division by zero' }
    })
    expect(
      caseCompare({ kind: 'rows', columns: ['f1'], row_li: [['1'], ['2']] }, actual_with_err, {
        raw_result_li: err_raw
      }).status
    ).toBe('pass')
    expect(
      caseCompare(
        { kind: 'rows', columns: ['f1'], row_li: [['1'], ['2']] },
        stmtResultMerge(
          { row_li: [], column_li: [], notice_li: [], error: null },
          { row_li: [['1'], ['2']], column_li: ['f1'], notice_li: [], error: null }
        ),
        { raw_result_li: err_raw }
      ).status
    ).toBe('fail')
  })
})

describe('setupRun', () => {
  const sample_fixture = {
    case_li: [
      { id: 1, kind: 'sql', supported: true, sql: 'CREATE TABLE t1(a int);', statement_count: 1 },
      {
        id: 2,
        kind: 'sql',
        supported: true,
        sql: 'INSERT INTO t1 VALUES (1);',
        statement_count: 1
      },
      { id: 3, kind: 'meta', supported: false, sql: '\\echo skip' }
    ]
  }

  test('returns ok status when all setup statements succeed', async () => {
    let closed = false
    const stat = await setupRun(
      { host: '127.0.0.1', port: 5432, user: 'anydb', password: '', database: 'anydb' },
      {
        fixture: sample_fixture,
        connect: async () => ({
          query: async () => ({ error: null }),
          close: () => {
            closed = true
          }
        })
      }
    )
    expect(closed).toBe(true)
    expect(stat).toEqual({ ok: true, executed: 2, skipped: 1, failed: 0, error_li: [] })
  })

  test('propagates explicit failure and closes connection when setup SQL fails', async () => {
    let closed = false
    let caught = null
    try {
      await setupRun(
        { host: '127.0.0.1', port: 5432, user: 'anydb', password: '', database: 'anydb' },
        {
          fixture: sample_fixture,
          connect: async () => ({
            query: async (sql) =>
              sql.startsWith('INSERT')
                ? { error: { code: '42P01', message: 'relation "t1" does not exist' } }
                : { error: null },
            close: () => {
              closed = true
            }
          })
        }
      )
    } catch (err) {
      caught = err
    }
    expect(closed).toBe(true)
    expect(caught).toBeTruthy()
    expect(caught.message).toContain('test_setup failed')
    expect(caught.setup).toEqual({
      ok: false,
      executed: 2,
      skipped: 1,
      failed: 1,
      error_li: [{ id: 2, code: '42P01', message: 'relation "t1" does not exist' }]
    })
  })
})

describe('setupPlan', () => {
  test('skips standalone setupRun and moves test_setup first when already selected', () => {
    const plan_with_setup = setupPlan([
      { name: 'boolean', schedule: { requires_li: ['test_setup'] } },
      { name: 'test_setup', schedule: { requires_li: [] } },
      { name: 'int4', schedule: { requires_li: ['test_setup'] } }
    ])
    expect(plan_with_setup.needs_setup).toBe(false)
    expect(plan_with_setup.run_li.map((entry) => entry.name)).toEqual([
      'test_setup',
      'boolean',
      'int4'
    ])

    const plan_dependent = setupPlan([
      { name: 'boolean', schedule: { requires_li: ['test_setup'] } }
    ])
    expect(plan_dependent.needs_setup).toBe(true)
    expect(plan_dependent.run_li.map((entry) => entry.name)).toEqual(['boolean'])

    const plan_independent = setupPlan([{ name: 'custom', schedule: { requires_li: [] } }])
    expect(plan_independent.needs_setup).toBe(false)
  })
})

describe('summaryBuild', () => {
  test('aggregates strict/sqlstate pass, fail, skip and rates', () => {
    const summary = summaryBuild([
      {
        suite: 'boolean',
        case_result_li: [
          { status: 'pass', match_kind: 'strict' },
          { status: 'pass', match_kind: 'sqlstate' },
          { status: 'fail', match_kind: 'mismatch' },
          { status: 'skip', match_kind: 'skip' }
        ]
      },
      {
        suite: 'int2',
        case_result_li: [
          { status: 'pass', match_kind: 'strict' },
          { status: 'pass', match_kind: 'strict' }
        ]
      }
    ])
    expect(summary.suite_li[0]).toEqual({
      suite: 'boolean',
      pass: 2,
      pass_strict: 1,
      pass_sqlstate: 1,
      fail: 1,
      skip: 1,
      total: 4,
      executed: 3,
      pass_rate: 2 / 3,
      total_rate: 0.5
    })
    expect(summary.total).toEqual({
      pass: 4,
      pass_strict: 3,
      pass_sqlstate: 1,
      fail: 1,
      skip: 1,
      total: 6,
      executed: 5,
      pass_rate: 0.8,
      total_rate: 4 / 6
    })
  })
})
