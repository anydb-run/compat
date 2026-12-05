import { beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  normalizeTemplate,
  parseErrcodes,
  renderPgErrRs,
  sync
} from './pgErrSync.js'

const CATALOGUE_PATH = join(import.meta.dirname, 'pg_errcodes.json'),
  HAS_RUSTC = Bun.spawnSync(['rustc', '--version']).exitCode === 0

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

describe('Rust catalogue renderer', () => {
  test('emits constants, tables and a panic-free lookup', () => {
    const text = renderPgErrRs(err_data)
    expect(text).toContain('pub enum Severity')
    expect(text).toContain('pub struct PgErrorDef')
    expect(text).toContain('struct PgErrmsgRule')
    expect(text).not.toContain('pub struct PgErrmsgRule')
    expect(text).toContain('pub const PG_ERR_TABLE: &[PgErrorDef]')
    expect(text).toContain('const PG_ERRMSG_TPL_LI: &[PgErrmsgRule]')
    expect(text).not.toContain('PG_ERRMSG_RULE_LI')
    expect(text).toContain('pub const SQLSTATE_SYNTAX_ERROR: &str = "42601";')
    expect(text).toContain(
      'pub const SQLSTATE_WRONG_OBJECT_TYPE: &str = "42809";'
    )
    expect(text).toContain('pub fn lookup_errmsg_sqlstate')
    expect(text).toContain('pub fn lookup_sqlstate')
    expect(text).toContain('pub fn lookup_condition')
    expect(text).toContain('best.map(|(sqlstate, ..)| sqlstate)')
    rustHygiene(text)
  })

  test('renders deterministically', () => {
    expect(renderPgErrRs(err_data)).toBe(renderPgErrRs(err_data))
  })

  test('catalogue on disk matches the scan', () => {
    const disk = readFileSync(CATALOGUE_PATH, 'utf8')
    // Parse before comparing so a repository formatter may reflow arrays.
    expect(JSON.stringify(JSON.parse(disk))).toBe(JSON.stringify(err_data))
  })

  test.skipIf(!HAS_RUSTC)('generated Rust compiles as a library', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pg_err_rs_')),
      source_path = join(dir, 'pg_err.rs'),
      metadata_path = join(dir, 'pg_err.rmeta')
    try {
      writeFileSync(source_path, renderPgErrRs(err_data))
      const result = Bun.spawnSync([
        'rustc',
        '--edition',
        '2021',
        '--crate-type',
        'lib',
        '--emit=metadata',
        '-o',
        metadata_path,
        source_path
      ])
      expect(result.stderr.toString()).toBe('')
      expect(result.exitCode).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
