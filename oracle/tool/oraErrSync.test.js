import { beforeAll, describe, expect, test } from 'bun:test'
import {
  CURATED_ORA_LI,
  catalogueBuild,
  ivorysqlVersion,
  oraCode,
  oraRefScan,
  orafceVersion,
  pragmaParse,
  renderOraErrRs,
  sqlstateParse,
  sync
} from './oraErrSync.js'

const LINE_LIMIT = 800,
  DIALECT_ORA_LI = [
    1, 18, 54, 60, 600, 900, 904, 923, 932, 933, 942, 955, 1013, 1017, 1031,
    1400, 1403, 1422, 1426, 1453, 1476, 1722, 1830, 2091, 2290, 2291, 2292,
    2396, 3001, 3113, 6502, 6511, 6512, 6550, 6572, 6578, 8177, 12514, 12592,
    20000
  ],
  UPSTREAM_ORA_LI = [
    923, 932, 1001, 1403, 1422, 1428, 1476, 1482, 1489, 1705, 1719, 1760, 1799,
    1830, 1843, 1861, 2303, 4063, 6502, 6510, 6512, 6572, 6578, 23322, 29262,
    29274
  ],
  RUST_FILE_LI = [
    'condition_a.rs',
    'condition_b.rs',
    'condition_c.rs',
    'mod.rs',
    'ora_a.rs',
    'ora_b.rs',
    'ora_c.rs',
    'pragma.rs',
    'sqlstate_a.rs',
    'sqlstate_b.rs',
    'sqlstate_c.rs'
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

const entryByOra = (ora) => err_data.ora_li.find((entry) => entry.ora === ora),
  rustCode = (text) =>
    text.replace(/\/\/[^\n]*/g, '').replace(/"(?:\\.|[^"\\])*"/g, '""')

describe('IvorySQL 6 and orafce catalogue', () => {
  test('pins the upstream versions', () => {
    expect(err_data.ivorysql_version).toBe('6.0')
    expect(err_data.pg_version).toBe('19.0')
    expect(err_data.orafce_version).toBe('4.17.3')
    expect(ivorysqlVersion()).toEqual(['6.0', '19.0'])
    expect(orafceVersion()).toBe('4.17.3')
  })

  test('parses every SQLSTATE definition', () => {
    expect(err_data.sqlstate_cnt).toBe(266)
    expect(err_data.sqlstate_li).toHaveLength(266)
    const no_data = err_data.sqlstate_li.find(
        (entry) => entry.sqlstate === '02000'
      ),
      condition = err_data.sqlstate_li.find(
        (entry) => entry.condition === 'no_data_found'
      )
    expect(no_data.severity).toBe('W')
    expect(no_data.condition).toBe('no_data')
    expect(condition.sqlstate).toBe('P0002')
    expect(condition.severity).toBe('E')
  })

  test('rejects malformed SQLSTATE input', () => {
    expect(sqlstateParse('02000 W ERRCODE_NO_DATA no_data')).toHaveLength(1)
    expect(sqlstateParse('02000 W ERRCODE_NO_DATA')).toHaveLength(1)
    expect(() => sqlstateParse('0200 W ERRCODE_NO_DATA')).toThrow()
    expect(() => sqlstateParse('02000 X ERRCODE_NO_DATA')).toThrow()
    expect(() => sqlstateParse('02000 W BAD_MACRO')).toThrow()
    expect(() => sqlstateParse('02000 W ERRCODE_NO_DATA Bad-Name')).toThrow()
  })
})

describe('PRAGMA EXCEPTION_INIT bounds', () => {
  test('matches pl_exception_type.c', () => {
    expect(err_data.pragma).toEqual({
      ansi_no_data_found: 100,
      excluded_sqlcode: -1403,
      min_sqlcode: -1000000
    })
  })

  test('rejects a truncated validation body', () => {
    const partial =
      'plisql_validate_exception_error_code(int sqlcode)\n{\n' +
      '\tif (sqlcode == 0)\n\t\treturn false;\n}'
    expect(() => pragmaParse(partial)).toThrow()
    expect(() => pragmaParse('int unrelated(void) { return 0; }')).toThrow()
  })
})

