// Pure comparison and summary helpers for the pg_regress fixture runner.

const PSET_NULL_RE = /^\\pset\s+null(?:\s+([\s\S]*?))?\s*$/i,
  NOTICE_PREFIX_RE = /^(?:NOTICE|WARNING|INFO|LOG|DEBUG\d?|DETAIL|HINT|CONTEXT):\s*/i,
  ERROR_LINE_RE = /^(?:ERROR|FATAL|PANIC):\s*([\s\S]*)$/i

// Parses a psql `\pset null <val>` metacommand and returns its display value.
// Returns null when the input is not a `\pset null` command.
export const psetNullParse = (sql) => {
  if (typeof sql !== 'string') return null
  const match = PSET_NULL_RE.exec(sql.trim())
  if (!match) return null
  const raw = (match[1] ?? '').trim()
  if (raw === '') return { value: '' }
  if (raw.startsWith("'")) {
    let value = ''
    for (let index = 1; index < raw.length; ++index) {
      const ch = raw[index]
      if (ch === "'") {
        if (raw[index + 1] === "'") {
          value += "'"
          ++index
          continue
        }
        break
      }
      value += ch
    }
    return { value }
  }
  if (raw.startsWith('"')) {
    let value = ''
    for (let index = 1; index < raw.length; ++index) {
      const ch = raw[index]
      if (ch === '"') {
        if (raw[index + 1] === '"') {
          value += '"'
          ++index
          continue
        }
        break
      }
      value += ch
    }
    return { value }
  }
  return { value: raw.split(/\s+/, 1)[0] }
}

// Converts raw row values (`string | null`) into display strings using the
// active `\pset null` value. Empty strings remain empty strings.
export const displayRowFormat = (raw_row, null_display = '') =>
  raw_row.map((value) => (value === null ? null_display : value))

// Normalizes one notice entry (string or wire error/notice object) to text.
const noticeLineNormalize = (text) => String(text).replace(NOTICE_PREFIX_RE, '').trim()

// Extracts normalized notice message lines from actual wire notice objects.
const noticeTextLi = (notice_li = []) => {
  const line_li = []
  for (const item of notice_li) {
    if (typeof item === 'string') {
      const text = noticeLineNormalize(item)
      if (text) line_li.push(text)
      continue
    }
    if (item?.message) {
      const msg = noticeLineNormalize(item.message)
      if (msg) line_li.push(msg)
    }
    if (item?.detail) {
      const detail = noticeLineNormalize(item.detail)
      if (detail) line_li.push(detail)
    }
  }
  return line_li
}

// Compares an expected error against an actual ErrorResponse object.
// Distinguishes strict match (SQLSTATE + message) from sqlstate-only match.
export const errorCompare = (expected = {}, actual_error = null) => {
  const expected_code = (expected.sqlstate ?? '').trim(),
    expected_msg = (expected.message ?? '').trim()
  if (!actual_error) {
    const label = expected_code || expected_msg || 'error'
    return {
      status: 'fail',
      match_kind: 'mismatch',
      detail: `expected error (${label}), statement succeeded`
    }
  }
  const actual_code = (actual_error.code ?? '').trim(),
    actual_msg = (actual_error.message ?? '').trim()
  if (expected_code) {
    if (actual_code !== expected_code) {
      return {
        status: 'fail',
        match_kind: 'mismatch',
        detail: `expected SQLSTATE ${expected_code}, got ${actual_code || '<none>'} (${actual_msg})`
      }
    }
    if (!expected_msg || actual_msg === expected_msg) {
      return { status: 'pass', match_kind: 'strict', detail: '' }
    }
    return {
      status: 'pass',
      match_kind: 'sqlstate',
      detail: `sqlstate matched; expected "${expected_msg}", got "${actual_msg}"`
    }
  }
  if (expected_msg && actual_msg === expected_msg) {
    return { status: 'pass', match_kind: 'strict', detail: '' }
  }
  return {
    status: 'fail',
    match_kind: 'mismatch',
    detail: `expected "${expected_msg}", got "${actual_msg}"`
  }
}

const cellEqual = (expected_row, actual_row) => {
    if (expected_row.length !== actual_row.length) return false
    for (let index = 0; index < expected_row.length; ++index) {
      if (expected_row[index] !== actual_row[index]) return false
    }
    return true
  },
  rowPreview = (row) => (row ? JSON.stringify(row) : '<none>')

