import { describe, expect, test } from 'bun:test'
import { HASH_SIP24 } from './canonical.js'
import {
  chunkValidate,
  compareTable,
  compareTableKeyset,
  tableMetaLoad
} from './verify.js'

const csvCell = (value) => {
    if (value === null) return ''
    if (value === '') return '""'
    return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
  },
  csvText = (row_li) =>
    row_li.length === 0
      ? ''
      : row_li.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n',
  numericType = (type) =>
    /^(smallint|integer|bigint|int2|int4|int8|oid|u8|u16|u32|u64|numeric|decimal|real|double|float)/i.test(
      type
    ),
  compareCell = (left, right, type) => {
    if (numericType(type)) {
      const left_num = Number(left),
        right_num = Number(right)
      if (Number.isFinite(left_num) && Number.isFinite(right_num))
        return left_num - right_num
    }
    return left < right ? -1 : left > right ? 1 : 0
  },
  parseKeyList = (text) =>
    [...text.matchAll(/'((?:[^']|'')*)'/g)].map((match) =>
      match[1].replaceAll("''", "'")
    ),
  fakeTarget = (label, column_li, pk_li, row_li) => {
    const columnAt = (name) => column_li.findIndex(([col]) => col === name),
      pkValueLi = (row) => pk_li.map((name) => row[columnAt(name)]),
      pkCompare = (left, right) => {
        for (let index = 0; index < pk_li.length; ++index) {
          const type = column_li[columnAt(pk_li[index])][1],
            cmp = compareCell(left[index], right[index], type)
          if (cmp !== 0) return cmp
        }
        return 0
      },
      sorted = [...row_li].sort((left, right) =>
        pkCompare(pkValueLi(left), pkValueLi(right))
      )
    return {
      label,
      execRows: async (sql) => {
        if (sql.includes('format_type'))
          return column_li.map(([name, type]) => [name, type])
        if (sql.includes('pg_index')) {
          const indkey = pk_li
              .map((name) => column_li.findIndex(([col]) => col === name) + 1)
              .join(' '),
            rows = []
          column_li.forEach(([name], index) => {
            rows.push([String(index + 1), name, indkey])
          })
          return rows
        }
        return []
      },
      // Implements the keyset page the verifier issues: filter rows strictly
      // greater than the cursor tuple, then apply LIMIT. This genuinely walks
      // pages instead of replaying the first one.
      exec: async (sql) => {
        let rows = sorted
        const where = /WHERE\s+(.+?)\s+>\s+(.+?)\s+ORDER BY/is.exec(sql)
        if (where) {
          const cursor = parseKeyList(where[2])
          if (cursor.length !== pk_li.length)
            throw new Error(`fakeTarget: unparsable cursor in ${sql}`)
          rows = rows.filter((row) => pkCompare(pkValueLi(row), cursor) > 0)
        }
        // The page SQL is wrapped in `COPY (...) TO STDOUT`, so LIMIT is not
        // the last token.
        const limit = /LIMIT\s+(\d+)/i.exec(sql)
        if (limit) rows = rows.slice(0, Number(limit[1]))
        return csvText(rows)
      },
      stream: async function* () {
        yield Buffer.from(csvText(sorted))
      }
    }
  },
  COLUMNS = [
    ['id', 'bigint'],
    ['amount', 'numeric(20,4)'],
    ['note', 'text']
  ],
  rowLi = (count) =>
    Array.from({ length: count }, (_, index) => [
      String(index + 1),
      `${index + 1}.0000`,
      `n${index + 1}`
    ])

describe('table metadata', () => {
  test('loads columns and the primary-key order', async () => {
    const meta = await tableMetaLoad(
      fakeTarget('t', COLUMNS, ['id'], []),
      'public.t'
    )
    expect(meta.column_li).toEqual([
      { name: 'id', type: 'bigint' },
      { name: 'amount', type: 'numeric(20,4)' },
      { name: 'note', type: 'text' }
    ])
    expect(meta.pk_li).toEqual(['id'])
  })

  test('rejects a table without a primary key', async () => {
    await expect(
      tableMetaLoad(fakeTarget('t', COLUMNS, [], []), 'public.t')
    ).rejects.toThrow('no primary key')
  })
})

describe('chunk validation', () => {
  test('accepts positive integers from numbers and numeric strings', () => {
    expect(chunkValidate(undefined)).toBe(2000)
    expect(chunkValidate(1)).toBe(1)
    expect(chunkValidate('2000')).toBe(2000)
    expect(chunkValidate(' 7 ')).toBe(7)
  })

  test('rejects NaN, non-numbers, floats and non-positive values', () => {
    for (const value of [NaN, Infinity, 0, -1, 1.5, '1.5', '', '  ', 'abc'])
      expect(() => chunkValidate(value)).toThrow(
        'chunk must be a positive integer'
      )
  })

  test('compareTable and compareTableKeyset reject a bad chunk before SQL', async () => {
    const target = fakeTarget('src', COLUMNS, ['id'], rowLi(1))
    await expect(
      compareTable(target, target, 'public.t', { chunk: 0 })
    ).rejects.toThrow('chunk must be a positive integer')
    await expect(
      compareTableKeyset(target, target, 'public.t', { chunk: 'abc' })
    ).rejects.toThrow('chunk must be a positive integer')
  })
})

