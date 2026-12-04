import { describe, expect, test } from 'bun:test'
import { cfgBuild } from './db.js'
import {
  IN_PUB,
  IN_SLOT,
  IN_SUB,
  OUT_PUB,
  OUT_SLOT,
  OUT_SUB,
  SCHEMA_BI,
  biTableDdl,
  dmlSqlLi,
  inTableLi,
  outTableLi,
  pubCreateSql,
  replRun,
  schemaDdl,
  seedSqlLi,
  subCreateSql
} from './repl_verify.js'

describe('replication DDL', () => {
  test('both directions build identical table shapes', () => {
    const out = schemaDdl('repl_e2e_out').join('\n'),
      inside = schemaDdl('repl_e2e_in').join('\n')
    expect(out).toContain('big u64')
    expect(out).toContain('v vector')
    expect(out).toContain('PRIMARY KEY (order_id, line_no)')
    expect(out).not.toContain('GENERATED')
    expect(inside.replaceAll('repl_e2e_in', 'repl_e2e_out')).toBe(out)
    expect(biTableDdl().join('\n')).toContain('origin text NOT NULL')
    expect(SCHEMA_BI).toBe('repl_e2e_bi')
  })

  test('publication names every configured table', () => {
    const sql = pubCreateSql(OUT_PUB, outTableLi())
    expect(sql).toStartWith('CREATE PUBLICATION "repl_e2e_out_pub" FOR TABLE ')
    expect(sql).toContain('"repl_e2e_out"."orders"')
    expect(sql).toContain('"repl_e2e_out"."sync_d"')
    expect(inTableLi().length).toBe(outTableLi().length)
  })

  test('subscription enables the initial copy and names its slot', () => {
    const sql = subCreateSql(
      OUT_SUB,
      "host='anydbd' port=5432 user='anydb'",
      OUT_PUB,
      OUT_SLOT
    )
    expect(sql).toContain('copy_data = true')
    expect(sql).toContain("slot_name = 'repl_e2e_out_slot'")
    expect(sql).toContain('PUBLICATION "repl_e2e_out_pub"')
    expect(IN_SUB).not.toBe(OUT_SUB)
    expect(IN_PUB).not.toBe(OUT_PUB)
    expect(IN_SLOT).not.toBe(OUT_SLOT)
  })
})

describe('seed and mixed DML workload', () => {
  test('seed includes nulls, NaN, -0, trailing-zero numerics and extension types', () => {
    const text = seedSqlLi('repl_e2e_out', 100).join('\n')
    expect(text).toContain("'NaN'::float8")
    expect(text).toContain("'-0'::float8")
    expect(text).toContain('(g::numeric)::u64')
    expect(text).toContain('::vector')
    expect(text).toContain('THEN NULL ELSE')
    expect(text).toContain('FROM generate_series')
    expect(text).toContain('::jsonb')
    expect(text).toContain("decode(lpad(to_hex(g), 16, '0'), 'hex')")
  })

  test('mixed DML covers INSERT, UPDATE, DELETE and TRUNCATE', () => {
    const sql_li = dmlSqlLi('repl_e2e_out', 50000),
      text = sql_li.join('\n')
    expect(sql_li.length).toBeGreaterThanOrEqual(12)
    for (const verb of ['INSERT INTO', 'UPDATE ', 'DELETE FROM', 'TRUNCATE '])
      expect(text).toContain(verb)
    expect(text).toContain("'18446744073709551615'::u64")
    expect(text).toContain("'[1,2,3]'::vector")
    expect(text).toContain('line_no = line_no + 1000')
    expect(text).toContain("'-0'::float8")
    expect(text).toContain('1.5000')
  })

  test('the DML budget scales generated row counts', () => {
    const small = dmlSqlLi('s', 1000).join('\n'),
      large = dmlSqlLi('s', 50000).join('\n')
    expect(small).not.toBe(large)
    expect(large).toContain('generate_series(1, 15000)')
  })
})

describe('live replication suite', () => {
  test.skipIf(process.env.PG_E2E_LIVE !== '1')(
    'outbound, inbound and zero-loopback converge',
    async () => {
      const cfg = cfgBuild(process.env),
        report = await replRun(cfg)
      expect(report.pg_log_error_li).toEqual([])
      expect(report.outbound.ok).toBe(true)
      expect(report.inbound.ok).toBe(true)
      expect(report.bidirectional.ok).toBe(true)
      expect(report.ok).toBe(true)
    },
    300000
  )
})
