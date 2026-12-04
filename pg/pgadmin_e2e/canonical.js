// Canonical row normalization and streaming row hashing.
//
// The replication verifier compares two PostgreSQL servers that must be byte
// compatible after normalization: every session pins `TimeZone = 'UTC'` and
// `DateStyle = ISO`, then each value is rewritten into one canonical text form
// before it reaches the hash. The hash itself is streamed, so comparing a
// table costs O(chunk) memory regardless of table size.

export const HASH_BLAKE3 = 'blake3',
  HASH_SIP24 = 'siphash24',
  NULL_TAG = 'N',
  VALUE_TAG = 'V',
  ROW_SEP = '\x1e',
  FIELD_SEP = '\x1f',
  ENCODER = new TextEncoder()

const IV = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
    0x1f83d9ab, 0x5be0cd19
  ]),
  MSG_PERMUTATION = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8],
  CHUNK_START = 1,
  CHUNK_END = 2,
  PARENT = 4,
  ROOT = 8,
  BLOCK_LEN = 64,
  CHUNK_LEN = 1024,
  MASK64 = (1n << 64n) - 1n

const rotr32 = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0,
  g = (state, a, b, c, d, x, y) => {
    state[a] = (state[a] + state[b] + x) >>> 0
    state[d] = rotr32(state[d] ^ state[a], 16)
    state[c] = (state[c] + state[d]) >>> 0
    state[b] = rotr32(state[b] ^ state[c], 12)
    state[a] = (state[a] + state[b] + y) >>> 0
    state[d] = rotr32(state[d] ^ state[a], 8)
    state[c] = (state[c] + state[d]) >>> 0
    state[b] = rotr32(state[b] ^ state[c], 7)
  },
  permute = (m) => {
    const out = new Uint32Array(16)
    for (let i = 0; i < 16; ++i) out[i] = m[MSG_PERMUTATION[i]]
    return out
  },
  // Partial trailing bytes still belong to the final message word, zero padded.
  blockWords = (bytes, offset, len) => {
    const out = new Uint32Array(16)
    for (let i = 0; i < len; ++i)
      out[i >>> 2] |= bytes[offset + i] << ((i & 3) * 8)
    return out
  },
  // BLAKE3 compression function: 7 rounds, 32-byte digest uses words 0..7.
  compress = (cv, message, counter, block_len, flags) => {
    const state = new Uint32Array(16)
    state.set(cv, 0)
    state.set(IV.subarray(0, 4), 8)
    state[12] = counter >>> 0
    state[13] = Math.floor(counter / 0x100000000) >>> 0
    state[14] = block_len
    state[15] = flags
    let m = message
    for (let round = 0; round < 7; ++round) {
      g(state, 0, 4, 8, 12, m[0], m[1])
      g(state, 1, 5, 9, 13, m[2], m[3])
      g(state, 2, 6, 10, 14, m[4], m[5])
      g(state, 3, 7, 11, 15, m[6], m[7])
      g(state, 0, 5, 10, 15, m[8], m[9])
      g(state, 1, 6, 11, 12, m[10], m[11])
      g(state, 2, 7, 8, 13, m[12], m[13])
      g(state, 3, 4, 9, 14, m[14], m[15])
      if (round !== 6) m = permute(m)
    }
    const out = new Uint32Array(16)
    for (let i = 0; i < 8; ++i) {
      out[i] = state[i] ^ state[i + 8]
      out[i + 8] = state[i + 8] ^ cv[i]
    }
    return out
  },
  wordsToBytes = (words) => {
    const out = new Uint8Array(words.length * 4),
      view = new DataView(out.buffer)
    for (let i = 0; i < words.length; ++i) view.setUint32(i * 4, words[i], true)
    return out
  },
  chunkBlocks = (bytes) => Math.max(1, Math.ceil(bytes.length / BLOCK_LEN)),
  chunkCv = (bytes, counter) => {
    const blocks = chunkBlocks(bytes)
    let cv = IV
    for (let i = 0; i < blocks; ++i) {
      const offset = i * BLOCK_LEN,
        len = Math.min(BLOCK_LEN, bytes.length - offset),
        flags =
          (i === 0 ? CHUNK_START : 0) | (i === blocks - 1 ? CHUNK_END : 0),
        out = compress(cv, blockWords(bytes, offset, len), counter, len, flags)
      cv = out.subarray(0, 8)
    }
    return Uint32Array.from(cv)
  },
  chunkRoot = (bytes, counter) => {
    const blocks = chunkBlocks(bytes)
    let cv = IV,
      last = null
    for (let i = 0; i < blocks; ++i) {
      const offset = i * BLOCK_LEN,
        len = Math.min(BLOCK_LEN, bytes.length - offset),
        is_last = i === blocks - 1,
        flags = (i === 0 ? CHUNK_START : 0) | (is_last ? CHUNK_END | ROOT : 0),
        out = compress(cv, blockWords(bytes, offset, len), counter, len, flags)
      if (is_last) last = out
      else cv = out.subarray(0, 8)
    }
    return wordsToBytes(last.subarray(0, 8))
  },
  // A parent node compresses the concatenated child CVs under the default key.
  parentMessage = (left, right) => {
    const message = new Uint32Array(16)
    message.set(left, 0)
    message.set(right, 8)
    return message
  },
  parentCv = (left, right) =>
    compress(IV, parentMessage(left, right), 0, BLOCK_LEN, PARENT).subarray(
      0,
      8
    ),
  parentRoot = (left, right) =>
    wordsToBytes(
      compress(
        IV,
        parentMessage(left, right),
        0,
        BLOCK_LEN,
        PARENT | ROOT
      ).subarray(0, 8)
    ),
  hexOf = (bytes) => {
    let out = ''
    for (const byte of bytes) out += byte.toString(16).padStart(2, '0')
    return out
  }

