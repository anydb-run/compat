// Live bidirectional logical replication E2E against a stock PostgreSQL 19.
//
// Three independent schemas keep the directions apart:
//   repl_e2e_out  anydbd publisher -> pg19 subscriber
//   repl_e2e_in   pg19 publisher     -> anydbd subscriber
//   repl_e2e_bi   published by both  -> zero-loopback proof
//
// Every comparison goes through the canonical chunked row hasher in verify.js.

import { dbTargetCreate, dbWaitReady, hostRun } from './db.js'
import {
  conninfoBuild,
  dropPublicationSql,
  dropSubscriptionSql,
  quoteIdent,
  quoteLiteral,
  quoteQualified,
  subscriptionRelStateSql,
  subscriptionWorkerSql
} from './sql.js'
import { pg19CheckRun } from './pg19.js'
import { tableCount, waitCompare } from './verify.js'

export const SCHEMA_OUT = 'repl_e2e_out',
  SCHEMA_IN = 'repl_e2e_in',
  SCHEMA_BI = 'repl_e2e_bi',
  OUT_PUB = 'repl_e2e_out_pub',
  IN_PUB = 'repl_e2e_in_pub',
  OUT_SUB = 'repl_e2e_out_sub',
  IN_SUB = 'repl_e2e_in_sub',
  OUT_SLOT = 'repl_e2e_out_slot',
  IN_SLOT = 'repl_e2e_in_slot',
  BI_TABLE = 'bi_rows'

// The sync tables exist only to give tablesync several relations to copy in
// parallel; they also prove that a table with no updates copies correctly.
const baseTableDdl = (schema, name, body) =>
  `CREATE TABLE ${quoteQualified(`${schema}.${name}`)} (${body})`

/**
 * DDL for one replication schema.
 *
 * The two ends run this identical text so column order and type modifiers
 * match byte for byte.
 */
export const schemaDdl = (schema) => {
  return [
    `DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`,
    `CREATE SCHEMA ${quoteIdent(schema)}`,
    baseTableDdl(
      schema,
      'orders',
      'id bigint PRIMARY KEY, tenant_id int NOT NULL, amount numeric(20,4), ' +
        'score double precision, ratio real, flag boolean, note text, ' +
        'payload jsonb, raw bytea, created_at timestamptz'
    ),
    baseTableDdl(
      schema,
      'items',
      'order_id bigint NOT NULL, line_no int NOT NULL, sku text, qty int NOT NULL, ' +
        'meta jsonb, PRIMARY KEY (order_id, line_no)'
    ),
    baseTableDdl(
      schema,
      'types',
      'id bigint PRIMARY KEY, big u64, v vector, n numeric(30,10), ' +
        'f8 double precision, f4 real, tx text, b bytea, t timestamptz'
    ),
    baseTableDdl(schema, 'trunc', 'id bigint PRIMARY KEY, payload text'),
    baseTableDdl(schema, 'sync_a', 'id bigint PRIMARY KEY, payload text'),
    baseTableDdl(schema, 'sync_b', 'id bigint PRIMARY KEY, payload text'),
    baseTableDdl(schema, 'sync_c', 'id bigint PRIMARY KEY, payload text'),
    baseTableDdl(schema, 'sync_d', 'id bigint PRIMARY KEY, payload text')
  ]
}

export const biTableDdl = (schema = SCHEMA_BI) => [
  `DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`,
  `CREATE SCHEMA ${quoteIdent(schema)}`,
  baseTableDdl(
    schema,
    BI_TABLE,
    'id bigint PRIMARY KEY, origin text NOT NULL, payload text'
  )
]

/** Idempotent safety net when the inbound leg runs without the outbound one. */
export const biTableEnsureDdl = (schema = SCHEMA_BI) => [
  `CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema)}`,
  `CREATE TABLE IF NOT EXISTS ${quoteQualified(`${schema}.${BI_TABLE}`)} (` +
    'id bigint PRIMARY KEY, origin text NOT NULL, payload text)'
]

export const outTableLi = (schema = SCHEMA_OUT) =>
  [
    'orders',
    'items',
    'types',
    'trunc',
    'sync_a',
    'sync_b',
    'sync_c',
    'sync_d'
  ].map((name) => `${schema}.${name}`)

export const inTableLi = (schema = SCHEMA_IN) =>
  [
    'orders',
    'items',
    'types',
    'trunc',
    'sync_a',
    'sync_b',
    'sync_c',
    'sync_d'
  ].map((name) => `${schema}.${name}`)

export const pubCreateSql = (name, table_li) =>
  `CREATE PUBLICATION ${quoteIdent(name)} FOR TABLE ${table_li
    .map(quoteQualified)
    .join(', ')}`

export const subCreateSql = (
  name,
  conninfo,
  publication,
  slot,
  extra_li = []
) => {
  const option_li = [
    'copy_data = true',
    `slot_name = ${quoteLiteral(slot)}`,
    ...extra_li
  ]
  return (
    `CREATE SUBSCRIPTION ${quoteIdent(name)} CONNECTION ${quoteLiteral(
      conninfo
    )} PUBLICATION ${quoteIdent(publication)} ` +
    `WITH (${option_li.join(', ')})`
  )
}

