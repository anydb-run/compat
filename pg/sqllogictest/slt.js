// Deterministic `.slt` parser and result comparator.
//
// The grammar follows `sqllogictest-rs` v0.29.1: statement/query records with
// an optional `----` block, per-file sort mode and hash threshold controls,
// `onlyif`/`skipif` conditions and `#` comments. Values are compared after the
// same whitespace normalization the reference runner uses.

import { createHash } from 'node:crypto'

const SORT_NONE = 'nosort'
export const SORT_ROW = 'rowsort'
const SORT_VALUE = 'valuesort',
  DELIMITER = '----',
  ENGINE_LABEL = 'anydb'

const TZ_STAMP_RE =
    /(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)([+-])(\d{2})(?::?(\d{2}))?/g,
  WHOLE_FLOAT_RE = /^-?(?:0|[1-9]\d*)\.0+$/,
  FLOAT_TYPE_CHAR = 'R',
  sortModeOf = (token) =>
    token === SORT_ROW || token === SORT_VALUE || token === SORT_NONE ? token : null,
  // Collapses horizontal ASCII whitespace (`' '` and `'\t'`) like the
  // reference normalizer, while preserving newlines, non-ASCII whitespace, and
  // whitespace-only cells so unexpected blank lines or character differences
  // are never masked.
  normalizeValue = (value) => {
    if (value === '' || /^[ \t]+$/.test(value)) return value
    return value.replace(/^[ \t]+|[ \t]+$/g, '').replace(/[ \t]+/g, ' ')
  },
  // Rewrites `timestamptz` text in any numeric offset to the same instant in
  // UTC. The upstream corpus was recorded under a non-UTC session, so the
  // offset is a presentation detail rather than a value difference. The
  // fractional-seconds tail is presentation-neutral and must survive.
  timestampNormalize = (value) =>
    value.replace(TZ_STAMP_RE, (match, date, time, sign, hour, minute) => {
      const stamp = Date.parse(`${date}T${time}Z`)
      if (Number.isNaN(stamp)) return match
      const offset = (sign === '-' ? -1 : 1) * (Number(hour) * 60 + Number(minute ?? 0)),
        iso = new Date(stamp - offset * 60_000).toISOString(),
        fraction_at = time.indexOf('.'),
        fraction = fraction_at < 0 ? '' : time.slice(fraction_at)
      return `${iso.slice(0, 10)} ${iso.slice(11, 19)}${fraction}`
    }),
  // A whole-number float prints as `1` in PostgreSQL and as `1.0` in this
  // engine's float formatter; compare the numeric value instead of the tail.
  // Only a standalone canonical float cell declared with the `R` type is
  // normalized: applying this to substrings, leading-zero strings, or
  // numeric/text cells would turn a real format difference into a false pass.
  floatNormalize = (value) => (WHOLE_FLOAT_RE.test(value) ? value.replace(/\.0+$/, '') : value),
  cellNormalize = (value, type = '') =>
    type === FLOAT_TYPE_CHAR
      ? floatNormalize(timestampNormalize(normalizeValue(value)))
      : timestampNormalize(normalizeValue(value)),
  // The reference runner treats a one-character type string as the default
  // for every column, while a per-column string maps one character per column.
  columnTypeLi = (type_li, column_cnt) => {
    if (column_cnt === 0 || type_li.length === 0) return []
    if (type_li.length === 1) return Array(column_cnt).fill(type_li[0])
    return Array.from({ length: column_cnt }, (_, index) => type_li[index] ?? '')
  },
  // Normalizes an expected line when its token count matches the column count;
  // otherwise only whitespace and timezone presentation are normalized.
  expectedLineNormalize = (line, type_li, column_cnt) => {
    const value_li = normalizeValue(line).split(' ').filter(Boolean)
    if (column_cnt === 0 || value_li.length !== column_cnt) return cellNormalize(line)
    return value_li.map((value, index) => cellNormalize(value, type_li[index])).join(' ')
  },
  // Parses one error expectation token list into a matcher descriptor.
  errorParse = (token_li) => {
    const text = token_li.join(' ')
    if (text === '') return { kind: 'any' }
    const state = /^\(([0-9A-Z]{5})\)$/.exec(text)
    if (state) return { kind: 'sqlstate', value: state[1] }
    return { kind: 'regex', value: text }
  },
  // Parses an `Nms`/`Ns` sleep duration.
  sleepParse = (token) => {
    const match = /^(\d+)(ms|s)$/.exec(token)
    if (!match) throw new Error(`invalid sleep duration: ${token}`)
    return Number(match[1]) * (match[2] === 's' ? 1000 : 1)
  }