// Compares tabular result sets (`rows` and `expanded_rows`).
const rowsCompare = (expected = {}, actual = {}, opt = {}) => {
  const { null_display = '', ignore_colnames = false } = opt
  if (actual.error) {
    return {
      status: 'fail',
      match_kind: 'mismatch',
      detail: `unexpected error: ${actual.error.code || ''} ${actual.error.message}`.trim()
    }
  }
  const expected_col_li = expected.columns ?? [],
    actual_col_li = actual.column_li ?? []
  if (!ignore_colnames && Array.isArray(expected.columns)) {
    const col_same =
      expected_col_li.length === actual_col_li.length &&
      expected_col_li.every((col, index) => col === actual_col_li[index])
    if (!col_same) {
      return {
        status: 'fail',
        match_kind: 'mismatch',
        detail: `column mismatch: expected ${JSON.stringify(expected_col_li)}, got ${JSON.stringify(actual_col_li)}`
      }
    }
  }
  const expected_row_li = expected.row_li ?? [],
    actual_row_li = (actual.row_li ?? []).map((row) => displayRowFormat(row, null_display)),
    max_len = Math.max(expected_row_li.length, actual_row_li.length)
  for (let index = 0; index < max_len; ++index) {
    const exp_row = expected_row_li[index],
      act_row = actual_row_li[index]
    if (!exp_row || !act_row || !cellEqual(exp_row, act_row)) {
      return {
        status: 'fail',
        match_kind: 'mismatch',
        detail:
          `row ${index + 1}/${expected_row_li.length} mismatch ` +
          `(actual ${actual_row_li.length}): expected ${rowPreview(exp_row)}, got ${rowPreview(act_row)}`
      }
    }
  }
  return { status: 'pass', match_kind: 'strict', detail: '' }
}