/**
 * Creates an incremental BLAKE3 hasher for a byte stream.
 *
 * The internal state is one 1 KiB pending chunk, a merge stack of chaining
 * values (at most log2(chunks)) and the last 1 KiB chunk, so memory stays O(1)
 * in the input length. `digestHex()` is pure and may be called repeatedly.
 */
export const blake3Create = () => {
  const pending = new Uint8Array(CHUNK_LEN)
  let pending_len = 0,
    chunk_count = 0,
    stack = [],
    last_chunk = new Uint8Array(0),
    root_pair = null
  const processChunk = (bytes) => {
    const cv = chunkCv(bytes, chunk_count)
    last_chunk = Uint8Array.from(bytes)
    ++chunk_count
    stack.push(cv)
    let n = chunk_count
    while ((n & 1) === 0 && stack.length >= 2) {
      const right = stack.pop(),
        left = stack.pop()
      root_pair = [left, right]
      stack.push(parentCv(left, right))
      n >>>= 1
    }
  }
  const update = (data) => {
    const bytes = typeof data === 'string' ? ENCODER.encode(data) : data
    let off = 0
    if (pending_len > 0) {
      const take = Math.min(CHUNK_LEN - pending_len, bytes.length)
      pending.set(bytes.subarray(0, take), pending_len)
      pending_len += take
      off = take
      if (pending_len === CHUNK_LEN) {
        processChunk(pending)
        pending_len = 0
      }
    }
    while (bytes.length - off >= CHUNK_LEN) {
      processChunk(bytes.subarray(off, off + CHUNK_LEN))
      off += CHUNK_LEN
    }
    if (off < bytes.length) {
      pending.set(bytes.subarray(off), 0)
      pending_len = bytes.length - off
    }
  }
  const digest = () => {
    const cv_li = stack.slice(),
      pending_bytes = pending_len > 0 ? pending.subarray(0, pending_len) : null
    if (pending_bytes) cv_li.push(chunkCv(pending_bytes, chunk_count))
    if (cv_li.length === 0) return chunkRoot(new Uint8Array(0), 0)
    if (cv_li.length === 1) {
      // A single full chunk is finalized directly; a power-of-two tree keeps
      // its final merge operands so the ROOT output can be recomputed.
      if (chunk_count === 0) return chunkRoot(pending_bytes, 0)
      if (chunk_count === 1) return chunkRoot(last_chunk, 0)
      return parentRoot(root_pair[0], root_pair[1])
    }
    while (cv_li.length > 1) {
      const right = cv_li.pop(),
        left = cv_li.pop(),
        is_root = cv_li.length === 0
      if (is_root) return parentRoot(left, right)
      cv_li.push(parentCv(left, right))
    }
    return chunkRoot(new Uint8Array(0), 0)
  }
  return {
    algorithm: HASH_BLAKE3,
    update,
    digest,
    digestHex: () => hexOf(digest())
  }
}

