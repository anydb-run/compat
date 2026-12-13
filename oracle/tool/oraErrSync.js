#!/usr/bin/env -S bun
// Synchronise the Oracle `ORA-xxxxx` catalogue used by the Oracle engine.
//
// Sources (read-only upstream):
//   ../ref/protocol/ivorysql/meson.build                            IvorySQL 6 version
//   ../ref/protocol/ivorysql/src/backend/utils/ora_errcodes.txt     SQLSTATE names
//   ../ref/protocol/ivorysql/src/pl/plisql/src/pl_exception_type.c  PRAGMA bounds
//   ../ref/protocol/ivorysql/src/**                                 referenced ORA codes
//   ../ref/protocol/ivorysql/contrib/ivorysql_ora/**                referenced ORA codes
//   ../ref/suite/orafce/**                                          referenced ORA codes
//
// Outputs:
//   tool/oracle_errcodes.json                        deterministic snapshot
//   anydb/db/oracle/err/src/catalogue/*.rs           optional Rust tree
//
// The curated table below is the authority for the numeric ORA code, its
// SQLSTATE and its PL/SQL condition name; the upstream trees are scanned so
// that a newly referenced code can never silently fall out of the catalogue.
// Every generated file stays below 800 lines and regeneration is byte-for-byte
// deterministic.

import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { extname, join, relative } from 'node:path'

