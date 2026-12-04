// Streaming, chunked table comparison.
//
// Both sides are read with `COPY (SELECT ... ORDER BY pk) TO STDOUT (FORMAT
// csv)`. The two ordered streams advance in lockstep; every chunk of `chunk`
// rows is hashed with a fresh BLAKE3/SipHash state and the digests are
// compared. Only the current chunk is retained, so memory is O(chunk), not
// O(table).

import { rowHasherCreate } from './canonical.js'
import { csvRecordGen } from './csv.js'
import {
  copyCsvSql,
  countSql,
  keysetPageSql,
  orderedSelectSql,
  tableColumnsSql,
  tablePkParse,
  tablePkSql
} from './sql.js'

/**
 * Validates a chunk size before any SQL `LIMIT` is constructed.
 *
 * Rejects `NaN`, non-numeric strings, zero, negatives and floats instead of
 * silently clamping them, so a typo cannot compare only one row at a time.
 */
export const chunkValidate = (value, fallback = 2000) => {
  if (value === undefined || value === null) return fallback
  const num = typeof value === 'number' ? value : Number(String(value).trim())
  if (typeof value === 'string' && value.trim() === '')
    throw new Error(
      `chunk must be a positive integer, got ${JSON.stringify(value)}`
    )
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < 1)
    throw new Error(
      `chunk must be a positive integer, got ${JSON.stringify(value)}`
    )
  return num
}

/** Loads column names/types and the primary-key order for one relation. */
export const tableMetaLoad = async (target, table) => {
  const column_li = (await target.execRows(tableColumnsSql(table))).map(
      ([name, type]) => ({ name, type })
    ),
    pk_li = tablePkParse(await target.execRows(tablePkSql(table)))
  if (column_li.length === 0)
    throw new Error(`${target.label}: relation ${table} has no columns`)
  if (pk_li.length === 0)
    throw new Error(`${target.label}: relation ${table} has no primary key`)
  return { table, column_li, pk_li }
}

const rowStream = (target, meta) =>
  csvRecordGen(
    target.stream(
      copyCsvSql(
        orderedSelectSql(
          meta.table,
          meta.column_li.map((column) => column.name),
          meta.pk_li
        )
      )
    )
  )

const chunkCheck = (left, right, chunk_index, expect_rows) => {
  if (left.rows !== right.rows)
    return {
      ok: false,
      detail: `chunk ${chunk_index}: row count ${left.rows} != ${right.rows}`
    }
  if (left.digest !== right.digest) {
    let at = 0
    while (
      at < left.frame_li.length &&
      left.frame_li[at] === right.frame_li[at]
    )
      ++at
    return {
      ok: false,
      detail:
        `chunk ${chunk_index}: content differs at row ${at + 1} ` +
        `(absolute ${chunk_index * expect_rows + at + 1})\n` +
        `  source: ${left.frame_li[at] ?? '<end>'}\n` +
        `  target: ${right.frame_li[at] ?? '<end>'}`
    }
  }
  return { ok: true, detail: '' }
}

const chunkStateCreate = (field_li, algorithm) => {
  const hasher = rowHasherCreate(field_li, algorithm)
  return {
    hasher,
    frame_li: [],
    rows: 0,
    add(value_li) {
      this.hasher.add(value_li)
      this.frame_li.push(
        value_li
          .map((value, index) => `${field_li[index].name}=${value}`)
          .join('|')
      )
      ++this.rows
    },
    reset() {
      this.hasher = rowHasherCreate(field_li, algorithm)
      this.frame_li = []
      this.rows = 0
    },
    result() {
      return {
        rows: this.rows,
        digest: this.hasher.digestHex(),
        frame_li: this.frame_li
      }
    }
  }
}

/**
 * Compares two relations chunk by chunk.
 *
 * `opts.chunk` bounds memory; `opts.algorithm` selects BLAKE3 or SipHash. The
 * first differing chunk includes the first differing row so a failure is
 * actionable without a second pass.
 */
