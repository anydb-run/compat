// Direct pgAdmin 4 compatibility suite against `anydbd`.
//
// The object-tree and property SQL below is derived from the Jinja templates
// under `ref/eco/admin/pgadmin4/web/pgadmin/browser/server_groups/servers/`.
// The suite runs those catalog queries, Query Tool SQL and both Explain forms
// through `psql` against a live daemon.

import { dbTargetCreate } from './db.js'
import { daemonLogErrorLi } from '../../lib/daemon.js'
import { explainJsonCheck } from './explain.js'
import { quoteLiteral, quoteQualified, viewColumnSql } from './sql.js'

export const ADMIN_SCHEMA = 'public',
  ADMIN_TABLE = 'pgadmin_e2e_item',
  ADMIN_INDEX = 'pgadmin_e2e_amount_idx',
  ADMIN_VIEW = 'pgadmin_e2e_view',
  ADMIN_SEQ = 'pgadmin_e2e_seq',
  ADMIN_ENUM = 'pgadmin_e2e_mood',
  ADMIN_TRIGGER = 'pgadmin_e2e_trg',
  ADMIN_TRIGGER_FN = 'pgadmin_e2e_trg_fn',
  ADMIN_ROLE = 'pgadmin_e2e_role',
  ADMIN_PUB = 'pgadmin_e2e_pub',
  ADMIN_SUB = 'pgadmin_e2e_sub',
  ADMIN_DB = 'pgadmin_e2e_db',
  ADMIN_COLUMN_LI = [
    'id',
    'vec',
    'big',
    'amount',
    'label',
    'gen',
    'qty',
    'created'
  ],
  ADMIN_RELATION = `${ADMIN_SCHEMA}.${ADMIN_TABLE}`,
  SLOT_COLUMN_LI = [
    'slot_name',
    'plugin',
    'slot_type',
    'active',
    'restart_lsn',
    'confirmed_flush_lsn'
  ],
  STAT_SUBSCRIPTION_COLUMN_LI = [
    'subid',
    'subname',
    'worker_type',
    'pid',
    'relid',
    'received_lsn'
  ]

const schemaOid = (schema) =>
    `(SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = ${quoteLiteral(
      schema
    )})`,
  relationOid = (relation) => `${quoteLiteral(relation)}::regclass`,
  relationSql = (relation) => quoteQualified(relation)

/** pgAdmin databases nodes: `databases/templates/databases/sql/default/nodes.sql`. */
export const databaseNodeSql = () =>
  'SELECT db.oid AS did, db.datname AS name, ta.spcname AS spcname, ' +
  'db.datallowconn, db.datistemplate AS is_template, ' +
  "pg_catalog.has_database_privilege(db.oid, 'CREATE') AS cancreate, " +
  'datdba AS owner FROM pg_catalog.pg_database db ' +
  'LEFT OUTER JOIN pg_catalog.pg_tablespace ta ON db.dattablespace = ta.oid ' +
  'ORDER BY datname'

/** pgAdmin schemas nodes: `schemas/pg/default/sql/nodes.sql`. */
export const schemaNodeSql = (schema = '') =>
  'SELECT nsp.oid, nsp.nspname AS name, ' +
  "pg_catalog.has_schema_privilege(nsp.oid, 'CREATE') AS can_create, " +
  "pg_catalog.has_schema_privilege(nsp.oid, 'USAGE') AS has_usage " +
  "FROM pg_catalog.pg_namespace nsp WHERE nsp.nspname NOT LIKE E'\\\\_%' " +
  (schema ? `AND nsp.nspname = ${quoteLiteral(schema)} ` : '') +
  'ORDER BY nspname'

/** pgAdmin tables nodes: `tables/sql/default/nodes.sql`. */
export const tableNodeSql = (schema = ADMIN_SCHEMA) =>
  'SELECT rel.oid, rel.relname AS name, ' +
  '(SELECT count(*) FROM pg_catalog.pg_trigger ' +
  'WHERE tgrelid=rel.oid AND tgisinternal = FALSE) AS triggercount, ' +
  "(CASE WHEN rel.relkind = 'p' THEN true ELSE false END) AS is_partitioned " +
  'FROM pg_catalog.pg_class rel ' +
  "WHERE rel.relkind IN ('r','s','t','p') AND rel.relnamespace = " +
  `${schemaOid(schema)} AND NOT rel.relispartition ORDER BY rel.relname`