const TOOL_DIR = import.meta.dirname,
  REPO_ROOT = join(TOOL_DIR, '..', '..', '..'),
  IVORYSQL_CANDIDATE_LI = [
    process.env.IVORYSQL_SOURCE,
    join(REPO_ROOT, 'ref', 'protocol', 'ivorysql')
  ].filter(Boolean),
  IVORYSQL_ROOT_ = IVORYSQL_CANDIDATE_LI.find((dir) => {
    try {
      return readFileSync(join(dir, 'meson.build'), 'utf8').includes(
        'ivorysql_version'
      )
    } catch {
      return false
    }
  }),
  ORAFCE_CANDIDATE_LI = [
    process.env.ORAFCE_SOURCE,
    join(REPO_ROOT, 'ref', 'suite', 'orafce')
  ].filter(Boolean),
  ORAFCE_ROOT_ = ORAFCE_CANDIDATE_LI.find((dir) => {
    try {
      return readFileSync(join(dir, 'META.json'), 'utf8').includes(
        '"name": "orafce"'
      )
    } catch {
      return false
    }
  }),
  ERRCODES_REL = join('src', 'backend', 'utils', 'ora_errcodes.txt'),
  PRAGMA_REL = join('src', 'pl', 'plisql', 'src', 'pl_exception_type.c'),
  ORA_SCAN_REL_LI = [
    join('src', 'backend'),
    join('src', 'pl'),
    join('src', 'oracle_test', 'regress'),
    join('contrib', 'ivorysql_ora')
  ],
  ORA_SCAN_EXT_LI = [
    '.c',
    '.h',
    '.y',
    '.l',
    '.sql',
    '.out',
    '.md',
    '.asciidoc',
    '.sgml'
  ],
  OUTPUT_PATH = join(TOOL_DIR, 'oracle_errcodes.json'),
  ORACLE_RS_ROOT = join(REPO_ROOT, 'anydb', 'db', 'oracle'),
  ERR_GEN_DIR = join(
    REPO_ROOT,
    'anydb',
    'db',
    'oracle',
    'err',
    'src',
    'catalogue'
  ),
  SHARD_SUFFIX_LI = ['a', 'b', 'c'],
  MAX_FILE_LINE = 800,
  SQLSTATE_RE = /^[0-9A-Z]{5}$/,
  CONDITION_RE = /^[A-Z][A-Z0-9_]*$/,
  ORA_CODE_RE = /^ORA-[0-9]{5}$/,
  ORA_REF_RE = /ORA-([0-9]{5})/g,
  RS_CODE_RE = /code:\s*"ORA-([0-9]{5})"/g,
  RS_FROM_NATIVE_RE = /from_native\(\s*"ORA-([0-9]{5})"/g,
  RS_ERRNO_RE = /vendor_errno:\s*([0-9]+)/g,
  RS_RAISE_RE = /RAISE_APPLICATION_ERROR\s*\(\s*-\s*([0-9]+)/g,
  APP_ERROR_MIN = 20_000,
  APP_ERROR_MAX = 20_999,
  APP_ERROR_ORA = 20_000,
  GENERAL_SQLSTATE = 'HY000',
  // The curated Oracle 19c/23ai table: [ORA number, SQLSTATE, condition, message].
  // Codes referenced by IvorySQL 6 or orafce are included, so the upstream scan
  // below is a hard acceptance gate rather than a source of wording.
  CURATED_ORA_LI = [
    [
      1,
      '23000',
      'DUP_VAL_ON_INDEX',
      'unique constraint (string.string) violated'
    ],
    [18, '53000', '', 'maximum number of sessions exceeded'],
    [
      36,
      '54001',
      '',
      'maximum number of recursive SQL levels (string) exceeded'
    ],
    [
      51,
      '57000',
      'TIMEOUT_ON_RESOURCE',
      'timeout occurred while waiting for a resource'
    ],
    [
      54,
      '42000',
      '',
      'resource busy and acquire with NOWAIT specified or timeout expired'
    ],
    [60, '40001', '', 'deadlock detected while waiting for resource'],
    [
      600,
      'XX000',
      '',
      'internal error code, arguments: [string], [string], [string], [string]'
    ],
    [900, '42000', '', 'invalid SQL statement'],
    [904, '42000', '', 'string: invalid identifier'],
    [911, '42000', '', 'invalid character'],
    [918, '42000', '', 'column ambiguously defined'],
    [920, '42000', '', 'invalid relational operator'],
    [923, '42000', '', 'FROM keyword not found where expected'],
    [932, '42000', '', 'inconsistent datatypes: expected string got string'],
    [933, '42000', '', 'SQL command not properly ended'],
    [936, '42000', '', 'missing expression'],
    [937, '42000', '', 'not a single-group group function'],
    [942, '42000', '', 'table or view does not exist'],
    [955, '42000', '', 'name is already used by an existing object'],
    [979, '42000', '', 'not a GROUP BY expression'],
    [1001, '24000', 'INVALID_CURSOR', 'invalid cursor'],
    [1012, '08000', 'NOT_LOGGED_ON', 'not logged on'],
    [1013, '57014', '', 'user requested cancel of current operation'],
    [1017, '72000', 'LOGIN_DENIED', 'invalid username/password; logon denied'],
    [1031, '42000', '', 'insufficient privileges'],
    [1400, '23000', '', 'cannot insert NULL into (string)'],
    [1403, '02000', 'NO_DATA_FOUND', 'no data found'],
    [1405, '22004', '', 'fetched column value is NULL'],
    [1410, '22000', 'SYS_INVALID_ROWID', 'invalid ROWID'],
    [
      1422,
      '21000',
      'TOO_MANY_ROWS',
      'exact fetch returns more than requested number of rows'
    ],
    [1426, '22003', '', 'numeric overflow'],
    [1427, '21000', '', 'single-row subquery returns more than one row'],
    [1428, '22023', '', "argument 'string' is out of range"],
    [
      1438,
      '22003',
      '',
      'value larger than specified precision allowed for this column'
    ],
    [
      1453,
      '25000',
      '',
      'SET TRANSACTION must be first statement of transaction'
    ],
    [1476, '22012', 'ZERO_DIVIDE', 'divisor is equal to zero'],
    [1482, '0A000', '', 'unsupported character set'],
    [1489, '22001', '', 'result of string concatenation is too long'],
    [
      1652,
      '53100',
      '',
      'unable to extend temp segment by string in tablespace string'
    ],
    [
      1705,
      '42000',
      '',
      'an outer join cannot be specified on a correlation column'
    ],
    [
      1719,
      '42000',
      '',
      'outer join operator (+) not allowed in operand of OR or IN'
    ],
    [1722, '22018', 'INVALID_NUMBER', 'invalid number'],
    [1760, '22023', '', 'illegal argument for function'],
    [
      1790,
      '42000',
      '',
      'expression must have same datatype as corresponding expression'
    ],
    [1799, '42000', '', 'a column may not be outer-joined to a subquery'],
    [
      1830,
      '22007',
      '',
      'date format picture ends before converting entire input string'
    ],
    [1843, '22007', '', 'not a valid month'],
    [1861, '22007', '', 'literal does not match format string'],
    [2091, '40000', '', 'transaction rolled back'],
    [2290, '23000', '', 'check constraint (string.string) violated'],
    [
      2291,
      '23000',
      '',
      'integrity constraint (string.string) violated - parent key not found'
    ],
    [
      2292,
      '23000',
      '',
      'integrity constraint (string.string) violated - child record found'
    ],
    [
      2303,
      '2BP01',
      '',
      'cannot drop or replace a type with type or table dependents'
    ],
    [2396, '08000', '', 'exceeded maximum idle time, please connect again'],
    [3001, '0A000', '', 'unimplemented feature'],
    [3113, '08006', '', 'end-of-file on communication channel'],
    [
      4061,
      '65000',
      '',
      'existing state of package body string has been invalidated'
    ],
    [4063, '42000', '', 'string has errors'],
    [4068, '65000', '', 'existing state of packages string has been discarded'],
    [6500, '65000', 'STORAGE_ERROR', 'PL/SQL: storage error'],
    [6501, '65000', 'PROGRAM_ERROR', 'PL/SQL: program error'],
    [6502, '65000', 'VALUE_ERROR', 'PL/SQL: numeric or value error: string'],
    [
      6504,
      '65000',
      'ROWTYPE_MISMATCH',
      'PL/SQL: Return types of Result Set variables or query do not match'
    ],
    [
      6508,
      '65000',
      '',
      'PL/SQL: could not find program unit being called: string'
    ],
    [6510, 'P0001', '', 'PL/SQL: unhandled user-defined exception'],
    [6511, '24000', 'CURSOR_ALREADY_OPEN', 'PL/SQL: cursor already open'],
    [6512, '65000', '', 'at string line string'],
    [6530, '22000', 'ACCESS_INTO_NULL', 'reference to uninitialized composite'],
    [
      6531,
      '22000',
      'COLLECTION_IS_NULL',
      'reference to uninitialized collection'
    ],
    [6532, '22000', 'SUBSCRIPT_OUTSIDE_LIMIT', 'subscript outside limit'],
    [6533, '22000', 'SUBSCRIPT_BEYOND_COUNT', 'subscript beyond count'],
    [6550, '65000', '', 'line string, column string:\nstring'],
    [6572, '65000', '', 'Function string has out arguments.'],
    [6578, '65000', '', 'output parameter cannot be a duplicate bind'],
    [
      6592,
      '20000',
      'CASE_NOT_FOUND',
      'CASE not found while executing CASE expression'
    ],
    [8177, '40001', '', "can't serialize access for this transaction"],
    [
      12505,
      '08001',
      '',
      'TNS:listener does not currently know of SID given in connect descriptor'
    ],
    [
      12514,
      '08001',
      '',
      'TNS:listener does not currently know of service requested in connect descriptor'
    ],
    [12541, '08001', '', 'TNS:no listener'],
    [12560, '08006', '', 'TNS:protocol adapter error'],
    [12571, '08006', '', 'TNS:packet writer failure'],
    [12592, '08006', '', 'TNS:bad packet'],
    [
      12899,
      '22001',
      '',
      'value too large for column string (actual: string, maximum: string)'
    ],
    [20000, GENERAL_SQLSTATE, '', 'user application error'],
    [23322, '42501', '', 'user does not have privileges for reading the pipe'],
    [28000, '28000', '', 'the account is locked'],
    [28001, '28001', '', 'password has expired'],
    [29262, '22023', 'BAD_URL', 'bad URL'],
    [
      29274,
      '22023',
      'BAD_FIXED_WIDTH_CHARSET',
      'fixed-width multibyte character set not allowed for a character stream'
    ],
    [
      30625,
      '22000',
      'SELF_IS_NULL',
      'method dispatch on NULL SELF argument is disallowed'
    ]
  ]

if (!IVORYSQL_ROOT_)
  throw new Error('cannot locate IvorySQL source (set IVORYSQL_SOURCE)')
if (!ORAFCE_ROOT_)
  throw new Error('cannot locate orafce source (set ORAFCE_SOURCE)')

const cmpStr = (left, right) => (left < right ? -1 : left > right ? 1 : 0),
  cmpNum = (left, right) => left - right,
  oraCode = (ora) => `ORA-${String(ora).padStart(5, '0')}`,
  // IvorySQL `meson.build` carries the compatibility version and the PostgreSQL base.
  ivorysqlVersion = () => {
    const text = readFileSync(join(IVORYSQL_ROOT_, 'meson.build'), 'utf8'),
      ivory = /^ivorysql_version\s*=\s*'([^']+)'/m.exec(text),
      base = /^\s*version:\s*'([^']+)'/m.exec(text)
    if (!ivory || !base)
      throw new Error('cannot parse IvorySQL version from meson.build')
    return [ivory[1], base[1]]
  },
  orafceVersion = () => {
    const meta = JSON.parse(
      readFileSync(join(ORAFCE_ROOT_, 'META.json'), 'utf8')
    )
    if (typeof meta.version !== 'string')
      throw new Error('orafce META.json has no version')
    return meta.version
  },
  // Parses `ora_errcodes.txt`: sqlstate / severity / macro / condition.
  sqlstateParse = (text) => {
    const entry_li = []
    for (const raw of text.split('\n')) {
      const line = raw.trim()
      if (!line || line.startsWith('#') || line.startsWith('Section:')) continue
      const field_li = line.split(/\s+/)
      if (field_li.length < 3 || field_li.length > 4)
        throw new Error(`malformed SQLSTATE line: ${line}`)
      const [sqlstate, severity, macro, condition = ''] = field_li
      if (!SQLSTATE_RE.test(sqlstate))
        throw new Error(`invalid SQLSTATE ${sqlstate}`)
      if (!'WES'.includes(severity))
        throw new Error(`invalid severity ${severity} for ${sqlstate}`)
      if (!/^ERRCODE_[A-Z0-9_]+$/.test(macro))
        throw new Error(`invalid errcode macro ${macro}`)
      if (condition && !/^[a-z][a-z0-9_]*$/.test(condition))
        throw new Error(`invalid condition name ${condition}`)
      entry_li.push({ sqlstate, severity, macro, condition })
    }
    return entry_li
  },
  // Parses the four literals of `plisql_validate_exception_error_code`.
  pragmaParse = (text) => {
    const start = text.indexOf('plisql_validate_exception_error_code')
    if (start < 0)
      throw new Error('pl_exception_type.c has no validation function')
    const end = text.indexOf('\n}', start),
      body = text
        .slice(start, end < 0 ? text.length : end)
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, ''),
      literalTake = (re, label) => {
        const match = re.exec(body)
        if (!match)
          throw new Error(`cannot parse ${label} from pl_exception_type.c`)
        return Number.parseInt(match[1], 10)
      },
      zero = literalTake(/sqlcode == (-?\d+)/, 'zero code'),
      excluded = [...body.matchAll(/sqlcode == (-?\d+)/g)]
        .map((match) => Number.parseInt(match[1], 10))
        .find((code) => code !== zero),
      ansi = literalTake(/sqlcode != (-?\d+)/, 'ANSI code'),
      min = literalTake(/sqlcode < (-?\d+)/, 'minimum code')
    if (zero !== 0 || excluded === undefined || ansi <= 0 || min >= excluded)
      throw new Error('pl_exception_type.c bounds are inconsistent')
    return {
      ansi_no_data_found: ansi,
      excluded_sqlcode: excluded,
      min_sqlcode: min
    }
  },
  readdirRecursive = (root) =>
    readdirSync(root, { recursive: true, withFileTypes: true }),
  scanFileLi = (root, ext_li = ORA_SCAN_EXT_LI) => {
    const file_li = []
    for (const entry of readdirRecursive(root))
      if (entry.isFile() && ext_li.includes(extname(entry.name)))
        file_li.push(join(entry.parentPath, entry.name))
    return file_li.sort(cmpStr)
  },
  // Oracle native diagnostics live in Rust sources: the code and number of a
  // constructed diagnostic and every RAISE_APPLICATION_ERROR code have to stay
  // covered by the curated catalogue. Test trees are excluded because they
  // exercise uncatalogued codes on purpose, and the catalogue shards are the
  // generated output itself.
  runtimeOra = (raw) => Number.parseInt(raw, 10),
  // PL/SQL only accepts application codes in -20999..-20000; they all share the
  // single ORA-20000 catalogue row.
  raiseOra = (raw) => {
    const ora = Number.parseInt(raw, 10)
    if (ora >= APP_ERROR_MIN && ora <= APP_ERROR_MAX) return APP_ERROR_ORA
    throw new Error(
      `RAISE_APPLICATION_ERROR code -${ora} is outside -20999..-20000`
    )
  },
  runtimeOraScan = () => {
    const code_set = new Set()
    const file_li = scanFileLi(ORACLE_RS_ROOT, ['.rs'])
    for (const path of file_li) {
      const part_li = relative(ORACLE_RS_ROOT, path).split(/[\\/]/)
      if (part_li.includes('tests') || part_li.includes('catalogue')) continue
      const text = readFileSync(path, 'utf8')
      for (const re of [RS_CODE_RE, RS_FROM_NATIVE_RE, RS_ERRNO_RE])
        for (const match of text.matchAll(re)) code_set.add(runtimeOra(match[1]))
      for (const match of text.matchAll(RS_RAISE_RE))
        code_set.add(raiseOra(match[1]))
    }
    return [...code_set].sort(cmpNum)
  },
  // Collects every `ORA-xxxxx` referenced by the upstream trees.
  oraRefScan = () => {
    const root_li = [
        ...ORA_SCAN_REL_LI.map((rel) => join(IVORYSQL_ROOT_, rel)),
        ORAFCE_ROOT_
      ],
      code_set = new Set()
    for (const root of root_li)
      for (const path of scanFileLi(root))
        for (const match of readFileSync(path, 'utf8').matchAll(ORA_REF_RE))
          code_set.add(Number.parseInt(match[1], 10))
    return [...code_set].sort(cmpNum)
  },
  // Builds the sorted catalogue and rejects any upstream code left uncovered.
  catalogueBuild = (curated_li, ref_ora_li) => {
    const ora_li = curated_li.map(([ora, sqlstate, condition, message]) => {
      if (!Number.isInteger(ora) || ora <= 0 || ora > 99_999)
        throw new Error(`invalid ORA number ${ora}`)
      if (!SQLSTATE_RE.test(sqlstate))
        throw new Error(`invalid SQLSTATE ${sqlstate} for ORA-${ora}`)
      if (condition && !CONDITION_RE.test(condition))
        throw new Error(`invalid condition ${condition} for ORA-${ora}`)
      if (!message) throw new Error(`empty message for ORA-${ora}`)
      return { ora, code: oraCode(ora), sqlstate, condition, message }
    })
    ora_li.sort((left, right) => cmpNum(left.ora, right.ora))
    const seen_ora = new Set(),
      seen_condition = new Set()
    for (const entry of ora_li) {
      if (seen_ora.has(entry.ora))
        throw new Error(`duplicate ORA number ${entry.ora}`)
      seen_ora.add(entry.ora)
      if (!entry.condition) continue
      if (seen_condition.has(entry.condition))
        throw new Error(`duplicate condition ${entry.condition}`)
      seen_condition.add(entry.condition)
    }
    const missing_li = ref_ora_li.filter((ora) => !seen_ora.has(ora))
    if (missing_li.length)
      throw new Error(
        'upstream references uncatalogued codes: ' +
          missing_li.map(oraCode).join(', ')
      )
    return ora_li
  },
  // Escape a JS string as a Rust string literal.
  rustStr = (text) => {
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
  },
  shardSplit = (item_li) => {
    const size = Math.ceil(item_li.length / SHARD_SUFFIX_LI.length)
    return SHARD_SUFFIX_LI.map((_, index) =>
      item_li.slice(index * size, (index + 1) * size)
    )
  },
  renderPragmaRs = (pragma) => {
    const { ansi_no_data_found, excluded_sqlcode, min_sqlcode } = pragma
    return [
      '//! `PRAGMA EXCEPTION_INIT` bounds parsed from IvorySQL `pl_exception_type.c`.',
      '',
      '/// SQLCODE reserved for the ANSI `NO_DATA_FOUND` condition.',
      `pub const ANSI_NO_DATA_FOUND: i32 = ${ansi_no_data_found};`,
      '',
      '/// Oracle-specific `NO_DATA_FOUND` SQLCODE that PRAGMA EXCEPTION_INIT rejects.',
      `pub const PRAGMA_EXCLUDED_SQLCODE: i32 = ${excluded_sqlcode};`,
      '',
      '/// Lowest SQLCODE accepted by PRAGMA EXCEPTION_INIT.',
      `pub const PRAGMA_MIN_SQLCODE: i32 = ${min_sqlcode};`,
      '',
      '/// Validates one `PRAGMA EXCEPTION_INIT` SQLCODE exactly like IvorySQL 6.',
      '#[must_use]',
      'pub const fn validate_pragma_exception_init(sqlcode: i32) -> bool {',
      '  if sqlcode == 0 || sqlcode == PRAGMA_EXCLUDED_SQLCODE {',
      '    return false;',
      '  }',
      '  if sqlcode > 0 {',
      '    return sqlcode == ANSI_NO_DATA_FOUND;',
      '  }',
      '  sqlcode >= PRAGMA_MIN_SQLCODE',
      '}',
      ''
    ].join('\n')
  },
  renderModRs = (data) => {
    const suffix_line_li = SHARD_SUFFIX_LI.map(
        (suffix) => `include!("ora_${suffix}.rs");`
      ),
      sqlstate_line_li = SHARD_SUFFIX_LI.map(
        (suffix) => `include!("sqlstate_${suffix}.rs");`
      ),
      condition_line_li = SHARD_SUFFIX_LI.map(
        (suffix) => `include!("condition_${suffix}.rs");`
      )
    return [
      '//! Oracle 19c/23ai `ORA-xxxxx` catalogue aligned with IvorySQL 6.',
      '//!',
      '//! Generated by `compat/oracle/tool/oraErrSync.js`; do not edit by hand.',
      '//! Rerunning the tool regenerates every shard byte for byte.',
      '',
      'use core::cmp::Ordering;',
      '',
      'mod pragma;',
      ...suffix_line_li,
      ...sqlstate_line_li,
      ...condition_line_li,
      '',
      'pub use pragma::{',
      '  ANSI_NO_DATA_FOUND, PRAGMA_EXCLUDED_SQLCODE, PRAGMA_MIN_SQLCODE, validate_pragma_exception_init,',
      '};',
      '',
      '/// One Oracle error definition.',
      '#[derive(Debug, Clone, Copy, PartialEq, Eq)]',
      'pub struct OraSpec {',
      '  /// Numeric `ORA` number (`942` for `ORA-00942`).',
      '  pub ora: u32,',
      '  /// Canonical `ORA-xxxxx` spelling.',
      "  pub code: &'static str,",
      '  /// Five-character SQLSTATE.',
      "  pub sqlstate: &'static str,",
      '  /// Uppercase PL/SQL condition name, empty when Oracle defines none.',
      "  pub condition: &'static str,",
      '  /// Canonical English message.',
      "  pub message: &'static str,",
      '}',
      '',
      'const ORA_SHARD_LI: &[&[OraSpec]] = &[ORA_A, ORA_B, ORA_C];',
      'const SQLSTATE_SHARD_LI: &[&[(&str, u32)]] = &[SQLSTATE_A, SQLSTATE_B, SQLSTATE_C];',
      'const CONDITION_SHARD_LI: &[&[(&str, u32)]] = &[CONDITION_A, CONDITION_B, CONDITION_C];',
      '',
      '/// Total number of catalogue entries.',
      'pub const ORA_CNT: usize = ORA_A.len() + ORA_B.len() + ORA_C.len();',
      '',
      '/// Looks up one definition by numeric `ORA` code.',
      '#[must_use]',
      "pub fn lookup_ora(ora: u32) -> Option<&'static OraSpec> {",
      '  ORA_SHARD_LI.iter().find_map(|shard| {',
      '    shard',
      '      .binary_search_by_key(&ora, |spec| spec.ora)',
      '      .ok()',
      '      .map(|index| &shard[index])',
      '  })',
      '}',
      '',
      '/// Iterates every definition in numeric `ORA` order.',
      "pub fn ora_iter() -> impl Iterator<Item = &'static OraSpec> {",
      '  ORA_SHARD_LI.iter().flat_map(|shard| *shard)',
      '}',
      '',
      '/// Looks up the lowest `ORA` number carrying one SQLSTATE.',
      '#[must_use]',
      "pub fn lookup_sqlstate(sqlstate: &str) -> Option<&'static OraSpec> {",
      '  SQLSTATE_SHARD_LI',
      '    .iter()',
      '    .find_map(|shard| {',
      '      let at = shard.partition_point(|(state, _)| *state < sqlstate);',
      '      shard',
      '        .get(at)',
      '        .filter(|(state, _)| *state == sqlstate)',
      '        .map(|(_, ora)| *ora)',
      '    })',
      '    .and_then(lookup_ora)',
      '}',
      '',
      '/// Looks up one definition by case-insensitive PL/SQL condition name.',
      '#[must_use]',
      "pub fn lookup_condition(condition: &str) -> Option<&'static OraSpec> {",
      '  CONDITION_SHARD_LI',
      '    .iter()',
      '    .find_map(|shard| {',
      '      shard',
      '        .binary_search_by(|(name, _)| cmp_ascii_ci(name, condition))',
      '        .ok()',
      '        .map(|index| shard[index].1)',
      '    })',
      '    .and_then(lookup_ora)',
      '}',
      '',
      '/// ASCII case-insensitive ordering over uppercase condition names.',
      'fn cmp_ascii_ci(left: &str, right: &str) -> Ordering {',
      '  let mut left_iter = left.bytes();',
      '  let mut right_iter = right.bytes();',
      '  loop {',
      '    match (left_iter.next(), right_iter.next()) {',
      '      (None, None) => return Ordering::Equal,',
      '      (None, Some(_)) => return Ordering::Less,',
      '      (Some(_), None) => return Ordering::Greater,',
      '      (Some(left_byte), Some(right_byte)) => {',
      '        let ord = left_byte',
      '          .to_ascii_uppercase()',
      '          .cmp(&right_byte.to_ascii_uppercase());',
      '        if ord.is_ne() {',
      '          return ord;',
      '        }',
      '      }',
      '    }',
      '  }',
      '}',
      ''
    ].join('\n')
  },
  renderOraErrRs = (err_data) => {
    if (!err_data || !Array.isArray(err_data.ora_li))
      throw new Error('renderOraErrRs requires an error catalogue')
    const table_shard_li = shardSplit(err_data.ora_li),
      sqlstate_li = err_data.ora_li
        .map((entry) => [entry.sqlstate, entry.ora])
        .sort(
          (left, right) =>
            cmpStr(left[0], right[0]) || cmpNum(left[1], right[1])
        ),
      sqlstate_shard_li = shardSplit(sqlstate_li),
      condition_li = err_data.ora_li
        .filter((entry) => entry.condition)
        .map((entry) => [entry.condition, entry.ora])
        .sort((left, right) => cmpStr(left[0], right[0])),
      condition_shard_li = shardSplit(condition_li),
      file_map = {}
    file_map['mod.rs'] = renderModRs(err_data)
    file_map['pragma.rs'] = renderPragmaRs(err_data.pragma)
    for (const [index, suffix] of SHARD_SUFFIX_LI.entries()) {
      const upper = suffix.toUpperCase(),
        table_line_li = [
          `/// Oracle error shard \`${upper}\`, sorted by \`ORA\` number.`,
          '#[rustfmt::skip]',
          `const ORA_${upper}: &[OraSpec] = &[`,
          ...table_shard_li[index].map(
            (entry) =>
              `  OraSpec { ora: ${entry.ora}, code: ${rustStr(entry.code)}, sqlstate: ${rustStr(entry.sqlstate)}, condition: ${rustStr(entry.condition)}, message: ${rustStr(entry.message)} },`
          ),
          '];'
        ],
        sqlstate_line_li = [
          `/// SQLSTATE index shard \`${upper}\`, sorted by SQLSTATE then \`ORA\` number.`,
          '#[rustfmt::skip]',
          `const SQLSTATE_${upper}: &[(&str, u32)] = &[`,
          ...sqlstate_shard_li[index].map(
            ([sqlstate, ora]) => `  (${rustStr(sqlstate)}, ${ora}),`
          ),
          '];'
        ],
        condition_line_li = [
          `/// Condition index shard \`${upper}\`, sorted by uppercase condition name.`,
          '#[rustfmt::skip]',
          `const CONDITION_${upper}: &[(&str, u32)] = &[`,
          ...condition_shard_li[index].map(
            ([condition, ora]) => `  (${rustStr(condition)}, ${ora}),`
          ),
          '];'
        ]
      file_map[`ora_${suffix}.rs`] = table_line_li.join('\n') + '\n'
      file_map[`sqlstate_${suffix}.rs`] = sqlstate_line_li.join('\n') + '\n'
      file_map[`condition_${suffix}.rs`] = condition_line_li.join('\n') + '\n'
    }
    for (const [name, text] of Object.entries(file_map)) {
      const line_cnt = text.trimEnd().split('\n').length
      if (line_cnt > MAX_FILE_LINE)
        throw new Error(
          `${name} has ${line_cnt} lines (limit ${MAX_FILE_LINE})`
        )
    }
    return file_map
  },
  parseArg = (arg_li) => {
    const option = { write_rust: false, out: ERR_GEN_DIR }
    for (let index = 0; index < arg_li.length; ++index) {
      const arg = arg_li[index]
      if (arg === '--write-rust') option.write_rust = true
      else if (arg === '--out' || arg === '--rust-out')
        option.out = arg_li[++index]
      else if (arg.startsWith('--out=')) option.out = arg.slice('--out='.length)
      else if (arg === '--help' || arg === '-h') option.help = true
    }
    return option
  },
  sync = async () => {
    const [ivorysql_version, pg_version] = ivorysqlVersion(),
      sqlstate_li = sqlstateParse(
        readFileSync(join(IVORYSQL_ROOT_, ERRCODES_REL), 'utf8')
      ),
      pragma = pragmaParse(
        readFileSync(join(IVORYSQL_ROOT_, PRAGMA_REL), 'utf8')
      ),
      ref_ora_li = oraRefScan(),
      runtime_ora_li = runtimeOraScan(),
      ora_li = catalogueBuild(
        CURATED_ORA_LI,
        [...new Set([...ref_ora_li, ...runtime_ora_li])].sort(cmpNum)
      )
    return {
      ivorysql_version,
      pg_version,
      orafce_version: orafceVersion(),
      sqlstate_cnt: sqlstate_li.length,
      pragma,
      ref_ora_cnt: ref_ora_li.length,
      ref_ora_li,
      runtime_ora_cnt: runtime_ora_li.length,
      runtime_ora_li,
      ora_cnt: ora_li.length,
      ora_li,
      sqlstate_li
    }
  },
  USAGE = `usage: bun tool/oraErrSync.js [--write-rust] [--out <dir>]

  --write-rust   render the Rust catalogue module tree
  --out <dir>    module output directory (default: ${relative(REPO_ROOT, ERR_GEN_DIR)})`

