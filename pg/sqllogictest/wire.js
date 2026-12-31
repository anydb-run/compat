// Minimal PostgreSQL v3 simple-query client used by the sqllogictest runner.
//
// It speaks the startup handshake (SCRAM-SHA-256, MD5 and cleartext) and the
// simple query protocol, returning text values exactly as a PostgreSQL client
// would see them. Keeping the client in-process preserves session state across
// records (`SET`, temporary tables, transactions) without a `psql` child.

import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto'

const PROTOCOL_VERSION = 196608,
  PASSWORD_AUTH = 3,
  MD5_AUTH = 5,
  SASL_AUTH = 10,
  SASL_CONTINUE = 11,
  SASL_FINAL = 12,
  AUTH_OK = 0,
  MAX_FRAME = 1 << 28,
  DEFAULT_TIMEOUT_MS = 30000,
  MAX_TIMEOUT_MS = 2_147_483_647,
  SQL_PREFIX_MAX = 120

const formatTimeoutValue = (raw) => {
  try {
    return String(raw)
  } catch {
    try {
      return Object.prototype.toString.call(raw)
    } catch {
      return `[${typeof raw}]`
    }
  }
}

export const timeoutResolve = (timeout_ms) => {
  const raw = timeout_ms ?? process.env.ANYDB_PG_QUERY_TIMEOUT_MS
  if (raw === undefined || raw === null || raw === '') return DEFAULT_TIMEOUT_MS
  if (typeof raw !== 'number' && typeof raw !== 'string')
    throw new RangeError(`invalid timeout_ms: ${formatTimeoutValue(raw)}`)
  if (typeof raw === 'string' && raw.trim() === '')
    throw new RangeError(`invalid timeout_ms: ${formatTimeoutValue(raw)}`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_TIMEOUT_MS)
    throw new RangeError(`invalid timeout_ms: ${formatTimeoutValue(raw)}`)
  return value
}

