// Validation of PostgreSQL and pgAdmin Explain JSON.
//
// pgAdmin's native Explain sends `EXPLAIN (FORMAT JSON, ANALYZE)` and expects an
// array of plan objects. The manual TIKV path sends
// `EXPLAIN (ANALYZE, TIKV, FORMAT JSON)`; `anydbd` attaches its
// `TiKvCoprocessorDAG` counter block to individual Plan nodes, so the whole
// tree is searched for the marker.

const PARSE_START = /[[{]/,
  // `anydbd` attaches the coprocessor details to plan nodes under this key.
  // The lowercase `v` is significant, so a case-insensitive match is used.
  TIKV_MARKER = 'TiKvCoprocessorDAG',
  TIKV_MARKER_RE = /tikv/i

export const jsonParseLoose = (raw) => {
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch {
    const start = raw.search(PARSE_START),
      end = Math.max(raw.lastIndexOf(']'), raw.lastIndexOf('}'))
    if (start < 0 || end <= start) throw new Error('Explain output is not JSON')
    return JSON.parse(raw.slice(start, end + 1))
  }
}

const planEntryLi = (parsed) => {
  if (Array.isArray(parsed)) return parsed
  if (parsed && typeof parsed === 'object') return [parsed]
  throw new Error('Explain output is not an object or array')
}

const numberValue = (value) => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const num = Number(value)
    return Number.isFinite(num) ? num : null
  }
  return null
}

const validatePlanNode = (node, path, error_li, analyze) => {
  if (!node || typeof node !== 'object') {
    error_li.push(`${path}: plan node is not an object`)
    return
  }
  if (typeof node['Node Type'] !== 'string' || node['Node Type'] === '')
    error_li.push(`${path}: missing "Node Type"`)
  if (analyze) {
    const total = numberValue(node['Actual Total Time'])
    if (total === null)
      error_li.push(`${path}: missing numeric "Actual Total Time"`)
    else if (total < 0) error_li.push(`${path}: negative "Actual Total Time"`)
  }
  for (const [index, child] of (node.Plans ?? []).entries())
    validatePlanNode(child, `${path}.Plans[${index}]`, error_li, analyze)
}

/**
 * Recursively reports whether any Plan node key or string names TiKV.
 *
 * `anydbd` writes `"TiKvCoprocessorDAG"` into the plan node that runs on TiKV
 * (never at the JSON root), so the whole tree has to be inspected.
 */
export const hasTikvMarker = (value) => {
  if (value === null || value === undefined) return false
  if (typeof value === 'string') return TIKV_MARKER_RE.test(value)
  if (Array.isArray(value)) return value.some(hasTikvMarker)
  if (typeof value === 'object')
    return Object.entries(value).some(
      ([key, child]) => TIKV_MARKER_RE.test(key) || hasTikvMarker(child)
    )
  return false
}

/**
 * Parses and validates one Explain JSON document.
 *
 * Returns `{plan, nodeCount, actualTotalTime, tikvMarker}` or throws with every
 * schema violation. When `tikv` is set, a document without a standard `Plan`
 * is accepted only if a TiKV marker exists somewhere in the tree.
 */
export const explainJsonCheck = (raw, analyze = true, tikv = false) => {
  const parsed = jsonParseLoose(raw),
    entry_li = planEntryLi(parsed),
    error_li = []
  let plan = null,
    nodeCount = 0
  for (const [index, entry] of entry_li.entries()) {
    if (!entry || typeof entry !== 'object') {
      error_li.push(`root[${index}]: not an object`)
      continue
    }
    if (entry.Plan && typeof entry.Plan === 'object') plan = entry.Plan
  }
  const tikvMarker = tikv && hasTikvMarker(parsed)
  if (plan) {
    const countNode = (node) => {
      ++nodeCount
      for (const child of node.Plans ?? []) countNode(child)
    }
    validatePlanNode(plan, 'Plan', error_li, analyze)
    countNode(plan)
  } else if (!tikvMarker) error_li.push('missing "Plan"')
  if (error_li.length)
    throw new Error(`Invalid Explain JSON: ${error_li.join('; ')}`)
  if (!plan)
    return { plan: null, nodeCount: 0, tikvMarker, actualTotalTime: null }
  return {
    plan,
    nodeCount,
    tikvMarker,
    actualTotalTime: numberValue(plan['Actual Total Time'])
  }
}

