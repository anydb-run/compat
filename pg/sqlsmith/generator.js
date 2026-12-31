#!/usr/bin/env -S bun --no-env-file
// Deterministic bounded SQLsmith-style query generator.
//
// The reference SQLsmith binary needs libpqxx, which is not available on every
// runner. This module reproduces its essential contract without external
// dependencies: one seed produces one immutable query list, every statement is
// bounded in AST depth and output size, and the mix covers secondary index
// lookups, window functions, CTEs, DML RETURNING, multi-branch joins,
// multi-branch CASE/COALESCE, ANY($1), and nested subqueries so the same seeds
// can be replayed against a live server.

const SCHEMA_SQL = `SET client_min_messages = warning;
DROP SCHEMA IF EXISTS sqlsmith CASCADE;
CREATE SCHEMA sqlsmith;
SET search_path = sqlsmith;
CREATE TABLE customer (
  id int8 PRIMARY KEY,
  name text NOT NULL,
  region text,
  credit numeric(12, 2),
  active bool DEFAULT true,
  created_at timestamptz
);
CREATE TABLE orders (
  id int8 PRIMARY KEY,
  customer_id int8 NOT NULL,
  status text,
  amount numeric(12, 2),
  quantity int4,
  ordered_at timestamptz,
  note text
);
CREATE TABLE line_item (
  order_id int8 NOT NULL,
  line_no int4 NOT NULL,
  sku text,
  price numeric(12, 2),
  qty int4,
  payload jsonb,
  PRIMARY KEY (order_id, line_no)
);
CREATE INDEX idx_customer_region_active ON customer (region, active);
CREATE INDEX idx_orders_customer_status ON orders (customer_id, status, ordered_at);
CREATE INDEX idx_line_item_sku_price ON line_item (sku, price);`,
  TABLE_LI = [
    {
      name: 'customer',
      alias: 'c',
      col_li: ['id', 'name', 'region', 'credit', 'active', 'created_at'],
      num_col_li: ['id', 'credit'],
      text_col_li: ['name', 'region'],
      pk_li: ['id']
    },
    {
      name: 'orders',
      alias: 'o',
      col_li: ['id', 'customer_id', 'status', 'amount', 'quantity', 'ordered_at', 'note'],
      num_col_li: ['id', 'customer_id', 'amount', 'quantity'],
      text_col_li: ['status', 'note'],
      pk_li: ['id']
    },
    {
      name: 'line_item',
      alias: 'l',
      col_li: ['order_id', 'line_no', 'sku', 'price', 'qty', 'payload'],
      num_col_li: ['order_id', 'line_no', 'price', 'qty'],
      text_col_li: ['sku'],
      pk_li: ['order_id', 'line_no']
    }
  ],
  NUM_FUNC_LI = ['abs', 'ceil', 'floor', 'round', 'sign', 'sqrt'],
  TEXT_FUNC_LI = ['lower', 'upper', 'length', 'btrim', 'md5'],
  BIN_OP_LI = ['+', '-', '*', '/', '%'],
  CMP_OP_LI = ['=', '<>', '<', '<=', '>', '>='],
  CAST_TYPE_LI = ['int4', 'int8', 'numeric', 'text', 'bool', 'timestamptz'],
  NUM_LITERAL_LI = ['0', '1', '2', '3', '7', '42', '100', '1.5', '-1', '0.25'],
  TEXT_LITERAL_LI = ["'a'", "'b'", "'ok'", "'2026-01-01'", "''"],
  KEYWORD_LI = ['NULL', 'TRUE', 'FALSE'],
  JOIN_KIND_LI = ['JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'FULL JOIN'],
  MAX_DEPTH_DEFAULT = 6,
  MAX_QUERY_DEFAULT = 100,
  MAX_SEED_COUNT = 1_000,
  MAX_QUERY_COUNT = 10_000

const rngNew = (seed) => {
    let state = seed >>> 0
    return () => {
      state = (state + 0x6d2b79f5) >>> 0
      let t = state
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  },
  pick = (rng, li) => li[Math.floor(rng() * li.length)],
  intBetween = (rng, lo, hi) => lo + Math.floor(rng() * (hi - lo + 1)),
  chance = (rng, percent) => rng() * 100 < percent,
  shuffledTables = (rng) => {
    const li = [...TABLE_LI]
    for (let i = li.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1))
      ;[li[i], li[j]] = [li[j], li[i]]
    }
    return li
  },
  colRef = (rng, scope_li = TABLE_LI) => {
    const table = pick(rng, scope_li)
    return `${table.alias}.${pick(rng, table.col_li)}`
  },
  numColRef = (rng, scope_li = TABLE_LI) => {
    const table = pick(rng, scope_li)
    return `${table.alias}.${pick(rng, table.num_col_li)}`
  },
  literal = (rng) => pick(rng, [...NUM_LITERAL_LI, ...TEXT_LITERAL_LI, ...KEYWORD_LI]),
  // Builds a multi-branch CASE expression with bounded branch depth.
  caseExpr = (rng, depth, scope_li) => {
    const branch_cnt = depth >= 2 ? intBetween(rng, 2, 3) : 2,
      sub_depth = Math.max(depth - 2, 0),
      branch_li = []
    for (let i = 0; i < branch_cnt; i += 1) {
      branch_li.push(
        `WHEN (${expr(rng, sub_depth, scope_li)}) THEN (${expr(rng, sub_depth, scope_li)})`
      )
    }
    return `CASE ${branch_li.join(' ')} ELSE (${expr(rng, sub_depth, scope_li)}) END`
  },
  // Builds a multi-argument COALESCE expression.
  coalesceExpr = (rng, depth, scope_li) => {
    const arg_cnt = depth >= 2 ? intBetween(rng, 2, 4) : 2,
      sub_depth = Math.max(depth - 2, 0),
      arg_li = []
    for (let i = 0; i < arg_cnt; i += 1) arg_li.push(`(${expr(rng, sub_depth, scope_li)})`)
    return `COALESCE(${arg_li.join(', ')})`
  },
  // Builds one scalar expression with a hard AST-height bound. Every operand
  // is parenthesized so the emitted statement is unambiguous at any depth.
  expr = (rng, depth, scope_li = TABLE_LI) => {
    if (depth <= 0) return chance(rng, 65) ? colRef(rng, scope_li) : literal(rng)
    const sub = (d = depth - 1) => `(${expr(rng, d, scope_li)})`,
      kind = intBetween(rng, 0, 12)
    switch (kind) {
      case 0:
        return `${sub()} ${pick(rng, BIN_OP_LI)} ${sub()}`
      case 1:
        return `${sub()} ${pick(rng, CMP_OP_LI)} ${sub()}`
      case 2:
        return `(${sub()} ${chance(rng, 50) ? 'AND' : 'OR'} ${sub()})`
      case 3:
        return `NOT ${sub()}`
      case 4:
        return `${pick(rng, NUM_FUNC_LI)}(${sub()})`
      case 5:
        return `${pick(rng, TEXT_FUNC_LI)}(${sub()}::text)`
      case 6:
        return `CAST(${sub()} AS ${pick(rng, CAST_TYPE_LI)})`
      case 7:
        return caseExpr(rng, depth, scope_li)
      case 8:
        return coalesceExpr(rng, depth, scope_li)
      case 9:
        return `NULLIF(${sub()}, ${sub()})`
      case 10:
        return `${sub()} IS ${chance(rng, 50) ? 'NULL' : 'NOT NULL'}`
      case 11:
        return `${sub(Math.max(depth - 2, 0))} BETWEEN ${sub(Math.max(depth - 2, 0))} AND ${sub(Math.max(depth - 2, 0))}`
      default:
        return `${sub(Math.max(depth - 2, 0))} ${pick(rng, CMP_OP_LI)} ANY($1)`
    }
  },
  windowExpr = (rng, scope_li = TABLE_LI) => {
    const part_col = colRef(rng, scope_li),
      order_col = colRef(rng, scope_li),
      dir = chance(rng, 50) ? 'ASC' : 'DESC',
      over_parts = []
    if (chance(rng, 80)) over_parts.push(`PARTITION BY ${part_col}`)
    if (chance(rng, 50)) {
      const sum_col = numColRef(rng, scope_li)
      over_parts.push(`ORDER BY ${order_col} ${dir}`)
      if (chance(rng, 40)) over_parts.push('ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW')
      return `SUM(${sum_col}) OVER (${over_parts.join(' ')})`
    }
    over_parts.push(`ORDER BY ${order_col} ${dir}`)
    return `ROW_NUMBER() OVER (${over_parts.join(' ')})`
  },
  targetList = (rng, depth, scope_li = TABLE_LI) => {
    const count = intBetween(rng, 1, 3),
      target_li = []
    for (let i = 0; i < count; i += 1) {
      if (i === count - 1 && chance(rng, 22)) target_li.push(windowExpr(rng, scope_li))
      else target_li.push(expr(rng, depth, scope_li))
    }
    return target_li.join(', ')
  },
  joinEdgeOn = (left, right) => {
    if (left.name === 'customer' && right.name === 'orders')
      return `${left.alias}.id = ${right.alias}.customer_id`
    if (left.name === 'orders' && right.name === 'customer')
      return `${left.alias}.customer_id = ${right.alias}.id`
    if (left.name === 'orders' && right.name === 'line_item')
      return `${left.alias}.id = ${right.alias}.order_id`
    if (left.name === 'line_item' && right.name === 'orders')
      return `${left.alias}.order_id = ${right.alias}.id`
    return `${left.alias}.${left.pk_li[0]} = ${right.alias}.${right.pk_li[0]}`
  },
  fromClause = (rng, _depth, force_multi_join = false) => {
    const [t0, t1, t2] = shuffledTables(rng),
      base = `${t0.name} AS ${t0.alias}`
    if (!force_multi_join && !chance(rng, 60)) return { sql: base, scope_li: [t0] }
    const join1 = pick(rng, JOIN_KIND_LI),
      on1 = chance(rng, 70)
        ? joinEdgeOn(t0, t1)
        : `${t0.alias}.${pick(rng, t0.col_li)} = ${t1.alias}.${pick(rng, t1.col_li)}`,
      two_way = `${base} ${join1} ${t1.name} AS ${t1.alias} ON ${on1}`
    if (!force_multi_join && !chance(rng, 45)) return { sql: two_way, scope_li: [t0, t1] }
    const join2 = pick(rng, JOIN_KIND_LI),
      anchor = chance(rng, 50) ? t1 : t0,
      on2 = chance(rng, 70)
        ? joinEdgeOn(anchor, t2)
        : `${anchor.alias}.${pick(rng, anchor.col_li)} = ${t2.alias}.${pick(rng, t2.col_li)}`
    return {
      sql: `${two_way} ${join2} ${t2.name} AS ${t2.alias} ON ${on2}`,
      scope_li: [t0, t1, t2]
    }
  },
  subquery = (rng, depth) => {
    const sub_depth = Math.max(depth - 1, 0),
      from = fromClause(rng, sub_depth)
    if (depth <= 1) {
      return `(SELECT ${targetList(rng, 0, from.scope_li)} FROM ${from.sql} LIMIT 1)`
    }
    return `(SELECT ${targetList(rng, sub_depth, from.scope_li)} FROM ${from.sql} WHERE ${expr(rng, sub_depth, from.scope_li)} LIMIT 1)`
  },
  selectCore = (rng, depth, force_multi_join = false) => {
    const from = fromClause(rng, depth, force_multi_join),
      target = chance(rng, 18)
        ? `${targetList(rng, depth, from.scope_li)}, ${subquery(rng, depth)}`
        : targetList(rng, depth, from.scope_li),
      clause_li = [`SELECT ${target} FROM ${from.sql}`]
    if (chance(rng, 75)) clause_li.push(`WHERE ${expr(rng, depth, from.scope_li)}`)
    const group_col = colRef(rng, from.scope_li)
    if (chance(rng, 22)) clause_li.push(`GROUP BY ${group_col}`)
    if (chance(rng, 12))
      clause_li.push(`HAVING ${expr(rng, Math.max(depth - 1, 1), from.scope_li)}`)
    if (chance(rng, 30)) {
      clause_li.push(`ORDER BY ${colRef(rng, from.scope_li)} ${chance(rng, 50) ? 'ASC' : 'DESC'}`)
    }
    if (chance(rng, 30)) clause_li.push(`LIMIT ${intBetween(rng, 0, 20)}`)
    return clause_li.join(' ')
  },
  // Generates a query specifically targeting one of the secondary indexes.
  indexSelect = (rng, depth) => {
    const sub_depth = Math.max(depth - 1, 0),
      kind = intBetween(rng, 0, 2)
    if (kind === 0) {
      const region = pick(rng, TEXT_LITERAL_LI),
        active = chance(rng, 50) ? 'TRUE' : 'FALSE',
        pred = chance(rng, 40)
          ? `c.region = ANY($1)`
          : `c.region = ${region} AND c.active = ${active}`
      return `SELECT c.id, c.name, ${coalesceExpr(rng, sub_depth, [TABLE_LI[0]])} FROM customer AS c WHERE ${pred} ORDER BY c.region, c.id LIMIT ${intBetween(rng, 1, 15)}`
    }
    if (kind === 1) {
      const cid = pick(rng, ['1', '2', '3', '7', '42']),
        status = pick(rng, TEXT_LITERAL_LI),
        pred = chance(rng, 40)
          ? `o.customer_id = ${cid} AND o.status = ANY($1)`
          : `o.customer_id = ${cid} AND o.status = ${status}`
      return `SELECT o.id, o.customer_id, o.amount, ${caseExpr(rng, sub_depth, [TABLE_LI[1]])} FROM orders AS o WHERE ${pred} ORDER BY o.ordered_at DESC NULLS LAST LIMIT ${intBetween(rng, 1, 15)}`
    }
    const sku = pick(rng, TEXT_LITERAL_LI),
      price = pick(rng, ['0.25', '1.5', '42', '100']),
      pred = chance(rng, 40)
        ? `l.sku = ANY($1) AND l.price >= ${price}`
        : `l.sku = ${sku} AND l.price >= ${price}`
    return `SELECT l.order_id, l.line_no, l.sku, l.price FROM line_item AS l WHERE ${pred} ORDER BY l.sku, l.price ASC LIMIT ${intBetween(rng, 1, 15)}`
  },
  // Generates a query showcasing ROW_NUMBER() and SUM(...) window functions.
  windowSelect = (rng, depth) => {
    const from = fromClause(rng, depth, chance(rng, 50)),
      part_col = colRef(rng, from.scope_li),
      order_col = colRef(rng, from.scope_li),
      sum_col = numColRef(rng, from.scope_li),
      sub_depth = Math.max(depth - 1, 0),
      where = chance(rng, 70) ? ` WHERE ${expr(rng, sub_depth, from.scope_li)}` : ''
    return `SELECT ${colRef(rng, from.scope_li)}, ROW_NUMBER() OVER (PARTITION BY ${part_col} ORDER BY ${order_col} ${chance(rng, 50) ? 'ASC' : 'DESC'}) AS rn, SUM(${sum_col}) OVER (PARTITION BY ${part_col} ORDER BY ${order_col} ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running_sum FROM ${from.sql}${where} LIMIT ${intBetween(rng, 1, 25)}`
  },
  // Generates single- or multi-CTE WITH queries.
  cteStatement = (rng, depth) => {
    const sub_depth = Math.max(depth - 1, 0),
      base_a = `cte_a (k, v) AS (SELECT ${colRef(rng, [TABLE_LI[0]])}, ${coalesceExpr(rng, sub_depth, [TABLE_LI[0]])} FROM customer AS c WHERE c.region = ANY($1) OR c.active = TRUE LIMIT 20)`
    if (chance(rng, 50)) {
      const base_b = `cte_b (k, amt) AS (SELECT o.customer_id, SUM(o.amount) FROM orders AS o GROUP BY o.customer_id)`
      return `WITH ${base_a}, ${base_b} SELECT cte_a.k, cte_a.v, COALESCE(cte_b.amt, 0, -1), ROW_NUMBER() OVER (ORDER BY cte_a.k DESC) FROM cte_a LEFT JOIN cte_b ON cte_a.k = cte_b.k LIMIT ${intBetween(rng, 1, 20)}`
    }
    return `WITH ${base_a} SELECT cte_a.k, cte_a.v FROM cte_a WHERE cte_a.k IS NOT NULL ORDER BY cte_a.k LIMIT ${intBetween(rng, 1, 20)}`
  },
  // Generates INSERT / UPDATE / DELETE ... RETURNING statements.
  dmlReturningStatement = (rng, depth) => {
    const sub_depth = Math.max(depth - 1, 0),
      kind = intBetween(rng, 0, 2)
    if (kind === 0) {
      const row_id = intBetween(rng, 1, 100_000),
        name = pick(rng, TEXT_LITERAL_LI),
        region = pick(rng, TEXT_LITERAL_LI),
        credit = pick(rng, ['0', '1.5', '42', '100'])
      if (chance(rng, 50)) {
        return `INSERT INTO customer (id, name, region, credit, active) VALUES (${row_id}, ${name}, ${region}, ${credit}, ${chance(rng, 50) ? 'TRUE' : 'FALSE'}) ON CONFLICT (id) DO UPDATE SET region = EXCLUDED.region, credit = EXCLUDED.credit RETURNING id, name, region`
      }
      return `INSERT INTO orders (id, customer_id, status, amount, quantity) VALUES (${row_id}, ${intBetween(rng, 1, 50)}, ${pick(rng, TEXT_LITERAL_LI)}, ${credit}, ${intBetween(rng, 1, 10)}) ON CONFLICT (id) DO NOTHING RETURNING id, customer_id, status`
    }
    if (kind === 1) {
      if (chance(rng, 50)) {
        return `UPDATE orders AS o SET status = COALESCE(o.status, 'ok', 'pending'), amount = (${expr(rng, sub_depth, [TABLE_LI[1]])}) WHERE o.customer_id = ANY($1) OR o.id = ${intBetween(rng, 1, 20)} RETURNING o.id, o.status, o.amount`
      }
      return `UPDATE customer AS c SET region = ${pick(rng, TEXT_LITERAL_LI)}, active = ${chance(rng, 50) ? 'TRUE' : 'FALSE'} WHERE c.region = ANY($1) RETURNING c.id, c.region`
    }
    if (chance(rng, 50)) {
      return `DELETE FROM line_item AS l WHERE l.order_id = ANY($1) AND l.qty >= 0 RETURNING l.order_id, l.line_no, l.sku`
    }
    return `WITH doomed AS (SELECT c.id FROM customer AS c WHERE c.region = ${pick(rng, TEXT_LITERAL_LI)} LIMIT 5) DELETE FROM orders AS o WHERE o.customer_id IN (SELECT id FROM doomed) RETURNING o.id, o.customer_id`
  },
  statement = (rng, depth) => {
    switch (intBetween(rng, 0, 8)) {
      case 0:
        return `(${selectCore(rng, depth)}) UNION ${chance(rng, 50) ? 'ALL ' : ''}(${selectCore(rng, depth)})`
      case 1:
        return cteStatement(rng, depth)
      case 2:
        return `SELECT * FROM (${selectCore(rng, depth, true)}) AS sub WHERE ${expr(rng, Math.max(depth - 1, 0))}`
      case 3: {
        const from = fromClause(rng, depth)
        return `SELECT ${targetList(rng, depth, from.scope_li)} FROM ${from.sql} WHERE ${colRef(rng, from.scope_li)} IN ${subquery(rng, depth)}`
      }
      case 4:
        return indexSelect(rng, depth)
      case 5:
        return windowSelect(rng, depth)
      case 6:
        return dmlReturningStatement(rng, depth)
      case 7:
        return selectCore(rng, depth, true)
      default:
        return selectCore(rng, depth)
    }
  }