/**
 * pgAdmin columns nodes: `tables/templates/columns/sql/12_plus/nodes.sql`.
 *
 * The template joins `pg_namespace` for both the type and the relation; the
 * type join only annotates the type schema, so it stays a LEFT JOIN here and
 * built-in types remain visible without a synthetic `pg_catalog` schema row.
 */
export const columnNodeSql = (relation = ADMIN_RELATION) =>
  'SELECT DISTINCT att.attname AS name, att.attnum AS oid, ' +
  'pg_catalog.format_type(ty.oid, att.atttypmod) AS displaytypname, ' +
  'att.attnotnull AS not_null, ' +
  "CASE WHEN att.atthasdef OR att.attidentity <> '' THEN true ELSE false END " +
  'AS has_default_val, ' +
  "CASE WHEN att.attgenerated <> '' THEN true ELSE false END AS is_generated " +
  'FROM pg_catalog.pg_attribute att ' +
  'JOIN pg_catalog.pg_type ty ON ty.oid = att.atttypid ' +
  'LEFT JOIN pg_catalog.pg_namespace tn ON tn.oid = ty.typnamespace ' +
  'JOIN pg_catalog.pg_class cl ON cl.oid = att.attrelid ' +
  'JOIN pg_catalog.pg_namespace na ON na.oid = cl.relnamespace ' +
  `WHERE att.attrelid = ${relationOid(relation)} AND att.attnum > 0 ` +
  'AND att.attisdropped IS FALSE ORDER BY att.attnum'

/** pgAdmin type nodes: `types/templates/types/pg/sql/default/nodes.sql`. */
export const typeNodeSql = (schema = ADMIN_SCHEMA) =>
  'SELECT t.oid, t.typname AS name FROM pg_catalog.pg_type t ' +
  'LEFT OUTER JOIN pg_catalog.pg_class ct ON ct.oid=t.typrelid ' +
  "AND ct.relkind <> 'c' " +
  "WHERE t.typtype != 'd' AND t.typname NOT LIKE E'\\\\_%' " +
  `AND t.typnamespace = ${schemaOid(schema)} AND ct.oid IS NULL ` +
  'ORDER BY t.typname'

/** pgAdmin enum labels: the type node expands into `pg_enum` children. */
export const enumLabelSql = (type) =>
  'SELECT e.enumlabel FROM pg_catalog.pg_enum e ' +
  'JOIN pg_catalog.pg_type t ON t.oid=e.enumtypid ' +
  `WHERE t.typname = ${quoteLiteral(type)} ORDER BY e.enumsortorder`

/** pgAdmin indexes nodes: `tables/templates/indexes/sql/default/nodes.sql`. */
export const indexNodeSql = (relation = ADMIN_RELATION) =>
  'SELECT DISTINCT ON (cls.relname) cls.oid, cls.relname AS name ' +
  'FROM pg_catalog.pg_index idx ' +
  'JOIN pg_catalog.pg_class cls ON cls.oid = idx.indexrelid ' +
  'JOIN pg_catalog.pg_class tab ON tab.oid = idx.indrelid ' +
  'JOIN pg_catalog.pg_namespace n ON n.oid = tab.relnamespace ' +
  'LEFT JOIN pg_catalog.pg_depend dep ON (dep.classid = cls.tableoid ' +
  'AND dep.objid = cls.oid AND dep.refobjsubid = 0 AND dep.refclassid = ' +
  "(SELECT oid FROM pg_catalog.pg_class WHERE relname='pg_constraint') " +
  "AND dep.deptype='i') " +
  'LEFT OUTER JOIN pg_catalog.pg_constraint con ON ' +
  '(con.tableoid = dep.refclassid AND con.oid = dep.refobjid) ' +
  `WHERE idx.indrelid = ${relationOid(relation)} AND con.conname IS NULL ` +
  'ORDER BY cls.relname'