const seedOrders = (schema, rows) =>
  `INSERT INTO ${quoteQualified(`${schema}.orders`)}
   SELECT g, (g % 97)::int, ((g % 10000)::numeric / 100),
          CASE WHEN g % 1000 = 0 THEN 'NaN'::float8
               WHEN g % 1000 = 1 THEN '-0'::float8
               ELSE ((g % 1000)::float8 / 7) END,
          ((g % 100)::real / 3),
          (g % 2 = 0),
          CASE WHEN g % 17 = 0 THEN NULL ELSE 'row-' || g END,
          ('{"k":' || g || ',"a":' || (g % 10) || '}')::jsonb,
          decode(lpad(to_hex(g), 16, '0'), 'hex'),
          to_timestamp(1704067200 + g)
   FROM generate_series(1, ${rows}) AS g`

const seedSimple = (schema, table, rows) =>
  `INSERT INTO ${quoteQualified(`${schema}.${table}`)}
   SELECT g, 'payload-' || g FROM generate_series(1, ${rows}) AS g`

const seedItems = (schema, rows) =>
  `INSERT INTO ${quoteQualified(`${schema}.items`)}
   SELECT (g / 10) + 1, (g % 10) + 1, 'sku-' || (g % 50), (g % 20),
          ('{"n":' || g || '}')::jsonb
   FROM generate_series(1, ${rows}) AS g`

const seedTypes = (schema, rows) =>
  `INSERT INTO ${quoteQualified(`${schema}.types`)}
   SELECT g, (g::numeric)::u64, ('[' || (g % 10) || '.5,' || (g % 7) || ',3.25]')::vector,
          ((g % 1000)::numeric / 8), ((g % 1000)::float8 / 9),
          ((g % 100)::real / 11), 'text-' || g,
          decode(lpad(to_hex(g), 16, '0'), 'hex'),
          to_timestamp(1704067200 + g)
   FROM generate_series(1, ${rows}) AS g`

/** Initial rows copied by `copy_data = true` before the subscription starts. */
export const seedSqlLi = (schema, rows = 2000) => [
  seedOrders(schema, rows),
  seedItems(schema, Math.max(100, Math.floor(rows / 2))),
  seedTypes(schema, Math.max(100, Math.floor(rows / 2))),
  seedSimple(schema, 'trunc', Math.max(10, Math.floor(rows / 20))),
  seedSimple(schema, 'sync_a', Math.max(rows, 4000)),
  seedSimple(schema, 'sync_b', Math.max(rows, 4000)),
  seedSimple(schema, 'sync_c', Math.max(rows, 4000)),
  seedSimple(schema, 'sync_d', Math.max(rows, 4000))
]

/**
 * Mixed `INSERT`/`UPDATE`/`DELETE`/`TRUNCATE` workload.
 *
 * `n` is the configured operation budget; the statements below touch roughly
 * that many rows while exercising composite keys, primary-key updates, NULLs,
 * NaN/-0.0 floats, trailing-zero numerics, `u64` and `vector`.
 */
export const dmlSqlLi = (schema, n = 50000, offset = 0) => {
  const q = (name) => quoteQualified(`${schema}.${name}`),
    insert_rows = Math.max(1000, Math.floor(n * 0.3)),
    item_rows = Math.max(500, Math.floor(n * 0.2)),
    type_rows = Math.max(500, Math.floor(n * 0.1))
  return [
    `INSERT INTO ${q('orders')}
     SELECT g + 100000 + ${offset}, (g % 97)::int, ((g % 10000)::numeric / 100),
            CASE WHEN g % 1000 = 0 THEN 'NaN'::float8
                 WHEN g % 1000 = 1 THEN '-0'::float8
                 ELSE ((g % 1000)::float8 / 7) END,
            ((g % 100)::real / 3), (g % 2 = 0), 'new-' || g,
            ('{"k":' || g || '}')::jsonb, decode(lpad(to_hex(g), 16, '0'), 'hex'),
            to_timestamp(1705067200 + g)
     FROM generate_series(1, ${insert_rows}) AS g
     ON CONFLICT (id) DO NOTHING`,
    `UPDATE ${q('orders')} SET amount = amount + 1.5000, note = 'updated-' || id
     WHERE id % 3 <> 0`,
    `DELETE FROM ${q('orders')} WHERE id % 10 = 0`,
    `INSERT INTO ${q('items')}
     SELECT (g / 10) + 1000 + ${offset}, (g % 10) + 1, 'sku-' || (g % 50),
            (g % 20), ('{"n":' || g || '}')::jsonb
     FROM generate_series(1, ${item_rows}) AS g
     ON CONFLICT (order_id, line_no) DO NOTHING`,
    // Move part of the composite key: pgoutput must emit an old key tuple.
    `UPDATE ${q('items')} SET line_no = line_no + 1000 WHERE order_id % 500 = 0`,
    `UPDATE ${q('items')} SET qty = qty + 1 WHERE line_no = 1`,
    `DELETE FROM ${q('items')} WHERE order_id % 7 = 0`,
    `INSERT INTO ${q('types')}
     SELECT g + 200000 + ${offset}, (g::numeric)::u64,
            ('[' || (g % 10) || ',' || (g % 7) || ',0.5]')::vector,
            ((g % 1000)::numeric / 8), ((g % 1000)::float8 / 9),
            ((g % 100)::real / 11), 'text-' || g,
            decode(lpad(to_hex(g), 16, '0'), 'hex'),
            to_timestamp(1706067200 + g)
     FROM generate_series(1, ${type_rows}) AS g
     ON CONFLICT (id) DO NOTHING`,
    `INSERT INTO ${q('types')} VALUES
       (900001, '18446744073709551615'::u64, '[1,2,3]'::vector, 1.5000,
        'NaN'::float8, '-0'::real, '', '\\x00ff'::bytea,
        '2024-01-01 00:00:00+00'),
       (900002, '0'::u64, '[0,0,0.5]'::vector, -0.0000, '-0'::float8,
        'NaN'::real, 'zero', '\\x'::bytea, '2024-01-01 00:00:00+00')
     ON CONFLICT (id) DO NOTHING`,
    `UPDATE ${q('types')} SET n = n + 0.5000 WHERE id % 2 = 0`,
    `DELETE FROM ${q('types')} WHERE id % 11 = 0`,
    `TRUNCATE ${q('trunc')}`,
    `INSERT INTO ${q('trunc')}
     SELECT g, 'after-truncate-' || g FROM generate_series(1, 100) AS g`
  ]
}

