#!/usr/bin/env -S bun --no-env-file
// Deterministic bounded SQLsmith-style query generator.
//
// The reference SQLsmith binary needs libpqxx, which is not available on every
// runner. This module reproduces its essential contract without external
// dependencies: one seed produces one immutable query list, every statement is
// bounded in AST depth and output size, and the mix covers nesting, type
// resolution, joins and subqueries so the same seeds can be replayed against a
// live server.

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
);`,
  TABLE_LI = [
    {
      name: 'customer',
      alias: 'c',
      col_li: ['id', 'name', 'region', 'credit', 'active', 'created_at']
    },
    {
      name: 'orders',
      alias: 'o',
      col_li: [
        'id',
        'customer_id',
        'status',
        'amount',
        'quantity',
        'ordered_at',
        'note'
      ]
    },
    {
      name: 'line_item',
      alias: 'l',
      col_li: ['order_id', 'line_no', 'sku', 'price', 'qty', 'payload']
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
  colRef = (rng) => {
    const table = pick(rng, TABLE_LI)
    return `${table.alias}.${pick(rng, table.col_li)}`
  },
  literal = (rng) =>
    pick(rng, [...NUM_LITERAL_LI, ...TEXT_LITERAL_LI, ...KEYWORD_LI]),
  // Builds one scalar expression with a hard AST-height bound. Every operand
  // is parenthesized so the emitted statement is unambiguous at any depth.
  expr = (rng, depth) => {
    if (depth <= 0) return chance(rng, 65) ? colRef(rng) : literal(rng)
    const sub = () => `(${expr(rng, depth - 1)})`,
      kind = intBetween(rng, 0, 11)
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
        return `CASE WHEN ${sub()} THEN ${sub()} ELSE ${sub()} END`
      case 8:
        return `COALESCE(${sub()}, ${sub()})`
      case 9:
        return `NULLIF(${sub()}, ${sub()})`
      case 10:
        return `${sub()} IS ${chance(rng, 50) ? 'NULL' : 'NOT NULL'}`
      default:
        return `${sub()} BETWEEN ${sub()} AND ${sub()}`
    }
  },
  targetList = (rng, depth) => {
    const count = intBetween(rng, 1, 3),
      target_li = []
    for (let i = 0; i < count; i += 1) target_li.push(expr(rng, depth))
    return target_li.join(', ')
  },
  fromClause = (rng, _depth) => {
    const left = pick(rng, TABLE_LI),
      right = pick(rng, TABLE_LI),
      join_kind = pick(rng, ['JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'FULL JOIN']),
      base = `${left.name} AS ${left.alias}`
    if (!chance(rng, 55)) return base
    const on = `${left.alias}.${pick(rng, left.col_li)} = ${right.alias}.${pick(rng, right.col_li)}`
    return `${base} ${join_kind} ${right.name} AS ${right.alias} ON ${on}`
  },
  subquery = (rng, depth) => {
    if (depth <= 1)
      return `(SELECT ${targetList(rng, 0)} FROM ${fromClause(rng, 0)} LIMIT 1)`
    return `(SELECT ${targetList(rng, depth - 1)} FROM ${fromClause(rng, depth - 1)} WHERE ${expr(rng, depth - 1)} LIMIT 1)`
  },
  selectCore = (rng, depth) => {
    const target = chance(rng, 20)
        ? `${targetList(rng, depth)}, ${subquery(rng, depth)}`
        : targetList(rng, depth),
      from = fromClause(rng, depth),
      clause_li = [`SELECT ${target} FROM ${from}`]
    if (chance(rng, 70)) clause_li.push(`WHERE ${expr(rng, depth)}`)
    const group_col = colRef(rng)
    if (chance(rng, 25)) clause_li.push(`GROUP BY ${group_col}`)
    if (chance(rng, 15))
      clause_li.push(`HAVING ${expr(rng, Math.max(depth - 1, 1))}`)
    if (chance(rng, 30))
      clause_li.push(
        `ORDER BY ${colRef(rng)} ${chance(rng, 50) ? 'ASC' : 'DESC'}`
      )
    if (chance(rng, 30)) clause_li.push(`LIMIT ${intBetween(rng, 0, 20)}`)
    return clause_li.join(' ')
  },
  statement = (rng, depth) => {
    const core = selectCore(rng, depth)
    switch (intBetween(rng, 0, 4)) {
      case 0:
        return `(${core}) UNION ${chance(rng, 50) ? 'ALL ' : ''}(${selectCore(rng, depth)})`
      case 1:
        return `WITH cte_${intBetween(rng, 0, 9)} AS (${selectCore(rng, Math.max(depth - 1, 1))}) ${core}`
      case 2:
        return `SELECT * FROM (${core}) AS sub WHERE ${expr(rng, depth)}`
      case 3:
        return `SELECT ${targetList(rng, depth)} FROM ${fromClause(rng, depth)} WHERE ${colRef(rng)} IN ${subquery(rng, depth)}`
      default:
        return core
    }
  }

/**
 * Generates one deterministic, bounded query list for a seed.
 *
 * `count` is capped at 10000 and `depth` at 8 so a hostile configuration can
 * never turn a replay into an unbounded workload.
 */
export const queryGen = (
  seed,
  count = MAX_QUERY_DEFAULT,
  depth = MAX_DEPTH_DEFAULT
) => {
  const safe_seed = Number.isInteger(seed) ? seed >>> 0 : 0,
    safe_count = Number.isInteger(count)
      ? Math.min(Math.max(count, 1), MAX_QUERY_COUNT)
      : MAX_QUERY_DEFAULT,
    safe_depth = Number.isInteger(depth)
      ? Math.min(Math.max(depth, 0), 8)
      : MAX_DEPTH_DEFAULT,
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
    safe_count = Number.isInteger(count)
      ? Math.min(Math.max(count, 1), MAX_SEED_COUNT)
      : 1,
    seed_li = []
  for (let i = 0; i < safe_count; i += 1) seed_li.push((safe_seed + i) >>> 0)
  return seed_li
}

export {
  MAX_DEPTH_DEFAULT,
  MAX_QUERY_COUNT,
  MAX_QUERY_DEFAULT,
  MAX_SEED_COUNT,
  SCHEMA_SQL
}
