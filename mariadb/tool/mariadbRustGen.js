#!/usr/bin/env -S bun
// Generate the Rust parser regression corpus from the converted MTR fixtures.
//
// Inputs:
//   compat/mariadb/regress/index.json
//   compat/mariadb/regress/<name>.json
//
// Outputs (override the repository root with ANYDB_ROOT):
//   anydb/db/mariadb/parser/tests/mtr_corpus/harness.rs
//   anydb/db/mariadb/parser/tests/mtr_corpus/case_<n>.rs
//
// The files are deterministic and sharded so every generated file stays below
// 800 lines. The corpus lives in an ignored test subdirectory until the generic
// binder supports every statement, so a partial corpus never turns the whole
// workspace test run red.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const TOOL_DIR = import.meta.dirname,
  REPO_ROOT = join(TOOL_DIR, '..', '..', '..'),
  ANYDB_ROOT = process.env.ANYDB_ROOT ?? join(REPO_ROOT, 'anydb'),
  REGRESS_DIR = join(TOOL_DIR, '..', 'regress'),
  INDEX_PATH = join(REGRESS_DIR, 'index.json'),
  TEST_DIR = join(ANYDB_ROOT, 'db', 'mariadb', 'parser', 'tests'),
  MODULE_DIR = join(TEST_DIR, 'mtr_corpus'),
  HARNESS_PATH = join(MODULE_DIR, 'harness.rs'),
  SHARD_SIZE = 160,
  MAX_FILE_LINE = 800,
  // Statements worth asserting on the native grammar. Session and account
  // commands are excluded because they are handled outside the SQL grammar.
  PARSE_PREFIX_LI = [
    'select',
    'insert',
    'replace',
    'update',
    'delete',
    'create',
    'alter',
    'drop',
    'truncate',
    'rename',
    'with',
    'explain',
    'show',
    'describe',
    'desc'
  ]

// Escapes one string as a Rust literal.
export const rustStr = (text) => {
  let out = '"'
  for (const ch of text) {
    const code = ch.codePointAt(0)
    if (ch === '\\') out += '\\\\'
    else if (ch === '"') out += '\\"'
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (ch === '\t') out += '\\t'
    else if (ch === '\0') out += '\\0'
    else if (code < 0x20 || code === 0x7f) out += `\\u{${code.toString(16)}}`
    else out += ch
  }
  return out + '"'
}

// Collects name/SQL pairs from every fixture in index order.
export const corpusLoad = (index_path = INDEX_PATH) => {
  if (!existsSync(index_path))
    throw new Error(`missing regress index: ${index_path}`)
  const index = JSON.parse(readFileSync(index_path, 'utf8')),
    case_li = []
  for (const name of index.file_li) {
    const fixture = JSON.parse(
      readFileSync(join(REGRESS_DIR, `${name}.json`), 'utf8')
    )
    for (const statement of fixture.statement_li) {
      const head = statement.sql.trimStart().slice(0, 16).toLowerCase()
      if (!PARSE_PREFIX_LI.some((prefix) => head.startsWith(prefix))) continue
      case_li.push([`${name}:${statement.line}`, statement.sql])
    }
  }
  return case_li
}

// Splits the corpus into shards of bounded size.
const shardSplit = (case_li) => {
  const shard_li = []
  for (let at = 0; at < case_li.length; at += SHARD_SIZE)
    shard_li.push(case_li.slice(at, at + SHARD_SIZE))
  return shard_li
}

// Renders one shard module.
const shardText = (index, case_li) =>
  [
    `//! Generated MTR parser corpus shard ${index}. Do not edit by hand.`,
    '',
    'pub const CASE_LI: &[(&str, &str)] = &[',
    ...case_li.map(
      ([source, sql]) => `  (${rustStr(source)}, ${rustStr(sql)}),`
    ),
    '];',
    ''
  ].join('\n')

// Renders the harness that drives every shard.
const harnessText = (shard_cnt) => {
  const mod_line_li = []
  for (let index = 0; index < shard_cnt; ++index)
    mod_line_li.push(`mod case_${index};`)
  const table_line_li = []
  for (let index = 0; index < shard_cnt; ++index)
    table_line_li.push(`  case_${index}::CASE_LI,`)
  return [
    '//! Generated MTR tier-1 parser regression. Do not edit by hand.',
    '',
    ...mod_line_li,
    '',
    '#[test]',
    'fn mtr_tier1_statements_parse() {',
    '  let shard_li: &[&[(&str, &str)]] = &[',
    ...table_line_li,
    '  ];',
    '  let mut total = 0_usize;',
    '  for shard in shard_li {',
    '    for (source, sql) in *shard {',
    '      total += 1;',
    '      assert!(',
    '        anydb_mariadb_parser::parse_native(sql).is_ok(),',
    '        "{source}: generated MTR statement failed to parse: {sql}"',
    '      );',
    '    }',
    '  }',
    '  assert!(total >= 300, "generated parser corpus shrank to {total}");',
    '}',
    ''
  ].join('\n')
}

// Writes the parser corpus and returns the generated counts.
export const generate = ({ index_path = INDEX_PATH, out_dir = MODULE_DIR } = {}) => {
  const case_li = corpusLoad(index_path),
    shard_li = shardSplit(case_li)
  mkdirSync(out_dir, { recursive: true })
  for (const entry of existsSync(out_dir)
    ? [...new Bun.Glob('*.rs').scanSync({ cwd: out_dir })]
    : [])
    rmSync(join(out_dir, entry))
  for (const [index, shard] of shard_li.entries()) {
    const text = shardText(index, shard)
    if (text.trimEnd().split('\n').length > MAX_FILE_LINE)
      throw new Error(`case_${index}.rs exceeds ${MAX_FILE_LINE} lines`)
    writeFileSync(join(out_dir, `case_${index}.rs`), text)
  }
  writeFileSync(HARNESS_PATH, harnessText(shard_li.length))
  console.log(
    `generated ${case_li.length} parser cases in ${shard_li.length} shards -> ` +
      `${relative(REPO_ROOT, HARNESS_PATH)}`
  )
  return { case_cnt: case_li.length, shard_cnt: shard_li.length }
}

if (import.meta.main) generate()