const tryExec = async (target, sql) => {
  try {
    await target.exec(sql)
    return ''
  } catch (error) {
    return error.message
  }
}

const execSqlLi = async (target, sql_li) => {
  for (const sql of sql_li) await target.exec(sql)
}

const dropSubscriptionHard = async (target, name) => {
  let error = await tryExec(target, dropSubscriptionSql(name))
  if (error === '') return ''
  // The publisher may be unreachable; detach and retry without it.
  await tryExec(target, `ALTER SUBSCRIPTION ${quoteIdent(name)} DISABLE`)
  await tryExec(
    target,
    `ALTER SUBSCRIPTION ${quoteIdent(name)} SET (slot_name = NONE)`
  )
  error = await tryExec(target, dropSubscriptionSql(name))
  return error
}

const dropSlotHard = async (publisher, slot) =>
  tryExec(
    publisher,
    'SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots ' +
      `WHERE slot_name = ${quoteLiteral(slot)} AND NOT active`
  )

/**
 * Drops subscriptions, slots, publications and schemas on both ends.
 *
 * Returns warnings for best-effort operations; a leftover subscription or slot
 * makes the next run fail, so those are surfaced rather than hidden.
 */
export const replCleanup = async (tikvd, pg19) => {
  const warning_li = [],
    note = (where, error) => {
      if (error) warning_li.push(`${where}: ${error.split('\n')[0]}`)
    }
  note('drop outbound subscription', await dropSubscriptionHard(pg19, OUT_SUB))
  note('drop inbound subscription', await dropSubscriptionHard(tikvd, IN_SUB))
  note('drop outbound slot', await dropSlotHard(tikvd, OUT_SLOT))
  note('drop inbound slot', await dropSlotHard(pg19, IN_SLOT))
  note(
    'drop inbound publication',
    await tryExec(pg19, dropPublicationSql(IN_PUB))
  )
  note(
    'drop outbound publication',
    await tryExec(tikvd, dropPublicationSql(OUT_PUB))
  )
  note(
    'drop metadata table',
    await tryExec(tikvd, 'DROP TABLE IF EXISTS public.pg19_e2e_meta CASCADE')
  )
  for (const schema of [SCHEMA_OUT, SCHEMA_IN, SCHEMA_BI]) {
    note(
      `drop ${schema} on pg19`,
      await tryExec(pg19, `DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`)
    )
    note(
      `drop ${schema} on anydbd`,
      await tryExec(
        tikvd,
        `DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`
      )
    )
  }
  return warning_li
}

const createSchemaBoth = async (target_li, ddl_li) => {
  for (const target of target_li) await execSqlLi(target, ddl_li)
}

// Readiness probes from most to least specific. A virtual catalog may omit
// `pg_subscription_rel` or `worker_type`; the portable `pid` query still lets
// us tell "view unavailable" apart from "subscription not ready".
const subscriptionProbe = async (target, name) => {
  try {
    const rows = await target.execRows(subscriptionRelStateSql(name))
    if (rows.length)
      return {
        available: true,
        ready: rows.every((row) => row[1] === 'r' || row[1] === 's')
      }
  } catch {
    // Fall through to the worker view.
  }
  try {
    const rows = await target.execRows(subscriptionWorkerSql(name))
    if (rows.length)
      return { available: true, ready: rows.some((row) => row[0] !== '') }
  } catch {
    // `worker_type` may not exist.
  }
  try {
    const rows = await target.execRows(
      'SELECT pid::text FROM pg_stat_subscription WHERE subname = ' +
        quoteLiteral(name)
    )
    if (rows.length)
      return { available: true, ready: rows.some((row) => row[0] !== '') }
  } catch {
    // Neither subscription view is usable.
  }
  return { available: false, ready: false }
}

/**
 * Watches `pg_stat_subscription` while the initial copy runs.
 *
 * A stock PG 19 with `max_sync_workers_per_subscription >= 2` and several
 * published tables must show more than one table-sync worker at some point.
 */
