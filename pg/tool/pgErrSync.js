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
//   tool/pg_err_preview.rs                  optional --write-rust preview
//
// The generated Rust is self-contained so it can be dropped into
// core/base/src/pg_err.rs once the Rust stage starts.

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
  RUST_PREVIEW_PATH = join(import.meta.dirname, 'pg_err_preview.rs'),
  SENTINEL_PLACEHOLDER = '\u0001',
  SENTINEL_PERCENT = '\u0000',
  // PostgreSQL 19 messages that must win over older, more generic templates.
  PG19_NEEDLE_LI = [
    'ON CONFLICT DO SELECT requires a RETURNING clause',
    'not supported with exclusion constraints',
    'command cannot affect row a second time'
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
  firstCString = (inner) => {
    let i = 0,
      out = '',
      saw = false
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
      if (c === ',') break
      if (c === '"') {
        const parsed = readCString(inner, i)
        out += parsed.value
        saw = true
        i = parsed.end
        continue
      }
      if (c === ')' || c === ';') break
      if (isWordChar(c)) {
        let j = i + 1
        while (j < inner.length && isWordChar(inner[j])) ++j
        i = j
        continue
      }
      ++i
    }
    return saw ? out : null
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
            raw = firstCString(arg.inner)
          if (raw !== null) out_li.push({ macro: code_match[1], raw, level })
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
  renderPgErrRs = (err_data) => {
    if (!err_data || typeof err_data !== 'object')
      throw new Error('renderPgErrRs requires an error catalogue')
    const entry_li = Object.entries(err_data.macro_to_sqlstate ?? {})
        .map(([macro, sqlstate]) => {
          const info = err_data.sqlstate_to_info?.[sqlstate] ?? {}
          return {
            macro,
            sqlstate,
            severity: info.severity ?? 'E',
            spec_name: info.spec_name ?? ''
          }
        })
        .sort(
          (left, right) =>
            cmpStr(left.sqlstate, right.sqlstate) ||
            cmpStr(left.macro, right.macro)
        ),
      constant_li = [...entry_li].sort((left, right) =>
        cmpStr(left.macro, right.macro)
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
      )
    const line_li = [
      '//! PostgreSQL SQLSTATE catalogue and message-template rules.',
      '//!',
      `//! Generated by \`tool/pgErrSync.js\` from PostgreSQL ${err_data.pg_version ?? 'unknown'}.`,
      '//! Do not edit by hand; rerun the sync tool instead.',
      '',
      '#![forbid(unsafe_code)]',
      '',
      '/// One SQLSTATE definition from `errcodes.txt`.',
      '#[derive(Debug, Clone, Copy, PartialEq, Eq)]',
      'pub struct PgErrorDef {',
      '  /// `ERRCODE_*` macro name.',
      "  pub code_macro: &'static str,",
      '  /// Five-character SQLSTATE.',
      "  pub sqlstate: &'static str,",
      '  /// `E`, `W` or `S`.',
      "  pub severity: &'static str,",
      '  /// Lowercase PL/pgSQL condition name, empty when absent.',
      "  pub spec_name: &'static str,",
      '}',
      ''
    ]
    for (const entry of constant_li) {
      const name = entry.macro.replace(/^ERRCODE_/, ''),
        doc = entry.spec_name
          ? `SQLSTATE \`${entry.spec_name}\`.`
          : 'SQLSTATE without a PL/pgSQL condition name.'
      line_li.push(`/// ${doc}`)
      line_li.push(
        `pub const SQLSTATE_${name}: &str = ${rustStr(entry.sqlstate)};`
      )
    }
    line_li.push(
      '',
      '/// Every SQLSTATE definition, sorted by SQLSTATE then macro.',
      '#[rustfmt::skip]',
      'pub const PG_ERR_TABLE: &[PgErrorDef] = &['
    )
    for (const entry of entry_li)
      line_li.push(
        `  PgErrorDef { code_macro: ${rustStr(entry.macro)}, sqlstate: ${rustStr(entry.sqlstate)}, severity: ${rustStr(entry.severity)}, spec_name: ${rustStr(entry.spec_name)} },`
      )
    line_li.push(
      '];',
      '',
      '/// One message-template rule keyed by its literal segments.',
      '#[derive(Debug, Clone, Copy, PartialEq, Eq)]',
      'pub struct PgErrmsgRule {',
      '  /// Full template with `{}` marking each placeholder.',
      "  pub template: &'static str,",
      '  /// Literal text before the first placeholder.',
      "  pub prefix: &'static str,",
      '  /// Literal text after the last placeholder.',
      "  pub suffix: &'static str,",
      '  /// Number of placeholders between `prefix` and `suffix`.',
      '  pub placeholder_cnt: u8,',
      '  /// Five-character SQLSTATE raised by this template.',
      "  pub sqlstate: &'static str,",
      '  /// `ERRCODE_*` macro that raises the template.',
      "  pub code_macro: &'static str,",
      '}',
      '',
      '/// Message templates, most specific first so generic rules never win.',
      '#[rustfmt::skip]',
      'pub const PG_ERRMSG_RULE_LI: &[PgErrmsgRule] = &['
    )
    for (const rule of rule_li)
      line_li.push(
        `  PgErrmsgRule { template: ${rustStr(rule.template)}, prefix: ${rustStr(rule.prefix)}, suffix: ${rustStr(rule.suffix)}, placeholder_cnt: ${rule.placeholder_cnt}, sqlstate: ${rustStr(rule.sqlstate)}, code_macro: ${rustStr(rule.macro)} },`
      )
    line_li.push(
      '];',
      '',
      '/// Resolves a primary error message to its SQLSTATE using the most',
      '/// specific template whose literal segments match in order.',
      '#[must_use]',
      "pub fn lookup_errmsg_sqlstate(msg: &str) -> Option<&'static str> {",
      "  let mut best: Option<(&'static str, usize)> = None;",
      '  for rule in PG_ERRMSG_RULE_LI {',
      '    let literal_len = rule',
      '      .template',
      '      .len()',
      '      .saturating_sub(usize::from(rule.placeholder_cnt) * 2);',
      '    if msg.len() < literal_len || !template_match(rule.template, msg) {',
      '      continue;',
      '    }',
      '    match best {',
      '      Some((_, best_len)) if best_len >= literal_len => {}',
      '      _ => best = Some((rule.sqlstate, literal_len)),',
      '    }',
      '  }',
      '  best.map(|(sqlstate, _)| sqlstate)',
      '}',
      '',
      '/// Matches an error message against literal segments separated by `{}`.',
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
      '}',
      ''
    )
    return line_li.join('\n')
  },
  parseArg = (arg_li) => {
    const option = { write_rust: false, out: RUST_PREVIEW_PATH }
    for (let i = 0; i < arg_li.length; ++i) {
      const arg = arg_li[i]
      if (arg === '--write-rust') option.write_rust = true
      else if (arg === '--out' || arg === '--rust-out') option.out = arg_li[++i]
      else if (arg.startsWith('--out=')) option.out = arg.slice('--out='.length)
      else if (arg === '--help' || arg === '-h') option.help = true
    }
    return option
  },
  USAGE = `usage: bun tool/pgErrSync.js [--write-rust] [--out <path>]

  --write-rust   render the Rust catalogue preview
  --out <path>   Rust output path (default: ${relative(WORKTREE_ROOT, RUST_PREVIEW_PATH)})`

if (import.meta.main) {
  const option = parseArg(process.argv.slice(2))
  if (option.help) {
    process.stdout.write(USAGE + '\n')
  } else {
    const err_data = await sync()
    writeFileSync(OUTPUT_PATH, JSON.stringify(err_data, null, 2) + '\n')
    let rust_note = ''
    if (option.write_rust) {
      writeFileSync(option.out, renderPgErrRs(err_data))
      rust_note = ` -> ${relative(WORKTREE_ROOT, option.out)}`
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
  renderPgErrRs,
  scanCFile,
  sync
}
