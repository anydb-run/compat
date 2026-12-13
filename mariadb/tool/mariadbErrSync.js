#!/usr/bin/env -S bun
// Synchronise the MariaDB 13 error catalogue and message templates.
//
// Source:
//   ref/protocol/mariadb/sql/share/errmsg-utf8.txt
//   ref/protocol/mariadb/VERSION
//
// Outputs:
//   mariadb_errcodes.json                                  deterministic snapshot
//   anydb/db/mariadb/err/src/mariadb_err_gen/*.rs           optional Rust tree
//
// `comp_err.c` assigns one number to every `ER_*` line from the first
// `start-error-number`, and later directives jump the counter forward. An
// absent SQLSTATE resolves to `HY000` at runtime, and the second code is the
// legacy JDBC/ODBC state. English text is the default language.
//
// The generated Rust keeps one table shard and one symbol-index shard per
// third of the catalogue, so every file stays below 800 lines.

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const TOOL_DIR = import.meta.dirname,
  REPO_ROOT = join(TOOL_DIR, '..', '..', '..'),
  ANYDB_ROOT = process.env.ANYDB_ROOT ?? join(REPO_ROOT, 'anydb'),
  MARIADB_CANDIDATE_LI = [
    process.env.MARIADB_SOURCE,
    join(REPO_ROOT, 'ref', 'protocol', 'mariadb')
  ].filter(Boolean),
  MARIADB_ROOT_ = MARIADB_CANDIDATE_LI.find((dir) =>
    existsSync(join(dir, 'sql', 'share', 'errmsg-utf8.txt'))
  ),
  ERRMSG_REL = join('sql', 'share', 'errmsg-utf8.txt'),
  VERSION_REL = 'VERSION',
  OUTPUT_PATH = join(TOOL_DIR, 'mariadb_errcodes.json'),
  ERR_GEN_DIR = join(
    ANYDB_ROOT,
    'db',
    'mariadb',
    'err',
    'src',
    'mariadb_err_gen'
  ),
  SHARD_SUFFIX_LI = ['a', 'b', 'c'],
  MAX_FILE_LINE = 800,
  DEFAULT_SQLSTATE = 'HY000',
  SYMBOL_RE = /^(?:ER_|WARN_|MARIA_ER_)[A-Z0-9_]+$/,
  SQLSTATE_RE = /^[0-9A-Za-z]{5}$/,
  SPEC_FLAG = "-+ #0'",
  SPEC_TYPE = 'sdfgiuxXocp',
  SPEC_SUFFIX = { s: 'QSTB', i: 'E' },
  SPEC_LENGTH_LI = ['hh', 'll', 'h', 'l', 'j', 'z', 't', 'L']

if (!MARIADB_ROOT_)
  throw new Error('cannot locate MariaDB source (set MARIADB_SOURCE)')