export const multiWorkerWatch = async (
  target,
  name,
  timeoutMs = 60000,
  pollMs = 25
) => {
  const deadline = Date.now() + timeoutMs
  let max_sync = 0,
    last_state = []
  const sample = async () => {
    try {
      const rows = await target.execRows(subscriptionWorkerSql(name))
      last_state = rows
      const sync_pid = new Set(
        rows
          .filter(
            (row) =>
              row[1] !== '' ||
              (row[2] ?? '').toLowerCase().includes('table sync')
          )
          .map((row) => row[0])
      )
      max_sync = Math.max(max_sync, sync_pid.size)
    } catch {
      // The subscription may not be registered yet; keep polling.
    }
  }
  while (Date.now() < deadline) {
    await sample()
    if ((await subscriptionProbe(target, name)).ready) break
    await Bun.sleep(pollMs)
  }
  const setting = Number(
    await target
      .execOne("SELECT current_setting('max_sync_workers_per_subscription')")
      .catch(() => '0')
  )
  return { max_sync, setting, last_state }
}

/**
 * Waits for subscription readiness.
 *
 * When `allowUnavailable` is true and the server exposes no usable
 * subscription catalog, returns `{ready:false, metadata:false}` instead of
 * blocking; the caller then relies on data convergence as the proof.
 */
const waitSubscription = async (
  target,
  name,
  timeoutMs,
  allowUnavailable = false
) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const probe = await subscriptionProbe(target, name)
    if (probe.ready) return { ready: true, metadata: true }
    if (!probe.available && allowUnavailable)
      return { ready: false, metadata: false }
    await Bun.sleep(500)
  }
  if (allowUnavailable) return { ready: false, metadata: false }
  throw new Error(`${target.label}: subscription ${name} did not become ready`)
}

const waitLog = (rows) =>
  rows
    .map((item) => `${item.ok ? 'ok' : 'FAIL'} ${item.detail || ''}`.trim())
    .join('\n')

const outConninfo = (cfg) =>
  conninfoBuild({
    host: cfg.repl.tikvd_from_pg19_host,
    port: cfg.repl.tikvd_from_pg19_port,
    dbname: cfg.tikvd.dbname,
    user: cfg.tikvd.user,
    password: cfg.tikvd.password,
    sslmode: cfg.repl.sslmode,
    application_name: 'pgadmin_e2e_outbound'
  })

const inConninfo = (cfg) =>
  conninfoBuild({
    host: cfg.repl.pg19_from_tikvd_host,
    port: cfg.repl.pg19_from_tikvd_port,
    dbname: cfg.pg19.dbname,
    user: cfg.pg19.user,
    password: cfg.pg19.password,
    sslmode: cfg.repl.sslmode,
    application_name: 'pgadmin_e2e_inbound'
  })

const slotLsn = async (publisher, slot) => {
  try {
    return (
      (await publisher.execOne(
        `SELECT confirmed_flush_lsn::text FROM pg_replication_slots WHERE slot_name = ${quoteLiteral(
          slot
        )}`
      )) ?? ''
    )
  } catch {
    return ''
  }
}

const logProgress = (label, text) => console.log(`  [${label}] ${text}`)

/**
 * Outbound: `anydbd` publication -> stock PostgreSQL 19 subscription.
 *
 * Covers initial COPY, multi-worker tablesync, mixed DML, `u64`/`vector`
 * dynamic type negotiation and a stop/start checkpoint recovery.
 */