describe('curated ORA catalogue', () => {
  test('covers every dialect mapping code', () => {
    for (const ora of DIALECT_ORA_LI) expect(entryByOra(ora)).toBeDefined()
    const dup = entryByOra(1),
      no_data = entryByOra(1403),
      zero = entryByOra(1476),
      value = entryByOra(6502)
    expect(dup).toMatchObject({
      code: 'ORA-00001',
      sqlstate: '23000',
      condition: 'DUP_VAL_ON_INDEX'
    })
    expect(no_data).toMatchObject({
      code: 'ORA-01403',
      sqlstate: '02000',
      condition: 'NO_DATA_FOUND'
    })
    expect(zero).toMatchObject({ sqlstate: '22012', condition: 'ZERO_DIVIDE' })
    expect(value).toMatchObject({
      sqlstate: '65000',
      condition: 'VALUE_ERROR'
    })
    expect(entryByOra(20000)).toMatchObject({
      sqlstate: 'HY000',
      condition: ''
    })
  })

  test('catalogues every code referenced upstream', () => {
    expect(err_data.ref_ora_cnt).toBe(UPSTREAM_ORA_LI.length)
    expect(err_data.ref_ora_li).toEqual(UPSTREAM_ORA_LI)
    expect(oraRefScan()).toEqual(UPSTREAM_ORA_LI)
    for (const ora of UPSTREAM_ORA_LI) expect(entryByOra(ora)).toBeDefined()
  })

  test('keeps numbers, codes and conditions unique', () => {
    const ora_li = err_data.ora_li.map((entry) => entry.ora),
      condition_li = err_data.ora_li
        .filter((entry) => entry.condition)
        .map((entry) => entry.condition)
    expect(err_data.ora_cnt).toBe(err_data.ora_li.length)
    expect(err_data.ora_cnt).toBe(90)
    expect([...ora_li].sort((left, right) => left - right)).toEqual(ora_li)
    expect(new Set(ora_li).size).toBe(ora_li.length)
    expect(new Set(condition_li).size).toBe(condition_li.length)
    for (const entry of err_data.ora_li) {
      expect(entry.code).toBe(oraCode(entry.ora))
      expect(entry.code).toMatch(/^ORA-[0-9]{5}$/)
      expect(entry.sqlstate).toMatch(/^[0-9A-Z]{5}$/)
      expect(entry.condition).toMatch(/^([A-Z][A-Z0-9_]*)?$/)
      expect(entry.message.length).toBeGreaterThan(0)
    }
  })

  test('refuses an uncatalogued upstream code', () => {
    expect(() =>
      catalogueBuild(CURATED_ORA_LI, [...UPSTREAM_ORA_LI, 99999])
    ).toThrow()
    expect(() =>
      catalogueBuild(
        [
          [1, '23000', 'DUP_VAL_ON_INDEX', 'unique constraint violated'],
          [1, '23000', 'OTHER', 'duplicate']
        ],
        []
      )
    ).toThrow()
    expect(() =>
      catalogueBuild([[1, '2300', 'DUP_VAL_ON_INDEX', 'x']], [])
    ).toThrow()
  })
})

describe('Rust catalogue renderer', () => {
  test('keeps every generated file below 800 lines', () => {
    const file_map = renderOraErrRs(err_data)
    expect(Object.keys(file_map).sort()).toEqual(RUST_FILE_LI)
    for (const text of Object.values(file_map))
      expect(text.trimEnd().split('\n').length).toBeLessThanOrEqual(LINE_LIMIT)
  })

  test('renders one row per catalogue entry', () => {
    const file_map = renderOraErrRs(err_data),
      table_text = ['a', 'b', 'c']
        .map((suffix) => file_map[`ora_${suffix}.rs`])
        .join('\n'),
      sqlstate_text = ['a', 'b', 'c']
        .map((suffix) => file_map[`sqlstate_${suffix}.rs`])
        .join('\n'),
      condition_text = ['a', 'b', 'c']
        .map((suffix) => file_map[`condition_${suffix}.rs`])
        .join('\n'),
      condition_cnt = err_data.ora_li.filter((entry) => entry.condition).length
    expect(table_text.match(/OraSpec \{/g)).toHaveLength(err_data.ora_cnt)
    expect(sqlstate_text.match(/^\s{2}\("/gm)).toHaveLength(err_data.ora_cnt)
    expect(condition_text.match(/^\s{2}\("/gm)).toHaveLength(condition_cnt)
    expect(file_map['mod.rs']).toContain('pub fn lookup_ora(ora: u32)')
    expect(file_map['mod.rs']).toContain(
      'pub fn lookup_sqlstate(sqlstate: &str)'
    )
    expect(file_map['mod.rs']).toContain(
      'pub fn lookup_condition(condition: &str)'
    )
  })

  test('emits deterministic Rust without forbidden constructs', () => {
    const first = renderOraErrRs(err_data),
      second = renderOraErrRs(err_data)
    expect(second).toEqual(first)
    for (const text of Object.values(first)) {
      const code = rustCode(text)
      for (const needle of RUST_FORBIDDEN_LI) expect(code).not.toContain(needle)
    }
    expect(() => renderOraErrRs({})).toThrow()
  })

  test('sync is deterministic', async () => {
    expect(await sync()).toEqual(err_data)
  })
})