export const compareTable = async (source, target, table, opts = {}) => {
  const chunk = chunkValidate(opts.chunk),
    algorithm = opts.algorithm,
    [source_meta, target_meta] = await Promise.all([
      tableMetaLoad(source, table),
      tableMetaLoad(target, table)
    ]),
    source_names = source_meta.column_li.map((column) => column.name).join(','),
    target_names = target_meta.column_li.map((column) => column.name).join(',')
  if (source_names !== target_names)
    throw new Error(
      `${table}: column order differs\n  source: ${source_names}\n  target: ${target_names}`
    )
  if (source_meta.pk_li.join(',') !== target_meta.pk_li.join(','))
    throw new Error(
      `${table}: primary key differs\n  source: ${source_meta.pk_li.join(
        ','
      )}\n  target: ${target_meta.pk_li.join(',')}`
    )
  const field_li = source_meta.column_li,
    leftState = chunkStateCreate(field_li, algorithm),
    rightState = chunkStateCreate(field_li, algorithm),
    leftIter = rowStream(source, source_meta)[Symbol.asyncIterator](),
    rightIter = rowStream(target, target_meta)[Symbol.asyncIterator]()
  let total = 0,
    chunk_index = 0,
    result = { ok: true, rows: 0, chunks: 0, detail: '' }
  try {
    for (;;) {
      const [left, right] = await Promise.all([
        leftIter.next(),
        rightIter.next()
      ])
      if (left.done || right.done) {
        if (left.done !== right.done)
          result = {
            ok: false,
            rows: total,
            chunks: chunk_index,
            detail: `${table}: one stream ended early after ${total} rows`
          }
        break
      }
      if (left.value.length !== field_li.length)
        throw new Error(
          `${table}: source row has ${left.value.length} fields, expected ${field_li.length}`
        )
      if (right.value.length !== field_li.length)
        throw new Error(
          `${table}: target row has ${right.value.length} fields, expected ${field_li.length}`
        )
      leftState.add(left.value)
      rightState.add(right.value)
      ++total
      if (leftState.rows === chunk) {
        const check = chunkCheck(
          leftState.result(),
          rightState.result(),
          chunk_index,
          chunk
        )
        ++chunk_index
        if (!check.ok) {
          result = {
            ok: false,
            rows: total,
            chunks: chunk_index,
            detail: check.detail
          }
          break
        }
        leftState.reset()
        rightState.reset()
      }
    }
  } finally {
    await Promise.allSettled([leftIter.return?.(), rightIter.return?.()])
  }
  if (result.ok) {
    // Compare the final partial chunk (both sides still hold the same rows
    // because the lockstep loop ended together).
    const check = chunkCheck(
      leftState.result(),
      rightState.result(),
      chunk_index,
      chunk
    )
    result = {
      ok: check.ok,
      rows: total,
      chunks: chunk_index + (leftState.rows > 0 ? 1 : 0),
      detail: check.ok ? `${table}: ${total} rows matched` : check.detail
    }
  }
  return result
}

/** Compares a list of tables, stopping at the first mismatch. */
export const compareTableLi = async (source, target, table_li, opts = {}) => {
  const out = []
  for (const table of table_li) {
    const result = await compareTable(source, target, table, opts)
    out.push(result)
    if (!result.ok) break
  }
  return out
}

/**
 * Keyset-paged comparison mirroring `anydb repl verify-sync`.
 *
 * This is an alternative to the single ordered stream; it is useful when a
 * table is too large for one long-lived COPY and the caller wants bounded
 * per-statement work.
 */
export const compareTableKeyset = async (source, target, table, opts = {}) => {
  const chunk = chunkValidate(opts.chunk),
    algorithm = opts.algorithm,
    [source_meta, target_meta] = await Promise.all([
      tableMetaLoad(source, table),
      tableMetaLoad(target, table)
    ]),
    field_li = source_meta.column_li,
    names = field_li.map((column) => column.name),
    target_names = target_meta.column_li.map((column) => column.name)
  if (names.join(',') !== target_names.join(','))
    throw new Error(
      `${table}: column order differs\n  source: ${names.join(',')}\n  target: ${target_names.join(',')}`
    )
  if (source_meta.pk_li.join(',') !== target_meta.pk_li.join(','))
    throw new Error(`${table}: primary key differs`)
  const pageRows = async (endpoint, meta, cursor_li) => {
      const sql = copyCsvSql(
        keysetPageSql(meta.table, meta.pk_li, chunk, cursor_li, names)
      )
      const rows = []
      for await (const row of csvRecordGen([await endpoint.exec(sql)]))
        rows.push(row)
      return rows
    },
    lastPk = (row, meta) => meta.pk_li.map((name) => row[names.indexOf(name)])
  let sourceCursor = null,
    targetCursor = null,
    total = 0,
    page_index = 0
  for (;;) {
    const [source_row_li, target_row_li] = await Promise.all([
      pageRows(source, source_meta, sourceCursor),
      pageRows(target, target_meta, targetCursor)
    ])
    if (source_row_li.length === 0 && target_row_li.length === 0)
      return {
        ok: true,
        rows: total,
        chunks: page_index,
        detail: `${table}: ${total} rows matched`
      }
    if (source_row_li.length !== target_row_li.length)
      return {
        ok: false,
        rows: total,
        chunks: page_index,
        detail: `${table}: page ${page_index} has ${source_row_li.length} vs ${target_row_li.length} rows`
      }
    const left = chunkStateCreate(field_li, algorithm),
      right = chunkStateCreate(field_li, algorithm)
    for (const row of source_row_li) left.add(row)
    for (const row of target_row_li) right.add(row)
    const check = chunkCheck(left.result(), right.result(), page_index, chunk)
    if (!check.ok)
      return {
        ok: false,
        rows: total + source_row_li.length,
        chunks: page_index + 1,
        detail: check.detail
      }
    total += source_row_li.length
    ++page_index
    if (source_row_li.length < chunk)
      return {
        ok: true,
        rows: total,
        chunks: page_index,
        detail: `${table}: ${total} rows matched`
      }
    sourceCursor = lastPk(source_row_li.at(-1), source_meta)
    targetCursor = lastPk(target_row_li.at(-1), target_meta)
    if (!sourceCursor || !targetCursor)
      throw new Error(`${table}: full page has no keyset cursor`)
  }
}

export const tableCount = async (target, table) =>
  Number(await target.execOne(countSql(table)))

/** Polls a full canonical comparison until it matches or the deadline expires. */
export const waitCompare = async (
  source,
  target,
  table_li,
  opts = {},
  timeoutMs = 120000
) => {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await compareTableLi(source, target, table_li, opts)
    if (last.every((item) => item.ok)) return last
    await Bun.sleep(Math.min(2000, opts.poll ?? 2000))
  }
  return last
}
