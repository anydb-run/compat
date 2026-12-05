import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cfgBuild } from './db.js'
import {
  DEFAULT_BIN,
  DEFAULT_HOST,
  daemonEnsure,
  daemonStop,
  freePort
} from './daemon.js'
import {
  ADMIN_PUB,
  ADMIN_RELATION,
  ADMIN_SUB,
  EXPLAIN_JSON_SQL,
  EXPLAIN_TIKV_SQL,
  columnNodeSql,
  databaseNodeSql,
  indexNodeSql,
  missingNameLi,
  pgadminRun,
  publicationTableSql,
  setupSqlLi,
  sqlScalar,
  subscriptionPropertySql
} from './pgadmin_spec.js'

describe('result helpers', () => {
  test('missingNameLi reads the requested result column', () => {
    const row_li = [
      ['1', 'id'],
      ['2', 'label']
    ]
    expect(missingNameLi(row_li, ['id'], 1)).toEqual([])
    expect(missingNameLi(row_li, ['id', 'amount'], 1)).toEqual(['amount'])
    expect(missingNameLi([], ['id'], 1)).toEqual(['id'])
  })

  test('sqlScalar trims psql output and tolerates missing values', () => {
    expect(sqlScalar(' 19.0 \n')).toBe('19.0')
    expect(sqlScalar(undefined)).toBe('')
    expect(sqlScalar(null)).toBe('')
  })
})

describe('pgAdmin catalog SQL', () => {
  test('database and column queries follow the pgAdmin templates', () => {
    const database_sql = databaseNodeSql(),
      column_sql = columnNodeSql()
    expect(database_sql).toContain('pg_catalog.pg_database')
    expect(database_sql).toContain('has_database_privilege')
    expect(column_sql).toContain('attrelid')
    expect(column_sql).toContain('format_type')
    expect(column_sql).toContain('attgenerated')
    expect(column_sql).toContain(ADMIN_RELATION)
  })

  test('constraint-backed indexes stay out of the tree, plain indexes stay in', () => {
    const sql = indexNodeSql()
    expect(sql).toContain('pg_catalog.pg_index')
    expect(sql).toContain('con.conname IS NULL')
    expect(sql).toContain('pg_catalog.pg_depend')
  })

  test('publication tables keep their schema qualifier', () => {
    expect(publicationTableSql(ADMIN_PUB)).toContain("pubname = 'pgadmin_e2e_pub'")
  })

  test('Explain SQL covers the native and TIKV forms', () => {
    expect(EXPLAIN_JSON_SQL).toStartWith('EXPLAIN (FORMAT JSON)')
    expect(EXPLAIN_TIKV_SQL).toContain('ANALYZE')
    expect(EXPLAIN_TIKV_SQL).toContain('TIKV')
  })
})

describe('fixture DDL and subscription checks', () => {
  test('creates the object-tree fixture and an inspectable subscription', () => {
    const text = setupSqlLi().join('\n')
    expect(text).toContain('CREATE TYPE')
    expect(text).toContain('CREATE TABLE')
    expect(text).toContain('CREATE INDEX')
    expect(text).toContain('CREATE PUBLICATION')
    expect(text).toContain('CREATE TRIGGER')
    expect(text).toContain('CREATE SUBSCRIPTION')
    expect(text).toContain('connect = false')
    expect(text).toContain('create_slot = false')
    expect(text).toContain(`FOR TABLE "public"."pgadmin_e2e_item"`)
  })

  test('subscription properties avoid the unexposed owner join', () => {
    const sql = subscriptionPropertySql(ADMIN_SUB)
    expect(sql).toContain('subpublications')
    expect(sql).not.toContain('pg_roles')
  })
})

describe('live direct pgAdmin suite', () => {
  test(
    'passes every catalog, explain and subscription check on a fresh anydbd',
    async () => {
      const host = DEFAULT_HOST,
        port = freePort(host),
        password = process.env.ANYDB_PASSWORD ?? 'anydb',
        log_path = join(
          tmpdir(),
          `anydb-pgadmin-test-${process.pid}-${port}.log`
        ),
        ensured = await daemonEnsure({
          host,
          port,
          build: !existsSync(DEFAULT_BIN),
          start: true,
          password,
          log_path
        })
      try {
        const cfg = cfgBuild({
          ...process.env,
          ANYDBD_KIND: 'host',
          ANYDBD_HOST: host,
          ANYDBD_PORT: String(port),
          ANYDBD_USER: 'anydb',
          ANYDBD_PASSWORD: password,
          ANYDBD_DB: 'anydb'
        })
        cfg.admin.log_file = ensured.log_path
        cfg.admin.log_offset = 0
        const report = await pgadminRun(cfg)
        if (!report.ok)
          console.error(
            report.error ??
              report.checks
                .filter((item) => !item.ok)
                .map((item) => `${item.id}: ${item.detail}`)
                .join('\n')
          )
        expect(report.error).toBeUndefined()
        expect(report.checks.length).toBeGreaterThan(20)
        expect(report.checks.every((item) => item.ok)).toBe(true)
        expect(report.ok).toBe(true)
      } finally {
        await daemonStop(ensured.daemon)
      }
    },
    300000
  )
})