export const replOutbound = async (cfg, ctx = {}) => {
  const source = ctx.tikvd ?? dbTargetCreate(cfg.tikvd, 'anydbd'),
    target = ctx.pg19 ?? dbTargetCreate(cfg.pg19, 'pg19'),
    table_li = [...outTableLi(SCHEMA_OUT), `${SCHEMA_BI}.${BI_TABLE}`],
    outTableOnly = outTableLi(SCHEMA_OUT),
    report = { ok: false, elapsed_ms: 0, checks: [] },
    started = Date.now()
  logProgress('outbound', 'creating identical schemas on both ends')
  await createSchemaBoth([source, target], schemaDdl(SCHEMA_OUT))
  await createSchemaBoth([source, target], biTableDdl(SCHEMA_BI))
  logProgress('outbound', 'seeding the publisher before the initial COPY')
  await execSqlLi(source, seedSqlLi(SCHEMA_OUT, 2000))
  await source.exec(pubCreateSql(OUT_PUB, table_li))
  const watch_promise = multiWorkerWatch(
    target,
    OUT_SUB,
    cfg.repl.timeout * 1000
  )
  logProgress('outbound', 'creating the subscription with copy_data = true')
  try {
    await target.exec(
      subCreateSql(OUT_SUB, outConninfo(cfg), OUT_PUB, OUT_SLOT, [
        "origin = 'none'"
      ])
    )
  } catch (error) {
    throw new Error(
      `${error.message}\n` +
        `Hint: ${cfg.pg_container} must resolve and reach anydbd at ` +
        `${cfg.repl.tikvd_from_pg19_host}:${cfg.repl.tikvd_from_pg19_port}. ` +
        'Attach both containers to anydb_net or set ANYDBD_SUB_HOST.'
    )
  }
  const watch = await watch_promise
  report.multi_worker = watch
  await waitSubscription(target, OUT_SUB, cfg.repl.timeout * 1000)
  logProgress(
    'outbound',
    `initial copy ready; max sync workers=${watch.max_sync}`
  )
  report.initial = await waitCompare(
    source,
    target,
    outTableOnly,
    { chunk: cfg.repl.chunk },
    cfg.repl.timeout * 1000
  )
  report.checks.push({
    id: 'outbound-initial-copy',
    ok: report.initial.every((item) => item.ok),
    detail: report.initial.map((item) => item.detail).join('; ')
  })
  report.checks.push({
    id: 'outbound-multi-worker-tablesync',
    ok: watch.max_sync >= 2 && watch.setting >= 2,
    detail: `observed ${watch.max_sync} sync workers, server setting ${watch.setting}`
  })
  logProgress('outbound', `running mixed DML (${cfg.repl.dml} operations)`)
  const before_lsn = await slotLsn(source, OUT_SLOT)
  await execSqlLi(source, dmlSqlLi(SCHEMA_OUT, cfg.repl.dml))
  report.after_dml = await waitCompare(
    source,
    target,
    outTableOnly,
    { chunk: cfg.repl.chunk },
    cfg.repl.timeout * 1000
  )
  report.checks.push({
    id: 'outbound-mixed-dml',
    ok: report.after_dml.every((item) => item.ok),
    detail: report.after_dml.map((item) => item.detail).join('; ')
  })
  const after_lsn = await slotLsn(source, OUT_SLOT)
  report.slot_lsn = [before_lsn, after_lsn]
  report.checks.push({
    id: 'outbound-slot-advances',
    ok: before_lsn !== '' && after_lsn !== '' && after_lsn !== before_lsn,
    detail:
      before_lsn !== '' && after_lsn !== ''
        ? `confirmed_flush_lsn ${before_lsn} -> ${after_lsn}`
        : 'pg_replication_slots.confirmed_flush_lsn is not exposed'
  })
  if (cfg.repl.reconnect) {
    const pidSql =
        'SELECT pid::text FROM pg_stat_subscription WHERE subname = ' +
        quoteLiteral(OUT_SUB),
      before_pid = (await target.execOne(pidSql).catch(() => '')) ?? ''
    logProgress(
      'outbound',
      `stopping ${cfg.pg_container} for checkpoint recovery`
    )
    const stop = await hostRun(['docker', 'stop', '-t', '5', cfg.pg_container])
    if (stop.code !== 0)
      throw new Error(
        `docker stop ${cfg.pg_container} failed: ${stop.stderr.trim()}`
      )
    const stopped = await hostRun([
      'docker',
      'inspect',
      '-f',
      '{{.State.Running}}',
      cfg.pg_container
    ])
    const really_stopped =
      stopped.code === 0 && stopped.stdout.trim() === 'false'
    await execSqlLi(
      source,
      dmlSqlLi(
        SCHEMA_OUT,
        Math.max(1000, Math.floor(cfg.repl.dml / 10)),
        cfg.repl.dml
      )
    )
    const start = await hostRun(['docker', 'start', cfg.pg_container])
    if (start.code !== 0)
      throw new Error(
        `docker start ${cfg.pg_container} failed: ${start.stderr.trim()}`
      )
    await dbWaitReady(target, cfg.repl.timeout * 1000)
    await waitSubscription(target, OUT_SUB, cfg.repl.timeout * 1000)
    const after_pid = (await target.execOne(pidSql).catch(() => '')) ?? ''
    report.reconnect_pid = [before_pid, after_pid]
    report.checks.push({
      id: 'outbound-reconnect-restarted',
      ok:
        really_stopped &&
        before_pid !== '' &&
        after_pid !== '' &&
        after_pid !== before_pid,
      detail:
        before_pid !== '' && after_pid !== ''
          ? `stopped=${really_stopped}, apply pid ${before_pid} -> ${after_pid}`
          : `stopped=${really_stopped}, apply pid not observable ` +
            `(${JSON.stringify(before_pid)} -> ${JSON.stringify(after_pid)})`
    })
    report.after_reconnect = await waitCompare(
      source,
      target,
      outTableOnly,
      { chunk: cfg.repl.chunk },
      cfg.repl.timeout * 1000
    )
    report.checks.push({
      id: 'outbound-reconnect-recovery',
      ok: report.after_reconnect.every((item) => item.ok),
      detail: report.after_reconnect.map((item) => item.detail).join('; ')
    })
  }
  // Dynamic Type ('Y') negotiation is observable in the target catalog: both
  // ends resolve the extension type by name even though their OIDs differ.
  try {
    const type_li = ['u64', 'vector']
    const rows = []
    for (const name of type_li) {
      const source_oid = await source.execOne(
        `SELECT oid::text FROM pg_type WHERE typname = ${quoteLiteral(name)} LIMIT 1`
      )
      const target_oid = await target.execOne(
        `SELECT oid::text FROM pg_type WHERE typname = ${quoteLiteral(name)} LIMIT 1`
      )
      rows.push({ name, source_oid, target_oid })
    }
    report.type_oid = rows
    report.checks.push({
      id: 'outbound-dynamic-type-negotiation',
      ok: rows.every((row) => row.source_oid !== '' && row.target_oid !== ''),
      detail: rows
        .map((row) => `${row.name}: ${row.source_oid} -> ${row.target_oid}`)
        .join(', ')
    })
  } catch (error) {
    report.checks.push({
      id: 'outbound-dynamic-type-negotiation',
      ok: false,
      detail: error.message
    })
  }
  report.elapsed_ms = Date.now() - started
  report.ok = report.checks.every((item) => item.ok)
  logProgress(
    'outbound',
    report.ok ? 'passed' : 'FAILED\n' + waitLog(report.checks)
  )
  return report
}

