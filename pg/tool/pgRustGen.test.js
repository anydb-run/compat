import { beforeAll, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CASE_FILE,
  PARSER_FILE,
  generate,
  loadSuite,
  parserCaseSplit,
  primaryFeatureTag,
  renderE2eCaseData,
  renderParserTestSuite
} from './pgRustGen.js'

const SUITE_NAME = 'insert_conflict',
  HAS_RUSTC = Bun.spawnSync(['rustc', '--version']).exitCode === 0,
  // A cold rustc build can outlast the 5s default while suites run in parallel.
  RUSTC_BUILD_TIMEOUT_MS = 60_000

let suite = null

beforeAll(() => {
  suite = loadSuite(SUITE_NAME)
})

const stripRust = (text) =>
  text
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")

const expectHygiene = (text) => {
  const code = stripRust(text)
  for (const needle of [
    'unwrap(',
    '.expect(',
    'panic!',
    '#[allow',
    'std::sync',
    'std::collections',
    'HashMap',
    'HashSet',
    'Arc<',
    'Mutex<',
    'RwLock<'
  ])
    expect(code).not.toContain(needle)
  expect(code).not.toMatch(
    /\b(cases|suites|errors|messages|lines|features|rules|tables|items|columns|values|statements|fixtures|records|counts)\b/
  )
}

describe('parser suite renderer', () => {
  test('emits deterministic positive and negative gates', () => {
    const text = renderParserTestSuite([suite]),
      split = parserCaseSplit(suite)
    expect(renderParserTestSuite([suite])).toBe(text)
    expect(text).toContain('#![forbid(unsafe_code)]')
    expect(text).toContain('use anydb_parser::parse;')
    expect(text).toContain('fn insert_conflict_parse_case()')
    expect(text).toContain('assert!(')
    expect(text).toContain('PARSE_OK_LI')
    expect(text).toContain('PARSE_ERR_LI')
    expect(text).toMatch(/do select/i)
    expect(split.ok_li.length + split.err_li.length).toBe(353)
    expect(split.ok_li.some(([, sql]) => /do select/i.test(sql))).toBe(true)
    expectHygiene(text)
  })

  test('classifies syntax-negative cases separately', () => {
    const synthetic = {
        name: 'synthetic',
        case_li: [
          {
            id: 1,
            source_line: 1,
            kind: 'sql',
            supported: true,
            sql: 'select 1;',
            expect_kind: 'rows',
            feature_li: ['select'],
            expected: { kind: 'rows' }
          },
          {
            id: 2,
            source_line: 2,
            kind: 'sql',
            supported: true,
            sql: 'select from;',
            expect_kind: 'error',
            error_message: 'syntax error at or near "from"',
            feature_li: ['select'],
            expected: { kind: 'error' }
          },
          {
            id: 3,
            source_line: 3,
            kind: 'sql',
            supported: true,
            sql: 'select missing;',
            expect_kind: 'error',
            error_message: 'column "missing" does not exist',
            feature_li: ['select'],
            expected: { kind: 'error' }
          },
          {
            id: 4,
            source_line: 4,
            kind: 'meta',
            supported: true,
            sql: '\\d t',
            feature_li: ['meta'],
            expected: { kind: 'empty' }
          },
          {
            id: 5,
            source_line: 5,
            kind: 'sql',
            supported: false,
            sql: 'vacuum;',
            feature_li: ['utility'],
            expected: { kind: 'command' }
          }
        ]
      },
      split = parserCaseSplit(synthetic),
      text = renderParserTestSuite([synthetic])
    expect(split.ok_li.length).toBe(2)
    expect(split.err_li.length).toBe(1)
    expect(split.skip_li.length).toBe(2)
    expect(text).toContain('select from;')
    expect(text).toContain('select missing;')
    expect(text).not.toContain('vacuum;')
    expectHygiene(text)
  })
})

describe('runtime case renderer', () => {
  test('emits PgRegressCase records with error alignment', () => {
    const text = renderE2eCaseData([suite]),
      do_select = suite.case_li.find(
        (item) => /do select/i.test(item.sql) && item.expect_kind === 'error'
      )
    expect(text).toContain('pub struct PgRegressCase')
    expect(text).toContain('pub const PG_REGRESS_CASE_LI')
    expect(text).toContain("pub suite: &'static str")
    expect(text).toContain('pub line_no: u32')
    expect(text).toContain('pub expect_kind:')
    expect(text).toContain('pub sqlstate:')
    expect(text).toContain('pub error_message: Option<')
    expect(text).toContain('pub error_detail: Option<')
    expect(text).toContain('pub error_hint: Option<')
    expect(text).toContain('pub feature_tag:')
    expect(text).toContain('feature_tag: "on_conflict_do_select"')
    expect(text).toContain('sqlstate: "42601"')
    expect(text).toContain(
      'Some("ON CONFLICT DO SELECT requires a RETURNING clause")'
    )
    expect(primaryFeatureTag(do_select)).toBe('on_conflict_do_select')
    expectHygiene(text)
  })

  test('is deterministic', () => {
    expect(renderE2eCaseData([suite])).toBe(renderE2eCaseData([suite]))
  })
})

describe('artifact writer', () => {
  test('writes and re-checks the rendered files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pg_rgen_'))
    try {
      const result = generate({
        suite_name_li: [SUITE_NAME],
        out_dir: dir,
        write: true
      })
      expect(result.suite_cnt).toBe(1)
      expect(result.case_cnt).toBe(353)
      expect(existsSync(join(dir, PARSER_FILE))).toBe(true)
      expect(existsSync(join(dir, CASE_FILE))).toBe(true)
      expect(readFileSync(join(dir, PARSER_FILE), 'utf8')).toBe(
        renderParserTestSuite([suite])
      )
      expect(readFileSync(join(dir, CASE_FILE), 'utf8')).toBe(
        renderE2eCaseData([suite])
      )
      const checked = generate({
        suite_name_li: [SUITE_NAME],
        out_dir: dir,
        check: true
      })
      expect(checked.mismatch_cnt).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test.skipIf(!HAS_RUSTC)(
    'generated artifacts compile with rustc',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'pg_rgen_rust_')),
        stub_path = join(dir, 'stub.rs'),
        stub_lib = join(dir, 'libanydb_parser.rlib'),
        parser_path = join(dir, PARSER_FILE),
        case_path = join(dir, CASE_FILE)
      try {
        writeFileSync(
          stub_path,
          'pub fn parse(_sql: &str) -> Result<(), ()> { Ok(()) }\n'
        )
        const stub = Bun.spawnSync([
          'rustc',
          '--edition',
          '2021',
          '--crate-type',
          'lib',
          '-o',
          stub_lib,
          stub_path
        ])
        expect(stub.exitCode).toBe(0)
        writeFileSync(parser_path, renderParserTestSuite([suite]))
        writeFileSync(case_path, renderE2eCaseData([suite]))
        const case_build = Bun.spawnSync([
            'rustc',
            '--edition',
            '2021',
            '--crate-type',
            'lib',
            '--emit=metadata',
            '-o',
            join(dir, 'case.rmeta'),
            case_path
          ]),
          parser_build = Bun.spawnSync([
            'rustc',
            '--edition',
            '2021',
            '--test',
            '--extern',
            `anydb_parser=${stub_lib}`,
            '-o',
            join(dir, 'parser_test'),
            parser_path
          ])
        expect(case_build.exitCode).toBe(0)
        expect(parser_build.exitCode).toBe(0)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
    RUSTC_BUILD_TIMEOUT_MS
  )
})