const readU64LE = (bytes) => {
    let out = 0n
    for (let i = 0; i < 8; ++i) out |= BigInt(bytes[i]) << BigInt(i * 8)
    return out
  },
  sipRound = (v) => {
    v[0] = (v[0] + v[1]) & MASK64
    v[1] = ((v[1] << 13n) | (v[1] >> 51n)) & MASK64
    v[1] ^= v[0]
    v[0] = ((v[0] << 32n) | (v[0] >> 32n)) & MASK64
    v[2] = (v[2] + v[3]) & MASK64
    v[3] = ((v[3] << 16n) | (v[3] >> 48n)) & MASK64
    v[3] ^= v[2]
    v[0] = (v[0] + v[3]) & MASK64
    v[3] = ((v[3] << 21n) | (v[3] >> 43n)) & MASK64
    v[3] ^= v[0]
    v[2] = (v[2] + v[1]) & MASK64
    v[1] = ((v[1] << 17n) | (v[1] >> 47n)) & MASK64
    v[1] ^= v[2]
    v[2] = ((v[2] << 32n) | (v[2] >> 32n)) & MASK64
  }

/**
 * Creates an incremental SipHash-2-4 hasher.
 *
 * `k0` and `k1` default to the reference key. The 64-bit digest is rendered as
 * 16 lowercase hex digits.
 */
export const siphash24Create = (
  k0 = 0x0706050403020100n,
  k1 = 0x0f0e0d0c0b0a0908n
) => {
  const base = [
      k0 ^ 0x736f6d6570736575n,
      k1 ^ 0x646f72616e646f6dn,
      k0 ^ 0x6c7967656e657261n,
      k1 ^ 0x7465646279746573n
    ],
    buf = new Uint8Array(8)
  let bufLen = 0,
    total = 0
  const processBlock = (v, bytes) => {
    const m = readU64LE(bytes)
    v[3] ^= m
    sipRound(v)
    sipRound(v)
    v[0] ^= m
  }
  const update = (data) => {
    const bytes = typeof data === 'string' ? ENCODER.encode(data) : data
    total += bytes.length
    let off = 0
    if (bufLen > 0) {
      const take = Math.min(8 - bufLen, bytes.length)
      buf.set(bytes.subarray(0, take), bufLen)
      bufLen += take
      off = take
      if (bufLen === 8) {
        processBlock(base, buf)
        bufLen = 0
      }
    }
    while (bytes.length - off >= 8) {
      processBlock(base, bytes.subarray(off, off + 8))
      off += 8
    }
    if (off < bytes.length) {
      buf.set(bytes.subarray(off), 0)
      bufLen = bytes.length - off
    }
  }
  const digest = () => {
    const v = base.slice()
    let m = BigInt(total & 0xff) << 56n
    for (let i = 0; i < bufLen; ++i) m |= BigInt(buf[i]) << BigInt(i * 8)
    v[3] ^= m
    sipRound(v)
    sipRound(v)
    v[0] ^= m
    v[2] ^= 0xffn
    sipRound(v)
    sipRound(v)
    sipRound(v)
    sipRound(v)
    return v[0] ^ v[1] ^ v[2] ^ v[3]
  }
  return {
    algorithm: HASH_SIP24,
    update,
    digest,
    digestHex: () => digest().toString(16).padStart(16, '0')
  }
}

export const hasherCreate = (algorithm = HASH_BLAKE3) =>
  algorithm === HASH_SIP24 ? siphash24Create() : blake3Create()