/**
 * Inbound: stock PostgreSQL 19 publication -> `anydbd` subscription.
 */
export const replInbound = async (cfg, ctx = {}) => {
  const source = ctx.pg19 ?? dbTargetCreate(cfg.pg19, 'pg19'),
    target = ctx.tikvd ?? dbTargetCreate(cfg.tikvd, 'anydbd'),
    table_li = [...inTableLi(SCHEMA_IN), `${SCHEMA_BI}.${BI_TABLE}`],
    inTableOnly = inTableLi(SCHEMA_IN),
    report = { ok: false, elapsed_ms: 0, checks: [] },
    started = Date.now()
  logProgress('inbound', 'creating identical schemas on both ends')
  await createSchemaBoth([source, target], schemaDdl(SCHEMA_IN))
  await createSchemaBoth([source, target], biTableEnsureDdl(SCHEMA_BI))
  logProgress('inbound', 'seeding the PostgreSQL 19 publisher')
  await execSqlLi(source, seedSqlLi(SCHEMA_IN, 2000))
  await source.exec(pubCreateSql(IN_PUB, table_li))
  logProgress('inbound', 'creating the anydbd subscription')
  const conninfo = inConninfo(cfg)
  try {
    // `origin = 'none'` is required for zero-loopback: without it the inbound
    // apply worker would replay rows back to their source.
    await target.exec(
      subCreateSql(IN_SUB, conninfo, IN_PUB, IN_SLOT, ["origin = 'none'"])
    )
  } catch (error) {
    throw new Error(
      `${error.message}\n` +
        `Hint: anydbd must accept origin = 'none' and reach PostgreSQL 19 at ` +
        `${cfg.repl.pg19_from_tikvd_host}:${cfg.repl.pg19_from_tikvd_port} ` +
        '(set PG19_SUB_HOST / PG19_SUB_PORT if needed).'
    )
  }
  const inbound_ready = await waitSubscription(
    target,
    IN_SUB,
    cfg.repl.timeout * 1000,
    true
  )
  report.inbound_metadata = inbound_ready
  report.checks.push({
    id: 'inbound-subscription-metadata',
    // A missing subscription catalog is a real gap, not a silent pass; data
    // convergence still has to prove the copy below.
    ok: inbound_ready.metadata,
    detail: inbound_ready.metadata
      ? 'pg_subscription_rel / pg_stat_subscription observable'
      : 'subscription catalog not exposed; readiness taken from data convergence'
  })
  report.initial = await waitCompare(
    source,
    target,
    inTableOnly,
    { chunk: cfg.repl.chunk },
    cfg.repl.timeout * 1000
  )
  report.checks.push({
    id: 'inbound-initial-copy',
    ok: report.initial.every((item) => item.ok),
    detail: report.initial.map((item) => item.detail).join('; ')
  })
  logProgress('inbound', `running mixed DML (${cfg.repl.dml} operations)`)
  await execSqlLi(source, dmlSqlLi(SCHEMA_IN, cfg.repl.dml))
  report.after_dml = await waitCompare(
    source,
    target,
    inTableOnly,
    { chunk: cfg.repl.chunk },
    cfg.repl.timeout * 1000
  )
  report.checks.push({
    id: 'inbound-mixed-dml',
    ok: report.after_dml.every((item) => item.ok),
    detail: report.after_dml.map((item) => item.detail).join('; ')
  })
  let origin = '',
    origin_error = ''
  try {
    origin =
      (await target.execOne(
        `SELECT suborigin::text FROM pg_subscription WHERE subname = ${quoteLiteral(
          IN_SUB
        )}`
      )) ?? ''
  } catch (error) {
    origin_error = error.message
  }
  report.checks.push({
    id: 'inbound-origin-none',
    ok: origin_error === '' && origin === 'none',
    detail: origin_error
      ? `pg_subscription.suborigin unavailable: ${origin_error}`
      : `suborigin=${JSON.stringify(origin)}`
  })
  report.elapsed_ms = Date.now() - started
  report.ok = report.checks.every((item) => item.ok)
  logProgress(
    'inbound',
    report.ok ? 'passed' : 'FAILED\n' + waitLog(report.checks)
  )
  return report
}

/**
 * Bidirectional zero-loopback proof on `repl_e2e_bi.bi_rows`.
 *
 * Both subscriptions already exist. One row is written on each side; a loop
 * would replay a row back into its origin and either duplicate it or raise a
 * primary-key conflict in the apply worker.
 */