/** pgAdmin views nodes: `views/templates/views/pg/default/sql/nodes.sql`. */
export const viewNodeSql = (schema = ADMIN_SCHEMA) =>
  'SELECT c.oid, c.relname AS name FROM pg_catalog.pg_class c ' +
  `WHERE c.relkind = 'v' AND c.relnamespace = ${schemaOid(schema)} ` +
  'ORDER BY c.relname'

/** pgAdmin triggers nodes: `tables/templates/triggers/sql/pg/default/nodes.sql`. */
export const triggerNodeSql = (relation = ADMIN_RELATION) =>
  'SELECT t.oid, t.tgname AS name, t.tgenabled AS is_enable_trigger ' +
  'FROM pg_catalog.pg_trigger t WHERE NOT t.tgisinternal ' +
  `AND t.tgrelid = ${relationOid(relation)} ORDER BY t.tgname`

/** pgAdmin sequences nodes: `sequences/templates/sequences/sql/default/nodes.sql`. */
export const sequenceNodeSql = (schema = ADMIN_SCHEMA) =>
  'SELECT cl.oid AS oid, cl.relname AS name, cl.relnamespace AS schema ' +
  "FROM pg_catalog.pg_class cl WHERE cl.relkind = 'S' " +
  `AND cl.relnamespace = ${schemaOid(schema)} ORDER BY cl.relname`

/** pgAdmin publications nodes: `publications/pg/default/sql/nodes.sql`. */
export const publicationNodeSql = () =>
  'SELECT oid, pubname AS name FROM pg_catalog.pg_publication ORDER BY pubname'

/** pgAdmin publication tables: `publications/pg/15_plus/sql/get_tables.sql`. */
export const publicationTableSql = (pub) =>
  'SELECT schemaname, tablename FROM pg_catalog.pg_publication_tables ' +
  `WHERE pubname = ${quoteLiteral(pub)} ORDER BY schemaname, tablename`

/** pgAdmin subscriptions nodes: `subscriptions/sql/16_plus/nodes.sql`. */
export const subscriptionNodeSql = () =>
  'SELECT oid, sub.subname AS name FROM pg_catalog.pg_subscription sub ' +
  'WHERE sub.subdbid = (SELECT oid FROM pg_catalog.pg_database ' +
  'WHERE datname = pg_catalog.current_database()) ORDER BY subname'

/** Subscription properties without the `pg_roles` owner join. */
export const subscriptionPropertySql = (sub) =>
  'SELECT subname, subenabled, subslotname, subpublications, suborigin ' +
  `FROM pg_catalog.pg_subscription WHERE subname = ${quoteLiteral(sub)}`

/** pgAdmin roles nodes: `roles/templates/roles/sql/default/nodes.sql`. */
export const roleNodeSql = () =>
  'SELECT r.oid, r.rolname, r.rolcanlogin, r.rolsuper ' +
  'FROM pg_catalog.pg_roles r ORDER BY r.rolcanlogin, r.rolname'

/** `pg_settings` is also exposed as `pg_show_all_settings()`. */
export const settingSql = (name) =>
  'SELECT name, setting FROM pg_catalog.pg_show_all_settings() ' +
  `WHERE name = ${quoteLiteral(name)}`

/** pgAdmin primary-key index classification join. */
export const constraintJoinSql = (relation = ADMIN_RELATION) =>
  'SELECT count(*) FROM pg_index idx ' +
  'JOIN pg_class cls ON cls.oid = indexrelid ' +
  'LEFT JOIN pg_depend dep ON (dep.classid = cls.tableoid ' +
  'AND dep.objid = cls.oid AND dep.refobjsubid = 0 AND dep.refclassid = ' +
  "(SELECT oid FROM pg_class WHERE relname = 'pg_constraint') " +
  "AND dep.deptype = 'i') " +
  'LEFT OUTER JOIN pg_constraint con ON ' +
  '(con.tableoid = dep.refclassid AND con.oid = dep.refobjid) ' +
  `WHERE indrelid = ${relationOid(relation)} AND contype = 'p'`