const DOLQ_TAG_Y_RE = /\$(?:[A-Za-z_\u0080-\u{10ffff}][A-Za-z0-9_\u0080-\u{10ffff}]*)?\$/uy,
  IDENT_START_RE = /[A-Za-z_\u0080-\u{10ffff}]/u,
  IDENT_PART_RE = /[A-Za-z0-9_\u0080-\u{10ffff}]/u,
  IDENT_WORD_Y_RE = /[A-Za-z0-9_\u0080-\u{10ffff}]+/uy,
  SQL_NON_PASSWORD_KW = new Set([
    'ALL',
    'ALTER',
    'AND',
    'ANY',
    'AS',
    'ASC',
    'BETWEEN',
    'BY',
    'CASE',
    'CREATE',
    'CROSS',
    'DEFAULT',
    'DELETE',
    'DESC',
    'DISTINCT',
    'DROP',
    'ELSE',
    'END',
    'ESCAPE',
    'EXCEPT',
    'EXISTS',
    'FALSE',
    'FOR',
    'FROM',
    'GROUP',
    'HAVING',
    'ILIKE',
    'IN',
    'INNER',
    'INSERT',
    'INTERSECT',
    'INTO',
    'IS',
    'JOIN',
    'LEFT',
    'LIKE',
    'LIMIT',
    'NATURAL',
    'NOT',
    'NULL',
    'NULLS',
    'OFFSET',
    'ON',
    'OR',
    'ORDER',
    'OUTER',
    'RETURNING',
    'RIGHT',
    'SELECT',
    'SET',
    'SIMILAR',
    'SOME',
    'THEN',
    'TO',
    'TRUE',
    'UNION',
    'UNKNOWN',
    'UPDATE',
    'USING',
    'VALUES',
    'WHEN',
    'WHERE',
    'WITH'
  ]),
  // Skips whitespace, nested /* ... */ block comments, and -- ... line comments.
  skipSqlTrivia = (src, start) => {
    let i = start
    while (i < src.length) {
      if (/\s/.test(src[i])) {
        i += 1
        continue
      }
      if (src[i] === '/' && src[i + 1] === '*') {
        let depth = 1
        i += 2
        while (i < src.length && depth > 0) {
          if (src[i] === '/' && src[i + 1] === '*') {
            depth += 1
            i += 2
          } else if (src[i] === '*' && src[i + 1] === '/') {
            depth -= 1
            i += 2
          } else {
            i += 1
          }
        }
        continue
      }
      if (src[i] === '-' && src[i + 1] === '-') {
        i += 2
        while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i += 1
        if (src[i] === '\r' && src[i + 1] === '\n') i += 2
        else if (src[i] === '\n' || src[i] === '\r') i += 1
        continue
      }
      break
    }
    return i
  },
  // Skips a standard single-quoted SQL string literal at top level.
  skipSingleQuoteLiteral = (src, quoteStart, backslashEscape) => {
    let i = quoteStart + 1
    while (i < src.length) {
      if (backslashEscape && src[i] === '\\') {
        i += i + 1 < src.length ? 2 : 1
      } else if (src[i] === "'") {
        if (src[i + 1] === "'") i += 2
        else return i + 1
      } else {
        i += 1
      }
    }
    return src.length
  },
  // Decodes an outer single-quoted dynamic SQL literal ('' -> ') and maps each
  // decoded index back to its source offset in src.
  decodeSingleQuotedSql = (src, quoteStart) => {
    let decoded = '',
      i = quoteStart + 1
    const offsetMap = []
    while (i < src.length) {
      if (src[i] === "'") {
        if (src[i + 1] === "'") {
          offsetMap.push(i)
          decoded += "'"
          i += 2
        } else {
          offsetMap.push(i)
          return { decoded, offsetMap, outerEnd: i + 1 }
        }
      } else {
        offsetMap.push(i)
        decoded += src[i]
        i += 1
      }
    }
    offsetMap.push(i)
    return { decoded, offsetMap, outerEnd: i }
  },
  // Skips a SQL double-quoted identifier ("...").
  skipDoubleQuote = (src, start) => {
    let i = start + 1
    while (i < src.length) {
      if (src[i] === '"') {
        if (src[i + 1] === '"') i += 2
        else return i + 1
      } else {
        i += 1
      }
    }
    return src.length
  },
  // Scans single-quoted literals (including odd leading runs like '''a''b''')
  // and top-level doubled-quote literals (e.g. ''secret'' or ''''secret'''').
  scanSingleQuoteEnd = (src, quoteStart, backslashEscape) => {
    let qCount = 0
    while (src[quoteStart + qCount] === "'") qCount += 1
    if (qCount % 2 === 1) {
      return skipSingleQuoteLiteral(src, quoteStart, backslashEscape)
    }
    const afterOpen = quoteStart + qCount
    if (afterOpen >= src.length || /[\s,;)]/.test(src[afterOpen])) {
      return afterOpen
    }
    let i = afterOpen,
      matched = -1
    while (i < src.length) {
      if (backslashEscape && src[i] === '\\') {
        if (src[i + 1] === "'") {
          let escQ = 0
          while (src[i + 1 + escQ] === "'") escQ += 1
          i += 1 + Math.min(escQ, qCount)
        } else {
          i += i + 1 < src.length ? 2 : 1
        }
        continue
      }
      if (src[i] === "'") {
        let run = 0
        while (src[i + run] === "'") run += 1
        if (run === 2 * qCount) {
          i += run
          continue
        }
        if (run >= qCount) {
          matched = i + qCount
          break
        }
        break
      }
      i += 1
    }
    if (matched >= 0) return matched
    if (afterOpen < src.length && !/[\s,;)]/.test(src[afterOpen])) {
      return src.length
    }
    return afterOpen
  },
  isPasswordValueCandidate = (src, valStart) => {
    if (valStart >= src.length) return false
    const ch = src[valStart]
    if (ch === "'" || ch === '"' || ch === '$') return true
    if ((ch === 'e' || ch === 'E' || ch === 'n' || ch === 'N') && src[valStart + 1] === "'") {
      return true
    }
    if ((ch === 'u' || ch === 'U') && src[valStart + 1] === '&' && src[valStart + 2] === "'") {
      return true
    }
    if (/[,;():[\]?@#+\-*/<>!|&~^%.]/.test(ch)) return false
    IDENT_WORD_Y_RE.lastIndex = valStart
    const wordMatch = IDENT_WORD_Y_RE.exec(src)
    if (wordMatch && SQL_NON_PASSWORD_KW.has(wordMatch[0].toUpperCase())) return false
    return true
  },
  // Scans a password value literal or libpq unquoted token starting at valStart.
  scanPasswordValue = (src, valStart) => {
    if (valStart >= src.length || /[,;)]/.test(src[valStart])) return -1
    const ch = src[valStart]
    if ((ch === 'e' || ch === 'E') && src[valStart + 1] === "'") {
      return scanSingleQuoteEnd(src, valStart + 1, true)
    }
    if ((ch === 'u' || ch === 'U') && src[valStart + 1] === '&' && src[valStart + 2] === "'") {
      return scanSingleQuoteEnd(src, valStart + 2, false)
    }
    if ((ch === 'n' || ch === 'N') && src[valStart + 1] === "'") {
      return scanSingleQuoteEnd(src, valStart + 1, false)
    }
    if (ch === "'") {
      return scanSingleQuoteEnd(src, valStart, false)
    }
    if (ch === '"') {
      let i = valStart + 1
      while (i < src.length) {
        if (src[i] === '\\') {
          i += i + 1 < src.length ? 2 : 1
        } else if (src[i] === '"') {
          if (src[i + 1] === '"') i += 2
          else return i + 1
        } else {
          i += 1
        }
      }
      return src.length
    }
    if (ch === '$') {
      DOLQ_TAG_Y_RE.lastIndex = valStart
      const tagMatch = DOLQ_TAG_Y_RE.exec(src)
      if (tagMatch) {
        const tag = tagMatch[0],
          closeIdx = src.indexOf(tag, valStart + tag.length)
        return closeIdx >= 0 ? closeIdx + tag.length : src.length
      }
    }
    let i = valStart
    while (i < src.length) {
      if (src[i] === '\\') {
        i += i + 1 < src.length ? 2 : 1
      } else if (/[\s,;)]/.test(src[i])) {
        break
      } else {
        i += 1
      }
    }
    return i > valStart ? i : -1
  },
  MAX_SQL_SCAN_DEPTH = 8,
  // Scans top-level SQL tokens (skipping literals, identifiers, and comments)
  // and records [start, end] ranges for password values that must be masked.
  scanSql = (src, start, endTag, redactRanges, depth = 0) => {
    let i = start,
      prevWasEq = false,
      dynamicSqlState = 'none'
    while (i < src.length) {
      i = skipSqlTrivia(src, i)
      if (i >= src.length) break
      if (endTag !== null && src.startsWith(endTag, i)) {
        return i + endTag.length
      }
      const ch = src[i]
      if (ch === "'") {
        if (dynamicSqlState === 'do_lang') {
          i = skipSingleQuoteLiteral(src, i, false)
          prevWasEq = false
          dynamicSqlState = 'do_ready'
          continue
        }
        if (
          (dynamicSqlState === 'exec_ready' || dynamicSqlState === 'do_ready') &&
          depth < MAX_SQL_SCAN_DEPTH
        ) {
          const { decoded, offsetMap, outerEnd } = decodeSingleQuotedSql(src, i),
            innerRanges = []
          scanSql(decoded, 0, null, innerRanges, depth + 1)
          for (const [innerStart, innerEnd] of innerRanges) {
            redactRanges.push([offsetMap[innerStart], offsetMap[innerEnd]])
          }
          i = outerEnd
          prevWasEq = false
          dynamicSqlState = 'none'
          continue
        }
        i = skipSingleQuoteLiteral(src, i, false)
        prevWasEq = false
        dynamicSqlState = 'none'
        continue
      }
      if ((ch === 'e' || ch === 'E') && src[i + 1] === "'") {
        i = skipSingleQuoteLiteral(src, i + 1, true)
        prevWasEq = false
        dynamicSqlState = 'none'
        continue
      }
      if (
        (ch === 'n' || ch === 'N' || ch === 'b' || ch === 'B' || ch === 'x' || ch === 'X') &&
        src[i + 1] === "'"
      ) {
        i = skipSingleQuoteLiteral(src, i + 1, false)
        prevWasEq = false
        dynamicSqlState = 'none'
        continue
      }
      if ((ch === 'u' || ch === 'U') && src[i + 1] === '&') {
        if (src[i + 2] === "'") {
          i = skipSingleQuoteLiteral(src, i + 2, false)
          prevWasEq = false
          dynamicSqlState = 'none'
          continue
        }
        if (src[i + 2] === '"') {
          i = skipDoubleQuote(src, i + 2)
          prevWasEq = false
          dynamicSqlState = 'none'
          continue
        }
      }
      if (ch === '"') {
        i = skipDoubleQuote(src, i)
        prevWasEq = false
        dynamicSqlState = dynamicSqlState === 'do_lang' ? 'do_ready' : 'none'
        continue
      }
      if (ch === '$') {
        DOLQ_TAG_Y_RE.lastIndex = i
        const tagMatch = DOLQ_TAG_Y_RE.exec(src)
        if (tagMatch) {
          const tag = tagMatch[0]
          if (
            (dynamicSqlState === 'exec_ready' || dynamicSqlState === 'do_ready') &&
            tag !== endTag &&
            depth < MAX_SQL_SCAN_DEPTH
          ) {
            dynamicSqlState = 'none'
            prevWasEq = false
            i = scanSql(src, i + tag.length, tag, redactRanges, depth + 1)
            continue
          }
          const closeIdx = src.indexOf(tag, i + tag.length)
          i = closeIdx >= 0 ? closeIdx + tag.length : src.length
        } else {
          i += 1
          while (i < src.length && (IDENT_PART_RE.test(src[i]) || src[i] === '$')) i += 1
        }
        prevWasEq = false
        dynamicSqlState = 'none'
        continue
      }
      if (ch === '=') {
        i += 1
        prevWasEq = true
        dynamicSqlState = 'none'
        continue
      }
      if (prevWasEq && !/[\s,;()=]/.test(ch)) {
        while (i < src.length) {
          if (src[i] === '\\') {
            i += i + 1 < src.length ? 2 : 1
          } else if (
            /[\s,;()=]/.test(src[i]) ||
            (src[i] === '/' && src[i + 1] === '*') ||
            (src[i] === '-' && src[i + 1] === '-')
          ) {
            break
          } else {
            i += 1
          }
        }
        prevWasEq = false
        dynamicSqlState = 'none'
        continue
      }
      if (IDENT_START_RE.test(ch)) {
        const tokStart = i
        while (i < src.length) {
          if (IDENT_PART_RE.test(src[i])) {
            i += 1
          } else if (src[i] === '$') {
            DOLQ_TAG_Y_RE.lastIndex = i
            if (DOLQ_TAG_Y_RE.test(src)) break
            i += 1
          } else {
            break
          }
        }
        const upper = src.slice(tokStart, i).toUpperCase()
        if (upper === 'PASSWORD' && !prevWasEq) {
          const afterKw = skipSqlTrivia(src, i)
          let hasEquals = false,
            valStart = afterKw
          if (src[afterKw] === '=') {
            hasEquals = true
            valStart = skipSqlTrivia(src, afterKw + 1)
          } else if (afterKw === i) {
            const nextCh = src[valStart]
            if (nextCh !== "'" && nextCh !== '"' && nextCh !== '$') {
              prevWasEq = false
              dynamicSqlState = 'none'
              continue
            }
          }
          if (hasEquals || isPasswordValueCandidate(src, valStart)) {
            const valEnd = scanPasswordValue(src, valStart)
            if (valEnd > valStart) {
              redactRanges.push([valStart, valEnd])
              i = valEnd
              prevWasEq = false
              dynamicSqlState = 'none'
              continue
            }
          }
        }
        if (upper === 'EXECUTE') {
          dynamicSqlState = 'exec_ready'
        } else if (dynamicSqlState === 'exec_ready' && upper === 'IMMEDIATE') {
          dynamicSqlState = 'exec_ready'
        } else if (upper === 'DO') {
          dynamicSqlState = 'do_ready'
        } else if (dynamicSqlState === 'do_ready' && upper === 'LANGUAGE') {
          dynamicSqlState = 'do_lang'
        } else if (dynamicSqlState === 'do_lang') {
          dynamicSqlState = 'do_ready'
        } else {
          dynamicSqlState = 'none'
        }
        prevWasEq = false
        continue
      }
      if (/[0-9]/.test(ch)) {
        i += 1
        while (i < src.length && IDENT_PART_RE.test(src[i])) i += 1
        prevWasEq = false
        dynamicSqlState = 'none'
        continue
      }
      i += 1
      prevWasEq = false
      dynamicSqlState = 'none'
    }
    return src.length
  }

