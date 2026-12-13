// MTR expected-result extraction and comparison helpers.
//
// MariaDB's `mysql-test` result files are the reference output of the
// `mysqltest` client: every executed statement is echoed, followed by the
// column header, the tab-separated rows and an optional warning block. This
// module aligns the parsed statement list with the echoed script lines and
// keeps the row/error projection the compatibility runner compares.

// Normalizes one physical script line for alignment.
const lineKey = (text) => text.trim(),
  // The parsed statement drops its delimiter, while the result echo keeps it.
  lineMatch = (line, key) => line.trim() === key || line.trim() === `${key};`

// Compares one pair of tab-separated rows after optional replacements.
export const rowApply = (row_li, record) => {
  const out = row_li.map((value) => value)
  for (const replacement of record.replace_column_li ?? []) {
    if (replacement.at >= 1 && replacement.at <= out.length)
      out[replacement.at - 1] = replacement.value
  }
  let text = out.join('\t')
  for (const pair of record.replace_pair_li ?? [])
    text = text.split(pair[0]).join(pair[1])
  for (const regex of record.replace_regex_li ?? []) {
    try {
      text = text.replace(new RegExp(regex.from, 'g'), regex.to)
    } catch {
      // A malformed reference regex stays literal, matching mysqltest's own
      // diagnostic rather than aborting the whole file.
    }
  }
  return text.split('\t')
}

// Drops the warning block, whose text is version- and engine-dependent.
export const warningStrip = (line_li) => {
  const out = []
  let in_warn = false
  for (const line of line_li) {
    const text = line.trimEnd()
    if (text === 'Warnings:') {
      in_warn = true
      continue
    }
    if (in_warn) {
      if (/^(Warning|Note|Error)\t/.test(text)) continue
      in_warn = false
    }
    if (text.startsWith('#')) continue
    out.push(text)
  }
  while (out.length && out[out.length - 1] === '') out.pop()
  return out
}

// Builds the flat script line stream from the parsed records.
const scriptLineGen = (record_li) => {
  const out = []
  for (const [index, record] of record_li.entries()) {
    if (record.echo === false) continue
    const sql_line_li = record.sql.split('\n')
    for (const [line_index, text] of sql_line_li.entries())
      out.push({
        text,
        record: index,
        first: line_index === 0,
        last: line_index === sql_line_li.length - 1
      })
  }
  return out
}

// Extracts one expected output block per record, or throws when the echoed
// script and the result file do not align.
export const expectedBuild = (record_li, result_text, source_name = '<result>') => {
  const result_line_li = result_text.split('\n').map((line) => line.trimEnd()),
    script_li = scriptLineGen(record_li),
    expected_li = record_li.map(() => []),
    stop_li = script_li.map((entry) => entry.text)
  let result_at = 0
  for (let script_at = 0; script_at < script_li.length; ++script_at) {
    const entry = script_li[script_at],
      key = lineKey(entry.text)
    while (
      result_at < result_line_li.length &&
      !lineMatch(result_line_li[result_at], key)
    )
      ++result_at
    if (result_at >= result_line_li.length)
      throw new Error(
        `${source_name}:${entry.record + 1}: echoed statement not found in .result`
      )
    ++result_at
    if (!entry.last) continue
    const next = script_li[script_at + 1],
      next_key = next ? stop_li[script_at + 1] : null,
      block = []
    while (
      result_at < result_line_li.length &&
      (next_key === null || !lineMatch(result_line_li[result_at], next_key))
    ) {
      block.push(result_line_li[result_at])
      ++result_at
    }
    expected_li[entry.record] =
      record_li[entry.record].compare === false ? [] : warningStrip(block)
  }
  return expected_li
}

// Classifies one expected block into empty, rows or error form.
export const expectedKind = (block) => {
  if (block.length === 0) return { kind: 'empty', rows: [] }
  if (block[0].startsWith('ERROR ')) return { kind: 'error', line: block[0] }
  return { kind: 'rows', header: block[0], rows: block.slice(1) }
}

// Formats one actual wire result as the row/error projection.
export const actualFormat = (result, record) => {
  if (result.error)
    return {
      kind: 'error',
      line: `ERROR ${result.error.sqlstate}: ${result.error.message}`
    }
  if (result.rows.length === 0) return { kind: 'empty', rows: [] }
  return {
    kind: 'rows',
    rows: result.rows.map((row) => rowApply(row, record).join('\t'))
  }
}

// Sorts rows like `--sorted_result`.
export const rowSort = (row_li) => [...row_li].sort()

// Compares expected and actual projections; returns null on success.
export const compareProjection = (expected, actual, record) => {
  if (expected.kind === 'error') {
    if (actual.kind !== 'error') return `expected ${expected.line}, got no error`
    return expected.line === actual.line ? null : `expected ${expected.line}, got ${actual.line}`
  }
  if (actual.kind === 'error')
    return `unexpected error: ${actual.line}`
  if (expected.kind === 'empty')
    return actual.kind === 'empty' ? null : `expected no rows, got ${actual.rows.length}`
  const expected_rows = record.sorted ? rowSort(expected.rows) : expected.rows,
    actual_rows = record.sorted ? rowSort(actual.rows) : actual.rows
  if (expected_rows.length !== actual_rows.length)
    return `expected ${expected_rows.length} rows, got ${actual_rows.length}`
  for (let index = 0; index < expected_rows.length; ++index)
    if (expected_rows[index] !== actual_rows[index])
      return `row ${index + 1}: expected ${JSON.stringify(expected_rows[index])}, got ${JSON.stringify(actual_rows[index])}`
  return null
}