const noticeCompare = (expected = {}, actual = {}) => {
    if (actual.error) {
      return {
        status: 'fail',
        match_kind: 'mismatch',
        detail: `unexpected error: ${actual.error.code || ''} ${actual.error.message}`.trim()
      }
    }
    const raw_expected = expected.notice_li?.length ? expected.notice_li : (expected.line_li ?? []),
      expected_li = raw_expected.map(noticeLineNormalize).filter(Boolean),
      actual_li = noticeTextLi(actual.notice_li)
    if (expected_li.length === 0) {
      return { status: 'pass', match_kind: 'strict', detail: '' }
    }
    if (actual_li.length === 0) {
      return {
        status: 'fail',
        match_kind: 'mismatch',
        detail: `expected notice ${JSON.stringify(expected_li[0])}, got none`
      }
    }
    let cursor = 0
    for (const exp_line of expected_li) {
      const found = actual_li.indexOf(exp_line, cursor)
      if (found < 0) {
        return {
          status: 'fail',
          match_kind: 'mismatch',
          detail: `expected notice ${JSON.stringify(exp_line)}, got ${JSON.stringify(actual_li)}`
        }
      }
      cursor = found + 1
    }
    return { status: 'pass', match_kind: 'strict', detail: '' }
  },
  rawCompare = (expected = {}, actual = {}, opt = {}) => {
    const { null_display = '' } = opt,
      expected_li = expected.line_li ?? []
    let body_start = 0
    while (body_start < expected_li.length && NOTICE_PREFIX_RE.test(expected_li[body_start].trim())) {
      ++body_start
    }
    const first_err =
      body_start < expected_li.length ? ERROR_LINE_RE.exec(expected_li[body_start].trim()) : null
    if (first_err) {
      return errorCompare({ message: first_err[1].trim() }, actual.error)
    }
    if (actual.error) {
      return {
        status: 'fail',
        match_kind: 'mismatch',
        detail: `unexpected error: ${actual.error.code || ''} ${actual.error.message}`.trim()
      }
    }
    if (body_start > 0 && body_start === expected_li.length) {
      return noticeCompare({ notice_li: expected_li }, actual)
    }
    if (body_start > 0) {
      const notice_res = noticeCompare({ notice_li: expected_li.slice(0, body_start) }, actual)
      if (notice_res.status !== 'pass') return notice_res
    }
    const expected_body_li = body_start > 0 ? expected_li.slice(body_start) : expected_li,
      actual_li = (actual.row_li ?? []).map((row) =>
        displayRowFormat(row, null_display).join('\t')
      ),
      max_len = Math.max(expected_body_li.length, actual_li.length)
    for (let index = 0; index < max_len; ++index) {
      if (expected_body_li[index] !== actual_li[index]) {
        return {
          status: 'fail',
          match_kind: 'mismatch',
          detail:
            `raw line ${index + 1} mismatch: ` +
            `expected ${JSON.stringify(expected_body_li[index] ?? null)}, ` +
            `got ${JSON.stringify(actual_li[index] ?? null)}`
        }
      }
    }
    return { status: 'pass', match_kind: 'strict', detail: '' }
  },
  commandCompare = (expected = {}, actual = {}) => {
    if (actual.error) {
      return {
        status: 'fail',
        match_kind: 'mismatch',
        detail: `unexpected error: ${actual.error.code || ''} ${actual.error.message}`.trim()
      }
    }
    const result_li = Array.isArray(actual.result_li) ? actual.result_li : [actual]
    for (const entry of result_li) {
      if (entry?.error) {
        return {
          status: 'fail',
          match_kind: 'mismatch',
          detail: `unexpected error: ${entry.error.code || ''} ${entry.error.message}`.trim()
        }
      }
      if ((entry?.row_li?.length ?? 0) > 0) {
        return {
          status: 'fail',
          match_kind: 'mismatch',
          detail: `expected command completion, got ${entry.row_li.length} unexpected row(s)`
        }
      }
    }
    const expected_tag = (expected.tag ?? '').trim(),
      actual_tag = (actual.tag ?? '').trim()
    if (expected_tag) {
      if (actual_tag !== expected_tag) {
        return {
          status: 'fail',
          match_kind: 'mismatch',
          detail:
            `command tag mismatch: expected ${JSON.stringify(expected_tag)}, ` +
            `got ${JSON.stringify(actual_tag || '<none>')}`
        }
      }
    } else if (!actual_tag) {
      return {
        status: 'fail',
        match_kind: 'mismatch',
        detail: 'expected command tag, got none'
      }
    }
    if (expected.notice_li?.length) return noticeCompare(expected, actual)
    return { status: 'pass', match_kind: 'strict', detail: '' }
  },
  isSeparatorLine = (line) => {
    const t = line.trimEnd()
    if (t.length < 2) return false
    let has_dash = false
    for (const ch of t) {
      if (ch === '-') has_dash = true
      else if (ch !== '+' && ch !== ' ') return false
    }
    return has_dash
  },
  columnBound = (sep_line) => {
    const bound_li = [0]
    for (let i = 0; i < sep_line.length; ++i) {
      if (sep_line[i] === '+') bound_li.push(i)
    }
    bound_li.push(sep_line.length)
    return bound_li
  },
  splitByBound = (line, bound_li) => {
    const padded = line.padEnd(bound_li.at(-1)),
      cell_li = []
    for (let i = 0; i < bound_li.length - 1; ++i) {
      cell_li.push(padded.slice(i ? bound_li[i] + 1 : 0, bound_li[i + 1]).trim())
    }
    return cell_li
  },
  parseTableBlock = (line_li) => {
    let sep = -1
    for (let i = 0; i < line_li.length; ++i) {
      if (isSeparatorLine(line_li[i])) {
        sep = i
        break
      }
    }
    if (sep < 0) return null
    if (sep === 0) {
      const decl = /^\((\d+) rows?\)$/.exec((line_li[1] ?? '').trim())
      if (!decl) return null
      const count = Number(decl[1])
      return {
        prefix_li: [],
        table: {
          kind: 'rows',
          columns: [],
          row_li: Array.from({ length: count }, () => [])
        }
      }
    }
    const bound_li = columnBound(line_li[sep]),
      columns = splitByBound(line_li[sep - 1], bound_li)
    let count_idx = -1
    for (let i = sep + 1; i < line_li.length; ++i) {
      if (/^\(\d+ rows?\)$/.test(line_li[i].trim())) {
        count_idx = i
        break
      }
    }
    const declared_row_count =
        count_idx < 0 ? null : Number(/^\((\d+)/.exec(line_li[count_idx].trim())[1]),
      data_li = line_li.slice(sep + 1, count_idx < 0 ? undefined : count_idx),
      plain_li = data_li.map((line) => splitByBound(line, bound_li)),
      merged_li = []
    let merge_prev = false
    for (const line of data_li) {
      const trimmed = line.trimEnd(),
        continued = trimmed.endsWith('+'),
        cell_li = splitByBound(continued ? trimmed.slice(0, -1) : line, bound_li)
      if (merge_prev && merged_li.length) {
        const prev = merged_li.at(-1)
        for (let i = 0; i < cell_li.length; ++i) prev[i] = (prev[i] ?? '') + '\n' + cell_li[i]
      } else {
        merged_li.push(cell_li)
      }
      merge_prev = continued
    }
    const row_li =
      declared_row_count === null || plain_li.length === declared_row_count ? plain_li : merged_li
    return {
      prefix_li: sep > 1 ? line_li.slice(0, sep - 1) : [],
      table: { kind: 'rows', columns, row_li }
    }
  },
  parseExpandedResultBlock = (line_li) => {
    const row_li = [],
      columns = []
    let current = null
    for (const line of line_li) {
      const trimmed = line.trim()
      if (/^-\[ RECORD \d+ \]/.test(trimmed)) {
        current = []
        row_li.push(current)
        continue
      }
      const bar = line.indexOf('|')
      if (bar < 0 || !current) continue
      const name = line.slice(0, bar).trim(),
        value = line.slice(bar + 1).trim()
      if (!columns.includes(name)) columns.push(name)
      current.push(value)
    }
    return { kind: 'expanded_rows', columns, row_li }
  },
  resultEntryOf = (res = {}) => ({
    row_li: res.row_li ?? [],
    column_li: res.column_li ?? [],
    count: res.count ?? 0,
    tag: res.tag ?? '',
    error: res.error ?? null,
    notice_li: res.notice_li ?? []
  }),
  hasTabularResult = (res) =>
    (res?.row_li?.length ?? 0) > 0 || (res?.column_li?.length ?? 0) > 0,
  hasObservableResult = (res) => hasTabularResult(res) || Boolean(res?.error)

// Parses a psql multi-statement raw output block list into notice lines and
// ordered expected result descriptors (`rows`, `expanded_rows`, `error`, `raw`).
export const rawResultBlocksParse = (raw_result_li = []) => {
  const chunk_li = []
  let current = []
  for (const line of raw_result_li) {
    if (line.trim() === '') {
      if (current.length > 0) {
        chunk_li.push(current)
        current = []
      }
      continue
    }
    current.push(line)
  }
  if (current.length > 0) chunk_li.push(current)

  const notice_li = [],
    block_li = []
  for (const chunk of chunk_li) {
    let body_start = 0
    while (body_start < chunk.length && NOTICE_PREFIX_RE.test(chunk[body_start].trim())) {
      notice_li.push(chunk[body_start].trim())
      ++body_start
    }
    const body = chunk.slice(body_start)
    if (body.length === 0) continue
    const err = ERROR_LINE_RE.exec(body[0].trim())
    if (err) {
      block_li.push({ kind: 'error', message: err[1].trim() })
      continue
    }
    if (/^-\[ RECORD \d+ \]/.test(body[0].trim())) {
      block_li.push(parseExpandedResultBlock(body))
      continue
    }
    const parsed_table = parseTableBlock(body)
    if (parsed_table) {
      if (parsed_table.prefix_li.length > 0) {
        block_li.push({ kind: 'raw', line_li: parsed_table.prefix_li })
      }
      block_li.push(parsed_table.table)
      continue
    }
    block_li.push({ kind: 'raw', line_li: body })
  }
  return { notice_li, block_li }
}

const multiResultCompare = (block_li, notice_li, actual = {}, opt = {}) => {
  if (notice_li.length > 0) {
    const notice_res = noticeCompare({ notice_li }, { notice_li: actual.notice_li, error: null })
    if (notice_res.status !== 'pass') return notice_res
  }
  const actual_li = (Array.isArray(actual.result_li) ? actual.result_li : [actual]).filter(
      hasObservableResult
    ),
    compare_opt = {
      null_display: opt.null_display ?? '',
      ignore_colnames: opt.ignore_colnames ?? false
    },
    limit = Math.min(block_li.length, actual_li.length)
  for (let index = 0; index < limit; ++index) {
    const res = caseCompare(block_li[index], actual_li[index], compare_opt)
    if (res.status !== 'pass') {
      return {
        status: res.status,
        match_kind: res.match_kind,
        detail: `result ${index + 1}/${block_li.length}: ${res.detail}`
      }
    }
  }
  if (actual_li.length !== block_li.length) {
    return {
      status: 'fail',
      match_kind: 'mismatch',
      detail: `result set count mismatch: expected ${block_li.length}, got ${actual_li.length}`
    }
  }
  return { status: 'pass', match_kind: 'strict', detail: '' }
}

// Compares one fixture case's expected payload against a wire query result.
export const caseCompare = (expected = { kind: 'empty' }, actual = {}, opt = {}) => {
  if (Array.isArray(opt.raw_result_li) && opt.raw_result_li.length > 0) {
    const { notice_li, block_li } = rawResultBlocksParse(opt.raw_result_li)
    if (block_li.length >= 2) {
      return multiResultCompare(
        block_li,
        notice_li.length ? notice_li : (expected?.notice_li ?? []),
        actual,
        opt
      )
    }
  }
  if (expected?.kind === 'multi' && Array.isArray(expected.result_li)) {
    return multiResultCompare(expected.result_li, expected.notice_li ?? [], actual, opt)
  }
  const kind = expected?.kind ?? 'empty'
  if (kind === 'rows' || kind === 'expanded_rows') return rowsCompare(expected, actual, opt)
  if (kind === 'error') return errorCompare(expected, actual.error)
  if (kind === 'command') return commandCompare(expected, actual)
  if (kind === 'empty') {
    if (actual.error) {
      return {
        status: 'fail',
        match_kind: 'mismatch',
        detail: `unexpected error: ${actual.error.code || ''} ${actual.error.message}`.trim()
      }
    }
    const result_li = Array.isArray(actual.result_li) ? actual.result_li : [actual]
    for (const entry of result_li) {
      if (entry?.error) {
        return {
          status: 'fail',
          match_kind: 'mismatch',
          detail: `unexpected error: ${entry.error.code || ''} ${entry.error.message}`.trim()
        }
      }
      if ((entry?.row_li?.length ?? 0) > 0) {
        return {
          status: 'fail',
          match_kind: 'mismatch',
          detail: `expected empty result, got ${entry.row_li.length} unexpected row(s)`
        }
      }
    }
    return { status: 'pass', match_kind: 'strict', detail: '' }
  }
  if (kind === 'notice') return noticeCompare(expected, actual)
  if (kind === 'raw') return rawCompare(expected, actual, opt)
  return {
    status: 'skip',
    match_kind: 'skip',
    detail: `unsupported expected kind: ${kind}`
  }
}

const emptyStat = () => ({
    pass: 0,
    pass_strict: 0,
    pass_sqlstate: 0,
    fail: 0,
    skip: 0,
    total: 0,
    executed: 0,
    pass_rate: 0,
    total_rate: 0
  }),
  finalizeStat = (stat) => {
    stat.executed = stat.pass + stat.fail
    stat.total = stat.executed + stat.skip
    stat.pass_rate = stat.executed > 0 ? stat.pass / stat.executed : 0
    stat.total_rate = stat.total > 0 ? stat.pass / stat.total : 0
    return stat
  },
  addResult = (stat, result) => {
    if (result.status === 'pass') {
      ++stat.pass
      if (result.match_kind === 'sqlstate') ++stat.pass_sqlstate
      else ++stat.pass_strict
    } else if (result.status === 'fail') {
      ++stat.fail
    } else {
      ++stat.skip
    }
  }

// Merges consecutive simple-query results from a multi-statement fixture case.
// Preserves all statement results in `result_li`, accumulates notices, lets
// errors win at the top level while keeping earlier result sets in `result_li`,
// and otherwise tracks the latest result carrying rows or columns.
export const stmtResultMerge = (prev, next) => {
  const notice_li = [...(prev?.notice_li ?? []), ...(next?.notice_li ?? [])],
    prev_li = prev
      ? Array.isArray(prev.result_li)
        ? prev.result_li
        : [resultEntryOf(prev)]
      : [],
    next_li = Array.isArray(next?.result_li) ? next.result_li : [resultEntryOf(next)],
    result_li = [...prev_li, ...next_li]
  if (!prev || next?.error) return { ...next, notice_li, result_li }
  if (hasTabularResult(next)) return { ...next, notice_li, result_li }
  return hasTabularResult(prev)
    ? { ...prev, notice_li, result_li }
    : { ...next, notice_li, result_li }
}

// Plans whether standalone `test_setup` execution is needed and avoids running
// it twice when `test_setup` is already part of the selected suite list.
export const setupPlan = (selected_li = []) => {
  const setup_index = selected_li.findIndex((entry) => entry.name === 'test_setup')
  if (setup_index >= 0) {
    const setup_entry = selected_li[setup_index],
      rest_li = selected_li.filter((_, index) => index !== setup_index)
    return { needs_setup: false, run_li: [setup_entry, ...rest_li] }
  }
  const needs_setup = selected_li.some((entry) =>
    (entry.schedule?.requires_li ?? []).includes('test_setup')
  )
  return { needs_setup, run_li: [...selected_li] }
}

// Aggregates per-suite and overall pass/fail/skip statistics and pass rates.
export const summaryBuild = (suite_result_li = []) => {
  const total = emptyStat(),
    suite_li = suite_result_li.map((item) => {
      const stat = emptyStat()
      for (const result of item.case_result_li ?? []) {
        addResult(stat, result)
        addResult(total, result)
      }
      return {
        suite: item.suite,
        ...finalizeStat(stat)
      }
    })
  return {
    suite_li,
    total: finalizeStat(total)
  }
}