// Formats a single-line SQL prefix for timeout errors without exposing passwords.
export const sqlPrefix = (sql) => {
  const src = String(sql),
    redactRanges = []
  scanSql(src, 0, null, redactRanges)
  let out = '',
    cursor = 0
  for (const [valStart, valEnd] of redactRanges) {
    out += src.slice(cursor, valStart) + '***'
    cursor = valEnd
  }
  out += src.slice(cursor)
  const flat = out.replace(/\s+/g, ' ').trim()
  return flat.length > SQL_PREFIX_MAX ? `${flat.slice(0, SQL_PREFIX_MAX)}...` : flat
}

const sha256 = (value) => createHash('sha256').update(value).digest(),
  hmac = (key, value) => createHmac('sha256', key).update(value).digest(),
  md5 = (value) => createHash('md5').update(value).digest('hex'),
  // Reads one NUL-terminated string and returns it with the next offset.
  cstr = (buf, offset) => {
    const end = buf.indexOf(0, offset)
    if (end < 0) throw new Error('truncated server message')
    return [buf.toString('utf8', offset, end), end + 1]
  },
  // Encodes a frontend message: one type byte, int32 length, payload.
  encode = (type, payload) => {
    const header = Buffer.alloc(5)
    header.write(type, 0, 'latin1')
    header.writeInt32BE(payload.length + 4, 1)
    return Buffer.concat([header, payload])
  }

