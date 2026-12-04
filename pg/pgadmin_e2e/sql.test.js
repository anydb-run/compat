import { describe, expect, test } from 'bun:test'
import {
  conninfoBuild,
  copyCsvSql,
  dropSubscriptionSql,
  keysetPageSql,
  orderedSelectSql,
  quoteConninfo,
  quoteIdent,
  quoteLiteral,
  quoteQualified,
  tableColumnsSql,
  tablePkParse,
  tablePkSql,
  viewColumnSql
} from './sql.js'

describe('identifier and literal quoting', () => {
  test('doubles quotes inside identifiers', () => {
    expect(quoteIdent('a"b')).toBe('"a""b"')
    expect(quoteQualified('public.weird.name')).toBe('"public"."weird"."name"')
    expect(quoteQualified('a"b.c')).toBe('"a""b"."c"')
  })

  test('doubles quotes inside literals', () => {
    expect(quoteLiteral("x'y")).toBe("'x''y'")
    expect(quoteLiteral(null)).toBe('NULL')
  })

  test('escapes libpq conninfo values', () => {
    expect(quoteConninfo("a'b")).toBe("'a\\'b'")
    expect(quoteConninfo('a\\b')).toBe("'a\\\\b'")
    const text = conninfoBuild({
      host: 'h',
      port: 5432,
      dbname: 'd',
      user: 'u',
      password: "p'w",
      sslmode: 'disable',
      application_name: 'app'
    })
    expect(text).toContain("host='h'")
    expect(text).toContain("password='p\\'w'")
    expect(text).toContain('sslmode=disable')
    expect(text).toContain("application_name='app'")
  })
})

describe('relation SQL', () => {
  test('keyset pages use a tuple and quote every name', () => {
    expect(keysetPageSql('public.orders', ['id'], 100, null)).toBe(
      'SELECT * FROM "public"."orders" ORDER BY "id" LIMIT 100'
    )
    expect(keysetPageSql('t', ['a', 'b'], 10, ['1', "x'y"])).toBe(
      'SELECT * FROM "t" WHERE ("a", "b") > (\'1\', \'x\'\'y\') ORDER BY "a", "b" LIMIT 10'
    )
    expect(keysetPageSql('t', ['id'], 10, null, ['id', 'v'])).toBe(
      'SELECT "id", "v" FROM "t" ORDER BY "id" LIMIT 10'
    )
  })

  test('ordered select names columns explicitly', () => {
    expect(orderedSelectSql('s.t', ['b', 'a'], ['a'])).toBe(
      'SELECT "b", "a" FROM "s"."t" ORDER BY "a"'
    )
  })

  test('COPY wraps the select', () => {
    expect(copyCsvSql('SELECT 1')).toBe(
      'COPY (SELECT 1) TO STDOUT WITH (FORMAT csv)'
    )
  })

  test('catalog SQL targets the requested relation', () => {
    expect(tableColumnsSql('public.t')).toContain(
      'attrelid = \'"public"."t"\'::regclass'
    )
    expect(tablePkSql('public.t')).toContain('i.indisprimary')
    expect(tablePkSql('public.t')).toContain('indkey::text')
    expect(
      tablePkParse([
        ['1', 'a', '2 1'],
        ['2', 'b', '2 1'],
        ['3', 'c', '2 1']
      ])
    ).toEqual(['b', 'a'])
    expect(tablePkParse([])).toEqual([])
    expect(viewColumnSql('pg_stat_gssapi')).toContain(
      "'pg_catalog.pg_stat_gssapi'::regclass"
    )
  })

  test('drop statements are idempotent', () => {
    expect(dropSubscriptionSql('s')).toBe('DROP SUBSCRIPTION IF EXISTS "s"')
  })
})