/** pgAdmin constraint dependency join. */
export const dependSql = (relation = ADMIN_RELATION) =>
  'SELECT count(*) FROM pg_depend d ' +
  'JOIN pg_constraint c ON c.oid = d.refobjid ' +
  'JOIN pg_class i ON i.oid = d.objid ' +
  `WHERE c.conrelid = ${relationOid(relation)} AND d.deptype = 'i'`

/** A system catalog row must be visible through `pg_class`. */
export const systemClassSql = (name, oid) =>
  'SELECT count(*) FROM pg_catalog.pg_class ' +
  `WHERE relname = ${quoteLiteral(name)} AND oid = ${Number(oid)}`

/** `pg_trigger.tgfoid` must resolve to the trigger function in `pg_proc`. */
export const triggerProcSql = (trigger) =>
  'SELECT count(*) FROM pg_catalog.pg_trigger t ' +
  'JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid ' +
  `WHERE t.tgname = ${quoteLiteral(trigger)} AND NOT t.tgisinternal`

/** PG 19 sequence discovery must report no replicated sequences. */
export const sequenceDiscoverySql = (pub) =>
  'SELECT DISTINCT P.pubname AS pubname FROM pg_publication P, ' +
  'LATERAL pg_get_publication_sequences(P.pubname) GPS ' +
  'JOIN pg_subscription_rel PS ON (GPS.relid = PS.srrelid), ' +
  'pg_class C JOIN pg_namespace N ON (N.oid = C.relnamespace) ' +
  `WHERE C.oid = GPS.relid AND P.pubname IN (${quoteLiteral(pub)})`

export const statioIndexSql = (relation = ADMIN_RELATION) =>
  'SELECT count(*) FROM pg_statio_all_indexes ' +
  `WHERE relid = ${relationOid(relation)}`

export const EXPLAIN_JSON_SQL =
    'EXPLAIN (FORMAT JSON) SELECT * FROM ' +
    `${relationSql(ADMIN_RELATION)} ORDER BY id`,
  EXPLAIN_TIKV_SQL =
    'EXPLAIN (ANALYZE, TIKV, FORMAT JSON) SELECT * FROM ' +
    `${relationSql(ADMIN_RELATION)} ORDER BY id`

/** Flattens the first cell of every row. */
export const columnValueLi = (row_li) => row_li.map((row) => row[0])

/** Reports whether one column carries `name` in any row. */
export const rowNamePresent = (row_li, name, index = 0) =>
  row_li.some((row) => row[index] === name)

/** Returns the required names missing from one result column. */
export const missingNameLi = (row_li, required_li, index = 0) => {
  const found = new Set(
    row_li.map((row) => row[index]).filter((name) => Boolean(name))
  )
  return required_li.filter((name) => !found.has(name))
}

/** Normalizes a `psql` scalar that may carry surrounding whitespace. */
export const sqlScalar = (value) => String(value ?? '').trim()

const checkRun = async (check_li, id, run) => {
    try {
      const result = await run(),
        ok = result === true || result?.ok === true,
        detail = result?.detail ?? (result === true ? '' : String(result ?? ''))
      check_li.push({ id, ok, detail })
    } catch (error) {
      check_li.push({ id, ok: false, detail: error.message.split('\n')[0] })
    }
  },
  scalarCheck = async (target, sql, expected) => {
    const value = sqlScalar(await target.execOne(sql))
    return { ok: value === expected, detail: `got ${JSON.stringify(value)}` }
  },
  nameCheck = async (target, sql, name, index = 0) => {
    const row_li = await target.execRows(sql),
      ok = rowNamePresent(row_li, name, index)
    return {
      ok,
      detail: ok ? name : `missing ${name} in ${row_li.length} row(s)`
    }
  },
  requiredNameCheck = async (target, sql, required_li, index = 0) => {
    const row_li = await target.execRows(sql),
      missing_li = missingNameLi(row_li, required_li, index)
    return {
      ok: missing_li.length === 0,
      detail: missing_li.length
        ? `missing ${missing_li.join(', ')}`
        : `${required_li.length} name(s)`
    }
  },
  emptyCheck = async (target, sql) => {
    const row_li = await target.execRows(sql)
    return { ok: row_li.length === 0, detail: `${row_li.length} row(s)` }
  }

