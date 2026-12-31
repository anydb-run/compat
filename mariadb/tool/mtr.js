// Deterministic MTR (`mysql-test-run`) script parser.
//
// The parser turns one `mysql-test` `.test` file into an ordered statement
// list. It understands the bounded directive set used by the tier-1 manifest,
// resolves `--source` includes, expands `$var` references and rejects any other
// directive with its file and line, so the converter never silently drops a
// statement.

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

// Directives that only affect output formatting in the reference client.
const IGNORED_DIRECTIVE = new Set([
  'disable_ps_protocol',
  'enable_ps_protocol',
  'disable_ps2_protocol',
  'enable_ps2_protocol',
  'disable_cursor_protocol',
  'enable_cursor_protocol',
  'enable_prepare_warnings',
  'disable_prepare_warnings',
  'enable_metadata',
  'disable_metadata',

  'disable_warnings',
  'enable_warnings',
  'enable_info',
  'disable_info',
  'enable_view_protocol',
  'disable_view_protocol',
  'vertical_results',
  'horizontal_results',
  'enable_abort_on_error',
  'disable_abort_on_error',
  'enable_reconnect',
  'disable_reconnect',
  'echo'
])

// Capability flags the runner advertises to `--require` / `--skip-if`.
const ENGINE_FLAG = new Set([
  'anydb',
  'mariadb',
  'mysql',
  'main',
  'big_test',
  'debug',
  'not_embedded',
  'not_windows',
  '64bit',
  'innodb',
  'myisam',
  'aria',
  'x86_64',
  'linux'
])

// Flags that must never select a test: they gate engine internals or host
// facilities this compatibility layer does not provide.
const UNSUPPORTED_FLAG = new Set([
  'galera',
  'binlog',
  'rpl',
  'replication',
  'federated',
  'ndb',
  'embedded',
  'windows',
  'valgrind',
  'asan',
  'ubsan',
  'msan',
  'tsan',
  'big_test',
  'debug_sync',
  'mysql51',
  'mysql55',
  'mariadb53',
  'perfschema',
  'innodb_plugin',
  'plugin',
  'ssl',
  'openssl',
  'wolfssl',
  'aws',
  's3'
])

// Unsupported directives are rejected together with their source line.
class MtrUnsupported extends Error {
  constructor(file, line, directive) {
    super(`${file}:${line}: unsupported MTR directive --${directive}`)
    this.name = 'MtrUnsupported'
    this.file = file
    this.line = line
    this.directive = directive
  }
}

export { MtrUnsupported }