const cmpStr = (left, right) => (left < right ? -1 : left > right ? 1 : 0),
  // Mirrors `parse_text_line` in `extra/comp_err.c`: octal escapes, `\n`,
  // `\\`, `\"`, and any other backslash is dropped.
  unescapeText = (raw) => {
    let out = '',
      at = 0
    while (at < raw.length) {
      const ch = raw[at++]
      if (ch !== '\\') {
        out += ch
        continue
      }
      const next = raw[at++]
      if (next === '\\' || next === '"') out += next
      else if (next === 'n') out += '\n'
      else if (next >= '0' && next < '8') {
        let octal = next
        while (octal.length < 3 && raw[at] >= '0' && raw[at] < '8')
          octal += raw[at++]
        out += String.fromCharCode(Number.parseInt(octal, 8))
      } else if (next !== undefined) out += next
    }
    return out
  },
  digitTake = (text, at) => {
    let end = at
    while (end < text.length && text[end] >= '0' && text[end] <= '9') ++end
    return end === at ? null : [Number.parseInt(text.slice(at, end), 10), end]
  },
  // Parses one `%` conversion. `at` points at the percent sign.
  specParse = (text, at) => {
    let cursor = at + 1
    if (cursor >= text.length) return null
    const positionTake = () => {
        const taken = digitTake(text, cursor)
        if (!taken || text[taken[1]] !== '$') return null
        cursor = taken[1] + 1
        return taken[0]
      },
      arg_position = positionTake()
    while (cursor < text.length && SPEC_FLAG.includes(text[cursor])) ++cursor
    let width = null,
      width_arg = null
    if (text[cursor] === '*') {
      ++cursor
      width_arg = positionTake() ?? 0
    } else {
      const taken = digitTake(text, cursor)
      if (taken) {
        width = taken[0]
        cursor = taken[1]
      }
    }
    let precision = null,
      precision_arg = null
    if (text[cursor] === '.') {
      ++cursor
      if (text[cursor] === '*') {
        ++cursor
        precision_arg = positionTake() ?? 0
      } else {
        const taken = digitTake(text, cursor)
        precision = taken ? taken[0] : 0
        if (taken) cursor = taken[1]
      }
    }
    for (const length of SPEC_LENGTH_LI) {
      if (text.startsWith(length, cursor)) {
        cursor += length.length
        break
      }
    }
    if (cursor >= text.length) return null
    const kind = text[cursor++]
    if (kind === '%' || !SPEC_TYPE.includes(kind))
      return {
        spec: text.slice(at, cursor),
        end: cursor,
        kind: '',
        suffix: '',
        position: arg_position,
        width,
        width_arg,
        precision,
        precision_arg,
        unknown: true
      }
    let suffix = ''
    const allowed = SPEC_SUFFIX[kind]
    if (allowed && text[cursor] !== undefined && allowed.includes(text[cursor]))
      suffix = text[cursor++]
    return {
      spec: text.slice(at, cursor),
      end: cursor,
      kind,
      suffix,
      position: arg_position,
      width,
      width_arg,
      precision,
      precision_arg,
      unknown: false
    }
  },
  // Splits one message into literal segments and conversion descriptors.
  templateParse = (raw) => {
    const segment_li = [],
      arg_li = []
    let literal = '',
      at = 0
    while (at < raw.length) {
      if (raw[at] !== '%') {
        literal += raw[at++]
        continue
      }
      if (raw[at + 1] === '%') {
        literal += '%'
        at += 2
        continue
      }
      const parsed = specParse(raw, at)
      if (!parsed) {
        literal += '%'
        at = raw.length
        break
      }
      if (parsed.unknown) {
        literal += '%'
        at = parsed.end
        continue
      }
      segment_li.push(literal)
      literal = ''
      arg_li.push({
        spec: parsed.spec,
        kind: parsed.kind,
        suffix: parsed.suffix,
        position: parsed.position,
        width: parsed.width,
        width_arg: parsed.width_arg,
        precision: parsed.precision,
        precision_arg: parsed.precision_arg
      })
      at = parsed.end
    }
    segment_li.push(literal)
    return { segment_li, arg_li, placeholder_cnt: arg_li.length }
  },
  parseErrmsg = (text) => {
    const err_li = [],
      language_li = []
    let next_errno = null,
      current = null
    for (const raw of text.split('\n')) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw,
        trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      let match
      if ((match = /^start-error-number\s+(\d+)\s*$/.exec(line))) {
        const value = Number.parseInt(match[1], 10)
        if (next_errno !== null && value < next_errno)
          throw new Error(`start-error-number ${value} goes backwards`)
        next_errno = value
        continue
      }
      if ((match = /^skip-to-error-number\s+(\d+)\s*$/.exec(line))) {
        const value = Number.parseInt(match[1], 10)
        if (next_errno !== null && value < next_errno)
          throw new Error(`skip-to-error-number ${value} goes backwards`)
        next_errno = value
        continue
      }
      if (/^default-language\s+\S+\s*$/.test(line)) continue
      if (line.startsWith('languages')) continue
      if (/^[ \t]/.test(line)) {
        // A malformed translation line still carries a closing quote; the
        // greedy capture stops at the last quote just like comp_err.
        const message = /^[ \t]+(\S+)[ \t]+"([\s\S]*)"/.exec(line)
        if (!message) throw new Error(`malformed message line: ${trimmed}`)
        const language = message[1]
        if (!language_li.includes(language)) language_li.push(language)
        if (language === 'eng' && current)
          current.message = unescapeText(message[2])
        continue
      }
      match = /^([A-Z][A-Z0-9_]*)(?:[ \t]+(\S+))?(?:[ \t]+(\S+))?[ \t]*$/.exec(
        line
      )
      if (!match) throw new Error(`malformed error line: ${trimmed}`)
      const [, symbol, code1, code2] = match
      if (!SYMBOL_RE.test(symbol))
        throw new Error(`unexpected error symbol: ${symbol}`)
      if (next_errno === null)
        throw new Error(`error before start-error-number: ${symbol}`)
      if (code1 && !SQLSTATE_RE.test(code1))
        throw new Error(`invalid SQLSTATE ${code1} for ${symbol}`)
      if (code2 && !SQLSTATE_RE.test(code2))
        throw new Error(`invalid second SQLSTATE ${code2} for ${symbol}`)
      current = {
        errno: next_errno,
        symbol,
        sqlstate: code1 ?? DEFAULT_SQLSTATE,
        jdbc_sqlstate: code2 ?? '',
        message: ''
      }
      next_errno += 1
      err_li.push(current)
    }
    language_li.sort(cmpStr)
    for (const entry of err_li) {
      const parsed = templateParse(entry.message)
      entry.placeholder_cnt = parsed.placeholder_cnt
      entry.placeholder_li = parsed.arg_li
    }
    return { err_li, language_li }
  },
  mariadbVersion = () => {
    const text = readFileSync(join(MARIADB_ROOT_, VERSION_REL), 'utf8'),
      field = (name) => {
        const match = new RegExp(`^${name}=(\\d+)`, 'm').exec(text)
        return match ? match[1] : '0'
      }
    return [
      field('MYSQL_VERSION_MAJOR'),
      field('MYSQL_VERSION_MINOR'),
      field('MYSQL_VERSION_PATCH')
    ].join('.')
  },
  sync = async () => {
    const parsed = parseErrmsg(
      readFileSync(join(MARIADB_ROOT_, ERRMSG_REL), 'utf8')
    )
    return {
      mariadb_version: mariadbVersion(),
      language_cnt: parsed.language_li.length,
      err_cnt: parsed.err_li.length,
      err_li: parsed.err_li
    }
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
  renderMariaDbErrRs = (err_data) => {
    if (!err_data || !Array.isArray(err_data.err_li))
      throw new Error('renderMariaDbErrRs requires an error catalogue')
    const table_shard_li = shardSplit(err_data.err_li),
      symbol_li = err_data.err_li
        .map((entry) => [entry.symbol, entry.errno])
        .sort((left, right) => cmpStr(left[0], right[0])),
      symbol_shard_li = shardSplit(symbol_li),
      file_map = {},
      mod_line_li = [
        '//! MariaDB 13 native error catalogue.',
        '//!',
        `//! Generated by \`compat/mariadb/tool/mariadbErrSync.js\` from MariaDB ${err_data.mariadb_version ?? 'unknown'}.`,
        '//! Three sorted table shards and three symbol-index shards keep every',
        '//! generated file below 800 lines. Do not edit by hand; rerun the tool.',
        '',
        ...SHARD_SUFFIX_LI.map((suffix) => `include!("table_${suffix}.rs");`),
        ...SHARD_SUFFIX_LI.map((suffix) => `include!("symbol_${suffix}.rs");`),
        '',
        '/// One MariaDB error definition from `errmsg-utf8.txt`.',
        '#[derive(Debug, Clone, Copy, PartialEq, Eq)]',
        'pub struct MariaDbErr {',
        '  /// Native error number sent in the ERR packet.',
        '  pub errno: u32,',
        '  /// Upstream `ER_*` symbol.',
        "  pub symbol: &'static str,",
        '  /// Effective five-character SQLSTATE (`HY000` when upstream omits it).',
        "  pub sqlstate: &'static str,",
        '  /// Legacy JDBC/ODBC SQLSTATE, empty when upstream omits it.',
        "  pub jdbc_sqlstate: &'static str,",
        '  /// English message template with printf conversions.',
        "  pub message: &'static str,",
        '}',
        '',
        'const TABLE_LI: &[&[MariaDbErr]] = &[TABLE_A, TABLE_B, TABLE_C];',
        'const SYMBOL_LI: &[&[(&str, u32)]] = &[SYMBOL_A, SYMBOL_B, SYMBOL_C];',
        '',
        '/// Total number of catalogue entries.',
        'pub const MARIADB_ERR_CNT: usize = TABLE_A.len() + TABLE_B.len() + TABLE_C.len();',
        '',
        '/// Looks up one definition by native error number.',
        '#[must_use]',
        "pub fn lookup_errno(errno: u32) -> Option<&'static MariaDbErr> {",
        '  TABLE_LI.iter().find_map(|shard| {',
        '    shard',
        '      .binary_search_by_key(&errno, |entry| entry.errno)',
        '      .ok()',
        '      .map(|index| &shard[index])',
        '  })',
        '}',
        '',
        '/// Iterates every definition in native error-number order.',
        "pub fn err_iter() -> impl Iterator<Item = &'static MariaDbErr> {",
        '  TABLE_LI.iter().flat_map(|shard| *shard)',
        '}',
        '',
        '/// Looks up one definition by upstream `ER_*` symbol.',
        '#[must_use]',
        "pub fn lookup_symbol(symbol: &str) -> Option<&'static MariaDbErr> {",
        '  SYMBOL_LI',
        '    .iter()',
        '    .find_map(|shard| {',
        '      shard',
        '        .binary_search_by(|(name, _)| name.cmp(&symbol))',
        '        .ok()',
        '        .map(|index| shard[index].1)',
        '    })',
        '    .and_then(lookup_errno)',
        '}',
        ''
      ]
    file_map['mod.rs'] = mod_line_li.join('\n')
    for (const [index, suffix] of SHARD_SUFFIX_LI.entries()) {
      const upper = suffix.toUpperCase(),
        table_line_li = [
          `/// Catalogue shard \`${upper}\`, sorted by native error number.`,
          '#[rustfmt::skip]',
          `const TABLE_${upper}: &[MariaDbErr] = &[`,
          ...table_shard_li[index].map(
            (entry) =>
              `  MariaDbErr { errno: ${entry.errno}, symbol: ${rustStr(entry.symbol)}, sqlstate: ${rustStr(entry.sqlstate)}, jdbc_sqlstate: ${rustStr(entry.jdbc_sqlstate)}, message: ${rustStr(entry.message)} },`
          ),
          '];'
        ],
        symbol_line_li = [
          `/// Symbol index shard \`${upper}\`, sorted by upstream name.`,
          '#[rustfmt::skip]',
          `const SYMBOL_${upper}: &[(&str, u32)] = &[`,
          ...symbol_shard_li[index].map(
            ([symbol, errno]) => `  (${rustStr(symbol)}, ${errno}),`
          ),
          '];'
        ]
      file_map[`table_${suffix}.rs`] = table_line_li.join('\n') + '\n'
      file_map[`symbol_${suffix}.rs`] = symbol_line_li.join('\n') + '\n'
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
  USAGE = `usage: bun tool/mariadbErrSync.js [--write-rust] [--out <dir>]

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
        renderMariaDbErrRs(err_data)
      ))
        writeFileSync(join(option.out, file_name), file_text)
      rust_note = ` -> ${relative(REPO_ROOT, option.out)}/`
    }
    process.stdout.write(
      `synced ${err_data.err_cnt} errors ` +
        `(MariaDB ${err_data.mariadb_version}) -> ${relative(REPO_ROOT, OUTPUT_PATH)}` +
        `${rust_note}\n`
    )
  }
}

export {
  MARIADB_ROOT_ as MARIADB_ROOT,
  mariadbVersion,
  parseErrmsg,
  renderMariaDbErrRs,
  sync,
  templateParse,
  templateParse as parseTemplate,
  unescapeText
}