// Computes a SCRAM-SHA-256 client proof and the expected server signature.
// Exported so the handshake arithmetic can be verified without a server.
export const scramProof = (
  password,
  salt,
  iterations,
  client_first_bare,
  server_first,
  client_final_no_proof
) => {
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256'),
    client_key = hmac(salted, 'Client Key'),
    stored_key = sha256(client_key),
    auth_message = `${client_first_bare},${server_first},${client_final_no_proof}`,
    client_signature = hmac(stored_key, auth_message),
    proof = Buffer.alloc(client_key.length)
  for (let index = 0; index < client_key.length; ++index)
    proof[index] = client_key[index] ^ client_signature[index]
  return {
    proof: proof.toString('base64'),
    server_signature: hmac(hmac(salted, 'Server Key'), auth_message).toString('base64')
  }
}

// Parses an ErrorResponse payload into severity, SQLSTATE and message.
export const pgError = (payload) => {
  const field = {}
  let offset = 0
  while (offset < payload.length && payload[offset] !== 0) {
    const code = String.fromCharCode(payload[offset])
    const [value, next] = cstr(payload, offset + 1)
    field[code] = value
    offset = next
  }
  return {
    severity: field.S ?? '',
    code: field.C ?? '',
    message: field.M ?? '',
    detail: field.D ?? ''
  }
}