export const NUMERIC_SPECIAL = new Set(['NaN', 'Infinity', '-Infinity']),
  baseType = (type) =>
    String(type ?? '')
      .toLowerCase()
      .replace(/^pg_catalog\./, '')
      .replace(/\([^)]*\)/g, '')
      .replace(/\s+(with|without)\s+time\s+zone$/, '')
      .trim(),
  // `numeric` text carries the declared scale, so the same value may arrive as
  // 1.5, 1.50 or 1.5000. Strip insignificant leading/trailing zeros only.
  canonNumeric = (raw) => {
    const text = String(raw).trim()
    if (NUMERIC_SPECIAL.has(text)) return text
    const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text)
    if (!match) return text
    const [, sign, int_raw = '', frac_raw = '', exp] = match,
      int = int_raw.replace(/^0+(?=\d)/, '') || '0',
      frac = frac_raw.replace(/0+$/, '')
    if (exp !== undefined) {
      const exp_text = String(Number(exp))
      return `${sign === '-' && (int !== '0' || frac) ? '-' : ''}${int}${
        frac ? '.' + frac : ''
      }e${exp_text}`
    }
    const body = frac ? `${int}.${frac}` : int
    return sign === '-' && body !== '0' ? '-' + body : body
  },
  canonInteger = (raw) => {
    const text = String(raw).trim(),
      match = /^([+-]?)0*(\d+)$/.exec(text)
    if (!match) return text
    const body = match[2].replace(/^0+(?=\d)/, '') || '0'
    return match[1] === '-' && body !== '0' ? '-' + body : body
  },
  canonFloat = (raw) => {
    const text = String(raw).trim()
    if (NUMERIC_SPECIAL.has(text)) return text
    return canonNumeric(text)
  },
  // `timestamp` / `timestamptz` reach the verifier as stock PG text
  // (`2024-01-01 00:00:01+00`), `anydbd` wire text
  // (`2024-01-01 00:00:01.000000`) or ISO 8601 (`2024-01-01T00:00:01Z`).
  // All three spellings canonicalize to one UTC form; explicit offsets are
  // applied before the UTC rendering, and the microsecond fraction keeps only
  // significant digits.
  TIMESTAMP_RE =
    /^(\d{4,})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?\s*(Z|[+-]\d{2}(?::?\d{2})?(?::?\d{2})?)?$/i,
  pad2 = (value, width = 2) => String(value).padStart(width, '0'),
  canonTimestamp = (raw) => {
    const text = String(raw).trim(),
      lower = text.toLowerCase()
    if (lower === 'infinity' || lower === '-infinity') return lower
    const match = TIMESTAMP_RE.exec(text)
    if (!match) return text
    const [, year, month, day, hour, minute, second, frac_raw = '', zone] =
        match,
      micros = Number((frac_raw + '000000').slice(0, 6)),
      offset_seconds = (() => {
        if (!zone || zone.toUpperCase() === 'Z') return 0
        const sign = zone[0] === '-' ? -1 : 1,
          digits = zone.slice(1).replaceAll(':', ''),
          hours = Number(digits.slice(0, 2) || 0),
          minutes = Number(digits.slice(2, 4) || 0),
          seconds = Number(digits.slice(4, 6) || 0)
        return sign * (hours * 3600 + minutes * 60 + seconds)
      })(),
      // Build the UTC instant explicitly: `Date.UTC` maps years 0..99 to
      // 1900..1999, and the offset may cross a day/year boundary.
      date = (() => {
        const value = new Date(0)
        value.setUTCFullYear(Number(year), Number(month) - 1, Number(day))
        value.setUTCHours(Number(hour), Number(minute), Number(second), 0)
        value.setTime(value.getTime() - offset_seconds * 1000)
        return value
      })(),
      base =
        `${pad2(date.getUTCFullYear(), 4)}-${pad2(date.getUTCMonth() + 1)}-` +
        `${pad2(date.getUTCDate())}T${pad2(date.getUTCHours())}:` +
        `${pad2(date.getUTCMinutes())}:${pad2(date.getUTCSeconds())}`,
      frac = String(micros).padStart(6, '0').replace(/0+$/, '')
    return frac ? `${base}.${frac}Z` : `${base}Z`
  },
  canonVector = (raw) => {
    const text = String(raw).trim()
    const open = text.indexOf('['),
      close = text.lastIndexOf(']')
    if (open < 0 || close <= open) return text
    const part_li = text
      .slice(open + 1, close)
      .split(',')
      .map((part) => {
        const item = part.trim()
        return item === '' ? item : canonNumeric(item)
      })
    return `[${part_li.join(',')}]`
  },
  stableJson = (raw) => {
    const sort = (value) => {
      if (Array.isArray(value)) return value.map(sort)
      if (value && typeof value === 'object')
        return Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, sort(value[key])])
        )
      return value
    }
    try {
      return JSON.stringify(sort(JSON.parse(raw)))
    } catch {
      return String(raw)
    }
  }

