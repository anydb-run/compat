import { beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  normalizeTemplate,
  parseErrcodes,
  renderPgErrApi,
  renderPgErrRs,
  renderPgErrTable,
  sync
} from './pgErrSync.js'

const CATALOGUE_PATH = join(import.meta.dirname, 'pg_errcodes.json'),
  HAS_RUSTC = Bun.spawnSync(['rustc', '--version']).exitCode === 0,
  // A cold rustc build can outlast the 5s default while suites run in parallel.
  RUSTC_BUILD_TIMEOUT_MS = 60_000

const rustHygiene = (text) => {
  const code = text
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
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
}

let err_data = null

beforeAll(async () => {
  err_data = await sync()
})

describe('errcodes.txt catalogue', () => {
  test('maps every macro, severity and spec name', () => {
    expect(err_data.pg_version.startsWith('19')).toBe(true)
    expect(err_data.errcode_cnt).toBeGreaterThan(260)
    expect(err_data.macro_to_sqlstate.ERRCODE_SUCCESSFUL_COMPLETION).toBe(
      '00000'
    )
    expect(err_data.macro_to_sqlstate.ERRCODE_SYNTAX_ERROR).toBe('42601')
    expect(err_data.macro_to_sqlstate.ERRCODE_INSUFFICIENT_PRIVILEGE).toBe(
      '42501'
    )
    expect(err_data.macro_to_sqlstate.ERRCODE_WRONG_OBJECT_TYPE).toBe('42809')
    expect(err_data.macro_to_sqlstate.ERRCODE_INVALID_COLUMN_REFERENCE).toBe(
      '42P10'
    )
    expect(err_data.macro_to_sqlstate.ERRCODE_CARDINALITY_VIOLATION).toBe(
      '21000'
    )
    expect(err_data.macro_to_sqlstate.ERRCODE_UNIQUE_VIOLATION).toBe('23505')
    expect(err_data.macro_to_sqlstate.ERRCODE_TRANSACTION_TIMEOUT).toBe('25P04')
    expect(err_data.sqlstate_to_info['42601'].spec_name).toBe('syntax_error')
    expect(err_data.sqlstate_to_info['42601'].severity).toBe('E')
    expect(err_data.sqlstate_to_info['00000'].severity).toBe('S')
    expect(err_data.sqlstate_to_info['01000'].severity).toBe('W')
  })

  test('rejects comments, sections and malformed rows', () => {
    const parsed = parseErrcodes(
      '# comment\nSection: Class 00 - ok\n00000 S ERRCODE_X ok_name\n' +
        'bad E ERRCODE_Y broken\n42601 E ERRCODE_SYNTAX_ERROR syntax_error\n'
    )
    expect(parsed.entry_li.length).toBe(2)
    expect(parsed.macro_to_sqlstate).toEqual({
      ERRCODE_X: '00000',
      ERRCODE_SYNTAX_ERROR: '42601'
    })
    expect(parsed.sqlstate_to_info['00000'].spec_name).toBe('ok_name')
  })
})

describe('backend message templates', () => {
  test('normalises C format placeholders', () => {
    const simple = normalizeTemplate('relation "%s" already exists'),
      numeric = normalizeTemplate('value %lld out of range for %u bytes'),
      percent = normalizeTemplate('100%% complete')
    expect(simple.placeholder_cnt).toBe(1)
    expect(simple.segments).toEqual(['relation "', '" already exists'])
    expect(numeric.placeholder_cnt).toBe(2)
    expect(percent.segments).toEqual(['100% complete'])
  })

  test('captures PostgreSQL 19 ON CONFLICT DO SELECT messages', () => {
    const by_template = new Map(
      err_data.errmsg_rules.map((rule) => [rule.template, rule])
    )
    const returning = by_template.get(
        'ON CONFLICT DO SELECT requires a RETURNING clause'
      ),
      exclusion = by_template.get(
        '{} not supported with exclusion constraints'
      ),
      second_time = by_template.get(
        '{} command cannot affect row a second time'
      )
    expect(returning.sqlstate).toBe('42601')
    expect(returning.macro).toBe('ERRCODE_SYNTAX_ERROR')
    expect(exclusion.sqlstate).toBe('42809')
    expect(second_time.sqlstate).toBe('21000')
    expect(returning.pg19).toBe(true)
    expect(exclusion.pg19).toBe(true)
  })

  test('keeps an anchored matcher for every rule', () => {
    expect(err_data.errmsg_rules.length).toBeGreaterThan(1000)
    for (const rule of err_data.errmsg_rules) {
      expect(rule.sqlstate).toMatch(/^[0-9A-Z]{5}$/)
      expect(rule.regex.startsWith('^')).toBe(true)
      expect(rule.regex.endsWith('$')).toBe(true)
      expect(rule.literal_len).toBeGreaterThanOrEqual(4)
    }
  })
})

