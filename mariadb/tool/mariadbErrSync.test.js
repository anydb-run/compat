import { beforeAll, describe, expect, test } from 'bun:test'
import {
  mariadbVersion,
  parseErrmsg,
  parseTemplate,
  renderMariaDbErrRs,
  sync,
  unescapeText
} from './mariadbErrSync.js'

const LINE_LIMIT = 800,
  RUST_FILE_LI = [
    'mod.rs',
    'symbol_a.rs',
    'symbol_b.rs',
    'symbol_c.rs',
    'table_a.rs',
    'table_b.rs',
    'table_c.rs'
  ],
  RUST_FORBIDDEN_LI = [
    '#[allow',
    '#[expect',
    'std::collections',
    'HashMap',
    'HashSet',
    'Arc<',
    'Weak<',
    'Mutex<',
    'RwLock<',
    'parking_lot',
    'std::sync',
    'unwrap(',
    '.expect(',
    'panic!',
    'unimplemented!',
    'todo!'
  ]

let err_data = null

beforeAll(async () => {
  err_data = await sync()
})

const entryByName = (symbol) =>
    err_data.err_li.find((entry) => entry.symbol === symbol),
  rustCode = (text) =>
    text.replace(/\/\/[^\n]*/g, '').replace(/"(?:\\.|[^"\\])*"/g, '""')

describe('errmsg-utf8 catalogue', () => {
  test('matches MariaDB 13 numbers, SQLSTATEs and legacy states', () => {
    expect(err_data.mariadb_version).toBe('13.2.1')
    expect(err_data.err_cnt).toBe(1407)
    expect(err_data.language_cnt).toBe(30)
    const dup = entryByName('ER_DUP_ENTRY')
    expect(dup.errno).toBe(1062)
    expect(dup.sqlstate).toBe('23000')
    expect(dup.jdbc_sqlstate).toBe('S1009')
    const parse = entryByName('ER_PARSE_ERROR')
    expect(parse.errno).toBe(1064)
    expect(parse.sqlstate).toBe('42000')
    expect(parse.jdbc_sqlstate).toBe('s1009')
  })

  test('defaults a missing SQLSTATE to HY000', () => {
    expect(entryByName('ER_HASHCHK').sqlstate).toBe('HY000')
    expect(entryByName('ER_HASHCHK').jdbc_sqlstate).toBe('')
    expect(entryByName('ER_CANT_CREATE_TABLE').sqlstate).toBe('HY000')
  })

  test('honours start-error-number jumps', () => {
    expect(entryByName('ER_LAST_MYSQL_ERROR_MESSAGE').errno).toBe(1880)
    expect(entryByName('ER_UNUSED_18').errno).toBe(1900)
  })

  test('keeps numbers and symbols sorted and unique', () => {
    const errno_li = err_data.err_li.map((entry) => entry.errno),
      symbol_li = err_data.err_li.map((entry) => entry.symbol)
    expect([...errno_li].sort((left, right) => left - right)).toEqual(errno_li)
    expect(new Set(errno_li).size).toBe(errno_li.length)
    expect(new Set(symbol_li).size).toBe(symbol_li.length)
  })

  test('rejects malformed input deterministically', () => {
    expect(() => parseErrmsg('start-error-number 1000\nER_A')).not.toThrow()
    expect(() =>
      parseErrmsg('start-error-number 10\nER_A\nstart-error-number 9')
    ).toThrow()
    expect(() => parseErrmsg('start-error-number 1000\nER_A 12')).toThrow()
    expect(() => parseErrmsg('nonsense line')).toThrow()
  })
})

describe('message template parser', () => {
  test('splits literals and conversions', () => {
    const parsed = parseTemplate("Can't create table %sQ.%sQ (errno: %iE)")
    expect(parsed.segment_li).toEqual([
      "Can't create table ",
      '.',
      ' (errno: ',
      ')'
    ])
    expect(parsed.arg_li.map((arg) => arg.kind + arg.suffix)).toEqual([
      'sQ',
      'sQ',
      'iE'
    ])
    expect(parsed.placeholder_cnt).toBe(3)
  })

  test('understands precision, suffixes and literal percent', () => {
    const cut = parseTemplate("'%-.192sT'")
    expect(cut.arg_li).toHaveLength(1)
    expect(cut.arg_li[0].precision).toBe(192)
    expect(cut.arg_li[0].suffix).toBe('T')
    const literal = parseTemplate('100%% ready')
    expect(literal.segment_li).toEqual(['100% ready'])
    expect(literal.placeholder_cnt).toBe(0)
  })

  test('parses star and positional width arguments', () => {
    const precision = parseTemplate('%.*s')
    expect(precision.arg_li[0].precision_arg).toBe(0)
    const positional = parseTemplate('%2$*1$s')
    expect(positional.arg_li[0].position).toBe(2)
    expect(positional.arg_li[0].width_arg).toBe(1)
  })

  test('drops an unknown conversion like my_vsnprintf', () => {
    const parsed = parseTemplate('value %`s')
    expect(parsed.segment_li).toEqual(['value %s'])
    expect(parsed.placeholder_cnt).toBe(0)
  })

  test('keeps a trailing conversion suffix empty', () => {
    for (const [template, kind] of [
      ['value %s', 's'],
      ['value %i', 'i']
    ]) {
      const arg = parseTemplate(template).arg_li[0]
      expect(arg.kind).toBe(kind)
      expect(arg.suffix).toBe('')
      expect(arg.spec).toBe(`%${kind}`)
    }
  })

  test('unescapes comp_err string literals', () => {
    expect(unescapeText('line\\none')).toBe('line\none')
    expect(unescapeText('quote\\"here')).toBe('quote"here')
    expect(unescapeText('slash\\\\here')).toBe('slash\\here')
    expect(unescapeText('octal\\101')).toBe('octalA')
  })
})

describe('Rust catalogue renderer', () => {
  test('keeps every generated file below 800 lines', () => {
    const file_map = renderMariaDbErrRs(err_data)
    expect(Object.keys(file_map).sort()).toEqual(RUST_FILE_LI)
    for (const text of Object.values(file_map))
      expect(text.trimEnd().split('\n').length).toBeLessThan(LINE_LIMIT)
  })

  test('renders one shard row per catalogue entry', () => {
    const file_map = renderMariaDbErrRs(err_data),
      table_text = ['a', 'b', 'c']
        .map((suffix) => file_map[`table_${suffix}.rs`])
        .join('\n'),
      symbol_text = ['a', 'b', 'c']
        .map((suffix) => file_map[`symbol_${suffix}.rs`])
        .join('\n')
    expect(table_text.match(/MariaDbErr \{/g)).toHaveLength(err_data.err_cnt)
    expect(symbol_text.match(/^\s{2}\("/gm)).toHaveLength(err_data.err_cnt)
  })

  test('emits deterministic Rust without forbidden constructs', () => {
    const first = renderMariaDbErrRs(err_data),
      second = renderMariaDbErrRs(err_data)
    expect(second).toEqual(first)
    for (const text of Object.values(first)) {
      const code = rustCode(text)
      for (const needle of RUST_FORBIDDEN_LI) expect(code).not.toContain(needle)
    }
  })

  test('sync is deterministic', async () => {
    expect(await sync()).toEqual(err_data)
    expect(mariadbVersion()).toBe('13.2.1')
  })
})