/** Fixture DDL; every statement is idempotent so repeated runs are clean. */
export const setupSqlLi = () => [
  `DROP SUBSCRIPTION IF EXISTS ${quoteQualified(ADMIN_SUB)}`,
  `DROP VIEW IF EXISTS ${quoteQualified(ADMIN_VIEW)}`,
  `DROP TABLE IF EXISTS ${quoteQualified(ADMIN_TABLE)} CASCADE`,
  `DROP SEQUENCE IF EXISTS ${quoteQualified(ADMIN_SEQ)}`,
  `DROP FUNCTION IF EXISTS ${quoteQualified(`${ADMIN_SCHEMA}.${ADMIN_TRIGGER_FN}`)}()`,
  `DROP TYPE IF EXISTS ${quoteQualified(`${ADMIN_SCHEMA}.${ADMIN_ENUM}`)}`,
  `DROP ROLE IF EXISTS ${quoteQualified(ADMIN_ROLE)}`,
  `DROP PUBLICATION IF EXISTS ${quoteQualified(ADMIN_PUB)}`,
  `DROP DATABASE IF EXISTS ${quoteQualified(ADMIN_DB)}`,
  `CREATE TYPE ${quoteQualified(`${ADMIN_SCHEMA}.${ADMIN_ENUM}`)} ` +
    "AS ENUM ('low', 'high')",
  `CREATE TABLE ${quoteQualified(ADMIN_RELATION)} (` +
    'id bigint PRIMARY KEY, vec vector, big u64, ' +
    'amount numeric(12,4) NOT NULL, label text NOT NULL, ' +
    'gen bigint GENERATED ALWAYS AS (id + 1) STORED, ' +
    "qty integer DEFAULT 7, created timestamptz DEFAULT '2024-01-01 00:00:00+00')",
  `INSERT INTO ${quoteQualified(ADMIN_RELATION)} ` +
    '(id, vec, big, amount, label) VALUES ' +
    "(1, '[1.5,2,3.25]'::vector, '18446744073709551615'::u64, 1.5000, 'a'), " +
    "(2, '[0,1,2]'::vector, '0'::u64, -0.0000, 'b'), " +
    "(3, '[3,2,1]'::vector, '42'::u64, 100.2500, 'c')",
  `CREATE INDEX ${quoteQualified(`${ADMIN_SCHEMA}.${ADMIN_INDEX}`)} ` +
    `ON ${quoteQualified(ADMIN_RELATION)} (amount)`,
  `CREATE SEQUENCE IF NOT EXISTS ${quoteQualified(`${ADMIN_SCHEMA}.${ADMIN_SEQ}`)}`,
  `CREATE OR REPLACE VIEW ${quoteQualified(ADMIN_VIEW)} AS ` +
    `SELECT id, amount FROM ${quoteQualified(ADMIN_RELATION)}`,
  `CREATE PUBLICATION ${quoteQualified(ADMIN_PUB)} ` +
    `FOR TABLE ${quoteQualified(ADMIN_RELATION)}`,
  `CREATE FUNCTION ${quoteQualified(`${ADMIN_SCHEMA}.${ADMIN_TRIGGER_FN}`)}() ` +
    'RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ' +
    "NEW.label := coalesce(NEW.label, 'x'); RETURN NEW; END $$",
  `CREATE TRIGGER ${quoteQualified(ADMIN_TRIGGER)} BEFORE INSERT ON ` +
    `${quoteQualified(ADMIN_RELATION)} FOR EACH ROW ` +
    `EXECUTE FUNCTION ${quoteQualified(`${ADMIN_SCHEMA}.${ADMIN_TRIGGER_FN}`)}()`,
  `CREATE ROLE ${quoteQualified(ADMIN_ROLE)} LOGIN`,
  // `connect = false` keeps the catalog row inspectable without a worker or
  // publisher connection; `enabled = false` matches PostgreSQL's disabled
  // subscription state.
  `CREATE SUBSCRIPTION ${quoteQualified(ADMIN_SUB)} ` +
    "CONNECTION 'host=127.0.0.1 port=1 dbname=unreachable' " +
    `PUBLICATION ${quoteQualified(ADMIN_PUB)} ` +
    'WITH (connect = false, create_slot = false, enabled = false)',
  `ANALYZE ${quoteQualified(ADMIN_RELATION)}`
]