describe('compareTable', () => {
  test('matches identical tables and reports the row count', async () => {
    const rows = [
        ['1', '1.5000', 'a'],
        ['2', '2.0000', 'b'],
        ['3', null, 'c,with,commas']
      ],
      result = await compareTable(
        fakeTarget('src', COLUMNS, ['id'], rows),
        fakeTarget('dst', COLUMNS, ['id'], rows),
        'public.t',
        { chunk: 2 }
      )
    expect(result.ok).toBe(true)
    expect(result.rows).toBe(3)
    expect(result.chunks).toBe(2)
  })

  test('numeric scale differences hash identically', async () => {
    const source = [['1', '1.5000', 'a']],
      target = [['1', '1.5', 'a']],
      result = await compareTable(
        fakeTarget('src', COLUMNS, ['id'], source),
        fakeTarget('dst', COLUMNS, ['id'], target),
        'public.t'
      )
    expect(result.ok).toBe(true)
  })

  test('reports the first differing row', async () => {
    const source = [
        ['1', '1.0000', 'a'],
        ['2', '2.0000', 'b'],
        ['3', '3.0000', 'c']
      ],
      target = [
        ['1', '1.0000', 'a'],
        ['2', '2.0000', 'WRONG'],
        ['3', '3.0000', 'c']
      ],
      result = await compareTable(
        fakeTarget('src', COLUMNS, ['id'], source),
        fakeTarget('dst', COLUMNS, ['id'], target),
        'public.t',
        { chunk: 2, algorithm: HASH_SIP24 }
      )
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('content differs at row 2')
    expect(result.detail).toContain('WRONG')
  })

  test('detects a chunk-boundary difference', async () => {
    const source = [
        ['1', '1.0000', 'a'],
        ['2', '2.0000', 'b'],
        ['3', '3.0000', 'c']
      ],
      target = [
        ['1', '1.0000', 'a'],
        ['2', '2.0000', 'b'],
        ['3', '3.0000', 'DIFFERENT']
      ],
      result = await compareTable(
        fakeTarget('src', COLUMNS, ['id'], source),
        fakeTarget('dst', COLUMNS, ['id'], target),
        'public.t',
        { chunk: 2 }
      )
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('chunk 1')
  })

  test('detects row count differences', async () => {
    const result = await compareTable(
      fakeTarget('src', COLUMNS, ['id'], [['1', '1.0000', 'a']]),
      fakeTarget(
        'dst',
        COLUMNS,
        ['id'],
        [
          ['1', '1.0000', 'a'],
          ['2', '2.0000', 'b']
        ]
      ),
      'public.t'
    )
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('ended early')
  })

  test('matches two empty tables', async () => {
    const result = await compareTable(
      fakeTarget('src', COLUMNS, ['id'], []),
      fakeTarget('dst', COLUMNS, ['id'], []),
      'public.t'
    )
    expect(result.ok).toBe(true)
    expect(result.rows).toBe(0)
  })
})

describe('compareTableKeyset', () => {
  test('walks every keyset page instead of replaying the first', async () => {
    const rows = rowLi(5),
      result = await compareTableKeyset(
        fakeTarget('src', COLUMNS, ['id'], rows),
        fakeTarget('dst', COLUMNS, ['id'], rows),
        'public.t',
        { chunk: 2 }
      )
    expect(result.ok).toBe(true)
    expect(result.rows).toBe(5)
    expect(result.chunks).toBe(3)
  })

  test('compares one bounded page', async () => {
    const rows = [
        ['1', '1.5000', 'a'],
        ['2', '2.5000', 'b']
      ],
      result = await compareTableKeyset(
        fakeTarget('src', COLUMNS, ['id'], rows),
        fakeTarget('dst', COLUMNS, ['id'], rows),
        'public.t',
        { chunk: 10 }
      )
    expect(result.ok).toBe(true)
    expect(result.rows).toBe(2)
  })

  test('detects a mismatch on a later page', async () => {
    const source = rowLi(5),
      target = rowLi(5)
    target[3][2] = 'WRONG'
    const result = await compareTableKeyset(
      fakeTarget('src', COLUMNS, ['id'], source),
      fakeTarget('dst', COLUMNS, ['id'], target),
      'public.t',
      { chunk: 2 }
    )
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('content differs')
    expect(result.detail).toContain('WRONG')
  })

  test('detects a page-level mismatch', async () => {
    const result = await compareTableKeyset(
      fakeTarget('src', COLUMNS, ['id'], [['1', '1.5000', 'a']]),
      fakeTarget('dst', COLUMNS, ['id'], [['1', '9.5000', 'a']]),
      'public.t',
      { chunk: 10 }
    )
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('content differs')
  })

  test('supports composite primary keys', async () => {
    const columns = [
        ['k1', 'bigint'],
        ['k2', 'bigint'],
        ['v', 'text']
      ],
      rows = [
        ['1', '1', 'a'],
        ['1', '2', 'b'],
        ['2', '1', 'c'],
        ['2', '2', 'd'],
        ['3', '1', 'e']
      ],
      result = await compareTableKeyset(
        fakeTarget('src', columns, ['k1', 'k2'], rows),
        fakeTarget('dst', columns, ['k1', 'k2'], rows),
        'public.t',
        { chunk: 2 }
      )
    expect(result.ok).toBe(true)
    expect(result.rows).toBe(5)
    expect(result.chunks).toBe(3)
  })
})