// Parses one `.slt` script into records. `includeLoad` resolves include paths.
export const sltParse = (text, name = '<inline>', includeLoad = null) => {
  const line_li = text.replaceAll('\r\n', '\n').split('\n'),
    record_li = []
  let conditions = [],
    index = 0
  const fail = (line, message) => {
      throw new Error(`${name}:${line}: ${message}`)
    },
    // Reads SQL lines until a blank line or the result delimiter.
    bodyParse = (start) => {
      const sql_li = []
      let delimiter = false
      while (index < line_li.length) {
        const line = line_li[index]
        if (line === '') {
          index++
          break
        }
        if (line === DELIMITER) {
          index++
          delimiter = true
          break
        }
        sql_li.push(line)
        index++
      }
      if (sql_li.length === 0) fail(start, 'record has no SQL body')
      return { sql: sql_li.join('\n'), delimiter }
    },
    // Reads expected lines after `----` until a blank line.
    resultParse = () => {
      const result_li = []
      while (index < line_li.length) {
        const line = line_li[index]
        if (line === '') {
          index++
          break
        }
        result_li.push(line)
        index++
      }
      return result_li
    }
  while (index < line_li.length) {
    const line = line_li[index]
    if (line.startsWith('#')) {
      index++
      continue
    }
    if (line === '') {
      index++
      continue
    }
    const token_li = line.trim().split(/\s+/),
      directive = token_li[0]
    if (directive === 'statement') {
      const line_no = index + 1,
        rest = token_li.slice(1)
      let expect
      if (rest[0] === 'ok') expect = { kind: 'ok' }
      else if (rest[0] === 'error') expect = errorParse(rest.slice(1))
      else if (rest[0] === 'count' && /^\d+$/.test(rest[1] ?? ''))
        expect = { kind: 'count', value: Number(rest[1]) }
      else fail(line_no, `invalid statement directive: ${line}`)
      index++
      const body = bodyParse(line_no)
      if (body.delimiter) {
        if (expect.kind === 'any') expect = { kind: 'multiline', value: resultParse().join('\n') }
        else if (expect.kind === 'ok' || expect.kind === 'count')
          fail(line_no, 'statement result block requires an error expectation')
        else fail(line_no, 'duplicated error message')
      }
      record_li.push({
        kind: 'statement',
        line: line_no,
        conditions,
        sql: body.sql,
        expect
      })
      conditions = []
    } else if (directive === 'query') {
      const line_no = index + 1,
        rest = token_li.slice(1)
      let expect,
        type_li = [],
        sort_mode = null
      if (rest[0] === 'error') {
        expect = errorParse(rest.slice(1))
      } else {
        const type_str = rest[0] ?? ''
        // Any column-type character is accepted; the reference runner only
        // uses `T`, `I`, `R` and `?` but does not reject the rest.
        if (type_str === '') fail(line_no, `missing query type string: ${line}`)
        type_li = [...type_str]
        sort_mode = sortModeOf(rest[1] ?? '')
        expect = { kind: 'results', result_li: [] }
      }
      index++
      const body = bodyParse(line_no)
      if (body.delimiter) {
        const result_li = resultParse()
        if (expect.kind === 'results') expect.result_li = result_li
        else if (expect.kind === 'any') expect = { kind: 'multiline', value: result_li.join('\n') }
        else fail(line_no, 'inline error pattern cannot be followed by a result block')
      }
      record_li.push({
        kind: 'query',
        line: line_no,
        conditions,
        sql: body.sql,
        type_li,
        sort_mode,
        expect
      })
      conditions = []
    } else if (directive === 'hash-threshold') {
      if (!/^\d+$/.test(token_li[1] ?? '')) fail(index + 1, `invalid hash-threshold: ${line}`)
      record_li.push({
        kind: 'hash',
        line: index + 1,
        threshold: Number(token_li[1])
      })
      index++
    } else if (directive === 'control' && token_li[1] === 'sortmode') {
      const mode = sortModeOf(token_li[2] ?? '')
      if (!mode) fail(index + 1, `invalid sort mode: ${line}`)
      record_li.push({ kind: 'sortmode', line: index + 1, mode })
      index++
    } else if (directive === 'onlyif' || directive === 'skipif') {
      if (!token_li[1]) fail(index + 1, `missing condition label: ${line}`)
      conditions.push({ kind: directive, label: token_li[1] })
      index++
    } else if (directive === 'halt') {
      record_li.push({ kind: 'halt', line: index + 1 })
      index++
    } else if (directive === 'sleep') {
      record_li.push({
        kind: 'sleep',
        line: index + 1,
        duration_ms: sleepParse(token_li[1] ?? '')
      })
      index++
    } else if (directive === 'include') {
      const target = token_li[1]
      if (!target || !includeLoad) fail(index + 1, `unsupported include: ${line}`)
      record_li.push(...includeLoad(target))
      index++
    } else if (directive === 'connection') {
      record_li.push({
        kind: 'connection',
        line: index + 1,
        name: token_li[1] ?? ''
      })
      index++
    } else {
      fail(index + 1, `unknown directive: ${line}`)
    }
  }
  return record_li
}