/**
 * Rewrites one PostgreSQL text value into its canonical comparison form.
 *
 * Nulls stay null; every other category gets a deterministic spelling so that
 * a value replicated through `pgoutput` hashes identically on both servers.
 */
export const canonValue = (value, type) => {
  if (value === null || value === undefined) return null
  const text = String(value),
    kind = baseType(type)
  if (kind === 'numeric' || kind === 'decimal' || kind === 'money')
    return canonNumeric(text)
  if (
    kind === 'real' ||
    kind === 'double precision' ||
    kind === 'float4' ||
    kind === 'float8' ||
    kind === 'float'
  )
    return canonFloat(text)
  if (kind === 'boolean' || kind === 'bool') {
    const lower = text.toLowerCase()
    return lower === 't' || lower === 'true' || lower === '1' ? 'true' : 'false'
  }
  if (kind === 'bytea') return text.toLowerCase()
  if (kind === 'jsonb') return stableJson(text)
  if (kind === 'vector') return canonVector(text)
  if (kind === 'timestamp' || kind === 'timestamptz')
    return canonTimestamp(text)
  if (
    kind === 'smallint' ||
    kind === 'integer' ||
    kind === 'bigint' ||
    kind === 'int2' ||
    kind === 'int4' ||
    kind === 'int8' ||
    kind === 'oid' ||
    kind === 'i8' ||
    kind === 'u8' ||
    kind === 'u16' ||
    kind === 'u32' ||
    kind === 'u64' ||
    kind === 'i128' ||
    kind === 'u128'
  )
    return canonInteger(text)
  return text
}

/**
 * Frames one row as length-prefixed fields.
 *
 * Length prefixes make the framing injective even when text values contain the
 * separators. Returns a string so a whole row can be hashed with one update.
 */
export const frameRow = (field_li, value_li) => {
  let out = ''
  for (let i = 0; i < field_li.length; ++i) {
    const value = canonValue(value_li[i], field_li[i].type)
    if (value === null) out += NULL_TAG + FIELD_SEP
    else {
      const bytes = ENCODER.encode(value)
      out += VALUE_TAG + bytes.length + ':' + value + FIELD_SEP
    }
  }
  return out + ROW_SEP
}

/** Consumes any async row iterator, retaining no row. */
export const hashRowGen = async (
  row_iter,
  field_li,
  algorithm = HASH_BLAKE3
) => {
  const hasher = rowHasherCreate(field_li, algorithm)
  for await (const row of row_iter) hasher.add(row)
  return {
    algorithm,
    rowCount: hasher.rowCount(),
    digestHex: hasher.digestHex()
  }
}

/**
 * Creates a streaming row hasher.
 *
 * The header binds column names and canonical types so two tables with equal
 * rows but different schemas never collide. Rows are consumed one at a time and
 * no row is retained.
 */
export const rowHasherCreate = (field_li, algorithm = HASH_BLAKE3) => {
  const hasher = hasherCreate(algorithm)
  let row_count = 0
  hasher.update('pgadmin_e2e:canonical-rows:v1\n')
  for (const { name, type } of field_li)
    hasher.update(`${name}\x00${baseType(type)}\x00`)
  hasher.update('\n')
  return {
    algorithm,
    add: (value_li) => {
      hasher.update(frameRow(field_li, value_li))
      ++row_count
    },
    rowCount: () => row_count,
    digestHex: () => hasher.digestHex()
  }
}