export const replBidirectional = async (cfg, ctx = {}) => {
  const tikvd = ctx.tikvd ?? dbTargetCreate(cfg.tikvd, 'anydbd'),
    pg19 = ctx.pg19 ?? dbTargetCreate(cfg.pg19, 'pg19'),
    table = `${SCHEMA_BI}.${BI_TABLE}`,
    report = { ok: false, elapsed_ms: 0, checks: [] },
    started = Date.now()
  await waitSubscription(pg19, OUT_SUB, cfg.repl.timeout * 1000)
  await waitSubscription(tikvd, IN_SUB, cfg.repl.timeout * 1000, true)
  const base = await tableCount(tikvd, table)
  await tikvd.exec(
    `INSERT INTO ${quoteQualified(table)} VALUES (1, 'tikvd', 'from-tikvd')`
  )
  await pg19.exec(
    `INSERT INTO ${quoteQualified(table)} VALUES (2, 'pg19', 'from-pg19')`
  )
  const cmp = await waitCompare(
    tikvd,
    pg19,
    [table],
    { chunk: cfg.repl.chunk },
    cfg.repl.timeout * 1000
  )
  report.compare = cmp
  report.checks.push({
    id: 'bidirectional-converges',
    ok: cmp.every((item) => item.ok),
    detail: cmp.map((item) => item.detail).join('; ')
  })
  const [tikvd_count, pg19_count] = await Promise.all([
    tableCount(tikvd, table),
    tableCount(pg19, table)
  ])
  report.counts = [tikvd_count, pg19_count]
  report.checks.push({
    id: 'bidirectional-zero-loopback',
    ok: tikvd_count === base + 2 && pg19_count === base + 2,
    detail: `expected ${base + 2} rows on each side, got anydbd=${tikvd_count} pg19=${pg19_count}`
  })
  // Update and delete must cross in the opposite direction without replay.
  await pg19.exec(
    `UPDATE ${quoteQualified(table)} SET payload = 'updated-on-pg19' WHERE id = 1`
  )
  await tikvd.exec(`DELETE FROM ${quoteQualified(table)} WHERE id = 2`)
  const after = await waitCompare(
    tikvd,
    pg19,
    [table],
    { chunk: cfg.repl.chunk },
    cfg.repl.timeout * 1000
  )
  report.after_mutation = after
  report.checks.push({
    id: 'bidirectional-update-delete',
    ok: after.every((item) => item.ok),
    detail: after.map((item) => item.detail).join('; ')
  })
  const [out_probe, in_probe] = await Promise.all([
    subscriptionProbe(pg19, OUT_SUB),
    subscriptionProbe(tikvd, IN_SUB)
  ])
  report.checks.push({
    id: 'bidirectional-apply-alive',
    ok: out_probe.ready && in_probe.ready,
    detail:
      `outbound=${out_probe.available ? out_probe.ready : 'not exposed'}, ` +
      `inbound=${in_probe.available ? in_probe.ready : 'not exposed'}`
  })
  report.elapsed_ms = Date.now() - started
  report.ok = report.checks.every((item) => item.ok)
  logProgress(
    'bidirectional',
    report.ok ? 'passed' : 'FAILED\n' + waitLog(report.checks)
  )
  return report
}

const SEVERITY_RE = /\b(ERROR|FATAL|PANIC):/

/** Returns the log sources that can prove "zero PG ERROR lines". */
export const pgLogSourceLi = (cfg) => {
  const out_li = [
    { kind: 'docker', name: cfg.pg_container, label: cfg.pg_container }
  ]
  if (cfg.tikvd.kind === 'docker' && cfg.tikvd.container)
    out_li.push({
      kind: 'docker',
      name: cfg.tikvd.container,
      label: cfg.tikvd.container
    })
  if (process.env.ANYDBD_LOG_FILE)
    out_li.push({
      kind: 'file',
      name: process.env.ANYDBD_LOG_FILE,
      label: process.env.ANYDBD_LOG_FILE
    })
  return out_li
}

/**
 * Scans every configured PostgreSQL log for ERROR/FATAL/PANIC lines.
 *
 * `since` filters docker logs; `log_offset` is the byte offset captured before
 * the run for a plain log file, so an earlier run's errors do not fail a fresh
 * run.
 */
export const pgLogErrorLi = async (cfg, since, log_offset = 0) => {
  const allow = (process.env.PG_E2E_ALLOW_PG_ERROR ?? '')
      .split(',')
      .map((text) => text.trim())
      .filter(Boolean),
    out_li = []
  for (const source of pgLogSourceLi(cfg)) {
    if (source.kind === 'docker') {
      const { code, stdout, stderr } = await hostRun([
        'docker',
        'logs',
        '--since',
        since,
        source.name
      ])
      if (code !== 0) {
        out_li.push(
          `ERROR: docker logs ${source.name} failed (${code}): ${stderr.trim()}`
        )
        continue
      }
      out_li.push(...`${stdout}\n${stderr}`.split('\n'))
    } else {
      const handle = Bun.file(source.name)
      if (!(await handle.exists())) {
        out_li.push(`ERROR: log file ${source.name} does not exist`)
        continue
      }
      out_li.push(...(await handle.slice(log_offset).text()).split('\n'))
    }
  }
  return out_li
    .filter((line) => SEVERITY_RE.test(line))
    .filter((line) => !allow.some((text) => line.includes(text)))
    .map((line) => line.trim())
}