// Whether a record runs under the current engine label.
export const conditionRuns = (condition_li, engine = ENGINE_LABEL) => {
  for (const condition of condition_li) {
    if (condition.kind === 'onlyif' && condition.label !== engine) return false
    if (condition.kind === 'skipif' && condition.label === engine) return false
  }
  return true
}

// Lexicographic row comparison used by both sort modes.
const rowCompare = (left, right) => {
  const len = Math.min(left.length, right.length)
  for (let index = 0; index < len; ++index) {
    if (left[index] < right[index]) return -1
    if (left[index] > right[index]) return 1
  }
  return left.length - right.length
}

// Sorts rows in place-copy according to the record's sort mode.
const sortRows = (row_li, sort_mode) => {
  if (sort_mode === SORT_ROW) return [...row_li].sort(rowCompare)
  if (sort_mode === SORT_VALUE)
    return row_li.flatMap((row) => row.map((value) => [value])).sort(rowCompare)
  return row_li
}

// Hashes the flattened value stream the way `sqllogictest-rs` does.
const hashRows = (row_li) => {
  const hash = createHash('md5')
  let value_cnt = 0
  for (const row of row_li) {
    for (const value of row) {
      hash.update(value)
      hash.update('\n')
      ++value_cnt
    }
  }
  return { value_cnt, hash: hash.digest('hex') }
}

// Applies sorting and hash-threshold collapsing, then compares against the
// expected result lines.
export const resultCompare = (row_li, sort_mode, hash_threshold, expected_li, type_li = []) => {
  let rows = sortRows(row_li, sort_mode)
  const column_cnt = rows[0]?.length ?? 0,
    value_cnt = sort_mode === SORT_VALUE ? rows.length : rows.length * column_cnt,
    // `valuesort` flattens every column into one stream, so the original
    // column type is no longer known and float normalization is skipped.
    type_by_col_li = sort_mode === SORT_VALUE ? [] : columnTypeLi(type_li, column_cnt)
  if (hash_threshold > 0 && value_cnt > hash_threshold) {
    const { value_cnt: total, hash } = hashRows(rows)
    rows = [[`${total} values hashing to ${hash}`]]
  }
  const actual_li = rows.map((row) =>
      row.map((value, index) => cellNormalize(value, type_by_col_li[index])).join(' ')
    ),
    expected_norm_li = expected_li.map((line) =>
      expectedLineNormalize(line, type_by_col_li, column_cnt)
    )
  return {
    ok:
      actual_li.length === expected_norm_li.length &&
      actual_li.every((line, index) => line === expected_norm_li[index]),
    actual_li,
    expected_li: expected_norm_li
  }
}

// Builds a regular expression from an `expected error` pattern, including the
// Rust regex inline `(?i)` flag spelling.
const errorRegex = (pattern) => {
  if (pattern.startsWith('(?i)')) return new RegExp(pattern.slice(4), 'i')
  return new RegExp(pattern)
}

// Whether an actual server error satisfies the record expectation.
export const errorMatch = (expect, error) => {
  if (!error) return false
  if (expect.kind === 'any') return true
  if (expect.kind === 'sqlstate') return error.code === expect.value
  if (expect.kind === 'multiline') return error.message.trim() === expect.value.trim()
  return errorRegex(expect.value).test(error.message)
}
