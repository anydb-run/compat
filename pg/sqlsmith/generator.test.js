import { beforeAll, describe, expect, test } from 'bun:test'
import { loadModule, parseSync } from 'pgsql-parser'
import { MAX_QUERY_COUNT, SCHEMA_SQL, queryGen, seedListGen } from './generator.js'

beforeAll(async () => {
  await loadModule()
})

describe('sqlsmith deterministic generator', () => {
  test('one seed always produces the same statement list', () => {
    expect(queryGen(42, 40, 4)).toEqual(queryGen(42, 40, 4))
  })

  test('different seeds diverge', () => {
    expect(queryGen(1, 20, 4)).not.toEqual(queryGen(2, 20, 4))
  })

  test('statement count and seed list length are bounded', () => {
    expect(queryGen(7, 9, 3).length).toBe(9)
    expect(queryGen(7, 0, 3).length).toBe(1)
    expect(queryGen(7, MAX_QUERY_COUNT + 5, 3).length).toBe(MAX_QUERY_COUNT)
    expect(seedListGen(10, 3)).toEqual([10, 11, 12])
    expect(seedListGen(10, 0)).toEqual([10])
    expect(seedListGen(10, 10_000).length).toBe(1_000)
  })

  test('every statement is terminated and stays inside the size bound', () => {
    const query_li = queryGen(11, 200, 6)
    for (const sql of query_li) {
      expect(sql.endsWith(';')).toBe(true)
      expect(sql.length).toBeLessThan(65_536)
    }
  })

  test('depth above the cap clamps to the documented maximum', () => {
    expect(queryGen(3, 50, 99)).toEqual(queryGen(3, 50, 8))
    expect(Math.max(...queryGen(3, 50, 8).map((sql) => sql.length))).toBeLessThan(65_536)
  })

  test('the schema fixture declares the three fuzzed relations and secondary indexes', () => {
    for (const table of ['customer', 'orders', 'line_item']) {
      expect(SCHEMA_SQL).toContain(`CREATE TABLE ${table}`)
    }
    expect(SCHEMA_SQL).toContain('CREATE INDEX idx_customer_region_active')
    expect(SCHEMA_SQL).toContain('CREATE INDEX idx_orders_customer_status')
    expect(SCHEMA_SQL).toContain('CREATE INDEX idx_line_item_sku_price')
    expect(() => parseSync(SCHEMA_SQL)).not.toThrow()
  })

  test('generated statements cover indexes, windows, CTEs, DML RETURNING, joins and expressions', () => {
    const joined = queryGen(1, 120, 5).join('\n')
    expect(joined).toContain('ROW_NUMBER() OVER (')
    expect(joined).toContain('SUM(')
    expect(joined).toContain('OVER (')
    expect(joined).toContain('WITH ')
    expect(joined).toContain('INSERT INTO ')
    expect(joined).toContain('UPDATE ')
    expect(joined).toContain('DELETE FROM ')
    expect(joined).toContain(' RETURNING ')
    expect(joined).toContain('ANY($1)')
    expect(joined).toContain('COALESCE(')
    expect(joined).toMatch(/CASE(?:\s+WHEN\s+[\s\S]+?){2,}\s+ELSE\s+/)
    expect(joined).toMatch(/\bJOIN\b[\s\S]+\bJOIN\b/)
    expect(joined).toMatch(/WHERE c\.region =|WHERE o\.customer_id =|WHERE l\.sku =/)
  })

  test('generated statements parse with the PostgreSQL grammar', () => {
    for (const seed of [1, 2, 3, 7]) {
      for (const depth of [0, 3, 6]) {
        for (const sql of queryGen(seed, 30, depth)) {
          expect(() => parseSync(sql)).not.toThrow()
        }
      }
    }
  })
})