/** Captures the current size of a plain log file before a run. */
export const pgLogOffset = async () => {
  const path = process.env.ANYDBD_LOG_FILE
  if (!path) return 0
  const handle = Bun.file(path)
  return (await handle.exists()) ? handle.size : 0
}

/**
 * Runs the full live replication suite and returns a JSON-friendly report.
 *
 * Cleanup runs first so repeated invocations are idempotent; teardown is left
 * to the caller so a failed run can be inspected.
 */
export const replRun = async (cfg) => {
  const started = new Date(),
    tikvd = dbTargetCreate(cfg.tikvd, 'anydbd'),
    pg19 = dbTargetCreate(cfg.pg19, 'pg19'),
    ctx = { tikvd, pg19 }
  if (cfg.pg19.kind === 'docker') {
    const state = await hostRun([
      'docker',
      'inspect',
      '-f',
      '{{.State.Running}}',
      cfg.pg_container
    ])
    if (state.code !== 0 || state.stdout.trim() !== 'true')
      throw new Error(
        `${cfg.pg_container} is not running; start it with docker/pg/up.js`
      )
  }
  await dbWaitReady(pg19, Math.min(cfg.repl.timeout * 1000, 30000))
  try {
    await dbWaitReady(tikvd, 30000)
  } catch (error) {
    throw new Error(
      `${error.message}\n` +
        'anydbd must be running and reachable; set ANYDBD_HOST/ANYDBD_PORT ' +
        'or ANYDBD_KIND=docker with ANYDBD_COMPOSE_FILE/ANYDBD_SERVICE.'
    )
  }
  const cleanup_warning_li = await replCleanup(tikvd, pg19)
  if (cleanup_warning_li.length) {
    console.log('  [cleanup] warnings:')
    for (const warning of cleanup_warning_li) console.log('    ' + warning)
  }
  logProgress('metadata', 'checking the PG 19 catalog surfaces on anydbd')
  await tikvd.exec('DROP TABLE IF EXISTS public.pg19_e2e_meta CASCADE')
  await tikvd.exec(
    'CREATE TABLE public.pg19_e2e_meta (' +
      'id bigint PRIMARY KEY, amount numeric(12,4) NOT NULL, ' +
      'gen bigint GENERATED ALWAYS AS (id + 1) STORED)'
  )
  const session_li = []
  for (const target of [tikvd, pg19]) {
    let timezone = '',
      datestyle = '',
      session_error = ''
    try {
      timezone = (await target.execOne('SHOW TimeZone')) ?? ''
      datestyle = (await target.execOne('SHOW DateStyle')) ?? ''
    } catch (error) {
      session_error = error.message
    }
    session_li.push({
      label: target.label,
      timezone,
      datestyle,
      error: session_error,
      // A missing or wrong session setting breaks canonical hashing, so it is
      // never treated as "unavailable"; the check fails instead.
      ok:
        session_error === '' &&
        /^(UTC|Etc\/UTC|GMT|GMT0|Universal)$/.test(timezone) &&
        datestyle.startsWith('ISO')
    })
  }
  const session_ok = session_li.every((item) => item.ok),
    // Capture the log window before the metadata checks so their errors are
    // included in the zero-ERROR scan.
    log_start = new Date(),
    log_offset = await pgLogOffset(),
    metadata = await pg19CheckRun(tikvd, 'public.pg19_e2e_meta'),
    metadata_ok = metadata.every((item) => item.ok)
  if (!metadata_ok)
    console.log(
      '  [metadata] ' +
        metadata
          .filter((item) => !item.ok)
          .map((item) => `${item.id}: ${item.detail}`)
          .join('; ')
    )
  else logProgress('metadata', `${metadata.length} PG 19 catalog checks passed`)
  const log_source_li = pgLogSourceLi(cfg),
    has_tikvd_source = log_source_li.some(
      (source) => source.label !== cfg.pg_container
    ),
    outbound = await replOutbound(cfg, ctx),
    inbound = await replInbound(cfg, ctx),
    bidirectional = await replBidirectional(cfg, ctx),
    log_error_li = await pgLogErrorLi(cfg, log_start.toISOString(), log_offset),
    log_check_li = [
      {
        id: 'tikvd-log-source',
        ok: has_tikvd_source,
        detail: has_tikvd_source
          ? log_source_li.map((source) => source.label).join(', ')
          : 'set ANYDBD_LOG_FILE (host) or ANYDBD_CONTAINER (docker)'
      },
      {
        id: 'pg-log-zero-errors',
        ok: log_error_li.length === 0,
        detail: log_error_li.slice(0, 3).join(' | ')
      }
    ]
  return {
    ok:
      session_ok &&
      metadata_ok &&
      has_tikvd_source &&
      outbound.ok &&
      inbound.ok &&
      bidirectional.ok &&
      log_error_li.length === 0,
    pg19_metadata: metadata,
    session: session_li,
    cleanup_warning_li,
    tikvd_log_source: has_tikvd_source,
    log_checks: log_check_li,
    started_at: started.toISOString(),
    elapsed_ms: Date.now() - started.getTime(),
    outbound,
    inbound,
    bidirectional,
    pg_log_error_li: log_error_li
  }
}
