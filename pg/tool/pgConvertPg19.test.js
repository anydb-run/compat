import { beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  PG_ROOT,
  inferSqlstate,
  scanUnits,
  splitStatements
} from './pgConvert.js'

const FIXTURE_PATH = join(
  import.meta.dirname,
  'pg_fixture',
  'regress',
  'insert_conflict.json'
)

let suite = null

beforeAll(() => {
  suite = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'))
})

const doSelectLi = () =>
  suite.case_li.filter((item) => /on conflict[\s\S]*do select/i.test(item.sql))

describe('PostgreSQL 19 SQLSTATE resolution', () => {
  test('DO SELECT messages map to the official codes', () => {
    expect(
      inferSqlstate('ERROR:  ON CONFLICT DO SELECT requires a RETURNING clause')
    ).toBe('42601')
    expect(
      inferSqlstate(
        'ERROR:  ON CONFLICT DO SELECT not supported with exclusion constraints'
      )
    ).toBe('42809')
    expect(
      inferSqlstate(
        'ERROR:  ON CONFLICT DO SELECT command cannot affect row a second time'
      )
    ).toBe('21000')
    expect(
      inferSqlstate(
        'ERROR:  there is no unique or exclusion constraint matching the ON CONFLICT specification'
      )
    ).toBe('42P10')
    expect(
      inferSqlstate(
        'ERROR:  duplicate key value violates unique constraint "x"'
      )
    ).toBe('23505')
  })

  test('severity disambiguates shared templates', () => {
    expect(inferSqlstate('ERROR:  role "x" does not exist')).toBe('42704')
    expect(inferSqlstate('FATAL:  role "x" does not exist')).toBe('28000')
    expect(
      inferSqlstate('ERROR:  invalid input syntax for type integer: "x"')
    ).toBe('22P02')
  })
})

describe('insert_conflict fixture', () => {
  test('every DO SELECT unit carries parser and error metadata', () => {
    const case_li = doSelectLi()
    expect(case_li.length).toBeGreaterThanOrEqual(30)
    for (const item of case_li) {
      for (const key of [
        'sql',
        'expected',
        'feature_li',
        'sqlstate',
        'error_message',
        'error_detail',
        'error_hint',
        'expect_kind',
        'stmt_kind',
        'ast_ok',
        'ast_fallback'
      ])
        expect(item).toHaveProperty(key)
      expect(item.feature_li).toContain('on_conflict_do_select')
      expect(item.ast_ok).toBe(false)
      expect(item.ast_fallback).toBe(true)
      expect(item.sqlstate).toMatch(/^[0-9A-Z]{5}$/)
    }
  })

  test('every DO SELECT statement in the SQL source is represented', () => {
    const sql_text = readFileSync(
        join(PG_ROOT, 'src/test/regress/sql/insert_conflict.sql'),
        'utf8'
      ),
      source_li = scanUnits(sql_text)
        .flatMap((unit) =>
          unit.type === 'meta' ? [] : splitStatements(unit.sql ?? '')
        )
        .filter((sql) => /on conflict[\s\S]*do select/i.test(sql)),
      fixture_li = suite.case_li.flatMap((item) =>
        (item.statement_li ?? []).filter((sql) =>
          /on conflict[\s\S]*do select/i.test(sql)
        )
      )
    expect(source_li.length).toBeGreaterThanOrEqual(30)
    expect(fixture_li.length).toBe(source_li.length)
    for (const sql of source_li) {
      const hit = suite.case_li.find((item) =>
        (item.statement_li ?? []).includes(sql)
      )
      expect(hit).toBeTruthy()
      expect(hit.feature_li).toContain('on_conflict_do_select')
      expect(hit.sqlstate).toMatch(/^[0-9A-Z]{5}$/)
      expect(hit).toHaveProperty('error_message')
    }
  })

  test('captures the exact error codes emitted by PostgreSQL 19', () => {
    const error_map = new Map(
      doSelectLi()
        .filter((item) => item.expect_kind === 'error')
        .map((item) => [item.error_message, item.sqlstate])
    )
    expect(
      error_map.get('ON CONFLICT DO SELECT requires a RETURNING clause')
    ).toBe('42601')
    expect(
      error_map.get(
        'ON CONFLICT DO SELECT command cannot affect row a second time'
      )
    ).toBe('21000')
    expect(
      error_map.get(
        'there is no unique or exclusion constraint matching the ON CONFLICT specification'
      )
    ).toBe('42P10')
    expect(
      error_map.get(
        'duplicate key value violates unique constraint "namedconstraint2_b_nnd"'
      )
    ).toBe('23505')
  })

  test('tags locking variants and RETURNING old/new', () => {
    const key_share = doSelectLi().find((item) =>
        /do select for key share/i.test(item.sql)
      ),
      old_new = doSelectLi().find((item) =>
        /returning old, new/i.test(item.sql)
      )
    expect(key_share.feature_li).toContain(
      'on_conflict_do_select_for_key_share'
    )
    expect(old_new.feature_li).toContain('returning_old_new')
  })

  test('PostgreSQL 18 syntax keeps the AST result', () => {
    const plain = suite.case_li.find(
      (item) =>
        /^insert into/i.test(item.sql) &&
        !/do select/i.test(item.sql) &&
        item.expect_kind !== 'error'
    )
    expect(plain.ast_ok).toBe(true)
    expect(plain.ast_fallback).toBe(false)
    expect(plain.stmt_kind).toBe('insert')
    expect(plain.feature_li).toContain('insert')
  })

  test('DETAIL and HINT text is stripped of its prefix', () => {
    const detail = suite.case_li.find((item) =>
        item.error_detail?.includes('already exists')
      ),
      hint = suite.case_li.find((item) => item.error_hint)
    expect(detail.error_detail).toContain('already exists')
    expect(hint.error_hint).toContain('ON CONFLICT')
  })

  test('DDL and COPY units are tagged for downstream generation', () => {
    const ddl = suite.case_li.find((item) => /^create table/i.test(item.sql)),
      ddl_meta = suite.case_li.find((item) => item.kind === 'meta')
    expect(ddl.feature_li).toContain('ddl')
    expect(ddl.stmt_kind).toBe('create')
    if (ddl_meta) expect(ddl_meta.feature_li).toEqual(['meta'])
  })
})