const isResultSetLi = (value) =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every(
    (item) =>
      item &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      (Array.isArray(item.rows) || Array.isArray(item.columns))
  )

/**
 * Extracts Explain document candidates from a pgAdmin response body.
 *
 * pgAdmin's Query Tool wraps results several ways: the native Explain panel
 * sends `explain_plan` (sometimes under `data`), while `/sqleditor/poll/`
 * returns `data.result` as a list of `{columns, rows}` result sets whose cells
 * hold the JSON text. Each candidate is validated, never substring-matched.
 */
const payloadCandidateLi = (node, out, depth = 0) => {
  if (depth > 8 || node === null || node === undefined) return
  if (typeof node === 'string') {
    try {
      payloadCandidateLi(jsonParseLoose(node), out, depth + 1)
    } catch {
      // Not a JSON payload; explainTextCheck covers plain-text plans.
    }
    return
  }
  if (Array.isArray(node)) {
    if (isResultSetLi(node)) {
      for (const result of node)
        for (const row of result.rows ?? [])
          for (const cell of row) payloadCandidateLi(cell, out, depth + 1)
      return
    }
    out.push(node)
    return
  }
  if (typeof node !== 'object') return
  if (node.Plan !== undefined || node['Node Type'] !== undefined) {
    out.push(node)
    return
  }
  if (node.explain_plan !== undefined) {
    payloadCandidateLi(node.explain_plan, out, depth + 1)
    return
  }
  if (Array.isArray(node.rows)) {
    for (const row of node.rows)
      for (const cell of row) payloadCandidateLi(cell, out, depth + 1)
    return
  }
  if (node.data !== undefined) {
    payloadCandidateLi(node.data, out, depth + 1)
    return
  }
  if (node.result !== undefined) payloadCandidateLi(node.result, out, depth + 1)
}

/**
 * Finds and validates the first Explain JSON document among several texts.
 *
 * pgAdmin wraps the plan in `explain_plan` (sometimes under `data`), and a
 * manual Query Tool result is the bare plan. Every candidate is parsed, never
 * matched by substring.
 */
export const explainAnyCheck = (text_li, analyze = true, tikv = false) => {
  const error_li = []
  for (const text of text_li) {
    if (!text) continue
    let parsed
    try {
      parsed = jsonParseLoose(text)
    } catch (error) {
      error_li.push(error.message)
      continue
    }
    const candidate_li = []
    payloadCandidateLi(parsed, candidate_li)
    if (candidate_li.length === 0) error_li.push('no Explain payload found')
    for (const candidate of candidate_li)
      try {
        return { ok: true, ...explainJsonCheck(candidate, analyze, tikv) }
      } catch (error) {
        error_li.push(error.message)
      }
  }
  throw new Error(
    `No valid Explain JSON found: ${error_li.slice(0, 3).join('; ')}`
  )
}

/**
 * Validates a captured wire/GUI text blob without parsing the entire body.
 *
 * pgAdmin may embed the plan in a larger response object, so the raw text is
 * the stable place to assert the three required JSON keys.
 */
const keyPresent = (text, key) =>
  text.includes(`"${key}"`) ||
  text.includes(`\\"${key}\\"`) ||
  new RegExp(`(^|[^A-Za-z])${key}([^A-Za-z]|$)`).test(text)

export const explainTextCheck = (text, tikv = false) => {
  const missing = ['Plan', 'Node Type', 'Actual Total Time'].filter(
    (key) => !keyPresent(text, key)
  )
  if (missing.length)
    throw new Error(`Explain response is missing ${missing.join(', ')}`)
  if (tikv && !TIKV_MARKER_RE.test(text))
    throw new Error(`TIKV Explain response has no "${TIKV_MARKER}" marker`)
  return true
}

export { TIKV_MARKER }