const MODULE_FILE_LI = [
  'mod.rs',
  'condition.rs',
  'constant.rs',
  'errmsg.rs',
  'errmsg_bucket.rs',
  'errmsg_exact_a.rs',
  'errmsg_exact_b.rs',
  'errmsg_exact_c.rs',
  'errmsg_tpl_a.rs',
  'errmsg_tpl_b.rs',
  'errmsg_tpl_c.rs'
]

describe('Rust catalogue renderer', () => {
  test('emits the protocol module tree', () => {
    const file_map = renderPgErrRs(err_data)
    expect(Object.keys(file_map).sort()).toEqual([...MODULE_FILE_LI].sort())
    for (const [file_name, text] of Object.entries(file_map)) {
      expect(file_name.endsWith('.rs')).toBe(true)
      expect(text.split('\n').length).toBeLessThanOrEqual(801)
      rustHygiene(text)
    }
  })

  test('emits constants, tables and a panic-free lookup', () => {
    const file_map = renderPgErrRs(err_data),
      api = renderPgErrApi(err_data),
      table = renderPgErrTable(err_data)
    expect(table).toContain('pub enum Severity')
    expect(table).toContain('pub struct PgErrorDef')
    expect(file_map['mod.rs']).not.toContain('pub use anydb_base')
    expect(api).toContain('lookup_errmsg_sqlstate')
    expect(api).toContain('SQLSTATE_SYNTAX_ERROR')
    for (const name of [
      'PG_ERR_TABLE', 'PgErrorDef', 'Severity', 'lookup_condition',
      'SQLSTATE_OUT_OF_MEMORY', 'SQLSTATE_STATEMENT_TOO_COMPLEX'
    ]) expect(api).not.toContain(name)
    expect(file_map['constant.rs']).toContain(
      'pub const SQLSTATE_SYNTAX_ERROR: &str = "42601";'
    )
    expect(file_map['constant.rs']).toContain(
      'pub const SQLSTATE_WRONG_OBJECT_TYPE: &str = "42809";'
    )
    expect(file_map['condition.rs']).toContain('pub fn lookup_sqlstate')
    expect(table).toContain(
      'pub const PG_ERR_TABLE: &[PgErrorDef]'
    )
    expect(table).toContain('const fn build_class_range()')
    expect(table).toContain('static PG_ERR_CLASS_RANGE')
    expect(table).toContain('pub fn lookup_condition')
    expect(file_map['errmsg.rs']).toContain('struct PgErrmsgRule')
    expect(file_map['errmsg.rs']).not.toContain('pub struct PgErrmsgRule')
    expect(file_map['errmsg.rs']).toContain('const PG_ERRMSG_EXACT_SHARD_LI')
    expect(file_map['errmsg.rs']).toContain('const PG_ERRMSG_TPL_SHARD_LI')
    expect(file_map['errmsg.rs']).toContain('fn exact_lookup')
    expect(file_map['errmsg.rs']).toContain('fn scan_rule_range')
    expect(file_map['errmsg.rs']).toContain('pub fn lookup_errmsg_sqlstate')
    expect(file_map['errmsg.rs']).toContain(
      'best.map(|(sqlstate, ..)| sqlstate)'
    )
    expect(file_map['errmsg.rs']).not.toContain('PG_ERRMSG_RULE_LI')
    expect(file_map['errmsg.rs']).not.toContain('const PG_ERRMSG_ANY_RANGE')
    expect(file_map['errmsg_bucket.rs']).toContain('const PG_ERRMSG_ANY_RANGE')
    expect(file_map['errmsg_bucket.rs']).toContain(
      'const PG_ERRMSG_BUCKET_RANGE_LI'
    )
  })

  test('renders deterministically', () => {
    expect(JSON.stringify(renderPgErrRs(err_data))).toBe(
      JSON.stringify(renderPgErrRs(err_data))
    )
  })

  test('catalogue on disk matches the scan', () => {
    const disk = readFileSync(CATALOGUE_PATH, 'utf8')
    // Parse before comparing so a repository formatter may reflow arrays.
    expect(JSON.stringify(JSON.parse(disk))).toBe(JSON.stringify(err_data))
  })

  test.skipIf(!HAS_RUSTC)(
    'generated Rust modules compile as a library',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'pg_err_rs_')),
        metadata_path = join(dir, 'pg_err.rmeta')
      try {
        for (const [file_name, text] of Object.entries(renderPgErrRs(err_data)))
          writeFileSync(join(dir, file_name), text)
        const result = Bun.spawnSync([
          'rustc',
          '--edition',
          '2024',
          '--crate-name',
          'pg_err_gen',
          '--crate-type',
          'lib',
          '--emit=metadata',
          '-o',
          metadata_path,
          join(dir, 'mod.rs')
        ])
        expect(result.stderr.toString()).toBe('')
        expect(result.exitCode).toBe(0)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
    RUSTC_BUILD_TIMEOUT_MS
  )
})
