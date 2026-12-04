// PostgreSQL 19 metadata assertions used by the pgAdmin and replication E2E.
//
// Each check is a SQL statement plus a validator over `psql -tA` rows. The
// validators are pure so the unit tests run without a server.

import { quoteLiteral, tablePkSql, viewColumnSql } from './sql.js'

export const SERVER_VERSION = '19.0',
  SERVER_VERSION_NUM = '190000',
  VIEW_REQUIRED_COLUMNS = {
    pg_stat_gssapi: [
      'pid',
      'gss_authenticated',
      'principal',
      'encrypted',
      'credentials_delegated'
    ],
    pg_user: [
      'usename',
      'usesysid',
      'usecreatedb',
      'usesuper',
      'userepl',
      'usebypassrls',
      'passwd',
      'valuntil',
      'useconfig'
    ],
    pg_stat_all_tables: [
      'relid',
      'schemaname',
      'relname',
      'seq_scan',
      'seq_tup_read',
      'idx_scan',
      'idx_tup_fetch',
      'n_tup_ins',
      'n_tup_upd',
      'n_tup_del',
      'n_live_tup',
      'n_dead_tup',
      'last_vacuum',
      'last_autovacuum',
      'last_analyze',
      'last_autoanalyze'
    ],
    pg_stat_all_indexes: [
      'relid',
      'indexrelid',
      'schemaname',
      'relname',
      'indexrelname',
      'idx_scan',
      'idx_tup_read',
      'idx_tup_fetch'
    ],
    pg_statio_all_tables: [
      'relid',
      'schemaname',
      'relname',
      'heap_blks_read',
      'heap_blks_hit',
      'idx_blks_read',
      'idx_blks_hit',
      'toast_blks_read',
      'toast_blks_hit',
      'tidx_blks_read',
      'tidx_blks_hit'
    ],
    pg_statio_all_indexes: [
      'relid',
      'indexrelid',
      'schemaname',
      'relname',
      'indexrelname',
      'idx_blks_read',
      'idx_blks_hit'
    ],
    pg_statio_all_sequences: [
      'relid',
      'schemaname',
      'relname',
      'blks_read',
      'blks_hit'
    ]
  }

const flat = (rows) => rows.map((row) => row[0]),
  subsetCheck = (required_li) => (rows) => {
    const found = new Set(flat(rows))
    const missing_li = required_li.filter((name) => !found.has(name))
    return {
      ok: missing_li.length === 0,
      detail: missing_li.length
        ? `missing_li columns: ${missing_li.join(', ')} (found: ${[...found].join(', ')})`
        : ''
    }
  },
  scalarCheck = (expected) => (rows) => {
    const value = rows[0]?.[0]
    return { ok: value === expected, detail: `got ${JSON.stringify(value)}` }
  },
  // A packaged PostgreSQL appends its build suffix to `server_version`
  // ("19.0 (Debian ...)"); anydbd reports the bare "19.0".
  versionCheck = (expected) => (rows) => {
    const value = rows[0]?.[0] ?? ''
    return {
      ok: value === expected || value.startsWith(expected + ' '),
      detail: `got ${JSON.stringify(value)}`
    }
  },
  positiveCheck = (rows) => {
    const value = Number(rows[0]?.[0])
    return {
      ok: Number.isFinite(value) && value > 0,
      detail: `got ${JSON.stringify(rows[0]?.[0])}`
    }
  }

/**
 * Returns the complete PG 19 metadata assertion list.
 *
 * `table` must exist and have at least one NOT NULL column, one stored or
 * virtual generated column and one primary key so the catalog assertions are
 * meaningful.
 */
export const pg19CheckLi = (table = 'public.e2e_gui') => {
  const relation = quoteLiteral(table),
    view_check_li = Object.entries(VIEW_REQUIRED_COLUMNS).map(
      ([view, required_li]) => ({
        id: view,
        sql: viewColumnSql(view),
        check: subsetCheck(required_li)
      })
    )
  return [
    {
      id: 'server_version',
      sql: 'SHOW server_version',
      check: versionCheck(SERVER_VERSION)
    },
    {
      id: 'server_version_num',
      sql: 'SHOW server_version_num',
      check: scalarCheck(SERVER_VERSION_NUM)
    },
    ...view_check_li,
    {
      id: 'pg_constraint.contype=n',
      sql:
        'SELECT count(*)::text FROM pg_constraint ' +
        `WHERE contype = 'n' AND conrelid = ${relation}::regclass`,
      check: positiveCheck
    },
    {
      id: 'pg_attribute.attgenerated',
      sql:
        'SELECT count(*)::text FROM pg_attribute ' +
        `WHERE attrelid = ${relation}::regclass AND attgenerated IN ('s', 'v') ` +
        'AND NOT attisdropped',
      check: positiveCheck
    },
    {
      id: 'pg_class.relallfrozen',
      sql:
        'SELECT count(*)::text FROM pg_class ' +
        `WHERE relname = ${quoteLiteral(table.split('.').at(-1))} ` +
        'AND relallfrozen >= 0',
      check: positiveCheck
    },
    {
      id: 'primary-key',
      sql: tablePkSql(table),
      check: (rows) => ({
        ok: flat(rows).length > 0,
        detail: 'table has no primary key'
      })
    }
  ]
}

/**
 * Runs every PG 19 assertion and returns one result per check.
 *
 * A SQL error is reported as a failed check instead of aborting the suite, so
 * the report names every missing_li catalog surface at once.
 */
export const pg19CheckRun = async (target, table = 'public.e2e_gui') => {
  const out = []
  for (const item of pg19CheckLi(table)) {
    try {
      const rows = await target.execRows(item.sql),
        result = item.check(rows)
      out.push({
        id: item.id,
        ok: result.ok,
        detail: result.ok ? '' : result.detail
      })
    } catch (error) {
      out.push({ id: item.id, ok: false, detail: error.message })
    }
  }
  return out
}