export const setupAdminFixture = async (target) => {
  for (const sql of setupSqlLi()) await target.exec(sql)
}

const queryToolRun = async (target, check_li) => {
  await checkRun(check_li, 'query-server-version', () =>
    scalarCheck(target, 'SHOW server_version', '19.0')
  )
  await checkRun(check_li, 'query-server-version-num', () =>
    scalarCheck(target, 'SHOW server_version_num', '190000')
  )
  await checkRun(check_li, 'query-current-database', async () => {
    const value = sqlScalar(await target.execOne('SELECT current_database()'))
    return { ok: value !== '', detail: value }
  })
  await checkRun(check_li, 'query-array-subquery', () =>
    scalarCheck(
      target,
      `SELECT ARRAY(SELECT id FROM ${relationSql(ADMIN_RELATION)} ORDER BY id)`,
      '{1,2,3}'
    )
  )
  await checkRun(check_li, 'query-any-array', () =>
    scalarCheck(
      target,
      `SELECT 2 = ANY(ARRAY(SELECT id FROM ${relationSql(ADMIN_RELATION)}))`,
      't'
    )
  )
  await checkRun(check_li, 'query-all-array', () =>
    scalarCheck(
      target,
      `SELECT 9 <> ALL(ARRAY(SELECT id FROM ${relationSql(ADMIN_RELATION)}))`,
      't'
    )
  )
  await checkRun(check_li, 'query-any-literal', () =>
    scalarCheck(target, "SELECT 1 = ANY('{1,3}')", 't')
  )
  await checkRun(check_li, 'query-to-hex', async () => {
    const row = (
      await target.execRows(
        "SELECT to_hex(255::bigint), lpad(to_hex(255::bigint), 4, '0')"
      )
    )[0]
    return {
      ok: row?.[0] === 'ff' && row?.[1] === '00ff',
      detail: JSON.stringify(row)
    }
  })
  await checkRun(check_li, 'query-decode', () =>
    scalarCheck(target, "SELECT decode('00ff', 'hex') = '\\x00ff'::bytea", 't')
  )
  await checkRun(check_li, 'query-to-timestamp', () =>
    scalarCheck(
      target,
      "SELECT to_timestamp(1704067200) = '2024-01-01 00:00:00+00'::timestamptz",
      't'
    )
  )
  await checkRun(check_li, 'query-default-values', () =>
    scalarCheck(
      target,
      `SELECT count(*) FROM ${relationSql(ADMIN_RELATION)} ` +
        "WHERE qty = 7 AND created = '2024-01-01 00:00:00+00'::timestamptz",
      '3'
    )
  )
  await checkRun(check_li, 'query-pg-show-all-settings', async () => {
    const row = (await target.execRows(settingSql('server_version')))[0]
    return {
      ok: row?.[0] === 'server_version' && row?.[1] === '19.0',
      detail: JSON.stringify(row)
    }
  })
}

