import { beforeAll, describe, expect, test } from 'bun:test'
import { loadModule, parseSync } from 'pgsql-parser'
import {
  MAX_QUERY_COUNT,
  SCHEMA_SQL,
  queryGen,
  seedListGen
} from './generator.js'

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
    expect(
      Math.max(...queryGen(3, 50, 8).map((sql) => sql.length))
    ).toBeLessThan(65_536)
  })

  test('the schema fixture declares the three fuzzed relations', () => {
    for (const table of ['customer', 'orders', 'line_item']) {
      expect(SCHEMA_SQL).toContain(`CREATE TABLE ${table}`)
    }
  })

  test('generated statements parse with the PostgreSQL grammar', () => {
    for (const seed of [1, 2, 3]) {
      for (const sql of queryGen(seed, 12, 4)) {
        expect(() => parseSync(sql)).not.toThrow()
      }
    }
  })
})