if (import.meta.main) {
  const option = parseArg(process.argv.slice(2))
  if (option.help) process.stdout.write(USAGE + '\n')
  else {
    const err_data = await sync()
    writeFileSync(OUTPUT_PATH, JSON.stringify(err_data, null, 2) + '\n')
    let rust_note = ''
    if (option.write_rust) {
      for (const [file_name, file_text] of Object.entries(
        renderOraErrRs(err_data)
      ))
        writeFileSync(join(option.out, file_name), file_text)
      rust_note = ` -> ${relative(REPO_ROOT, option.out)}/`
    }
    process.stdout.write(
      `synced ${err_data.ora_cnt} ORA codes ` +
        `(IvorySQL ${err_data.ivorysql_version}, orafce ${err_data.orafce_version}) ` +
        `-> ${relative(REPO_ROOT, OUTPUT_PATH)}${rust_note}\n`
    )
  }
}

export {
  CURATED_ORA_LI,
  ERR_GEN_DIR,
  IVORYSQL_ROOT_ as IVORYSQL_ROOT,
  ORAFCE_ROOT_ as ORAFCE_ROOT,
  catalogueBuild,
  ivorysqlVersion,
  oraCode,
  oraRefScan,
  orafceVersion,
  pragmaParse,
  renderOraErrRs,
  runtimeOraScan,
  sqlstateParse,
  sync
}