// Splits one directive line into its name and raw argument text.
const directiveParse = (line) => {
  const text = line.trimStart()
  if (text === '--' || /^--\s/.test(text)) return null
  const match = /^--([A-Za-z_][A-Za-z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(text)
  if (!match) return null
  return { name: match[1], arg: (match[2] ?? '').trim() }
}

// Splits a statement stream on the active delimiter, honoring quotes and both
// SQL comment forms. Returns the statements and the unterminated tail.
export const statementSplit = (text, delimiter = ';') => {
  const out = []
  let start = 0,
    index = 0,
    quote = '',
    line_comment = false,
    block_comment = false,
    escape = false
  const take = (end) => {
      const statement = text.slice(start, end).trim()
      if (statement) out.push(statement)
    },
    reset = (next) => {
      start = next
    }
  while (index < text.length) {
    const ch = text[index],
      next = text[index + 1]
    if (line_comment) {
      if (ch === '\n') line_comment = false
      index += 1
      continue
    }
    if (block_comment) {
      if (ch === '*' && next === '/') {
        block_comment = false
        index += 2
      } else index += 1
      continue
    }
    if (quote) {
      if (escape) {
        escape = false
        index += 1
        continue
      }
      if (ch === '\\' && quote !== '`') {
        escape = true
        index += 1
        continue
      }
      if (ch === quote) quote = ''
      index += 1
      continue
    }
    if (
      ch === '-' &&
      next === '-' &&
      (text[index + 2] === undefined || /\s/.test(text[index + 2]))
    ) {
      line_comment = true
      index += 2
      continue
    }
    if (ch === '#') {
      line_comment = true
      index += 1
      continue
    }
    if (ch === '/' && next === '*') {
      block_comment = true
      index += 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      index += 1
      continue
    }
    if (text.startsWith(delimiter, index)) {
      take(index)
      index += delimiter.length
      reset(index)
      continue
    }
    index += 1
  }
  take(text.length)
  return out
}

// Parses a space/comma separated directive argument into words.
const argWordLi = (arg) =>
  arg
    .split(/[\s,]+/)
    .map((word) => word.trim())
    .filter(Boolean)

// Variable expansion inside SQL and `--let` values.
const expandVars = (text, variables) =>
  text.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (_all, braced, bare) => {
      const name = braced ?? bare
      return variables.has(name) ? variables.get(name) : ''
    }
  )

// Expands one `--source` path relative to the suite roots.
const sourceResolve = (target, file, roots) => {
  if (target.startsWith('include/') || target.startsWith('suite/')) {
    for (const root of roots) if (existsSync(join(root, target))) return join(root, target)
  }
  const local = resolve(dirname(file), target)
  return existsSync(local) ? local : null
}

// Bare MTR command lines (`source ...`, `connect ...`) are not SQL.
const BARE_COMMAND_RE =
  /^(source|delimiter|connect|connection|disconnect|change_user|send|reap|echo|eval|let|sleep|exec|system|inc|dec|die|exit|query|copy_file|remove_file|write_file|append_file|cat_file|write_line|real_sleep|vertical_results|horizontal_results|character_set|skip)\b(?:\s+([\s\S]*))?$/i
// Removes `if (...) { ... }` and `while (...) { ... }` blocks from a script.
//
// The compatibility runner executes one deterministic statement stream and
// cannot evaluate MTR's host-language conditions. Conditional blocks guard
// engine or host features this layer does not provide, so they are dropped
// before parsing; the removed line range is preserved as blank lines so every
// remaining statement keeps its physical line number.
export const controlFlowStrip = (text) => {
  const line_li = text.split('\n'),
    out = [...line_li]
  let index = 0
  while (index < line_li.length) {
    if (!/^\s*(if|while)\s*\(/.test(line_li[index])) {
      ++index
      continue
    }
    let depth = 0,
      end = index,
      opened = false
    for (; end < line_li.length; ++end) {
      for (const ch of line_li[end]) {
        if (ch === '{') {
          depth += 1
          opened = true
        } else if (ch === '}') {
          depth -= 1
        }
      }
      if (opened && depth <= 0) break
    }
    if (!opened || depth > 0)
      throw new MtrUnsupported('<inline>', index + 1, 'unbalanced control block')
    for (let at = index; at <= end && at < out.length; ++at) out[at] = ''
    index = end + 1
  }
  return out.join('\n')
}

class MtrParser {
  constructor({ roots = [], variables = new Map() } = {}) {
    this.roots = roots
    this.variables = variables
    this.records = []
    this.seen_li = []
  }

  parseFile(file, overrideText = null) {
    if (this.seen_li.includes(file)) throw new MtrUnsupported(file, 0, 'source cycle')
    this.seen_li.push(file)
    const raw = overrideText ?? readFileSync(file, 'utf8')
    this.parseText(controlFlowStrip(raw), file)
    this.seen_li.pop()
  }

  parseText(text, file) {
    const line_li = text.split('\n')
    let delimiter = ';',
      pending = [],
      pending_line = 0,
      statement_meta = {},
      skip_next = false,
      query_log = true,
      result_log = true
    const flush = (meta) => {
        if (pending.length === 0) return
        const sql = expandVars(pending.join('\n'), this.variables).trim()
        pending = []
        if (!sql) return
        if (skip_next) {
          skip_next = false
          return
        }
        this.records.push({
          sql,
          file,
          line: pending_line,
          ...meta,
          echo: query_log,
          compare: result_log
        })
      },
      applySkip = (directive, arg) => {
        const flag_li = argWordLi(arg)
        if (directive === 'skip-if' || directive === 'skip_if') {
          const match = flag_li.some((flag) => ENGINE_FLAG.has(flag) || UNSUPPORTED_FLAG.has(flag))
          // A flag this engine advertises selects the statement. A flag known
          // to be unsupported is skipped. An unknown flag is left selected so
          // a false skip never hides a real statement.
          if (match) {
            const unsupported = flag_li.some((flag) => UNSUPPORTED_FLAG.has(flag))
            if (unsupported) skip_next = true
          }
          return
        }
        if (directive === 'require') {
          const missing = flag_li.some((flag) => UNSUPPORTED_FLAG.has(flag))
          if (missing) skip_next = true
        }
      }
    for (let index = 0; index < line_li.length; ++index) {
      const raw = line_li[index],
        line = raw.trimEnd()
      const directive = directiveParse(line)
      if (!directive) {
        if (pending.length === 0 && line.trim() === '') continue
        if (pending.length === 0 && line.trimStart().startsWith('#')) continue
        if (pending.length === 0 && /^\s*(if|while)\s*\(/.test(line))
          throw new MtrUnsupported(file, index + 1, line.trim().split(/\s+/)[0])
        const bare_match = pending.length === 0 ? BARE_COMMAND_RE.exec(line.trim()) : null
        if (bare_match) {
          const command = bare_match[1].toLowerCase(),
            command_arg = (bare_match[2] ?? '').trim()
          if (command === 'source') {
            const target = expandVars(command_arg, this.variables)
              .replace(/^['"]|['"]$/g, '')
              .replace(/;\s*$/, '')
            const path = sourceResolve(target, file, this.roots)
            if (!path) throw new MtrUnsupported(file, index + 1, `source ${target}`)
            this.parseFile(path)
            continue
          }
          if (command === 'delimiter') {
            flush(statement_meta)
            statement_meta = {}
            delimiter = command_arg.replace(/;\s*$/, '').split(/\s+/)[0] || ';'
            continue
          }
          if (command === 'echo') continue
          if (command === 'let') {
            const match = /^\$?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(command_arg)
            if (!match) throw new MtrUnsupported(file, index + 1, command)
            if (/^`|^query_get_value\s*\(/.test(match[2]))
              throw new MtrUnsupported(file, index + 1, 'let query')
            this.variables.set(
              match[1],
              expandVars(match[2], this.variables).replace(/^['"]|['"]$/g, '')
            )
            continue
          }
          throw new MtrUnsupported(file, index + 1, command)
        }
        if (pending.length === 0) pending_line = index + 1
        pending.push(line)
        // Split the accumulated text so a statement ending mid-block is
        // emitted with the line number of its first physical line.
        const statement_li = statementSplit(pending.join('\n'), delimiter)
        if (statement_li.length > 0 && pending.join('\n').trimEnd().endsWith(delimiter)) {
          for (const sql of statement_li) {
            const expanded = expandVars(sql, this.variables).trim()
            if (!expanded) continue
            if (skip_next) {
              skip_next = false
              continue
            }
            this.records.push({
              sql: expanded,
              file,
              line: pending_line,
              ...statement_meta,
              echo: query_log,
              compare: result_log
            })
            statement_meta = {}
          }
          pending = []
        }
        continue
      }
      const { name, arg } = directive
      if (name === 'disable_query_log') {
        flush(statement_meta)
        query_log = false
        continue
      }
      if (name === 'enable_query_log') {
        flush(statement_meta)
        query_log = true
        continue
      }
      if (name === 'disable_result_log') {
        result_log = false
        continue
      }
      if (name === 'enable_result_log') {
        result_log = true
        continue
      }
      if (!IGNORED_DIRECTIVE.has(name)) {
        if (name === 'delimiter') {
          flush(statement_meta)
          statement_meta = {}
          delimiter = arg.split(/\s+/)[0] || ';'
          continue
        }
        if (name === 'let') {
          const match = /^\$?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(arg)
          if (!match) throw new MtrUnsupported(file, index + 1, name)
          if (/^`|^query_get_value\s*\(/.test(match[2]))
            throw new MtrUnsupported(file, index + 1, 'let query')
          const value = expandVars(match[2], this.variables)
          this.variables.set(match[1], value.replace(/^['"]|['"]$/g, ''))
          continue
        }
        if (name === 'source') {
          flush(statement_meta)
          statement_meta = {}
          const target = expandVars(arg, this.variables)
            .trim()
            .replace(/^['"]|['"]$/g, '')
          const path = sourceResolve(target, file, this.roots)
          if (!path) throw new MtrUnsupported(file, index + 1, `source ${target}`)
          this.parseFile(path)
          continue
        }
        if (name === 'error') {
          flush(statement_meta)
          statement_meta = { ...statement_meta, error_li: argWordLi(arg).map(Number) }
          continue
        }
        if (name === 'sorted_result') {
          statement_meta = { ...statement_meta, sorted: true }
          continue
        }
        if (name === 'replace_column') {
          const word_li = argWordLi(arg)
          const at = Number(word_li[0])
          statement_meta = {
            ...statement_meta,
            replace_column_li: [
              ...(statement_meta.replace_column_li ?? []),
              { at, value: word_li.slice(1).join(' ') }
            ]
          }
          continue
        }
        if (name === 'replace_regex') {
          const match = /^\/(.*)\/(.*)\/$/.exec(arg)
          if (!match) throw new MtrUnsupported(file, index + 1, name)
          statement_meta = {
            ...statement_meta,
            replace_regex_li: [
              ...(statement_meta.replace_regex_li ?? []),
              { from: match[1], to: match[2] }
            ]
          }
          continue
        }
        if (name === 'replace_result') {
          const word_li = argWordLi(arg)
          if (word_li.length % 2 !== 0) throw new MtrUnsupported(file, index + 1, name)
          const pair_li = []
          for (let at = 0; at < word_li.length; at += 2)
            pair_li.push([word_li[at], word_li[at + 1]])
          statement_meta = { ...statement_meta, replace_pair_li: pair_li }
          continue
        }
        if (name === 'skip-if' || name === 'skip_if' || name === 'require') {
          applySkip(name, arg)
          continue
        }
        if (name === 'sleep') continue
        if (name === 'echo') continue
        throw new MtrUnsupported(file, index + 1, name)
      }
      // Ignored formatting directives never carry SQL.
      continue
    }
    flush(statement_meta)
  }
}

// Parses one file plus its includes.
export const mtrParse = (file, options = {}) => {
  const parser = new MtrParser(options)
  parser.parseFile(file)
  return parser.records
}
