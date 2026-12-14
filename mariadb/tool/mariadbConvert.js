#!/usr/bin/env -S bun
// Convert the bounded MariaDB `mysql-test` tier-1 list into regress fixtures.
//
// Inputs (read-only):
//   ref/protocol/mariadb/mysql-test/main/<name>.test
//   ref/protocol/mariadb/mysql-test/main/<name>.result
//   compat/mariadb/tool/mtr_tier1.txt
//
// Outputs:
//   compat/mariadb/regress/<name>.json   parsed statements and expected rows
//   compat/mariadb/regress/index.json    deterministic census and coverage
//
// The converter then runs `mariadbErrSync.js --write-rust` and
// `mariadbRustGen.js` serially, so one `upgrade.sh convert --only mariadb`
// pass produces the JSON error catalogue, the Rust error tree and the parser
// corpus. Every output is byte-stable across repeated runs.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { mtrParse } from './mtr.js'
import { expectedBuild } from './mtrResult.js'

const TOOL_DIR = import.meta.dirname,
  REPO_ROOT = join(TOOL_DIR, '..', '..', '..'),
  MARIADB_SOURCE =
    process.env.MARIADB_SOURCE ??
    join(REPO_ROOT, 'ref', 'protocol', 'mariadb'),
  MTR_ROOT = join(MARIADB_SOURCE, 'mysql-test'),
  MAIN_DIR = join(MTR_ROOT, 'main'),
  REGRESS_DIR = join(TOOL_DIR, '..', 'regress'),
  TIER1_PATH = join(TOOL_DIR, 'mtr_tier1.txt'),
  INDEX_PATH = join(REGRESS_DIR, 'index.json'),
  ERR_SYNC = join(TOOL_DIR, 'mariadbErrSync.js'),
  RUST_GEN = join(TOOL_DIR, 'mariadbRustGen.js')

// Coverage buckets keyed by test-name prefix heuristics.
const CATEGORY_RULE_LI = [
  ['ddl', /^(create|alter|drop|truncate|rename|comment_|check_constraint|constraints|foreign_key|index|view|trigger|procedure|function|event)/],
  ['dml', /^(insert|update|delete|replace|load|bulk_replace|multi_update|multi_delete)/],
  ['query', /^(select|join|subquery|union|group_by|order_by|having|distinct|aggregate|count|exists|cte|with)/],
  ['type', /^(bit|bool|bigint|binary|blob|char|date|datetime|decimal|double|enum|float|int|json|numeric|real|set|smallint|text|time|timestamp|tinyint|varbinary|varchar|year|cast|type|ctype)/],
  ['func', /^(func|func_|case|compare|str|string|concat|math|numeric|cast|coalesce|if|nullif)/],
  ['privilege', /^(grant|revoke|create_user|alter_user|drop_user|privileges|auth)/],
  ['trans', /^(trans|commit|rollback|savepoint|xa|lock|isolation)/],
  ['show', /^(show|describe|desc|explain|analyze|information_schema|i_s)/]
]

// Resolves the coverage bucket of one test name.
export const categoryOf = (name) => {
  for (const [category, rule] of CATEGORY_RULE_LI) if (rule.test(name)) return category
  return 'other'
}

// Reads the tier-1 manifest, ignoring blank lines and trailing comments.
export const tier1Read = (path = TIER1_PATH) => {
  if (!existsSync(path)) throw new Error(`missing tier-1 manifest: ${path}`)
  const name_li = []
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.replace(/#.*$/, '').trim()
    if (!line) continue
    name_li.push(line.replace(/\.test$/, ''))
  }
  return name_li
}

