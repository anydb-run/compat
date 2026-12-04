#!/usr/bin/env -S bun --no-env-file
// Deterministic bounded query generator for the PostgreSQL SQLancer oracles.
//
// The upstream SQLancer jar needs Maven and a live CREATE DATABASE workload.
// This module reproduces the NoREC, TLP (WHERE/aggregate/HAVING) and PQS oracle
// transformations over a fixed fixture so the exact same seeds can be replayed
// anywhere, with or without the upstream binary. Every oracle case is a plain
// SQL object; the runner executes it and compares the observed rows.

const SCHEMA_NAME = 'sqlancer',
  TABLE_LI = [
    { name: 't0', col_li: ['c0', 'c1', 'c2', 'c3', 'c4', 'c5'] },
    { name: 't1', col_li: ['c0', 'c1', 'c2', 'c3', 'c4', 'c5'] },
    { name: 't2', col_li: ['c0', 'c1', 'c2', 'c3', 'c4', 'c5'] }
  ],
  COLUMN_LI = [
    { name: 'c0', type: 'int4' },
    { name: 'c1', type: 'int4' },
    { name: 'c2', type: 'text' },
    { name: 'c3', type: 'bool' },
    { name: 'c4', type: 'numeric' },
    { name: 'c5', type: 'int8' }
  ],
  INT_LITERAL_LI = ['-2', '0', '1', '3', '7', '42'],
  NUM_LITERAL_LI = ['-2.25', '0.0', '1.5', '3.0'],
  TEXT_LITERAL_LI = ["'a'", "'b'", "'ab'", "''"],
  BOOL_LITERAL_LI = ['TRUE', 'FALSE'],
  COMPARE_OP_LI = ['=', '<>', '<', '<=', '>', '>='],
  JOIN_KIND_LI = ['JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'FULL JOIN'],
  AGG_FUNC_LI = ['MAX', 'MIN', 'SUM', 'COUNT', 'BOOL_AND', 'BOOL_OR', 'BIT_AND', 'BIT_OR'],
  ORACLE_LI = ['norec', 'tlp', 'pqs'],
  TLP_KIND_LI = ['where', 'aggregate', 'having'],
  MAX_SEED_COUNT = 1_000,
  MAX_CASE_COUNT = 2_000,
  MAX_DEPTH_DEFAULT = 4,
  MAX_CASE_DEFAULT = 40

const SCHEMA_SQL = `SET client_min_messages = warning;
DROP SCHEMA IF EXISTS ${SCHEMA_NAME} CASCADE;
CREATE SCHEMA ${SCHEMA_NAME};
CREATE TABLE ${SCHEMA_NAME}.t0 (c0 int4, c1 int4, c2 text, c3 bool, c4 numeric(12, 2), c5 int8);
CREATE TABLE ${SCHEMA_NAME}.t1 (c0 int4, c1 int4, c2 text, c3 bool, c4 numeric(12, 2), c5 int8);
CREATE TABLE ${SCHEMA_NAME}.t2 (c0 int4, c1 int4, c2 text, c3 bool, c4 numeric(12, 2), c5 int8);
INSERT INTO ${SCHEMA_NAME}.t0 VALUES
  (0, 1, 'a', TRUE, 1.50, 10),
  (1, NULL, 'b', FALSE, NULL, -3),
  (2, 3, NULL, TRUE, 2.25, 7),
  (3, -1, '', NULL, 0.00, 0),
  (4, 2, 'ab', FALSE, -1.75, 42),
  (5, NULL, NULL, TRUE, 3.00, NULL);
INSERT INTO ${SCHEMA_NAME}.t1 VALUES
  (0, 2, 'a', FALSE, 2.50, 5),
  (1, NULL, NULL, TRUE, 1.00, NULL),
  (2, 3, 'c', NULL, -1.50, 9),
  (3, 4, 'd', FALSE, 0.00, -2),
  (4, NULL, 'a', TRUE, NULL, 1),
  (5, 1, '', NULL, 4.25, 3);
INSERT INTO ${SCHEMA_NAME}.t2 VALUES
  (0, NULL, 'b', TRUE, 0.50, 6),
  (1, 0, 'a', NULL, NULL, -1),
  (2, -2, NULL, FALSE, 1.25, 8),
  (3, 3, 'ab', TRUE, -3.00, NULL),
  (4, NULL, '', FALSE, 2.75, 0),
  (5, 1, 'c', NULL, NULL, 11);`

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
  colPick = (rng) => pick(rng, COLUMN_LI),
  literal = (type, rng) => {
    switch (type) {
      case 'text':
        return pick(rng, TEXT_LITERAL_LI)
      case 'bool':
        return pick(rng, BOOL_LITERAL_LI)
      case 'numeric':
        return pick(rng, NUM_LITERAL_LI)
      default:
        return pick(rng, INT_LITERAL_LI)
    }
  },
  qual = (alias, column) => `${alias}.${column}`,
  // Builds one boolean leaf over a column of one driving alias.
  leafPredicate = (rng, alias) => {
    const column = colPick(rng),
      ref = qual(alias, column.name),
      kind = intBetween(rng, 0, 12)
    switch (kind) {
      case 0:
        return `${ref} IS NULL`
      case 1:
        return `${ref} IS NOT NULL`
      case 2:
        return column.type === 'bool' ? ref : `${ref} <> ${literal(column.type, rng)}`
      case 3:
        return column.type === 'bool'
          ? `${ref} = ${literal(column.type, rng)}`
          : `${ref} ${pick(rng, COMPARE_OP_LI)} ${literal(column.type, rng)}`
      case 4:
        if (column.type === 'text') return `${ref} LIKE ${pick(rng, ["'a%'", "'%b'", "'_'", "'ab'"])}`
        if (column.type === 'bool') return `${ref} IS NOT NULL`
        return `${ref} BETWEEN ${literal(column.type, rng)} AND ${literal(column.type, rng)}`
      case 5:
        return column.type === 'text'
          ? `${ref} IN (${pick(rng, TEXT_LITERAL_LI)}, ${pick(rng, TEXT_LITERAL_LI)})`
          : `${ref} IN (${literal(column.type, rng)}, ${literal(column.type, rng)}, NULL)`
      case 6:
        return column.type === 'bool' ? `NOT ${ref}` : `${ref} IS DISTINCT FROM ${literal(column.type, rng)}`
      case 7:
        return column.type === 'int4' || column.type === 'int8' || column.type === 'numeric'
          ? `${ref} + ${pick(rng, INT_LITERAL_LI)} ${pick(rng, COMPARE_OP_LI)} ${pick(rng, INT_LITERAL_LI)}`
          : `${ref} IS NOT NULL`
      case 8:
        return column.type === 'bool'
          ? `${ref} IS ${pick(rng, ['TRUE', 'FALSE', 'NOT TRUE', 'NOT FALSE'])}`
          : `${ref} IS NULL`
      case 9:
        if (column.type === 'text') {
          return `${ref} || ${pick(rng, TEXT_LITERAL_LI)} ${pick(rng, COMPARE_OP_LI)} ${pick(rng, TEXT_LITERAL_LI)}`
        }
        if (column.type === 'bool') return `${ref} = ${literal('bool', rng)}`
        return `${ref} * 2 ${pick(rng, COMPARE_OP_LI)} ${pick(rng, INT_LITERAL_LI)}`
      case 10:
        if (column.type === 'text') return `${ref} ILIKE ${pick(rng, ["'A%'", "'%B'", "'_b'"])}`
        if (column.type === 'bool') {
          return `EXISTS (SELECT 1 FROM ${SCHEMA_NAME}.t2 AS s WHERE s.c3 = ${ref})`
        }
        return `EXISTS (SELECT 1 FROM ${SCHEMA_NAME}.t2 AS s WHERE s.c0 = ${ref})`
      case 11:
        if (column.type === 'text') return `${ref} ~ ${pick(rng, ["'^a'", "'b$'", "'a|b'"])}`
        if (column.type === 'bool') {
          return `${ref} IN (SELECT s.c3 FROM ${SCHEMA_NAME}.t2 AS s WHERE s.c3 IS NOT NULL)`
        }
        return `${ref} IN (SELECT s.c1 FROM ${SCHEMA_NAME}.t2 AS s WHERE s.c1 IS NOT NULL)`
      case 12:
        return `${ref} IS NOT DISTINCT FROM ${literal(column.type, rng)}`
      default:
        return column.type === 'text'
          ? `${ref} <> ${literal('text', rng)}`
          : `${ref} ${pick(rng, COMPARE_OP_LI)} ${literal(column.type, rng)}`
    }
  },
  // Builds one bounded three-valued predicate over any of the driving aliases.
  predicateGen = (rng, depth, alias_li) => {
    const alias = pick(rng, alias_li)
    if (depth <= 0 || chance(rng, 45)) return leafPredicate(rng, alias)
    const left = predicateGen(rng, depth - 1, alias_li),
      right = predicateGen(rng, depth - 1, alias_li)
    switch (intBetween(rng, 0, 3)) {
      case 0:
        return `(${left} AND ${right})`
      case 1:
        return `(${left} OR ${right})`
      case 2:
        return `NOT (${left})`
      default:
        return `(${left} AND NOT (${right}))`
    }
  },
  // FROM clause over one relation, optionally joined with t1 on c0.
  fromGen = (rng) => {
    if (!chance(rng, 35)) return { sql: `${SCHEMA_NAME}.t0 AS a`, alias_li: ['a'] }
    return {
      sql: `${SCHEMA_NAME}.t0 AS a ${pick(rng, JOIN_KIND_LI)} ${SCHEMA_NAME}.t1 AS b ON a.c0 = b.c0`,
      alias_li: ['a', 'b']
    }
  },
  // Fetch expression used by the WHERE partition oracle.
  selectExprGen = (rng, alias_li) => {
    const alias = pick(rng, alias_li)
    switch (intBetween(rng, 0, 19)) {
      case 0:
        return `${alias}.c0`
      case 1:
        return `${alias}.c1`
      case 2:
        return `${alias}.c2`
      case 3:
        return `${alias}.c3`
      case 4:
        return `${alias}.c4`
      case 5:
        return `${alias}.c5`
      case 6:
        return `${alias}.c1 + ${pick(rng, INT_LITERAL_LI)}`
      case 7:
        return `${alias}.c5 - 3`
      case 8:
        return `upper(${alias}.c2)`
      case 9:
        return `length(${alias}.c2)`
      case 10:
        return `coalesce(${alias}.c1, 0)`
      case 11:
        return `${alias}.c1::int8`
      case 12:
        return `${alias}.c1::text`
      case 13:
        return `CASE WHEN ${alias}.c3 THEN ${alias}.c1 ELSE 0 END`
      case 14:
        return `${alias}.c3 IS NULL`
      case 15:
        return `(SELECT max(s.c0) FROM ${SCHEMA_NAME}.t2 AS s)`
      case 16:
        return `EXISTS (SELECT 1 FROM ${SCHEMA_NAME}.t2 AS s WHERE s.c0 = ${alias}.c0)`
      case 17:
        return `${alias}.c1 IN (SELECT s.c1 FROM ${SCHEMA_NAME}.t2 AS s WHERE s.c1 IS NOT NULL)`
      case 18:
        return `CASE WHEN ${alias}.c3 IS NULL THEN 'n' ELSE ${alias}.c2 END`
      default:
        return `abs(${alias}.c1)`
    }
  },
  tablePick = (rng) => pick(rng, TABLE_LI),
  noRecCase = (rng) => {
    const from = fromGen(rng),
      predicate = predicateGen(rng, MAX_DEPTH_DEFAULT, from.alias_li)
    return {
      kind: 'norec',
      optimized: `SELECT a.c0 FROM ${from.sql} WHERE ${predicate}`,
      unoptimized: `SELECT COALESCE(SUM(CAST((${predicate}) AS int4)), 0) FROM ${from.sql}`
    }
  },
  tlpWhereCase = (rng) => {
    const from = fromGen(rng),
      predicate = predicateGen(rng, MAX_DEPTH_DEFAULT, from.alias_li),
      select = `SELECT ${selectExprGen(rng, from.alias_li)} AS v FROM ${from.sql}`
    return {
      kind: 'tlp_where',
      original: select,
      partition_li: [
        `${select} WHERE ${predicate}`,
        `${select} WHERE NOT (${predicate})`,
        `${select} WHERE (${predicate}) IS NULL`
      ],
      union: chance(rng, 50)
    }
  },
  aggregatePick = (rng) => {
    const func = pick(rng, AGG_FUNC_LI)
    switch (func) {
      case 'COUNT':
        return { func, arg_li: ['a.c1', 'a.c0', '*'] }
      case 'BOOL_AND':
      case 'BOOL_OR':
        return { func, arg_li: ['a.c3'] }
      case 'BIT_AND':
      case 'BIT_OR':
        return { func, arg_li: ['a.c1', 'a.c5'] }
      case 'SUM':
        return { func, arg_li: ['a.c1', 'a.c5'] }
      default:
        return { func, arg_li: ['a.c2', 'a.c1', 'a.c5'] }
    }
  },
  // TLP aggregate: the aggregate over the original query equals the outer
  // aggregate over the three predicate partitions.
  tlpAggregateCase = (rng) => {
    const from = fromGen(rng),
      predicate = predicateGen(rng, MAX_DEPTH_DEFAULT, from.alias_li),
      agg = aggregatePick(rng),
      source = pick(rng, agg.arg_li),
      base = `FROM ${from.sql}`,
      partition_li = [
        `SELECT ${agg.func}(${source}) AS agg0 ${base} WHERE ${predicate}`,
        `SELECT ${agg.func}(${source}) AS agg0 ${base} WHERE NOT (${predicate})`,
        `SELECT ${agg.func}(${source}) AS agg0 ${base} WHERE (${predicate}) IS NULL`
      ],
      outer = agg.func === 'COUNT' ? 'SUM' : agg.func
    return {
      kind: 'tlp_aggregate',
      original: `SELECT ${agg.func}(${source}) AS agg0 ${base}`,
      outer,
      partition_li
    }
  },
  havingLeaf = (rng) => {
    switch (intBetween(rng, 0, 5)) {
      case 0:
        return `count(*) > ${intBetween(rng, 0, 2)}`
      case 1:
        return `count(a.c2) < ${intBetween(rng, 0, 3)}`
      case 2:
        return `sum(a.c1) IS NULL`
      case 3:
        return `max(a.c5) > ${pick(rng, INT_LITERAL_LI)}`
      case 4:
        return `a.c1 IS NOT NULL`
      default:
        return `a.c1 > ${pick(rng, INT_LITERAL_LI)}`
    }
  },
  havingPredicateGen = (rng, depth) => {
    if (depth <= 0 || chance(rng, 55)) return havingLeaf(rng)
    const left = havingPredicateGen(rng, depth - 1),
      right = havingPredicateGen(rng, depth - 1)
    switch (intBetween(rng, 0, 2)) {
      case 0:
        return `(${left} AND ${right})`
      case 1:
        return `(${left} OR ${right})`
      default:
        return `NOT (${left})`
    }
  },
  // TLP HAVING: group keys covered by the original query equal the union of
  // the three HAVING partitions.
  tlpHavingCase = (rng) => {
    const from = fromGen(rng),
      predicate = havingPredicateGen(rng, 2),
      select = `SELECT a.c1 AS v FROM ${from.sql} GROUP BY a.c1`
    return {
      kind: 'tlp_having',
      original: select,
      partition_li: [
        `${select} HAVING ${predicate}`,
        `${select} HAVING NOT (${predicate})`,
        `${select} HAVING (${predicate}) IS NULL`
      ],
      union: chance(rng, 50)
    }
  },
  tlpCase = (rng) => {
    switch (pick(rng, TLP_KIND_LI)) {
      case 'aggregate':
        return tlpAggregateCase(rng)
      case 'having':
        return tlpHavingCase(rng)
      default:
        return tlpWhereCase(rng)
    }
  },
  // Deterministic PQS case: the runner reads the pivot row and materializes
  // the predicate plus one expected expression from it.
  pqsCase = (rng) => ({
    kind: 'pqs',
    table: tablePick(rng).name,
    offset: intBetween(rng, 0, 5),
    cond_li: [
      { column: colPick(rng).name, mode: pick(rng, ['eq', 'eq', 'isnull', 'notnull']) },
      { column: colPick(rng).name, mode: pick(rng, ['eq', 'eq', 'isnull', 'notnull']) }
    ],
    join_op: chance(rng, 25) ? 'OR' : 'AND',
    expr: pick(rng, ['add', 'upper', 'length', 'coalesce', 'notnull', 'negate'])
  }),
  oracleCaseGen = (rng, oracle) => {
    switch (oracle === 'mixed' ? pick(rng, ORACLE_LI) : oracle) {
      case 'norec':
        return noRecCase(rng)
      case 'tlp':
        return tlpCase(rng)
      default:
        return pqsCase(rng)
    }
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

/**
 * Generates one deterministic bounded oracle case list for a seed.
 *
 * `oracle` is `mixed`, `norec`, `tlp` or `pqs`. Unknown names fall back to the
 * deterministic mixed rotation so a typo can never widen the workload.
 */
export const caseGen = (seed, count = MAX_CASE_DEFAULT, oracle = 'mixed') => {
  const safe_seed = Number.isInteger(seed) ? seed >>> 0 : 0,
    safe_count = Number.isInteger(count)
      ? Math.min(Math.max(count, 1), MAX_CASE_COUNT)
      : MAX_CASE_DEFAULT,
    safe_oracle = ORACLE_LI.includes(oracle) ? oracle : 'mixed',
    rng = rngNew(safe_seed),
    case_li = []
  for (let i = 0; i < safe_count; i += 1) {
    case_li.push(oracleCaseGen(rng, safe_oracle))
  }
  return case_li
}

/**
 * Materializes one PQS case from the pivot row read by the runner.
 *
 * Every condition is forced to hold for the pivot row. Returns `null` when the
 * expected expression is undefined for the pivot value so the runner can skip
 * that case instead of guessing.
 */
export const pqsBuild = (test_case, pivot) => {
  const value_of = (name) => pivot[name],
    colType = (name) => COLUMN_LI.find((column) => column.name === name).type,
    sqlValue = (name) => {
      const value = value_of(name),
        type = colType(name)
      if (value === null) return null
      if (type === 'text') return `'${String(value).replaceAll("'", "''")}'`
      if (type === 'bool') return value === 't' ? 'TRUE' : 'FALSE'
      return String(value)
    },
    pivot_col_li = ['c0', 'c1', 'c2', 'c3', 'c4', 'c5'],
    cond_li = []
  for (const cond of test_case.cond_li) {
    const ref = qual('a', cond.column),
      value = sqlValue(cond.column)
    // A mismatch between the requested mode and the pivot value falls back to
    // equality so the pivot always stays inside its own rectified result.
    if (cond.mode === 'isnull' && value === null) cond_li.push(`${ref} IS NULL`)
    else if (cond.mode === 'notnull' && value !== null) cond_li.push(`${ref} IS NOT NULL`)
    else cond_li.push(value === null ? `${ref} IS NULL` : `${ref} = ${value}`)
  }
  const predicate = `(${cond_li.join(` ${test_case.join_op} `)})`,
    expr_li = {
      add: () => {
        const value = value_of('c1')
        return { sql: 'a.c1 + 1', value: value === null ? null : String(Number(value) + 1), type: 'int' }
      },
      upper: () => {
        const value = value_of('c2')
        return { sql: 'upper(a.c2)', value: value === null ? null : String(value).toUpperCase(), type: 'text' }
      },
      length: () => {
        const value = value_of('c2')
        return { sql: 'length(a.c2)', value: value === null ? null : String(value.length), type: 'int' }
      },
      coalesce: () => ({ sql: 'coalesce(a.c1, 0)', value: String(value_of('c1') ?? '0'), type: 'int' }),
      notnull: () => ({ sql: 'a.c2 IS NOT NULL', value: value_of('c2') === null ? 'f' : 't', type: 'bool' }),
      negate: () => {
        const value = value_of('c1')
        return { sql: '-a.c1', value: value === null ? null : String(-Number(value)), type: 'int' }
      }
    },
    expected = expr_li[test_case.expr]()
  const target_li = pivot_col_li.map((name) => `a.${name} AS t0${name}`),
    query = `SELECT ${target_li.join(', ')}, ${expected.sql} AS t0e0 FROM ${SCHEMA_NAME}.${test_case.table} AS a WHERE ${predicate}`,
    contain_li = pivot_col_li.map((name) => {
      const value = sqlValue(name)
      return value === null ? `result.t0${name} IS NULL` : `result.t0${name} = ${value}`
    })
  contain_li.push(
    expected.value === null
      ? 'result.t0e0 IS NULL'
      : expected.type === 'text'
        ? `result.t0e0 = '${expected.value.replaceAll("'", "''")}'`
        : expected.type === 'bool'
          ? `result.t0e0 = ${expected.value === 't' ? 'TRUE' : 'FALSE'}`
          : `result.t0e0 = ${expected.value}`
  )
  return {
    query,
    containment: `SELECT count(*) AS n FROM (${query}) AS result WHERE ${contain_li.join(' AND ')}`
  }
}

export {
  MAX_CASE_COUNT,
  MAX_CASE_DEFAULT,
  MAX_DEPTH_DEFAULT,
  MAX_SEED_COUNT,
  ORACLE_LI,
  SCHEMA_NAME,
  SCHEMA_SQL,
  TLP_KIND_LI,
  TABLE_LI
}