const objectTreeRun = async (target, cfg, check_li) => {
  await checkRun(check_li, 'tree-databases', () =>
    nameCheck(target, databaseNodeSql(), cfg.tikvd.dbname, 1)
  )
  await checkRun(check_li, 'tree-schemas', () =>
    nameCheck(target, schemaNodeSql(ADMIN_SCHEMA), ADMIN_SCHEMA, 1)
  )
  await checkRun(check_li, 'tree-tables', () =>
    nameCheck(target, tableNodeSql(), ADMIN_TABLE, 1)
  )
  await checkRun(check_li, 'tree-columns', async () => {
    const row_li = await target.execRows(columnNodeSql()),
      missing_li = missingNameLi(row_li, ADMIN_COLUMN_LI)
    return {
      ok: missing_li.length === 0,
      detail: missing_li.length
        ? `missing ${missing_li.join(', ')}`
        : `${row_li.length} column(s)`
    }
  })
  await checkRun(check_li, 'tree-column-types', async () => {
    const row_li = await target.execRows(columnNodeSql()),
      type_of = (name) => row_li.find((row) => row[0] === name)?.[2]
    return {
      ok: type_of('vec') === 'vector' && type_of('big') === 'u64',
      detail: `vec=${type_of('vec')} big=${type_of('big')}`
    }
  })
  await checkRun(check_li, 'tree-types', () =>
    requiredNameCheck(target, typeNodeSql(), [ADMIN_ENUM, 'vector', 'u64'], 1)
  )
  await checkRun(check_li, 'tree-enum-labels', async () => {
    const value_li = columnValueLi(
        await target.execRows(enumLabelSql(ADMIN_ENUM))
      ),
      ok = value_li.join(',') === 'low,high'
    return { ok, detail: value_li.join(',') }
  })
  await checkRun(check_li, 'tree-indexes', () =>
    nameCheck(target, indexNodeSql(), ADMIN_INDEX, 1)
  )
  await checkRun(check_li, 'tree-views', () =>
    nameCheck(target, viewNodeSql(), ADMIN_VIEW, 1)
  )
  await checkRun(check_li, 'tree-triggers', () =>
    nameCheck(target, triggerNodeSql(), ADMIN_TRIGGER, 1)
  )
  await checkRun(check_li, 'tree-sequences', () =>
    nameCheck(target, sequenceNodeSql(), ADMIN_SEQ, 1)
  )
  await checkRun(check_li, 'tree-publications', () =>
    nameCheck(target, publicationNodeSql(), ADMIN_PUB, 1)
  )
  await checkRun(check_li, 'tree-publication-tables', async () => {
    const row = (await target.execRows(publicationTableSql(ADMIN_PUB)))[0]
    return {
      ok: row?.[0] === ADMIN_SCHEMA && row?.[1] === ADMIN_TABLE,
      detail: JSON.stringify(row)
    }
  })
  await checkRun(check_li, 'tree-subscriptions', () =>
    nameCheck(target, subscriptionNodeSql(), ADMIN_SUB, 1)
  )
  await checkRun(check_li, 'tree-roles', () =>
    nameCheck(target, roleNodeSql(), ADMIN_ROLE, 1)
  )
}

const explainRun = async (target, check_li) => {
  await checkRun(check_li, 'explain-json', async () => {
    const result = explainJsonCheck(
      await target.exec(EXPLAIN_JSON_SQL),
      false,
      false
    )
    return { ok: true, detail: `${result.nodeCount} plan node(s)` }
  })
  await checkRun(check_li, 'explain-tikv-json', async () => {
    const result = explainJsonCheck(
      await target.exec(EXPLAIN_TIKV_SQL),
      true,
      true
    )
    return {
      ok: result.tikvMarker,
      detail: `${result.nodeCount} plan node(s), tikv=${result.tikvMarker}`
    }
  })
}

const subscriptionRun = async (target, check_li) => {
  await checkRun(check_li, 'subscription-catalog', async () => {
    const row = (await target.execRows(subscriptionPropertySql(ADMIN_SUB)))[0],
      ok =
        row?.[0] === ADMIN_SUB &&
        row?.[1] === 'f' &&
        row?.[2] === ADMIN_SUB &&
        (row?.[3] ?? '').includes(ADMIN_PUB)
    return { ok, detail: JSON.stringify(row ?? null) }
  })
  await checkRun(check_li, 'subscription-replication-slot', () =>
    scalarCheck(
      target,
      'SELECT count(*) FROM pg_replication_slots ' +
        `WHERE slot_name = ${quoteLiteral(ADMIN_SUB)}`,
      '0'
    )
  )
  await checkRun(check_li, 'subscription-stat-view', () =>
    scalarCheck(
      target,
      'SELECT count(*) FROM pg_stat_subscription ' +
        `WHERE subname = ${quoteLiteral(ADMIN_SUB)}`,
      '0'
    )
  )
  await checkRun(check_li, 'subscription-slot-columns', () =>
    requiredNameCheck(
      target,
      viewColumnSql('pg_replication_slots'),
      SLOT_COLUMN_LI
    )
  )
  await checkRun(check_li, 'subscription-stat-columns', () =>
    requiredNameCheck(
      target,
      viewColumnSql('pg_stat_subscription'),
      STAT_SUBSCRIPTION_COLUMN_LI
    )
  )
}