// Parses and aligns one `main/<name>.test` pair.
export const suiteConvert = (name) => {
  const test_path = join(MAIN_DIR, `${name}.test`),
    result_path = join(MAIN_DIR, `${name}.result`)
  if (!existsSync(test_path)) throw new Error(`missing MTR test: ${test_path}`)
  if (!existsSync(result_path))
    throw new Error(`missing MTR result: ${result_path}`)
  const record_li = mtrParse(test_path, {
      roots: [MTR_ROOT]
    }),
    expected_li = expectedBuild(
      record_li,
      readFileSync(result_path, 'utf8'),
      name
    )
  if (record_li.length === 0)
    throw new Error(`${name}: the converted statement list is empty`)
  return {
    name,
    category: categoryOf(name),
    source: `mysql-test/main/${name}.test`,
    statement_li: record_li.map((record, index) => ({
      line: record.line,
      sql: record.sql,
      sorted: record.sorted === true,
      ...(record.replace_column_li
        ? { replace_column_li: record.replace_column_li }
        : {}),
      ...(record.replace_regex_li
        ? { replace_regex_li: record.replace_regex_li }
        : {}),
      ...(record.replace_pair_li
        ? { replace_pair_li: record.replace_pair_li }
        : {}),
      expected: expected_li[index]
    }))
  }
}

// Serializes one fixture with a stable key order.
const fixtureJson = (fixture) => {
  const statement_li = fixture.statement_li.map((statement) => ({
    line: statement.line,
    sql: statement.sql,
    ...(statement.sorted ? { sorted: true } : {}),
    ...(statement.replace_column_li
      ? { replace_column_li: statement.replace_column_li }
      : {}),
    ...(statement.replace_regex_li
      ? { replace_regex_li: statement.replace_regex_li }
      : {}),
    ...(statement.replace_pair_li
      ? { replace_pair_li: statement.replace_pair_li }
      : {})
  }))
  return JSON.stringify(
    {
      name: fixture.name,
      category: fixture.category,
      source: fixture.source,
      statement_li,
      expected_li: fixture.statement_li.map((statement) => statement.expected)
    },
    null,
    2
  ) + '\n'
}

// Runs one child converter and fails loudly on a non-zero exit.
const childRun = (script, arg_li = []) => {
  const result = spawnSync('bun', [script, ...arg_li], {
    cwd: TOOL_DIR,
    env: process.env,
    encoding: 'utf8'
  })
  if (result.status !== 0)
    throw new Error(
      `${script} failed with exit code ${result.status}\n${result.stderr || result.stdout}`
    )
  if (result.stdout.trim()) process.stdout.write(result.stdout)
}

// Converts every tier-1 file and refreshes the index.
export const convert = ({ name_li = tier1Read(), quiet = false } = {}) => {
  mkdirSync(REGRESS_DIR, { recursive: true })
  for (const entry of existsSync(REGRESS_DIR) ? readdirSync(REGRESS_DIR) : [])
    if (entry.endsWith('.json') && entry !== 'index.json')
      rmSync(join(REGRESS_DIR, entry))
  const fixture_li = [],
    category_cnt = {}
  for (const name of name_li) {
    const fixture = suiteConvert(name)
    writeFileSync(join(REGRESS_DIR, `${name}.json`), fixtureJson(fixture))
    fixture_li.push({ name, category: fixture.category })
    category_cnt[fixture.category] = (category_cnt[fixture.category] ?? 0) + 1
  }
  const file_li = fixture_li.map((entry) => entry.name).sort(),
    statement_cnt = fixture_li.reduce(
      (sum, entry) =>
        sum +
        JSON.parse(readFileSync(join(REGRESS_DIR, `${entry.name}.json`), 'utf8'))
          .statement_li.length,
      0
    ),
    index = {
      mariadb_version: readFileSync(join(MARIADB_SOURCE, 'VERSION'), 'utf8')
        .split('\n')
        .filter((line) => /^MYSQL_VERSION_(MAJOR|MINOR|PATCH)=/.test(line))
        .map((line) => line.split('=')[1].trim())
        .join('.'),
      file_cnt: file_li.length,
      statement_cnt,
      category_cnt: Object.fromEntries(
        Object.entries(category_cnt).sort(([left], [right]) =>
          left < right ? -1 : left > right ? 1 : 0
        )
      ),
      file_li
    }
  writeFileSync(INDEX_PATH, JSON.stringify(index, null, 2) + '\n')
  if (!quiet)
    console.log(
      `converted ${index.file_cnt} MTR files (${index.statement_cnt} statements) -> ` +
        `compat/mariadb/regress/`
    )
  return index
}


const main = () => {
  convert()
  childRun(ERR_SYNC, ['--write-rust'])
  childRun(RUST_GEN)
}

if (import.meta.main) main()
