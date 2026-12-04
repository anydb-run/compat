import { beforeAll, describe, expect, test } from 'bun:test'
import { loadModule, parseSync } from 'pgsql-parser'
import {
  MAX_CASE_COUNT,
  ORACLE_LI,
  SCHEMA_SQL,
  TABLE_LI,
  caseGen,
  pqsBuild,
  seedListGen
} from './generator.js'

beforeAll(async () => {
  await loadModule()
})

const caseSql = (test_case) => {
  if (test_case.kind === 'pqs') {
    const built = pqsBuild(test_case, {
      c0: '0',
      c1: '2',
      c2: 'ab',
      c3: 't',
      c4: '1.50',
      c5: '7'
    })
    return built === null ? [] : [built.query, built.containment]
  }
  if (test_case.partition_li) return [test_case.original, ...test_case.partition_li]
  return [test_case.optimized, test_case.unoptimized]
}

describe('sqlancer deterministic generator', () => {
  test('one seed always produces the same case list', () => {
    expect(caseGen(42, 40, 'mixed')).toEqual(caseGen(42, 40, 'mixed'))
  })

  test('different seeds diverge', () => {
    expect(caseGen(1, 20, 'mixed')).not.toEqual(caseGen(2, 20, 'mixed'))
  })

  test('case count and seed list length are bounded', () => {
    expect(caseGen(7, 9, 'mixed').length).toBe(9)
    expect(caseGen(7, 0, 'mixed').length).toBe(1)
    expect(caseGen(7, MAX_CASE_COUNT + 5, 'mixed').length).toBe(MAX_CASE_COUNT)
    expect(seedListGen(10, 3)).toEqual([10, 11, 12])
    expect(seedListGen(10, 0)).toEqual([10])
    expect(seedListGen(10, 10_000).length).toBe(1_000)
  })

  test('an explicit oracle only emits its own cases', () => {
    for (const kind of ['norec', 'tlp', 'pqs']) {
      const kind_li = new Set(caseGen(9, 60, kind).map((test_case) => test_case.kind))
      expect([...kind_li].every((item) => item.startsWith(kind))).toBe(true)
    }
    expect(ORACLE_LI).toEqual(['norec', 'tlp', 'pqs'])
  })

  test('every TLP case carries exactly three partitions', () => {
    for (const test_case of caseGen(3, 100, 'tlp')) {
      expect(test_case.partition_li).toHaveLength(3)
    }
  })

  test('the schema fixture declares the three fuzzed relations', () => {
    for (const table of TABLE_LI) {
      expect(SCHEMA_SQL).toContain(`CREATE TABLE sqlancer.${table.name}`)
    }
  })

  test('PQS cases materialize a self-contained pivot query', () => {
    for (const test_case of caseGen(5, 40, 'pqs')) {
      const [query, containment] = caseSql(test_case)
      expect(query).toContain('WHERE')
      expect(containment).toContain('count(*)')
      expect(containment).toContain('t0e0')
    }
  })

  test('generated statements parse with the PostgreSQL grammar', () => {
    for (const seed of [1, 2, 3]) {
      for (const test_case of caseGen(seed, 20, 'mixed')) {
        for (const sql of caseSql(test_case)) {
          expect(() => parseSync(sql)).not.toThrow()
        }
      }
    }
  })

  test('every case SQL stays inside the size bound', () => {
    for (const sql of caseGen(11, 200, 'mixed').flatMap(caseSql)) {
      expect(sql.length).toBeLessThan(65_536)
    }
  })
})