// Parses comma-separated SCRAM `k=v` fields, requiring `=` at index 1.
export const scramFieldsParse = (raw) => {
  const field = {}
  for (const part of raw.split(',')) {
    if (part.length < 2 || part[1] !== '=') {
      throw new Error('invalid SCRAM server message')
    }
    const key = part[0]
    if (Object.hasOwn(field, key)) {
      throw new Error(`duplicate SCRAM field: ${key}`)
    }
    field[key] = part.slice(2)
  }
  return field
}

// Decodes one DataRow payload into raw text values where SQL NULL is null
// and empty strings remain empty strings.
export const dataRowRawParse = (payload) => {
  if (payload.length < 2) throw new Error('truncated server message')
  const count = payload.readInt16BE(0),
    value_li = []
  if (count < 0) throw new Error('truncated server message')
  let offset = 2
  for (let index = 0; index < count; ++index) {
    if (offset + 4 > payload.length) throw new Error('truncated server message')
    const len = payload.readInt32BE(offset)
    offset += 4
    if (len === -1) {
      value_li.push(null)
      continue
    }
    if (len < 0) throw new Error('invalid DataRow column length')
    if (offset + len > payload.length) throw new Error('truncated server message')
    value_li.push(payload.toString('utf8', offset, offset + len))
    offset += len
  }
  return value_li
}