/**
 * Generates one deterministic, bounded query list for a seed.
 *
 * `count` is capped at 10000 and `depth` at 8 so a hostile configuration can
 * never turn a replay into an unbounded workload.
 */
export const queryGen = (seed, count = MAX_QUERY_DEFAULT, depth = MAX_DEPTH_DEFAULT) => {
  const safe_seed = Number.isInteger(seed) ? seed >>> 0 : 0,
    safe_count = Number.isInteger(count)
      ? Math.min(Math.max(count, 1), MAX_QUERY_COUNT)
      : MAX_QUERY_DEFAULT,
    safe_depth = Number.isInteger(depth) ? Math.min(Math.max(depth, 0), 8) : MAX_DEPTH_DEFAULT,
    rng = rngNew(safe_seed),
    query_li = []
  for (let i = 0; i < safe_count; i += 1) {
    query_li.push(`${statement(rng, safe_depth)};`)
  }
  return query_li
}

/**
 * Expands a base seed into the deterministic seed list used by one replay.
 */
export const seedListGen = (seed, count = 4) => {
  const safe_seed = Number.isInteger(seed) ? seed >>> 0 : 0,
    safe_count = Number.isInteger(count) ? Math.min(Math.max(count, 1), MAX_SEED_COUNT) : 1,
    seed_li = []
  for (let i = 0; i < safe_count; i += 1) seed_li.push((safe_seed + i) >>> 0)
  return seed_li
}

export { MAX_DEPTH_DEFAULT, MAX_QUERY_COUNT, MAX_QUERY_DEFAULT, SCHEMA_SQL }
