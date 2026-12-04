import { describe, expect, test } from 'bun:test'
import {
  SERVER_VERSION,
  SERVER_VERSION_NUM,
  VIEW_REQUIRED_COLUMNS,
  pg19CheckLi
} from './pg19.js'

const checkById = (id) =>
  pg19CheckLi('public.e2e_gui').find((item) => item.id === id)

describe('PG 19 metadata assertion list', () => {
  test('has the version, catalog views and generated/not-null checks', () => {
    const id_li = pg19CheckLi().map((item) => item.id)
    for (const id of [
      'server_version',
      'server_version_num',
      'pg_stat_gssapi',
      'pg_user',
      'pg_stat_all_tables',
      'pg_statio_all_tables',
      'pg_statio_all_indexes',
      'pg_statio_all_sequences',
      'pg_constraint.contype=n',
      'pg_attribute.attgenerated',
      'pg_class.relallfrozen'
    ])
      expect(id_li).toContain(id)
    expect(pg19CheckLi().length).toBeGreaterThanOrEqual(12)
  })

  test('version checks accept exactly 19.0 / 190000', () => {
    expect(checkById('server_version').check([['19.0']]).ok).toBe(true)
    expect(checkById('server_version').check([['18.4']]).ok).toBe(false)
    expect(checkById('server_version_num').check([['190000']]).ok).toBe(true)
    expect(SERVER_VERSION).toBe('19.0')
    expect(SERVER_VERSION_NUM).toBe('190000')
  })

  test('catalog view checks require the documented columns', () => {
    for (const [view, required_li] of Object.entries(VIEW_REQUIRED_COLUMNS)) {
      const rows = required_li.map((name) => [name])
      expect(checkById(view).check(rows).ok).toBe(true)
      const missing = required_li.slice(1).map((name) => [name])
      const result = checkById(view).check(missing)
      expect(result.ok).toBe(false)
      expect(result.detail).toContain(required_li[0])
    }
  })

  test('catalog object checks require at least one matching row', () => {
    for (const id of [
      'pg_constraint.contype=n',
      'pg_attribute.attgenerated',
      'pg_class.relallfrozen'
    ]) {
      expect(checkById(id).check([['1']]).ok).toBe(true)
      expect(checkById(id).check([['0']]).ok).toBe(false)
      expect(checkById(id).check([['not-a-number']]).ok).toBe(false)
    }
  })

  test('SQL is scoped to the target relation', () => {
    expect(checkById('pg_constraint.contype=n').sql).toContain(
      "'public.e2e_gui'::regclass"
    )
    expect(checkById('pg_class.relallfrozen').sql).toContain(
      "relname = 'e2e_gui'"
    )
    expect(checkById('pg_attribute.attgenerated').sql).toContain(
      "attgenerated IN ('s', 'v')"
    )
  })
})