// Decodes one DataRow payload into text values. SQL NULL becomes `NULL` and an
// empty string becomes `(empty)`, matching the reference PostgreSQL engine.
export const dataRowParse = (payload) =>
  dataRowRawParse(payload).map((value) =>
    value === null ? 'NULL' : value === '' ? '(empty)' : value
  )

// Parses NUL-terminated column names from a RowDescription payload.
export const rowDescriptionParse = (payload) => {
  if (payload.length < 2) throw new Error('truncated server message')
  const count = payload.readInt16BE(0),
    column_li = []
  if (count < 0) throw new Error('truncated server message')
  let offset = 2
  for (let index = 0; index < count; ++index) {
    const [name, next] = cstr(payload, offset)
    column_li.push(name)
    // Skip table oid (4), attr num (2), type oid (4), type size (2),
    // type mod (4) and format code (2).
    offset = next + 18
    if (offset > payload.length) throw new Error('truncated server message')
  }
  return column_li
}

// Extracts the affected row count from a CommandComplete tag.
export const commandCount = (tag) => {
  const match = /(\d+)$/.exec(tag)
  return match ? Number(match[1]) : 0
}

// Connects to one server and returns the query/close surface.
export const pgConnect = async ({
  host,
  port,
  user,
  password,
  database,
  raw_rows = false,
  timeout_ms
}) => {
  const resolved_timeout_ms = timeoutResolve(timeout_ms),
    state = {
      buf: Buffer.alloc(0),
      msg_li: [],
      wake_li: [],
      ended: false,
      end_error: null,
      error: null
    },
    wake = () => {
      const wait_li = state.wake_li
      state.wake_li = []
      for (const resolve of wait_li) resolve()
    },
    pump = () => {
      while (state.buf.length >= 5) {
        const len = state.buf.readUInt32BE(1)
        if (len < 4 || len > MAX_FRAME) {
          state.error = new Error('invalid PostgreSQL frame length')
          wake()
          return
        }
        if (state.buf.length < 1 + len) return
        state.msg_li.push({
          type: String.fromCharCode(state.buf[0]),
          payload: Buffer.from(state.buf.subarray(5, 1 + len))
        })
        state.buf = state.buf.subarray(1 + len)
      }
    },
    socket = await Bun.connect({
      hostname: host,
      port: Number(port),
      socket: {
        data(_socket, chunk) {
          state.buf = Buffer.concat([state.buf, Buffer.from(chunk)])
          pump()
          wake()
        },
        end(sock) {
          state.ended = true
          if (!state.end_error) state.end_error = new Error('server closed connection (FIN)')
          wake()
          try {
            sock.end()
          } catch {
            // The socket may already be closed.
          }
        },
        close() {
          state.ended = true
          if (!state.end_error) state.end_error = new Error('server closed the connection')
          wake()
        },
        error(_socket, err) {
          state.error = err
          wake()
        },
        open() {}
      }
    }),
    abortSocket = () => {
      try {
        if (typeof socket.terminate === 'function') socket.terminate()
        else socket.end()
      } catch {
        // The socket may already be gone.
      }
    },
    timeoutError = (message) => {
      const err = new Error(message)
      err.code = 'ETIMEDOUT'
      state.error = err
      wake()
      abortSocket()
      return err
    },
    nextMsg = async (deadline, timeout_msg) => {
      for (;;) {
        if (state.msg_li.length > 0) return state.msg_li.shift()
        if (state.error) throw state.error
        if (state.ended) throw state.end_error ?? new Error('server closed the connection')
        const remain_ms = deadline - Date.now()
        if (remain_ms <= 0) throw timeoutError(timeout_msg())
        await new Promise((resolve) => {
          let settled = false
          const onWake = () => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve()
          }
          const timer = setTimeout(() => {
            if (settled) return
            settled = true
            const index = state.wake_li.indexOf(onWake)
            if (index >= 0) state.wake_li.splice(index, 1)
            timeoutError(timeout_msg())
            resolve()
          }, remain_ms)
          state.wake_li.push(onWake)
        })
      }
    },
    send = (type, payload) => {
      socket.write(encode(type, payload))
    },
    sendStartup = () => {
      const body = Buffer.from(
          `user\0${user}\0database\0${database}\0client_encoding\0UTF8\0\0`,
          'utf8'
        ),
        header = Buffer.alloc(8)
      header.writeInt32BE(body.length + 8, 0)
      header.writeInt32BE(PROTOCOL_VERSION, 4)
      socket.write(Buffer.concat([header, body]))
    },
    // Runs the authentication exchange up to ReadyForQuery.
    authenticate = async () => {
      const deadline = Date.now() + resolved_timeout_ms,
        timeout_msg = () => `PostgreSQL handshake timed out after ${resolved_timeout_ms}ms`,
        nonce = randomBytes(18).toString('base64'),
        client_first_bare = `n=,r=${nonce}`,
        client_first = `n,,${client_first_bare}`
      let scram = null
      sendStartup()
      for (;;) {
        const msg = await nextMsg(deadline, timeout_msg)
        if (msg.type === 'E') throw pgError(msg.payload)
        if (msg.type === 'Z') return
        if (msg.type !== 'R') continue
        if (msg.payload.length < 4) throw new Error('truncated server message')
        const code = msg.payload.readInt32BE(0)
        if (code === AUTH_OK) break
        if (code === PASSWORD_AUTH) {
          send('p', Buffer.from(`${password}\0`))
        } else if (code === MD5_AUTH) {
          if (msg.payload.length < 8) throw new Error('truncated server message')
          const salt = msg.payload.subarray(4, 8),
            inner = md5(Buffer.from(password + user)),
            outer = `md5${md5(Buffer.concat([Buffer.from(inner), salt]))}`
          send('p', Buffer.from(`${outer}\0`))
        } else if (code === SASL_AUTH) {
          const mechanisms = msg.payload.toString('utf8', 4)
          if (!mechanisms.split('\0').includes('SCRAM-SHA-256'))
            throw new Error(`unsupported SASL mechanisms: ${mechanisms}`)
          const len = Buffer.alloc(4)
          len.writeInt32BE(Buffer.byteLength(client_first), 0)
          send('p', Buffer.concat([Buffer.from('SCRAM-SHA-256\0'), len, Buffer.from(client_first)]))
        } else if (code === SASL_CONTINUE) {
          if (scram) throw new Error('unexpected SCRAM continue')
          const server_first = msg.payload.toString('utf8', 4),
            field = scramFieldsParse(server_first)
          if (!field.r || !field.r.startsWith(nonce)) throw new Error('SCRAM server nonce mismatch')
          if (!field.s || !field.i) throw new Error('invalid SCRAM server message')
          const salt = Buffer.from(field.s, 'base64'),
            iterations = Number(field.i)
          if (!Number.isSafeInteger(iterations) || iterations < 1)
            throw new Error('invalid SCRAM iteration count')
          const client_final_no_proof = `c=biws,r=${field.r}`,
            { proof, server_signature } = scramProof(
              password,
              salt,
              iterations,
              client_first_bare,
              server_first,
              client_final_no_proof
            )
          scram = { server_signature }
          send('p', Buffer.from(`${client_final_no_proof},p=${proof}`))
        } else if (code === SASL_FINAL) {
          const server_final = msg.payload.toString('utf8', 4),
            field = scramFieldsParse(server_final)
          if (field.e) throw new Error(`SCRAM authentication failed: ${field.e}`)
          if (!field.v || !scram) throw new Error('missing SCRAM server signature')
          const expected = Buffer.from(scram.server_signature),
            actual = Buffer.from(field.v)
          if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
            throw new Error('SCRAM server signature mismatch')
        } else {
          throw new Error(`unsupported authentication request: ${code}`)
        }
      }
      for (;;) {
        const msg = await nextMsg(deadline, timeout_msg)
        if (msg.type === 'E') throw pgError(msg.payload)
        if (msg.type === 'Z') return
      }
    }

  try {
    await authenticate()
  } catch (err) {
    abortSocket()
    throw err
  }

  // Executes one simple-query round trip and drains through ReadyForQuery.
  const rowDecode = raw_rows ? dataRowRawParse : dataRowParse,
    query = async (sql) => {
      const deadline = Date.now() + resolved_timeout_ms,
        timeout_msg = () =>
          `PostgreSQL query timed out after ${resolved_timeout_ms}ms: ${sqlPrefix(sql)}`
      send('Q', Buffer.concat([Buffer.from(sql, 'utf8'), Buffer.from([0])]))
      const row_li = [],
        notice_li = []
      let columns = 0,
        column_li = [],
        count = 0,
        tag = '',
        error = null,
        active_rows = false,
        captured_rows = false
      for (;;) {
        const msg = await nextMsg(deadline, timeout_msg)
        if (msg.type === 'E') {
          if (!error) error = pgError(msg.payload)
          active_rows = false
        } else if (msg.type === 'N') {
          notice_li.push(pgError(msg.payload))
        } else if (msg.type === 'T') {
          if (!captured_rows) {
            column_li = rowDescriptionParse(msg.payload)
            columns = column_li.length
            active_rows = true
          }
        } else if (msg.type === 'D') {
          if (active_rows) row_li.push(rowDecode(msg.payload))
        } else if (msg.type === 'G') {
          // Refuse COPY FROM stdin so the server aborts cleanly instead of waiting.
          send('f', Buffer.from('COPY FROM stdin is not supported\0', 'utf8'))
        } else if (msg.type === 'C') {
          if (active_rows) {
            active_rows = false
            captured_rows = true
          }
          tag = msg.payload.toString('utf8').replace(/\0+$/, '')
          count = commandCount(tag)
        } else if (msg.type === 'I') {
          // EmptyQueryResponse: keep draining notices and errors through ReadyForQuery.
        } else if (msg.type === 'Z') {
          break
        }
      }
      return { row_li, columns, column_li, count, tag, error, notice_li }
    }

  const close = () => {
    try {
      send('X', Buffer.alloc(0))
    } catch {
      // The socket may already be gone; closing is best effort.
    }
    state.ended = true
    if (!state.end_error) state.end_error = new Error('client closed the connection')
    wake()
    try {
      socket.end()
    } catch {
      // The socket may already be gone.
    }
  }

  return { query, close }
}
