#!/usr/bin/env -S bun
// Synchronise the PostgreSQL error-code catalogue and message templates.
//
// Sources:
//   ../pg/src/backend/utils/errcodes.txt    sqlstate / severity / macro / name
//   ../pg/src/backend/**/*.c                errcode(ERRCODE_...) + errmsg("...")
//   ../pg/src/backend/**/*.y,*.l            parser and lexer sources, which carry
//                                           the same ereport payloads as the
//                                           generated .c files but are committed
//                                           to a pristine upstream tag
//
// Outputs:
//   tool/pg_errcodes.json                   deterministic catalogue snapshot
//   anydb/db/pg/err/src/pg_err_gen/*.rs     optional --write-rust module tree
//
// The generated Rust is self-contained: one module per concern plus three
// sorted shards for each message table, so every file stays below 800 lines.

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const WORKTREE_ROOT = join(import.meta.dirname, '..'),
  PG_CANDIDATE_LI = [
    process.env.PG_SOURCE,
    join(WORKTREE_ROOT, '..', '..', 'ref', 'protocol', 'postgres'),
    join(WORKTREE_ROOT, '..', '..', '..', 'db', 'pg'),
    join(WORKTREE_ROOT, 'pg')
  ].filter(Boolean),
  PG_ROOT_ = PG_CANDIDATE_LI.find((dir) =>
    existsSync(join(dir, 'src/backend/utils/errcodes.txt'))
  ),
  ERRCODES_REL = 'src/backend/utils/errcodes.txt',
  BACKEND_REL = 'src/backend',
  OUTPUT_PATH = join(import.meta.dirname, 'pg_errcodes.json'),
  PG_ERR_GEN_DIR = join(
    WORKTREE_ROOT,
    '..',
    '..',
    'anydb',
    'db',
    'pg',
    'err',
    'src',
    'pg_err_gen'
  ),
  PG_ERR_TABLE_PATH = join(
    WORKTREE_ROOT,
    '..',
    '..',
    'anydb',
    'core',
    'base',
    'src',
    'pg_err_table.rs'
  ),
  SENTINEL_PLACEHOLDER = '\u0001',
  SENTINEL_PERCENT = '\u0000',
  // PostgreSQL 19 messages that must win over older, more generic templates.
  PG19_NEEDLE_LI = [
    'ON CONFLICT DO SELECT requires a RETURNING clause',
    'not supported with exclusion constraints',
    'command cannot affect row a second time'
  ],
  // SQLSTATE literals owned by `anydb_base` and re-exported by this module.
  BASE_SQLSTATE_FORWARD_LI = [
    'SQLSTATE_OUT_OF_MEMORY',
    'SQLSTATE_STATEMENT_TOO_COMPLEX'
  ],
  // The same template can be raised at different elevels; `ERROR` is the one
  // regression output normally observes, so it wins ties.
  levelRank = (level) =>
    ({
      ERROR: 0,
      FATAL: 1,
      PANIC: 2,
      WARNING: 3,
      NOTICE: 4,
      INFO: 5,
      LOG: 6
    })[level] ?? 9,
  PLACEHOLDER_RE =
    /%[-+ #0']*(?:\*|\d+)?(?:\.(?:\*|\d+))?(?:hh|h|ll|l|j|z|t|L)?[diouxXfFeEgGaAcspPm]/g,
  REGEXP_SPECIAL_RE = /[.*+?^${}()|[\]\\]/g

if (!PG_ROOT_)
  throw new Error('cannot locate PostgreSQL source (set PG_SOURCE)')

const C_ESCAPE = {
    n: '\n',
    t: '\t',
    r: '\r',
    b: '\b',
    f: '\f',
    v: '\v',
    a: '\x07',
    0: '\0',
    '\\': '\\',
    '"': '"',
    "'": "'"
  },
  isSpace = (c) => c === ' ' || c === '\t' || c === '\r' || c === '\n',
  isWordChar = (c) =>
    (c >= 'a' && c <= 'z') ||
    (c >= 'A' && c <= 'Z') ||
    (c >= '0' && c <= '9') ||
    c === '_' ||
    c === '$',
  // Code-point order keeps snapshots identical across host locales.
  cmpStr = (left, right) => (left < right ? -1 : left > right ? 1 : 0),
  skipLine = (text, i) => {
    const at = text.indexOf('\n', i)
    return at < 0 ? text.length : at
  },
  readBlockComment = (text, i) => {
    let depth = 0,
      j = i
    while (j < text.length) {
      if (text[j] === '/' && text[j + 1] === '*') {
        ++depth
        j += 2
        continue
      }
      if (text[j] === '*' && text[j + 1] === '/') {
        --depth
        j += 2
        if (!depth) return j
        continue
      }
      ++j
    }
    return text.length
  },
  readCString = (text, i) => {
    let j = i + 1,
      out = ''
    while (j < text.length) {
      const c = text[j]
      if (c === '\\') {
        const next = text[j + 1]
        if (next === 'x') {
          let k = j + 2,
            hex = ''
          while (
            k < text.length &&
            hex.length < 2 &&
            /[0-9a-fA-F]/.test(text[k])
          )
            hex += text[k++]
          if (hex) {
            out += String.fromCharCode(Number.parseInt(hex, 16))
            j = k
            continue
          }
        }
        if (next >= '0' && next <= '7') {
          let k = j + 1,
            oct = ''
          while (k < text.length && oct.length < 3 && /[0-7]/.test(text[k]))
            oct += text[k++]
          out += String.fromCharCode(Number.parseInt(oct, 8))
          j = k
          continue
        }
        if (next === '\n') {
          j += 2
          continue
        }
        out += C_ESCAPE[next] ?? next ?? ''
        j += 2
        continue
      }
      if (c === '"') return { value: out, end: j + 1 }
      out += c
      ++j
    }
    return { value: out, end: text.length }
  },
  readCharLiteral = (text, i) => {
    let j = i + 1
    while (j < text.length) {
      if (text[j] === '\\') {
        j += 2
        continue
      }
      if (text[j] === "'") return j + 1
      ++j
    }
    return text.length
  },
  readBalanced = (text, open) => {
    let depth = 0,
      i = open
    while (i < text.length) {
      const c = text[i]
      if (c === '"') {
        i = readCString(text, i).end
        continue
      }
      if (c === "'") {
        i = readCharLiteral(text, i)
        continue
      }
      if (c === '/' && text[i + 1] === '*') {
        i = readBlockComment(text, i)
        continue
      }
      if (c === '/' && text[i + 1] === '/') {
        i = skipLine(text, i)
        continue
      }
      if (c === '(') ++depth
      else if (c === ')') {
        --depth
        if (!depth) return { inner: text.slice(open + 1, i), end: i + 1 }
      }
      ++i
    }
    return { inner: text.slice(open + 1), end: text.length }
  },
  // C printf-format macros placed between adjacent string literals.
  //
  // PostgreSQL builds messages such as
  //   errmsg("transaction ID %" PRIu64 " is in the future", ...)
  // where the macro contributes a conversion specifier instead of message
  // text. Skipping it leaves a dangling `%` and corrupts the template.
  FORMAT_MACRO_CVT = {
    PRId64: 'ld',
    PRIu64: 'lu',
    PRIx64: 'lx',
    PRIX64: 'lX',
    PRId32: 'ld',
    PRIu32: 'lu',
    PRIx32: 'lx',
    PRIX32: 'lX',
    INT64_FORMAT: 'lld',
    UINT64_FORMAT: 'llu'
  },
  // Reads the first `errmsg` argument, expanding adjacent C literals and
  // returning one candidate string per ternary branch.
  firstCStringLi = (inner) => {
    const branch_li = [[], [], []]
    let phase = 0,
      depth = 0,
      saw = false,
      i = 0
    const append = (text) => {
      branch_li[phase].push(text)
      saw = true
    }
    while (i < inner.length) {
      const c = inner[i]
      if (isSpace(c)) {
        ++i
        continue
      }
      if (c === '/' && inner[i + 1] === '*') {
        i = readBlockComment(inner, i)
        continue
      }
      if (c === '/' && inner[i + 1] === '/') {
        i = skipLine(inner, i)
        continue
      }
      if (c === '"') {
        const parsed = readCString(inner, i)
        append(parsed.value)
        i = parsed.end
        continue
      }
      if (c === "'") {
        i = readCharLiteral(inner, i)
        continue
      }
      if (c === '(' || c === '[') {
        ++depth
        ++i
        continue
      }
      if (c === ')' || c === ']') {
        if (!depth) break
        --depth
        ++i
        continue
      }
      if (c === ',' && depth === 0) break
      if (c === '?' && depth === 0) {
        phase = 1
        ++i
        continue
      }
      if (c === ':' && depth === 0) {
        phase = 2
        ++i
        continue
      }
      if (isWordChar(c)) {
        let j = i + 1
        while (j < inner.length && isWordChar(inner[j])) ++j
        const expansion = FORMAT_MACRO_CVT[inner.slice(i, j)]
        if (expansion) {
          const current = branch_li[phase]
          const tail = current.length ? current[current.length - 1] : ''
          append((tail.endsWith('%') ? '' : '%') + expansion)
        }
        i = j
        continue
      }
      ++i
    }
    if (!saw) return []
    if (phase === 0) return [branch_li[0].join('')]
    return [branch_li[1].join(''), branch_li[2].join('')]
  },
  // Turn C format specifiers into a canonical template. `%%` stays literal.
  normalizeTemplate = (raw) => {
    const guarded = raw.replaceAll('%%', SENTINEL_PERCENT),
      plain = guarded.replace(PLACEHOLDER_RE, SENTINEL_PLACEHOLDER),
      segments = plain.split(SENTINEL_PLACEHOLDER)
    return {
      segments: segments.map((part) => part.replaceAll(SENTINEL_PERCENT, '%')),
      placeholder_cnt: segments.length - 1
    }
  },
  escapeRegExp = (text) => text.replace(REGEXP_SPECIAL_RE, '\\$&'),
  parseErrcodes = (text) => {
    const entry_li = []
    for (const raw of text.split('\n')) {
      const line = raw.trim()
      if (!line || line.startsWith('#') || line.startsWith('Section:')) continue
      const field_li = line.split(/\s+/)
      if (field_li.length < 3) continue
      const [sqlstate, severity, macro, spec_name = ''] = field_li
      if (!/^[0-9A-Z]{5}$/.test(sqlstate)) continue
      if (!/^[EWS]$/.test(severity)) continue
      if (!/^ERRCODE_[A-Z0-9_]+$/.test(macro)) continue
      entry_li.push({ sqlstate, severity, macro, spec_name })
    }
    const macro_to_sqlstate = {},
      sqlstate_to_info = {}
    for (const entry of entry_li) {
      macro_to_sqlstate[entry.macro] = entry.sqlstate
      const info = sqlstate_to_info[entry.sqlstate]
      if (!info) {
        sqlstate_to_info[entry.sqlstate] = {
          severity: entry.severity,
          spec_name: entry.spec_name,
          macro_li: [entry.macro]
        }
        continue
      }
      if (entry.severity === 'E') info.severity = 'E'
      if (!info.spec_name && entry.spec_name) info.spec_name = entry.spec_name
      if (!info.macro_li.includes(entry.macro)) info.macro_li.push(entry.macro)
    }
    for (const info of Object.values(sqlstate_to_info)) info.macro_li.sort()
    return { entry_li, macro_to_sqlstate, sqlstate_to_info }
  },
  SOURCE_EXT_LI = ['.c', '.y', '.l'],
  listSourceFile = (dir) => {
    const out_li = []
    const walk = (at) => {
      for (const ent of readdirSync(at, { withFileTypes: true })) {
        if (ent.name.startsWith('.')) continue
        if (ent.isDirectory()) {
          if (
            ent.name === 'build' ||
            ent.name === 'tmp' ||
            ent.name === 'tmp_install' ||
            ent.name === 'node_modules'
          )
            continue
          walk(join(at, ent.name))
        } else if (SOURCE_EXT_LI.some((ext) => ent.name.endsWith(ext)))
          out_li.push(join(at, ent.name))
      }
    }
    walk(dir)
    return out_li.sort()
  },
  scanCFile = (text) => {
    const out_li = [],
      // `ereturn` wraps the same diagnostic payload for input functions, so it
      // contributes just as much signal as `ereport`.
      report_re = /\b(?:ereport|ereturn)\s*\(/g
    let report
    while ((report = report_re.exec(text))) {
      const open = report.index + report[0].length - 1,
        { inner, end } = readBalanced(text, open),
        code_match = /\berrcode\s*\(\s*(ERRCODE_[A-Z0-9_]+)\s*\)/.exec(inner)
      if (code_match) {
        const level_match =
            /^\s*(ERROR|FATAL|PANIC|WARNING|NOTICE|INFO|LOG|DEBUG[1-5]?)\b/.exec(
              inner
            ),
          level = level_match ? level_match[1] : '',
          msg_re = /\berrmsg(?:_plural|_internal)?\s*\(/g
        let msg
        while ((msg = msg_re.exec(inner))) {
          const arg = readBalanced(inner, msg.index + msg[0].length - 1),
            raw_li = firstCStringLi(arg.inner)
          for (const raw of raw_li)
            out_li.push({ macro: code_match[1], raw, level })
          msg_re.lastIndex = arg.end
        }
      }
      report_re.lastIndex = end
    }
    return out_li
  },
  buildErrmsgRules = (pair_li, macro_to_sqlstate, sqlstate_to_info) => {
    const seen = new Map()
    for (const pair of pair_li) {
      const sqlstate = macro_to_sqlstate[pair.macro]
      if (!sqlstate) continue
      const norm = normalizeTemplate(pair.raw)
      if (norm.placeholder_cnt < 0) continue
      const segments = norm.segments,
        literal_len = segments.reduce((sum, part) => sum + part.length, 0)
      // Single-token formats such as "%s" carry no signal; keep meaningful ones.
      if (literal_len < 4) continue
      const template = segments.join('{}'),
        key = `${sqlstate}\u0000${template}`,
        previous = seen.get(key)
      if (previous) {
        previous.hits += 1
        const previous_better =
          levelRank(previous.level) < levelRank(pair.level) ||
          (levelRank(previous.level) === levelRank(pair.level) &&
            previous.macro <= pair.macro)
        if (!previous_better) {
          previous.macro = pair.macro
          previous.level = pair.level ?? ''
          previous.severity = sqlstate_to_info[sqlstate]?.severity ?? 'E'
        }
        continue
      }
      const regex = '^' + segments.map(escapeRegExp).join('[\\s\\S]*') + '$'
      seen.set(key, {
        macro: pair.macro,
        sqlstate,
        severity: sqlstate_to_info[sqlstate]?.severity ?? 'E',
        level: pair.level ?? '',
        template,
        prefix: segments[0],
        suffix: segments[segments.length - 1],
        literal_len,
        placeholder_cnt: norm.placeholder_cnt,
        hits: 1,
        regex,
        pg19: PG19_NEEDLE_LI.some((needle) => template.includes(needle))
      })
    }
    return [...seen.values()].sort(
      (left, right) =>
        Number(right.pg19) - Number(left.pg19) ||
        right.literal_len - left.literal_len ||
        left.placeholder_cnt - right.placeholder_cnt ||
        right.hits - left.hits ||
        levelRank(left.level) - levelRank(right.level) ||
        cmpStr(left.template, right.template) ||
        cmpStr(left.sqlstate, right.sqlstate) ||
        cmpStr(left.macro, right.macro)
    )
  },
  pgVersion = () => {
    const configure = readFileSync(join(PG_ROOT_, 'configure'), 'utf8'),
      match = /PACKAGE_VERSION='([^']+)'/.exec(configure)
    return match ? match[1] : 'unknown'
  },
  // Stable key order keeps `git diff` empty when PostgreSQL does not change.
  sortObject = (object) =>
    Object.fromEntries(
      Object.entries(object).sort(([left], [right]) => cmpStr(left, right))
    ),
  sync = async () => {
    const err_text = readFileSync(join(PG_ROOT_, ERRCODES_REL), 'utf8'),
      { entry_li, macro_to_sqlstate, sqlstate_to_info } =
        parseErrcodes(err_text),
      pair_li = []
    for (const path of listSourceFile(join(PG_ROOT_, BACKEND_REL)))
      pair_li.push(...scanCFile(readFileSync(path, 'utf8')))
    const errmsg_rules = buildErrmsgRules(
      pair_li,
      macro_to_sqlstate,
      sqlstate_to_info
    )
    return {
      pg_version: pgVersion(),
      errcode_cnt: entry_li.length,
      macro_to_sqlstate: sortObject(macro_to_sqlstate),
      sqlstate_to_info: sortObject(sqlstate_to_info),
      errmsg_rules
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
  // Shared catalogue derivation for the Rust module renderer.
  pgErrCatalogue = (err_data) => {
    if (!err_data || typeof err_data !== 'object')
      throw new Error('renderPgErrRs requires an error catalogue')
    const macro_li = Object.entries(err_data.macro_to_sqlstate ?? {})
        .map(([macro, sqlstate]) => ({
          macro,
          sqlstate,
          severity: err_data.sqlstate_to_info?.[sqlstate]?.severity ?? 'E',
          spec_name: err_data.sqlstate_to_info?.[sqlstate]?.spec_name ?? ''
        }))
        .sort((left, right) => cmpStr(left.macro, right.macro)),
      state_li = Object.entries(err_data.sqlstate_to_info ?? {})
        .map(([sqlstate, info]) => ({
          sqlstate,
          severity: info.severity ?? 'E',
          spec_name: info.spec_name ?? ''
        }))
        .sort((left, right) => cmpStr(left.sqlstate, right.sqlstate)),
      severity_name = { S: 'Success', W: 'Warning', E: 'Error' },
      severity_rank = { E: 0, W: 1, S: 2 },
      condition_map = new Map()
    // A warning and an error can share one condition name; the error wins.
    for (const entry of state_li) {
      if (!entry.spec_name) continue
      const previous = condition_map.get(entry.spec_name)
      if (
        !previous ||
        severity_rank[entry.severity] < severity_rank[previous.severity]
      )
        condition_map.set(entry.spec_name, entry)
    }
    const condition_li = [...condition_map.values()].sort((left, right) =>
        cmpStr(left.spec_name, right.spec_name)
      ),
      rule_li = [...(err_data.errmsg_rules ?? [])].sort(
        (left, right) =>
          Number(right.pg19) - Number(left.pg19) ||
          right.literal_len - left.literal_len ||
          left.placeholder_cnt - right.placeholder_cnt ||
          Number(right.hits ?? 0) - Number(left.hits ?? 0) ||
          cmpStr(left.template, right.template) ||
          cmpStr(left.sqlstate, right.sqlstate) ||
          cmpStr(left.macro, right.macro)
      ),
      seen_tpl = new Set(),
      deduped_li = []
    for (const rule of rule_li) {
      if (seen_tpl.has(rule.template)) continue
      seen_tpl.add(rule.template)
      deduped_li.push(rule)
    }
    const exact_li = deduped_li
        .filter((rule) => rule.placeholder_cnt === 0)
        .sort((left, right) => cmpStr(left.template, right.template)),
      cmp_rule = (left, right) =>
        right.literal_len - left.literal_len ||
        Number(right.pg19) - Number(left.pg19) ||
        cmpStr(left.template, right.template) ||
        cmpStr(left.sqlstate, right.sqlstate),
      bucket_li = Array.from({ length: 256 }, () => []),
      any_li = []
    for (const rule of deduped_li) {
      if (rule.placeholder_cnt === 0) continue
      if (!rule.prefix) {
        any_li.push(rule)
        continue
      }
      bucket_li[rule.prefix.charCodeAt(0) & 0xff].push(rule)
    }
    for (const bucket of bucket_li) bucket.sort(cmp_rule)
    any_li.sort(cmp_rule)
    const ordered_li = [],
      bucket_range_li = []
    for (const bucket of bucket_li) {
      const start = ordered_li.length
      ordered_li.push(...bucket)
      bucket_range_li.push([start, ordered_li.length])
    }
    const any_start = ordered_li.length
    ordered_li.push(...any_li)
    return {
      macro_li,
      state_li,
      severity_name,
      condition_li,
      exact_li,
      ordered_li,
      bucket_range_li,
      any_start
    }
  },
  renderPgErrRs = (err_data) => {
    const {
        macro_li,
        condition_li,
        exact_li,
        ordered_li,
        bucket_range_li,
        any_start
      } = pgErrCatalogue(err_data),
      shard_split = (item_li) => {
        const size = Math.ceil(item_li.length / 3)
        return [0, 1, 2].map((index) =>
          item_li.slice(index * size, (index + 1) * size)
        )
      },
      exact_shard_li = shard_split(exact_li),
      tpl_shard_li = shard_split(ordered_li),
      shard_suffix_li = ['a', 'b', 'c'],
      file_map = {}
    const mod_line_li = [
      '//! PostgreSQL SQLSTATE catalogue and message-template rules.',
      '//!',
      `//! Generated by \`tool/pgErrSync.js\` from PostgreSQL ${err_data.pg_version ?? 'unknown'}.`,
      '//! Conditions, constants and message rules live in separate modules, while',
      '//! the shared SQLSTATE table and descriptor types are re-exported from',
      '//! `anydb_base`; the message tables are further split into three sorted',
      '//! shards each, so every file stays below 800 lines. Do not edit by hand;',
      '//! rerun the sync tool instead.',
      '',
      'mod condition;',
      'mod constant;',
      'mod errmsg;',
      '',
      'pub use anydb_base::{',
      `  PG_ERR_TABLE, PgErrorDef, ${BASE_SQLSTATE_FORWARD_LI.join(', ')}, Severity,`,
      '  lookup_condition,',
      '};',
      'pub use condition::lookup_sqlstate;',
      'pub use constant::*;',
      'pub use errmsg::lookup_errmsg_sqlstate;'
    ]
    file_map['mod.rs'] = mod_line_li.join('\n') + '\n'

    const constant_line_li = [
      '//! SQLSTATE literal constants, one per PostgreSQL 19 condition.',
      ''
    ]
    for (const entry of macro_li) {
      const name = `SQLSTATE_${entry.macro.replace(/^ERRCODE_/, '')}`
      if (BASE_SQLSTATE_FORWARD_LI.includes(name)) continue
      const doc = entry.spec_name
        ? `SQLSTATE \`${entry.spec_name}\`.`
        : 'SQLSTATE without a PL/pgSQL condition name.'
      constant_line_li.push(`/// ${doc}`)
      constant_line_li.push(
        `pub const ${name}: &str = ${rustStr(entry.sqlstate)};`
      )
    }
    file_map['constant.rs'] = constant_line_li.join('\n') + '\n'

    const condition_line_li = [
      '//! Case-insensitive PL/pgSQL condition-name index.',
      '',
      'use core::cmp::Ordering;',
      '',
      '/// Condition-name index, sorted by lowercase condition name.',
      '#[rustfmt::skip]',
      'pub(super) const PG_ERR_CONDITION_LI: &[(&str, &str)] = &[',
      ...condition_li.map(
        (entry) =>
          `  (${rustStr(entry.spec_name)}, ${rustStr(entry.sqlstate)}),`
      ),
      '];',
      '',
      '/// Resolves a PL/pgSQL condition name to its SQLSTATE.',
      '#[must_use]',
      "pub fn lookup_sqlstate(condition: &str) -> Option<&'static str> {",
      '  PG_ERR_CONDITION_LI',
      '    .binary_search_by(|(name, _)| cmp_ascii_ci(name, condition))',
      '    .ok()',
      '    .map(|index| PG_ERR_CONDITION_LI[index].1)',
      '}',
      '',
      '/// ASCII case-insensitive ordering over lowercase condition names.',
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
      '          .to_ascii_lowercase()',
      '          .cmp(&right_byte.to_ascii_lowercase());',
      '        if ord.is_ne() {',
      '          return ord;',
      '        }',
      '      }',
      '    }',
      '  }',
      '}'
    ]
    file_map['condition.rs'] = condition_line_li.join('\n') + '\n'

    const errmsg_line_li = [
      '//! Reverse message-template catalogue and its lookup.',
      '//!',
      '//! The tables are split into `include!` shards so every source file stays',
      '//! below 800 lines. The shards are searched through one virtual index, so the',
      '//! original ordering and bucket ranges remain valid.',
      '',
      '/// One message template with precomputed literal metadata.',
      '#[cfg(feature = "errmsg-lookup")]',
      '#[derive(Debug, Clone, Copy, PartialEq, Eq)]',
      'struct PgErrmsgRule {',
      "  template: &'static str,",
      "  prefix: &'static str,",
      "  suffix: &'static str,",
      '  literal_len: u16,',
      '  placeholder_cnt: u8,',
      "  sqlstate: &'static str,",
      '  pg19: bool,',
      '}',
      '',
      '#[cfg(feature = "errmsg-lookup")]',
      'include!("errmsg_exact_a.rs");',
      '#[cfg(feature = "errmsg-lookup")]',
      'include!("errmsg_exact_b.rs");',
      '#[cfg(feature = "errmsg-lookup")]',
      'include!("errmsg_exact_c.rs");',
      '#[cfg(feature = "errmsg-lookup")]',
      'include!("errmsg_tpl_a.rs");',
      '#[cfg(feature = "errmsg-lookup")]',
      'include!("errmsg_tpl_b.rs");',
      '#[cfg(feature = "errmsg-lookup")]',
      'include!("errmsg_tpl_c.rs");',
      '',
      '/// Exact messages (no placeholder), split into sorted shards.',
      '#[cfg(feature = "errmsg-lookup")]',
      'const PG_ERRMSG_EXACT_SHARD_LI: &[&[(&str, &str)]] = &[EXACT_A, EXACT_B, EXACT_C];',
      '',
      '/// Placeholder rules grouped by the first byte of their prefix.',
      '#[cfg(feature = "errmsg-lookup")]',
      'const PG_ERRMSG_TPL_SHARD_LI: &[&[PgErrmsgRule]] = &[TPL_A, TPL_B, TPL_C];',
      '',
      '// Placeholder rule bucket ranges as virtual indices into the shard sequence.',
      '#[cfg(feature = "errmsg-lookup")]',
      'include!("errmsg_bucket.rs");',
      '',
      '/// Total template entries across the shards.',
      '#[cfg(feature = "errmsg-lookup")]',
      'const TPL_ENTRY_CNT: usize = TPL_A.len() + TPL_B.len() + TPL_C.len();',
      '',
      '/// The bucket index must cover every first byte.',
      '#[cfg(feature = "errmsg-lookup")]',
      'const _: () = assert!(PG_ERRMSG_BUCKET_RANGE_LI.len() == 256);',
      '',
      '/// The unscoped bucket range must end at the last template entry.',
      '#[cfg(feature = "errmsg-lookup")]',
      'const _: () = assert!(PG_ERRMSG_ANY_RANGE.1 == TPL_ENTRY_CNT);',
      '',
      '/// Resolves a primary error message to its SQLSTATE.',
      '///',
      '/// Exact messages use a binary search; placeholder templates are bucketed by',
      '/// prefix and scanned longest-literal first.',
      '#[must_use]',
      "pub fn lookup_errmsg_sqlstate(msg: &str) -> Option<&'static str> {",
      '  #[cfg(feature = "errmsg-lookup")]',
      '  {',
      '    if let Some(sqlstate) = exact_lookup(msg) {',
      '      return Some(sqlstate);',
      '    }',
      '    let first = usize::from(msg.as_bytes().first().copied().unwrap_or(0));',
      '    let (start, end) = PG_ERRMSG_BUCKET_RANGE_LI[first];',
      '    let mut best = None;',
      '    scan_rule_range(start, end, msg, &mut best);',
      '    let (any_start, any_end) = PG_ERRMSG_ANY_RANGE;',
      '    scan_rule_range(any_start, any_end, msg, &mut best);',
      '    best.map(|(sqlstate, ..)| sqlstate)',
      '  }',
      '  #[cfg(not(feature = "errmsg-lookup"))]',
      '  {',
      '    let _ = msg;',
      '    None',
      '  }',
      '}',
      '',
      '/// Searches every exact-message shard.',
      '#[cfg(feature = "errmsg-lookup")]',
      "fn exact_lookup(msg: &str) -> Option<&'static str> {",
      '  PG_ERRMSG_EXACT_SHARD_LI.iter().find_map(|shard| {',
      '    shard',
      '      .binary_search_by(|(template, _)| (*template).cmp(msg))',
      '      .ok()',
      '      .map(|index| shard[index].1)',
      '  })',
      '}',
      '',
      '/// Scans one virtual `[start, end)` range across the template shards.',
      '#[cfg(feature = "errmsg-lookup")]',
      'fn scan_rule_range(',
      '  start: usize,',
      '  end: usize,',
      '  msg: &str,',
      "  best: &mut Option<(&'static str, u16, bool)>,",
      ') {',
      '  let mut base = 0;',
      '  for shard in PG_ERRMSG_TPL_SHARD_LI {',
      '    if end <= base {',
      '      break;',
      '    }',
      '    let lo = start.saturating_sub(base);',
      '    let hi = (end - base).min(shard.len());',
      '    if lo < hi {',
      '      scan_rule_li(&shard[lo..hi], msg, best);',
      '    }',
      '    base += shard.len();',
      '  }',
      '}',
      '',
      '#[cfg(feature = "errmsg-lookup")]',
      "fn scan_rule_li(rule_li: &[PgErrmsgRule], msg: &str, best: &mut Option<(&'static str, u16, bool)>) {",
      '  for rule in rule_li {',
      '    if (*best).is_some_and(|(_, best_len, _)| rule.literal_len < best_len) {',
      '      break;',
      '    }',
      '    if usize::from(rule.literal_len) > msg.len() {',
      '      continue;',
      '    }',
      '    if !msg.starts_with(rule.prefix) || !msg.ends_with(rule.suffix) {',
      '      continue;',
      '    }',
      '    if !template_match(rule.template, msg) {',
      '      continue;',
      '    }',
      '    let key = (rule.literal_len, rule.pg19);',
      '    match *best {',
      '      Some((_, best_len, best_pg)) if (best_len, best_pg) >= key => {}',
      '      _ => *best = Some((rule.sqlstate, rule.literal_len, rule.pg19)),',
      '    }',
      '  }',
      '}',
      '',
      '/// Matches an error message against literal segments separated by `{}`.',
      '#[cfg(feature = "errmsg-lookup")]',
      '#[must_use]',
      'fn template_match(template: &str, msg: &str) -> bool {',
      '  let mut segment_li = template.split("{}").peekable();',
      '  let Some(first) = segment_li.next() else {',
      '    return false;',
      '  };',
      '  if segment_li.peek().is_none() {',
      '    return msg == first;',
      '  }',
      '  if !msg.starts_with(first) {',
      '    return false;',
      '  }',
      '  let mut body = &msg[first.len()..];',
      '  while let Some(segment) = segment_li.next() {',
      '    if segment_li.peek().is_none() {',
      '      return body.ends_with(segment);',
      '    }',
      '    let Some(at) = body.find(segment) else {',
      '      return false;',
      '    };',
      '    body = &body[at + segment.len()..];',
      '  }',
      '  false',
      '}'
    ]
    file_map['errmsg.rs'] = errmsg_line_li.join('\n') + '\n'

    const bucket_line_li = [
      '/// Bucket ranges of the placeholder rules.',
      'const PG_ERRMSG_BUCKET_RANGE_LI: &[(usize, usize)] = &[',
      ...bucket_range_li.map(([start, end]) => `  (${start}, ${end}),`),
      '];',
      '',
      '/// Entry range of placeholder rules without a literal prefix.',
      `const PG_ERRMSG_ANY_RANGE: (usize, usize) = (${any_start}, ${ordered_li.length});`
    ]
    file_map['errmsg_bucket.rs'] = bucket_line_li.join('\n') + '\n'

    for (let index = 0; index < shard_suffix_li.length; ++index) {
      const suffix = shard_suffix_li[index],
        upper = suffix.toUpperCase(),
        exact_line_li = [
          `/// Catalogue shard \`${upper}\`.`,
          `const EXACT_${upper}: &[(&str, &str)] = &[`,
          ...exact_shard_li[index].map(
            (rule) =>
              `  (${rustStr(rule.template)}, ${rustStr(rule.sqlstate)}),`
          ),
          '];'
        ],
        tpl_line_li = [
          `/// Catalogue shard \`${upper}\`.`,
          `const TPL_${upper}: &[PgErrmsgRule] = &[`,
          ...tpl_shard_li[index].map(
            (rule) =>
              `  PgErrmsgRule { template: ${rustStr(rule.template)}, prefix: ${rustStr(rule.prefix)}, suffix: ${rustStr(rule.suffix)}, literal_len: ${rule.literal_len}, placeholder_cnt: ${rule.placeholder_cnt}, sqlstate: ${rustStr(rule.sqlstate)}, pg19: ${rule.pg19} },`
          ),
          '];'
        ]
      file_map[`errmsg_exact_${suffix}.rs`] = exact_line_li.join('\n') + '\n'
      file_map[`errmsg_tpl_${suffix}.rs`] = tpl_line_li.join('\n') + '\n'
    }
    return file_map
  },
  // Shared SQLSTATE table emitted into `core/base` so the plugin layer
  // reaches it without depending on the PostgreSQL dialect crate.
  renderPgErrTable = (err_data) => {
    const {
        state_li,
        severity_name
      } = pgErrCatalogue(err_data),
      table_line_li = [
        '//! Sorted SQLSTATE catalogue with an O(1) class index.',
        '//!',
        '//! [`PG_ERR_TABLE`] stays sorted by SQLSTATE. [`PG_ERR_CLASS_RANGE`] is built',
        '//! at compile time from the table itself, so a lookup computes the two-byte',
        '//! class slot in constant time and then binary-searches only that class.',
        '',
        '/// Severity of a SQLSTATE definition.',
        '#[derive(Debug, Clone, Copy, PartialEq, Eq)]',
        '#[repr(u8)]',
        'pub enum Severity {',
        '  /// `S` successful completion.',
        "  Success = b'S',",
        '  /// `W` warning.',
        "  Warning = b'W',",
        '  /// `E` error.',
        "  Error = b'E',",
        '}',
        '',
        '/// One SQLSTATE definition from `errcodes.txt`.',
        '#[derive(Debug, Clone, Copy, PartialEq, Eq)]',
        'pub struct PgErrorDef {',
        '  /// Five-character SQLSTATE.',
        "  pub sqlstate: &'static str,",
        '  /// Severity class.',
        '  pub severity: Severity,',
        '  /// Lowercase PL/pgSQL condition name, empty when absent.',
        "  pub spec_name: &'static str,",
        '}',
        '',
        '/// Every SQLSTATE definition, sorted by SQLSTATE.',
        '#[rustfmt::skip]',
        'pub const PG_ERR_TABLE: &[PgErrorDef] = &[',
        ...state_li.map(
          (entry) =>
            `  PgErrorDef { sqlstate: ${rustStr(entry.sqlstate)}, severity: Severity::${severity_name[entry.severity] ?? 'Error'}, spec_name: ${rustStr(entry.spec_name)} },`
        ),
        '];',
        '',
        '/// Number of dense slots in the SQLSTATE class index.',
        'const CLASS_SLOT_CNT: usize = 36 * 36;',
        '',
        '/// Sentinel for a byte outside the `[0-9A-Z]` SQLSTATE class alphabet.',
        'const CLASS_SLOT_NONE: usize = CLASS_SLOT_CNT;',
        '',
        '/// Dense digit for one SQLSTATE class byte.',
        'const fn class_digit(byte: u8) -> usize {',
        '  match byte {',
        "    b'0'..=b'9' => (byte - b'0') as usize,",
        "    b'A'..=b'Z' => (byte - b'A') as usize + 10,",
        '    _ => CLASS_SLOT_NONE,',
        '  }',
        '}',
        '',
        '/// Dense slot of one two-byte SQLSTATE class.',
        'const fn class_slot(first: u8, second: u8) -> usize {',
        '  let high = class_digit(first);',
        '  let low = class_digit(second);',
        '  if high >= 36 || low >= 36 {',
        '    return CLASS_SLOT_NONE;',
        '  }',
        '  high * 36 + low',
        '}',
        '',
        '/// Half-open `[start, end)` range of every class inside [`PG_ERR_TABLE`].',
        '///',
        '/// A zero-width range marks a class PostgreSQL 19 does not define.',
        'const fn build_class_range() -> [(u16, u16); CLASS_SLOT_CNT] {',
        '  let mut out = [(0_u16, 0_u16); CLASS_SLOT_CNT];',
        '  let mut index = 0;',
        '  while index < PG_ERR_TABLE.len() {',
        '    let code = PG_ERR_TABLE[index].sqlstate.as_bytes();',
        '    let slot = class_slot(code[0], code[1]);',
        '    let start = index;',
        '    while index < PG_ERR_TABLE.len() {',
        '      let next = PG_ERR_TABLE[index].sqlstate.as_bytes();',
        '      if class_slot(next[0], next[1]) != slot {',
        '        break;',
        '      }',
        '      index += 1;',
        '    }',
        '    out[slot] = (start as u16, index as u16);',
        '  }',
        '  out',
        '}',
        '',
        '/// Class-indexed lookup table derived from [`PG_ERR_TABLE`].',
        'static PG_ERR_CLASS_RANGE: [(u16, u16); CLASS_SLOT_CNT] = build_class_range();',
        '',
        '/// Resolves a SQLSTATE to its lowercase PL/pgSQL condition name.',
        '///',
        '/// The class slot is an O(1) array index; only the entries of that one class',
        '/// are searched.',
        '#[must_use]',
        "pub fn lookup_condition(sqlstate: &str) -> Option<&'static str> {",
        '  let code = sqlstate.as_bytes();',
        '  if code.len() != 5 {',
        '    return None;',
        '  }',
        '  let slot = class_slot(code[0], code[1]);',
        '  if slot >= CLASS_SLOT_CNT {',
        '    return None;',
        '  }',
        '  let (start, end) = PG_ERR_CLASS_RANGE[slot];',
        '  if start == end {',
        '    return None;',
        '  }',
        '  let class_li = &PG_ERR_TABLE[usize::from(start)..usize::from(end)];',
        '  class_li',
        '    .binary_search_by(|entry| entry.sqlstate.cmp(sqlstate))',
        '    .ok()',
        '    .map(|index| class_li[index].spec_name)',
        '    .filter(|name| !name.is_empty())',
        '}'
      ]
    return table_line_li.join('\n') + '\n'
  },
  // Public re-export surface, kept explicit so the generated tables and rule
  // struct stay private.
  renderPgErrApi = (err_data) => {
    const macro_li = Object.keys(err_data.macro_to_sqlstate ?? {}).sort(cmpStr)
    const name_li = macro_li.map(
      (macro) => `SQLSTATE_${macro.replace(/^ERRCODE_/, '')}`
    )
    const head_li = [
      '// Explicit SQLSTATE re-export surface.',
      '// Generated by `tool/pgErrSync.js`; do not edit by hand.',
      '',
      'pub use pg_err_gen::{',
      '  PG_ERR_TABLE, PgErrorDef, Severity, lookup_condition, lookup_errmsg_sqlstate,',
      '  lookup_sqlstate,'
    ]
    for (const name of name_li) head_li.push(`  ${name},`)
    head_li.push('};', '')
    return head_li.join('\n')
  },
  parseArg = (arg_li) => {
    const option = {
      write_rust: false,
      out: PG_ERR_GEN_DIR,
      base_table: null
    }
    for (let i = 0; i < arg_li.length; ++i) {
      const arg = arg_li[i]
      if (arg === '--write-rust') option.write_rust = true
      else if (arg === '--out' || arg === '--rust-out') option.out = arg_li[++i]
      else if (arg.startsWith('--out=')) option.out = arg.slice('--out='.length)
      else if (arg === '--base-table') option.base_table = arg_li[++i]
      else if (arg.startsWith('--base-table='))
        option.base_table = arg.slice('--base-table='.length)
      else if (arg === '--help' || arg === '-h') option.help = true
    }
    return option
  },
  USAGE = `usage: bun tool/pgErrSync.js [--write-rust] [--out <dir>] [--base-table <file>]

  --write-rust        render the Rust catalogue module tree
  --out <dir>         module output directory (default: ${relative(WORKTREE_ROOT, PG_ERR_GEN_DIR)})
  --base-table <file> shared SQLSTATE table path (default: ${relative(WORKTREE_ROOT, PG_ERR_TABLE_PATH)})`

if (import.meta.main) {
  const option = parseArg(process.argv.slice(2))
  if (option.help) {
    process.stdout.write(USAGE + '\n')
  } else {
    const err_data = await sync()
    writeFileSync(OUTPUT_PATH, JSON.stringify(err_data, null, 2) + '\n')
    let rust_note = ''
    if (option.write_rust) {
      for (const [file_name, file_text] of Object.entries(
        renderPgErrRs(err_data)
      ))
        writeFileSync(join(option.out, file_name), file_text)
      const out_dir = option.out.endsWith('/')
          ? option.out.slice(0, -1)
          : option.out,
        api_out = out_dir + '_api.rs',
        base_table =
          option.base_table ??
          join(
            out_dir,
            '..',
            '..',
            '..',
            '..',
            '..',
            'core',
            'base',
            'src',
            'pg_err_table.rs'
          )
      writeFileSync(api_out, renderPgErrApi(err_data))
      writeFileSync(base_table, renderPgErrTable(err_data))
      rust_note =
        ` -> ${relative(WORKTREE_ROOT, option.out)}/, ` +
        `${relative(WORKTREE_ROOT, api_out)}, ` +
        `${relative(WORKTREE_ROOT, base_table)}`
    }
    process.stdout.write(
      `synced ${err_data.errcode_cnt} errcodes, ` +
        `${err_data.errmsg_rules.length} message rules ` +
        `(PG ${err_data.pg_version}) -> ${relative(WORKTREE_ROOT, OUTPUT_PATH)}` +
        `${rust_note}\n`
    )
  }
}

export {
  PG_ROOT_ as PG_ROOT,
  buildErrmsgRules,
  listSourceFile,
  normalizeTemplate,
  parseErrcodes,
  renderPgErrApi,
  renderPgErrRs,
  renderPgErrTable,
  scanCFile,
  sync
}