const catalogRegressionRun = async (target, cfg, check_li) => {
  await checkRun(check_li, 'catalog-statio-index', async () => {
    const value = Number(sqlScalar(await target.execOne(statioIndexSql())))
    return { ok: value > 0, detail: `${value} index row(s)` }
  })
  await checkRun(check_li, 'catalog-constraint-depend', () =>
    scalarCheck(target, dependSql(), '1')
  )
  await checkRun(check_li, 'catalog-system-class', () =>
    scalarCheck(target, systemClassSql('pg_constraint', 2606), '1')
  )
  await checkRun(check_li, 'catalog-constraint-join', () =>
    scalarCheck(target, constraintJoinSql(), '1')
  )
  await checkRun(check_li, 'catalog-trigger-proc', () =>
    scalarCheck(target, triggerProcSql(ADMIN_TRIGGER), '1')
  )
  await checkRun(check_li, 'catalog-trigger-definition', async () => {
    const text = await target.execOne(
      'SELECT pg_get_triggerdef(oid) FROM pg_catalog.pg_trigger ' +
        `WHERE tgname = ${quoteLiteral(ADMIN_TRIGGER)} AND NOT tgisinternal`
    )
    return {
      ok: sqlScalar(text).includes('CREATE TRIGGER'),
      detail: sqlScalar(text).slice(0, 80)
    }
  })
  await checkRun(check_li, 'catalog-drop-role', async () => {
    await target.exec(`DROP ROLE IF EXISTS ${quoteQualified(ADMIN_ROLE)}`)
    const value = sqlScalar(
      await target.execOne(
        'SELECT count(*) FROM pg_roles ' +
          `WHERE rolname = ${quoteLiteral(ADMIN_ROLE)}`
      )
    )
    await target.exec(`CREATE ROLE ${quoteQualified(ADMIN_ROLE)} LOGIN`)
    return { ok: value === '0', detail: `roles=${value}` }
  })
  await checkRun(check_li, 'catalog-sibling-database', async () => {
    await target.exec(`DROP DATABASE IF EXISTS ${quoteQualified(ADMIN_DB)}`)
    await target.exec(`CREATE DATABASE ${quoteQualified(ADMIN_DB)}`)
    const value = sqlScalar(
      await target.execOne(
        'SELECT count(*) FROM pg_catalog.pg_database ' +
          `WHERE datname IN (${quoteLiteral(cfg.tikvd.dbname)}, ` +
          `${quoteLiteral(ADMIN_DB)})`
      )
    )
    await target.exec(`DROP DATABASE IF EXISTS ${quoteQualified(ADMIN_DB)}`)
    return { ok: value === '2', detail: `databases=${value}` }
  })
  await checkRun(check_li, 'catalog-sequence-discovery', () =>
    emptyCheck(target, sequenceDiscoverySql(ADMIN_PUB))
  )
}

/**
 * Runs the direct pgAdmin compatibility suite and returns a report.
 *
 * `cfg` is the `cfgBuild()` object; the caller owns the daemon and may set
 * `cfg.admin.log_file` / `log_offset` to include the zero-ERROR scan.
 */
export const pgadminRun = async (cfg) => {
  const started = Date.now(),
    target = dbTargetCreate(cfg.tikvd, 'anydbd'),
    report = { ok: false, checks: [], elapsed_ms: 0 },
    check_li = report.checks
  try {
    await setupAdminFixture(target)
    await queryToolRun(target, check_li)
    await objectTreeRun(target, cfg, check_li)
    await explainRun(target, check_li)
    await subscriptionRun(target, check_li)
    await catalogRegressionRun(target, cfg, check_li)
  } catch (error) {
    report.error = error.message
  } finally {
    if (cfg.admin?.log_file) {
      const error_li = await daemonLogErrorLi(
        cfg.admin.log_file,
        cfg.admin.log_offset ?? 0
      ).catch((error) => [error.message])
      check_li.push({
        id: 'admin-log-zero-errors',
        ok: error_li.length === 0,
        detail: error_li.slice(0, 3).join(' | ')
      })
    }
  }
  report.elapsed_ms = Date.now() - started
  report.ok = !report.error && report.checks.every((item) => item.ok)
  return report
}
