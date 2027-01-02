// Multi-node process, Docker, and SSH driver for P05 and UL1_05.
//
// Manages isolated `anydbd` and `anydb-compactd` lifecycles using generated
// `--conf-dir` directories, `/healthz` + `/livez` readiness probes, and
// Bearer-authenticated witness control APIs.

import { createHash, createHmac } from 'node:crypto'
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs'
import { createConnection } from 'node:net'
import { join, resolve } from 'node:path'
import { pgConnect } from '../pg/sqllogictest/wire.js'

export const MODE_LI = ['local', 'docker', 'ssh']
export const UDS_FRAME_LEN_PREFIX_BYTE = 4
export const MAX_UDS_FRAME_BYTE = 64 * 1024
export const ADMIN_CHALLENGE_NONCE_LEN = 16
const DEFAULT_READY_TIMEOUT_MS = 30_000,
  DEFAULT_POLL_STEP_MS = 100,
  DEFAULT_DRAIN_TIMEOUT_MS = 10_000,
  DEFAULT_UDS_TIMEOUT_MS = 10_000,
  DEFAULT_INIT_USER = 'anydb',
  DEFAULT_INIT_PASSWORD = 'cluster-chaos-test-pw',
  MINT_TOKEN_SQL =
    "SELECT (anydb.token_new('cluster-chaos', 65::bigint, 4611686018427387904::bigint))->>'token'",
  textEncoder = new TextEncoder(),
  textDecoder = new TextDecoder('utf-8', { fatal: true })

// Decodes a canonical unsigned LEB128 varint from `buf` at `offset`.
const readVarU64 = (buf, offset) => {
  let value = 0n
  for (let idx = 0; idx < 10; idx += 1) {
    const pos = offset + idx
    if (pos >= buf.length) throw new Error('unexpected EOF reading icode varint')
    const byte = buf[pos]
    if (idx !== 0 && byte === 0) throw new Error('non-canonical icode varint')
    if (idx === 9 && byte > 1) throw new Error('icode varint overflow')
    value |= BigInt(byte & 0x7f) << BigInt(idx * 7)
    if (byte < 0x80) return { value, next: pos + 1 }
  }
  throw new Error('icode varint overflow')
}

// Decodes a reversed canonical LEB128 trailer varint reading backwards from `endOffset`.
const readRevVarU64 = (buf, endOffset) => {
  let value = 0n
  for (let idx = 0; idx < 10; idx += 1) {
    const pos = endOffset - idx - 1
    if (pos < 0) throw new Error('unexpected EOF reading reversed icode varint')
    const byte = buf[pos]
    if (idx !== 0 && byte === 0) throw new Error('non-canonical reversed icode varint')
    if (idx === 9 && byte > 1) throw new Error('reversed icode varint overflow')
    value |= BigInt(byte & 0x7f) << BigInt(idx * 7)
    if (byte < 0x80) return { value, start: pos }
  }
  throw new Error('reversed icode varint overflow')
}

const pushVarU64 = (out, raw) => {
  let val = BigInt(raw)
  if (val < 0n) throw new Error('negative icode varint')
  while (val >= 0x80n) {
    out.push(Number((val & 0x7fn) | 0x80n))
    val >>= 7n
  }
  out.push(Number(val))
}

// Splits a complete icode frame into its root payload and metadata slices.
const openIcodeFrame = (raw) => {
  const { value: metaLenBig, start } = readRevVarU64(raw, raw.length)
  const metaLen = Number(metaLenBig)
  if (!Number.isSafeInteger(metaLen) || metaLen > start) {
    throw new Error('invalid icode frame metadata length')
  }
  const payloadEnd = start - metaLen
  return {
    buf: raw.subarray(0, payloadEnd),
    meta: raw.subarray(payloadEnd, start)
  }
}

class IcodeCursor {
  constructor(buf, meta, rootMeta = true, bufUntouched = true) {
    this.buf = buf
    this.meta = meta
    this.bufOff = 0
    this.metaOff = 0
    this.rootMeta = rootMeta
    this.bufUntouched = bufUntouched
  }

  take(n) {
    if (this.bufOff + n > this.buf.length) throw new Error('icode payload EOF')
    const slice = this.buf.subarray(this.bufOff, this.bufOff + n)
    this.bufOff += n
    if (n !== 0) this.bufUntouched = false
    return slice
  }

  byte() {
    if (this.bufOff >= this.buf.length) throw new Error('icode payload EOF')
    const b = this.buf[this.bufOff]
    this.bufOff += 1
    this.bufUntouched = false
    return b
  }

  readU32LE() {
    const s = this.take(4)
    return (s[0] | (s[1] << 8) | (s[2] << 16) | (s[3] << 24)) >>> 0
  }

  readU64LE() {
    const s = this.take(8)
    let v = 0n
    for (let i = 0; i < 8; i += 1) {
      v |= BigInt(s[i]) << BigInt(i * 8)
    }
    return v
  }

  readMetaVarint() {
    const { value, next } = readVarU64(this.meta, this.metaOff)
    this.metaOff = next
    return Number(value)
  }

  node(requiredFields) {
    const isFirstMeta = this.rootMeta
    const atBufStart = this.bufUntouched
    this.rootMeta = false
    const hdr = this.readMetaVarint()
    const fieldN = hdr >>> 2
    const hasLen = (hdr & 2) !== 0
    const lenVal = hasLen ? this.readMetaVarint() : null
    let child = 0
    if ((hdr & 1) !== 0) {
      child = this.readMetaVarint()
      if (child === 0) throw new Error('invalid icode child metadata length 0')
    }
    let len
    if (lenVal === 0) {
      if (
        !isFirstMeta ||
        !atBufStart ||
        (this.bufOff >= this.buf.length && child === this.meta.length - this.metaOff)
      ) {
        throw new Error('invalid icode zero-length node')
      }
      len = 0
    } else if (lenVal !== null) {
      len = lenVal
    } else if (isFirstMeta && atBufStart) {
      if (child !== this.meta.length - this.metaOff) {
        throw new Error('invalid icode root metadata length')
      }
      len = this.buf.length - this.bufOff
    } else {
      len = 0
    }
    if (this.metaOff + child > this.meta.length) {
      throw new Error('icode child metadata out of bounds')
    }
    const childMeta = this.meta.subarray(this.metaOff, this.metaOff + child)
    this.metaOff += child
    if (fieldN < requiredFields) {
      throw new Error(`icode struct missing required fields (${fieldN} < ${requiredFields})`)
    }
    const childBuf = this.take(len)
    return { sub: new IcodeCursor(childBuf, childMeta, false, false), fieldN }
  }

  finish() {
    if (this.bufOff !== this.buf.length || this.metaOff !== this.meta.length) {
      throw new Error('trailing bytes in icode payload')
    }
  }

  finishNode(written, known) {
    if (written <= known) this.finish()
  }
}

// Unpacks an icode `byte::pack` column of `n` bytes (handling all icode packing modes).
const unpackBytes = (cur, n) => {
  if (n < 8) return Buffer.from(cur.take(n))
  const mode = cur.byte()
  if (mode === 0) return Buffer.from(cur.take(n))
  if (mode === 1) {
    const v = cur.byte()
    return Buffer.alloc(n, v)
  }
  if (mode === 2 || mode === 3) {
    const bits = mode === 2 ? 1 : 2
    const perByte = 8 / bits
    const mask = (1 << bits) - 1
    const base = cur.byte()
    const packed = cur.take(Math.ceil(n / perByte))
    const used = (n % perByte) * bits
    if (used !== 0 && packed[Math.floor(n / perByte)] >> used !== 0) {
      throw new Error('invalid icode packed padding bits')
    }
    const out = Buffer.allocUnsafe(n)
    for (let i = 0; i < n; i += 1) {
      const delta = (packed[Math.floor(i / perByte)] >> ((i % perByte) * bits)) & mask
      const val = base + delta
      if (val > 255) throw new Error('icode packed byte overflow')
      out[i] = val
    }
    return out
  }
  if (mode === 4) {
    const base = cur.byte()
    const packed = cur.take(Math.ceil(n / 2))
    const used = (n % 2) * 4
    if (used !== 0 && packed[Math.floor(n / 2)] >> used !== 0) {
      throw new Error('invalid icode nibble padding bits')
    }
    const out = Buffer.allocUnsafe(n)
    for (let i = 0; i < n; i += 1) {
      const b = packed[i >> 1]
      const nib = (i & 1) === 0 ? b & 15 : b >> 4
      const val = base + nib
      if (val > 255) throw new Error('icode bit4 byte overflow')
      out[i] = val
    }
    return out
  }
  if (mode === 5) {
    const base = cur.byte()
    const codeLi = cur.take(Math.ceil(n / 2))
    const used = (n % 2) * 4
    if (used !== 0 && codeLi[Math.floor(n / 2)] >> used !== 0) {
      throw new Error('invalid icode pfor nibble padding bits')
    }
    const { value: escNBig, next } = readVarU64(cur.buf, cur.bufOff)
    cur.bufOff = next
    cur.bufUntouched = false
    const escN = Number(escNBig)
    if (!Number.isSafeInteger(escN) || escN > n) throw new Error('invalid icode pfor escape count')
    const escLi = cur.take(escN)
    const out = Buffer.allocUnsafe(n)
    let k = 0
    for (let i = 0; i < n; i += 1) {
      const b = codeLi[i >> 1]
      const nib = (i & 1) === 0 ? b & 15 : b >> 4
      if (nib === 15) {
        if (k >= escLi.length) throw new Error('icode pfor escape underflow')
        out[i] = escLi[k]
        k += 1
      } else {
        out[i] = (base + nib) & 0xff
      }
    }
    if (k !== escLi.length) throw new Error('icode pfor escape trailing bytes')
    return out
  }
  if (mode === 6) {
    const dominant = cur.byte()
    const { value: outCntBig, next } = readVarU64(cur.buf, cur.bufOff)
    cur.bufOff = next
    cur.bufUntouched = false
    const outCnt = Number(outCntBig)
    if (!Number.isSafeInteger(outCnt) || outCnt === 0 || outCnt >= n) {
      throw new Error('invalid icode sparse outlier count')
    }
    const indices = []
    let pos = 0
    for (let i = 0; i < outCnt; i += 1) {
      const { value: dBig, next: dNext } = readVarU64(cur.buf, cur.bufOff)
      cur.bufOff = dNext
      const idx = pos + Number(dBig)
      if (!Number.isSafeInteger(idx) || idx >= n) throw new Error('icode sparse index out of range')
      indices.push(idx)
      pos = idx + 1
    }
    const vals = cur.take(outCnt)
    const out = Buffer.alloc(n, dominant)
    for (let i = 0; i < outCnt; i += 1) {
      if (vals[i] === dominant) throw new Error('icode sparse outlier equals dominant')
      out[indices[i]] = vals[i]
    }
    return out
  }
  throw new Error(`unsupported icode byte packing mode ${mode}`)
}

const unpackU64Array = (cur, n) => {
  if (n === 0) return []
  const readOne = () => cur.readU64LE()
  if (n < 8) {
    if (n >= 2) {
      const mode = cur.byte()
      if (mode === 0) return Array.from({ length: n }, readOne)
      if (mode === 2) return Array.from({ length: n }, () => 0n)
      if (mode === 1) {
        const base = readOne()
        return Array.from({ length: n }, () => base)
      }
      if (mode === 3) {
        const bytes = cur.take(n)
        return Array.from(bytes, (b) => BigInt(b))
      }
      throw new Error(`unsupported icode short int mode ${mode}`)
    }
    return Array.from({ length: n }, readOne)
  }
  throw new Error(`unsupported icode u64 array count ${n}`)
}

const unpackU32Array = (cur, n) => {
  if (n === 0) return []
  const readOne = () => cur.readU32LE()
  if (n < 8) {
    if (n >= 2) {
      const mode = cur.byte()
      if (mode === 0) return Array.from({ length: n }, readOne)
      if (mode === 2) return Array.from({ length: n }, () => 0)
      if (mode === 1) {
        const base = readOne()
        return Array.from({ length: n }, () => base)
      }
      if (mode === 3) {
        const bytes = cur.take(n)
        return Array.from(bytes, (b) => b)
      }
      throw new Error(`unsupported icode short u32 mode ${mode}`)
    }
    return Array.from({ length: n }, readOne)
  }
  const mode = cur.byte()
  if (mode === 0) return Array.from({ length: n }, readOne)
  if (mode === 1) {
    const base = readOne()
    return Array.from({ length: n }, () => base)
  }
  const x = mode - 2
  const w = Math.floor(x / 2) + 1
  if (w > 4) throw new Error(`invalid icode u32 planar width ${w}`)
  const base = (x & 1) === 1 ? readOne() : 0
  const planes = Array.from({ length: w }, () => unpackBytes(cur, n))
  const out = []
  for (let i = 0; i < n; i += 1) {
    let delta = 0
    for (let k = 0; k < w; k += 1) {
      delta |= planes[k][i] << (8 * k)
    }
    out.push((base + delta) >>> 0)
  }
  return out
}

const unpackLenCol = (cur, n) => {
  const small = unpackBytes(cur, n)
  let esc = 0
  for (let i = 0; i < n; i += 1) {
    if (small[i] === 255) esc += 1
  }
  const large = esc > 0 ? unpackU64Array(cur, esc) : []
  let largeIdx = 0
  const lengths = []
  for (let i = 0; i < n; i += 1) {
    if (small[i] < 255) {
      lengths.push(small[i])
    } else {
      const val = Number(large[largeIdx])
      largeIdx += 1
      if (!Number.isSafeInteger(val) || val < 255) throw new Error('invalid icode large string len')
      lengths.push(val)
    }
  }
  return lengths
}

const unpackStrCol = (cur, n) => {
  if (n === 0) return []
  const mode = cur.byte()
  if (mode === 0) {
    const lengths = unpackLenCol(cur, n)
    return lengths.map((len) => textDecoder.decode(cur.take(len)))
  }
  if (mode === 1) {
    const k = cur.byte() + 1
    if (k > n) throw new Error('invalid icode dict cardinality')
    const lengths = unpackLenCol(cur, k)
    const entries = lengths.map((len) => textDecoder.decode(cur.take(len)))
    if (k === 1) return Array.from({ length: n }, () => entries[0])
    const ids = unpackBytes(cur, n)
    return Array.from(ids, (id) => {
      if (id >= k) throw new Error('icode dict index out of bounds')
      return entries[id]
    })
  }
  throw new Error(`unsupported icode string mode ${mode}`)
}

const unpackBool = (cur) => {
  const b = cur.byte()
  if (b > 1) throw new Error('invalid icode bool byte')
  return b === 1
}

const packU32LE = (out, val) => {
  const v = Number(val) >>> 0
  out.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff)
}

const packU64LE = (out, val) => {
  let v = BigInt(val)
  if (v < 0n || v > 0xffff_ffff_ffff_ffffn) {
    throw new RangeError(`u64 out of range: ${val}`)
  }
  for (let i = 0; i < 8; i += 1) {
    out.push(Number(v & 0xffn))
    v >>= 8n
  }
}

const packRawBytes = (out, bytes) => {
  if (bytes.length >= 8) out.push(0)
  for (const b of bytes) out.push(b)
}

const packSingleLen = (out, len) => {
  if (len < 255) {
    out.push(len)
  } else {
    out.push(255)
    packU64LE(out, len)
  }
}

const packSingleString = (out, text) => {
  const bytes = textEncoder.encode(String(text))
  out.push(0)
  packSingleLen(out, bytes.length)
  for (const b of bytes) out.push(b)
}

const packU32Slice = (out, values) => {
  const n = values.length
  if (n === 0) return
  if (n === 1) {
    packU32LE(out, values[0])
    return
  }
  if (n >= 8) {
    out.push(0)
  } else {
    out.push(0)
  }
  for (const v of values) packU32LE(out, v)
}

const packLenSlice = (out, lengths) => {
  const n = lengths.length
  if (n === 0) return
  if (n >= 8) out.push(0)
  const large = []
  for (const len of lengths) {
    if (len < 255) {
      out.push(len)
    } else {
      out.push(255)
      large.push(BigInt(len))
    }
  }
  if (large.length > 0) {
    if (large.length >= 2) out.push(0)
    for (const v of large) packU64LE(out, v)
  }
}

const packStringSlice = (out, strings) => {
  const n = strings.length
  if (n === 0) return
  if (n === 1) {
    packSingleString(out, strings[0])
    return
  }
  const encoded = strings.map((s) => textEncoder.encode(String(s)))
  out.push(0)
  packLenSlice(
    out,
    encoded.map((b) => b.length)
  )
  for (const bytes of encoded) {
    for (const b of bytes) out.push(b)
  }
}

const finalizeIcodeFrame = (payload, metaNodes) => {
  const out = [...payload]
  if (metaNodes.length === 0) {
    out.push(0)
    return Buffer.from(out)
  }
  const metaBytes = []
  for (const node of metaNodes) {
    const flag = ((node.writeLen ? 1 : 0) << 1) | (node.childLen > 0 ? 1 : 0)
    pushVarU64(metaBytes, (BigInt(node.fieldN) << 2n) | BigInt(flag))
    if (node.writeLen) pushVarU64(metaBytes, node.payloadLen)
    if (node.childLen > 0) pushVarU64(metaBytes, node.childLen)
  }
  const metaLen = metaBytes.length
  for (const b of metaBytes) out.push(b)
  const trailer = []
  pushVarU64(trailer, metaLen)
  trailer.reverse()
  for (const b of trailer) out.push(b)
  return Buffer.from(out)
}

// Encodes a 4-byte little-endian length-prefixed UDS frame (`anydb_admin_proto::encode_uds_frame`).
export const encodeUdsFrame = (payload) => {
  const raw = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  if (raw.length === 0 || raw.length > MAX_UDS_FRAME_BYTE) {
    throw new Error(
      `admin uds frame length ${raw.length} out of bounds (1..=${MAX_UDS_FRAME_BYTE})`
    )
  }
  const frame = Buffer.allocUnsafe(UDS_FRAME_LEN_PREFIX_BYTE + raw.length)
  frame.writeUInt32LE(raw.length, 0)
  raw.copy(frame, UDS_FRAME_LEN_PREFIX_BYTE)
  return frame
}

// Decodes and validates a 4-byte little-endian UDS length prefix (`anydb_admin_proto::decode_uds_frame_len`).
export const decodeUdsFrameLen = (hdr) => {
  const buf = Buffer.isBuffer(hdr) ? hdr : Buffer.from(hdr)
  if (buf.length !== UDS_FRAME_LEN_PREFIX_BYTE) {
    throw new Error(
      `expected ${UDS_FRAME_LEN_PREFIX_BYTE}-byte UDS frame header, got ${buf.length}`
    )
  }
  const len = buf.readUInt32LE(0)
  if (len === 0 || len > MAX_UDS_FRAME_BYTE) {
    throw new Error(`admin uds frame length ${len} out of bounds (1..=${MAX_UDS_FRAME_BYTE})`)
  }
  return len
}

export const decodeAdminUdsChallenge = (payload) => {
  const raw = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  if (raw.length === 0 || raw.length > MAX_UDS_FRAME_BYTE) {
    throw new Error('admin uds challenge payload exceeded bounds')
  }
  const { buf, meta } = openIcodeFrame(raw)
  const root = new IcodeCursor(buf, meta)
  const { sub, fieldN } = root.node(2)
  const nonce = unpackBytes(sub, ADMIN_CHALLENGE_NONCE_LEN)
  const tsMs = sub.readU64LE()
  sub.finishNode(fieldN, 2)
  root.finish()
  return { nonce: new Uint8Array(nonce), ts_ms: tsMs }
}

export const encodeAdminUdsChallenge = ({ nonce, ts_ms }) => {
  const nonceBytes = Buffer.from(nonce)
  if (nonceBytes.length !== ADMIN_CHALLENGE_NONCE_LEN) {
    throw new Error(`challenge nonce must be ${ADMIN_CHALLENGE_NONCE_LEN} bytes`)
  }
  const payload = []
  packRawBytes(payload, nonceBytes)
  packU64LE(payload, ts_ms)
  return finalizeIcodeFrame(payload, [
    { fieldN: 2, writeLen: false, payloadLen: payload.length, childLen: 0 }
  ])
}

export const decodeAdminUdsResponse = (payload) => {
  const raw = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  if (raw.length === 0 || raw.length > MAX_UDS_FRAME_BYTE) {
    throw new Error('admin uds response payload exceeded bounds')
  }
  const { buf, meta } = openIcodeFrame(raw)
  const root = new IcodeCursor(buf, meta)
  const { sub, fieldN } = root.node(2)
  const ok = unpackBool(sub)
  const [message] = unpackStrCol(sub, 1)
  let apiToken = null
  if (fieldN >= 3) {
    const hasToken = unpackBool(sub)
    if (hasToken) {
      ;[apiToken] = unpackStrCol(sub, 1)
    }
  }
  sub.finishNode(fieldN, 3)
  root.finish()
  return { ok, message, api_token: apiToken }
}

export const encodeAdminUdsResponse = ({ ok, message, api_token = null }) => {
  const payload = []
  payload.push(ok ? 1 : 0)
  packSingleString(payload, message ?? '')
  if (api_token !== null && api_token !== undefined) {
    payload.push(1)
    packSingleString(payload, api_token)
  } else {
    payload.push(0)
  }
  return finalizeIcodeFrame(payload, [
    { fieldN: 3, writeLen: false, payloadLen: payload.length, childLen: 0 }
  ])
}

const REQUEST_VARIANTS = {
  Init: 0,
  RecoverRoot: 1,
  CacheStats: 2,
  CacheResize: 3,
  WitnessStatus: 4,
  WitnessAddCandidate: 5,
  WitnessBeginReconfig: 6
}

export const encodeAdminUdsRequest = (req) => {
  const kind = req?.kind
  const tag = REQUEST_VARIANTS[kind]
  if (tag === undefined) {
    throw new Error(`unsupported AdminUdsRequest kind: ${String(kind)}`)
  }
  const payload = [tag]
  const vPayload = []
  let vFieldN = 0

  if (kind === 'Init') {
    vFieldN = 3
    packSingleString(vPayload, req.admin_user)
    packSingleString(vPayload, req.password)
    packU64LE(vPayload, req.engine_mask ?? 0xffff_ffff_ffff_ffffn)
  } else if (kind === 'RecoverRoot') {
    vFieldN = 5
    const nonceBytes = Buffer.from(req.nonce)
    const sigBytes = Buffer.from(req.signature)
    if (nonceBytes.length !== ADMIN_CHALLENGE_NONCE_LEN) {
      throw new Error(`recover nonce must be ${ADMIN_CHALLENGE_NONCE_LEN} bytes`)
    }
    if (sigBytes.length !== 32) {
      throw new Error('recover signature must be 32 bytes')
    }
    packRawBytes(vPayload, nonceBytes)
    packU64LE(vPayload, req.ts_ms)
    packSingleString(vPayload, req.admin_user)
    packSingleString(vPayload, req.new_password)
    packRawBytes(vPayload, sigBytes)
  } else if (kind === 'CacheStats') {
    vFieldN = 0
  } else if (kind === 'CacheResize') {
    vFieldN = 1
    packU64LE(vPayload, req.mem_max_byte)
  } else if (kind === 'WitnessStatus') {
    vFieldN = 0
  } else if (kind === 'WitnessAddCandidate') {
    vFieldN = 2
    packU32LE(vPayload, req.node_id)
    packSingleString(vPayload, req.addr)
  } else if (kind === 'WitnessBeginReconfig') {
    vFieldN = 2
    const voters = (req.voters ?? []).map((v) => Number(v) >>> 0)
    const candidates = (req.candidates ?? []).map((entry) =>
      Array.isArray(entry)
        ? [Number(entry[0]) >>> 0, String(entry[1])]
        : [Number(entry.node_id) >>> 0, String(entry.addr)]
    )
    packSingleLen(vPayload, voters.length)
    packU32Slice(vPayload, voters)
    packSingleLen(vPayload, candidates.length)
    packU32Slice(
      vPayload,
      candidates.map(([id]) => id)
    )
    packStringSlice(
      vPayload,
      candidates.map(([, addr]) => addr)
    )
  }

  for (const b of vPayload) payload.push(b)
  const vNode = {
    fieldN: vFieldN,
    writeLen: vPayload.length > 0,
    payloadLen: vPayload.length,
    childLen: 0
  }
  const vMetaLen = []
  const vFlag = ((vNode.writeLen ? 1 : 0) << 1) | 0
  pushVarU64(vMetaLen, (BigInt(vNode.fieldN) << 2n) | BigInt(vFlag))
  if (vNode.writeLen) pushVarU64(vMetaLen, vNode.payloadLen)

  return finalizeIcodeFrame(payload, [
    {
      fieldN: 7,
      writeLen: false,
      payloadLen: payload.length,
      childLen: vMetaLen.length
    },
    vNode
  ])
}

export const decodeAdminUdsRequest = (payload) => {
  const raw = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  if (raw.length === 0 || raw.length > MAX_UDS_FRAME_BYTE) {
    throw new Error('admin uds request payload exceeded bounds')
  }
  const { buf, meta } = openIcodeFrame(raw)
  const root = new IcodeCursor(buf, meta)
  const { sub: outer, fieldN: written } = root.node(0)
  const tag = outer.byte()
  if (tag >= 7) throw new Error(`unsupported AdminUdsRequest variant tag ${tag}`)

  let decoded
  if (tag === REQUEST_VARIANTS.Init) {
    const { sub, fieldN } = outer.node(3)
    const [admin_user] = unpackStrCol(sub, 1)
    const [password] = unpackStrCol(sub, 1)
    const engine_mask = sub.readU64LE()
    sub.finishNode(fieldN, 3)
    decoded = { kind: 'Init', admin_user, password, engine_mask }
  } else if (tag === REQUEST_VARIANTS.RecoverRoot) {
    const { sub, fieldN } = outer.node(5)
    const nonce = new Uint8Array(unpackBytes(sub, ADMIN_CHALLENGE_NONCE_LEN))
    const ts_ms = sub.readU64LE()
    const [admin_user] = unpackStrCol(sub, 1)
    const [new_password] = unpackStrCol(sub, 1)
    const signature = new Uint8Array(unpackBytes(sub, 32))
    sub.finishNode(fieldN, 5)
    decoded = { kind: 'RecoverRoot', nonce, ts_ms, admin_user, new_password, signature }
  } else if (tag === REQUEST_VARIANTS.CacheStats) {
    const { sub, fieldN } = outer.node(0)
    sub.finishNode(fieldN, 0)
    decoded = { kind: 'CacheStats' }
  } else if (tag === REQUEST_VARIANTS.CacheResize) {
    const { sub, fieldN } = outer.node(1)
    const mem_max_byte = sub.readU64LE()
    sub.finishNode(fieldN, 1)
    decoded = { kind: 'CacheResize', mem_max_byte }
  } else if (tag === REQUEST_VARIANTS.WitnessStatus) {
    const { sub, fieldN } = outer.node(0)
    sub.finishNode(fieldN, 0)
    decoded = { kind: 'WitnessStatus' }
  } else if (tag === REQUEST_VARIANTS.WitnessAddCandidate) {
    const { sub, fieldN } = outer.node(2)
    const node_id = sub.readU32LE()
    const [addr] = unpackStrCol(sub, 1)
    sub.finishNode(fieldN, 2)
    decoded = { kind: 'WitnessAddCandidate', node_id, addr }
  } else {
    const { sub, fieldN } = outer.node(2)
    const [voterLen] = unpackLenCol(sub, 1)
    const voters = unpackU32Array(sub, voterLen)
    const [candLen] = unpackLenCol(sub, 1)
    const candIds = unpackU32Array(sub, candLen)
    const candAddrs = unpackStrCol(sub, candLen)
    const candidates = candIds.map((id, idx) => [id, candAddrs[idx]])
    sub.finishNode(fieldN, 2)
    decoded = { kind: 'WitnessBeginReconfig', voters, candidates }
  }
  outer.finishNode(written, Math.min(written, 7))
  root.finish()
  return decoded
}

// Normalizes a node private key file buffer (`anydb_admin_proto::clean_node_private_key`).
export const cleanNodePrivateKey = (raw) => {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
  let cleaned = buf
  try {
    const text = textDecoder.decode(buf)
    cleaned = Buffer.from(text.trim(), 'utf8')
  } catch {
    // Non-UTF8 binary private key material is kept verbatim.
  }
  return cleaned.length > 0 ? new Uint8Array(cleaned) : null
}

// Builds canonical signing message for `recover-root` (`anydb_admin_proto::recover_signing_message`).
export const recoverSigningMessage = (nonce, tsMs, adminUser, newPassword) => {
  const nonceBytes = Buffer.from(nonce)
  if (nonceBytes.length !== ADMIN_CHALLENGE_NONCE_LEN) {
    throw new Error(`recover nonce must be ${ADMIN_CHALLENGE_NONCE_LEN} bytes`)
  }
  return Buffer.concat([
    Buffer.from('recover-root:', 'utf8'),
    nonceBytes,
    Buffer.from(`:${BigInt(tsMs).toString()}:${adminUser}:${newPassword}`, 'utf8')
  ])
}

// Computes raw HMAC-SHA256 signature for `AdminUdsRequest::RecoverRoot`.
export const signRecoverRequest = (nodeKey, nonce, tsMs, adminUser, newPassword) => {
  const keyBuf = Buffer.isBuffer(nodeKey) ? nodeKey : Buffer.from(nodeKey)
  if (keyBuf.length === 0) {
    throw new Error('node private key must not be empty')
  }
  const digestKey = createHash('sha256').update(keyBuf).digest()
  const msg = recoverSigningMessage(nonce, tsMs, adminUser, newPassword)
  return new Uint8Array(createHmac('sha256', digestKey).update(msg).digest())
}

// Validates local `0600` Unix domain socket permissions matching `uds_io.rs` and `bootstrap.rs`.
const assertAdminSocketMode = (socketPath) => {
  const st = lstatSync(socketPath)
  if (!st.isSocket()) {
    throw new Error(`admin endpoint \`${socketPath}\` is not a unix socket`)
  }
  const mode = st.mode & 0o777
  if (mode !== 0o600) {
    throw new Error(
      `admin socket \`${socketPath}\` must keep 0600 permissions, got ${mode.toString(8).padStart(4, '0')}`
    )
  }
}

// Executes one challenge-response exchange over a local `0600` admin Unix socket.
const exchangeAdminUds = (socketPath, buildRequest, { timeoutMs = DEFAULT_UDS_TIMEOUT_MS } = {}) =>
  new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    let buf = Buffer.alloc(0)
    let stage = 'challenge_hdr'
    let expectedLen = 0
    let challenge = null

    const socket = createConnection({ path: socketPath })
    const timer = setTimeout(() => {
      finishErr(new Error(`admin uds exchange timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    const cleanup = () => {
      clearTimeout(timer)
      socket.removeAllListeners()
      socket.destroy()
    }

    const finishOk = (value) => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise(value)
    }

    const finishErr = (err) => {
      if (settled) return
      settled = true
      cleanup()
      rejectPromise(err)
    }

    const pump = () => {
      try {
        for (;;) {
          if (stage === 'challenge_hdr' || stage === 'resp_hdr') {
            if (buf.length < UDS_FRAME_LEN_PREFIX_BYTE) return
            expectedLen = decodeUdsFrameLen(buf.subarray(0, UDS_FRAME_LEN_PREFIX_BYTE))
            buf = buf.subarray(UDS_FRAME_LEN_PREFIX_BYTE)
            stage = stage === 'challenge_hdr' ? 'challenge_body' : 'resp_body'
          } else if (stage === 'challenge_body') {
            if (buf.length < expectedLen) return
            const chPayload = buf.subarray(0, expectedLen)
            buf = buf.subarray(expectedLen)
            challenge = decodeAdminUdsChallenge(chPayload)
            const req = typeof buildRequest === 'function' ? buildRequest(challenge) : buildRequest
            const reqFrame = encodeUdsFrame(encodeAdminUdsRequest(req))
            stage = 'resp_hdr'
            socket.write(reqFrame)
          } else if (stage === 'resp_body') {
            if (buf.length < expectedLen) return
            const respPayload = buf.subarray(0, expectedLen)
            buf = buf.subarray(expectedLen)
            const resp = decodeAdminUdsResponse(respPayload)
            finishOk({ ...resp, challenge })
            return
          }
        }
      } catch (err) {
        finishErr(err)
      }
    }

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, Buffer.from(chunk)])
      pump()
    })
    socket.on('error', (err) => finishErr(err))
    socket.on('end', () => {
      if (!settled) finishErr(new Error('admin uds closed before response'))
    })
    socket.on('close', () => {
      if (!settled) finishErr(new Error('admin uds closed before response'))
    })
  })

// Extracts an `adb1.*` token from either raw text or `anydb.token_new` JSONB payload.
const extractMintedToken = (raw) => {
  if (raw && typeof raw === 'object' && typeof raw.token === 'string') {
    return raw.token.trim()
  }
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('adb1.')) return trimmed
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed)
      return typeof parsed?.token === 'string' ? parsed.token.trim() : null
    } catch {
      return null
    }
  }
  return trimmed
}

const PROTECTED_PATH_RE = /^\/(?:etc\/anydb|opt|var\/lib\/anydb|dev\/anydb)(?:\/|$)/,
  EXIT_LOG_TAIL_BYTES = 2048,
  EXIT_LOG_TAIL_LINES = 30

// Quotes a value as one literal POSIX shell argument, escaping single quotes.
export const shellQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Reads at most the trailing `maxBytes` / `maxLines` from a daemon log file.
const readLogTail = (logPath, maxBytes = EXIT_LOG_TAIL_BYTES, maxLines = EXIT_LOG_TAIL_LINES) => {
  if (!logPath || !existsSync(logPath)) return ''
  let fd
  try {
    const size = statSync(logPath).size
    if (size <= 0) return ''
    const start = Math.max(0, size - maxBytes),
      len = size - start,
      buf = Buffer.allocUnsafe(len)
    fd = openSync(logPath, 'r')
    const read = readSync(fd, buf, 0, len, start)
    return buf
      .subarray(0, read)
      .toString('utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-maxLines)
      .join('\n')
      .trim()
  } catch {
    return ''
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors after read failure.
      }
    }
  }
}

// Guards against unsafe paths or host system services.
const assertSafePath = (path) => {
  if (typeof path !== 'string' || path.trim() === '') {
    throw new Error(`refusing operation on empty path: ${String(path)}`)
  }
  const abs = resolve(path)
  if (abs === '/' || PROTECTED_PATH_RE.test(abs)) {
    throw new Error(`refusing operation on protected host path: ${path}`)
  }
}

// Validates the full 9-field WitnessStatus contract shared by HTTP `/api/v1/witness/status`
// and local `0600` admin UDS `WitnessStatus` (`anydb/app/srv/src/server/node_witness/relay.rs`).
export const assertWitnessStatus = (st, nodeId = null) => {
  if (!st || typeof st !== 'object' || Array.isArray(st)) {
    throw new Error(`invalid witness status from node ${nodeId}`)
  }
  if (typeof st.self_id !== 'number' || !Number.isInteger(st.self_id) || st.self_id < 1) {
    throw new Error(`invalid witness status from node ${nodeId}: missing numeric self_id`)
  }
  if (nodeId !== null && nodeId !== undefined && st.self_id !== nodeId) {
    throw new Error(`witness status node mismatch on ${nodeId}: got self_id=${st.self_id}`)
  }
  if (
    !Array.isArray(st.member_li) ||
    st.member_li.length === 0 ||
    st.member_li.some((id) => typeof id !== 'number' || !Number.isInteger(id) || id < 1)
  ) {
    throw new Error(`invalid witness status from node ${nodeId}: missing member_li`)
  }
  if (
    !Array.isArray(st.comm_peer_li) ||
    st.comm_peer_li.some((id) => typeof id !== 'number' || !Number.isInteger(id) || id < 1)
  ) {
    throw new Error(`invalid witness status from node ${nodeId}: missing comm_peer_li`)
  }
  if (typeof st.fenced !== 'boolean') {
    throw new Error(`invalid witness status from node ${nodeId}: missing boolean fenced`)
  }
  if (
    st.committed_slot !== null &&
    (typeof st.committed_slot !== 'number' ||
      !Number.isInteger(st.committed_slot) ||
      st.committed_slot < 0)
  ) {
    throw new Error(`invalid witness status from node ${nodeId}: invalid committed_slot`)
  }
  if (typeof st.term !== 'number' || !Number.isInteger(st.term) || st.term < 0) {
    throw new Error(`invalid witness status from node ${nodeId}: missing numeric term`)
  }
  if (
    typeof st.member_epoch !== 'number' ||
    !Number.isInteger(st.member_epoch) ||
    st.member_epoch < 0
  ) {
    throw new Error(`invalid witness status from node ${nodeId}: missing numeric member_epoch`)
  }
  if (typeof st.local_addr !== 'string' || st.local_addr.trim() === '') {
    throw new Error(`invalid witness status from node ${nodeId}: missing local_addr`)
  }
  if (
    !Array.isArray(st.local_addr_li) ||
    st.local_addr_li.length === 0 ||
    st.local_addr_li.some((addr) => typeof addr !== 'string' || addr.trim() === '')
  ) {
    throw new Error(`invalid witness status from node ${nodeId}: missing local_addr_li`)
  }
  return st
}

export class ClusterDriver {
  constructor({
    topology,
    mode = 'local',
    bin = 'anydbd',
    compactBin = 'anydb-compactd',
    anydbCliBin = 'anydb',
    adminToken = null,
    pgUser = null,
    pgPassword = null,
    dockerImage = 'anydb/chaos:latest',
    dockerProject = null,
    sshTargets = {},
    compactorSshTargets = {},
    spawnFn = null,
    execSyncFn = null,
    fetchFn = null,
    pgQueryFn = null,
    pgConnectFn = null,
    sleepFn = null,
    dataPlane = null
  }) {
    if (!MODE_LI.includes(mode)) {
      throw new Error(`unsupported driver mode ${JSON.stringify(mode)}`)
    }
    this.topology = topology
    this.mode = mode
    this.bin = bin
    this.compactBin = compactBin
    this.anydbCliBin = anydbCliBin
    this.adminToken = adminToken ?? null
    this._mintedToken = null
    this._mintPromise = null
    const raw_pg_user = pgUser ?? process.env.ANYDB_INIT_USER ?? DEFAULT_INIT_USER
    this.pgUser = raw_pg_user.includes('@') ? raw_pg_user.split('@')[0] : raw_pg_user
    this.pgLoginUser = raw_pg_user.includes('@') ? raw_pg_user : `${raw_pg_user}@root`
    this.pgPassword =
      pgPassword ??
      process.env.ANYDB_INIT_PASSWORD ??
      process.env.ANYDB_POSTGRESQL_PASSWORD ??
      DEFAULT_INIT_PASSWORD
    this.dockerImage = dockerImage
    this.dockerProject = dockerProject ?? `anydb-chaos-${topology.keyspacePrefix}`
    this.sshTargets = sshTargets ?? {}
    this.compactorSshTargets = compactorSshTargets ?? {}
    this.spawnFn = spawnFn ?? ((cmd, opts) => Bun.spawn(cmd, opts))
    this.execSyncFn = execSyncFn ?? ((cmd, opts) => Bun.spawnSync(cmd, opts))
    this.fetchFn = fetchFn ?? ((url, init) => fetch(url, init))
    this.pgQueryFn = pgQueryFn
    this.pgConnectFn = pgConnectFn ?? pgConnect
    this.sleepFn = sleepFn ?? sleepMs
    this.dataPlane = dataPlane

    this.procs = new Map()
    this.bootIds = new Map()
    this.processExits = []
    this.detachedDisks = new Map()
    this.ownedContainers = new Set()
    this.remotePids = new Map()
    this.remoteWorkDirs = new Map()
    this.cleaned = false
    this.logDir = join(topology.rootDir, 'logs')
  }

  _sshTarget(spec) {
    if (spec.role === 'compact') {
      const compactorTarget =
        (spec.hostId ? this.compactorSshTargets[spec.hostId] : undefined) ??
        this.compactorSshTargets[spec.bindIp]
      if (compactorTarget !== undefined) return compactorTarget
    }
    return (
      (spec.hostId ? this.sshTargets[spec.hostId] : undefined) ??
      this.sshTargets[spec.bindIp] ??
      spec.bindIp
    )
  }

  _trackRemoteDir(target, dir) {
    if (!dir) return
    assertSafePath(dir)
    let set = this.remoteWorkDirs.get(target)
    if (!set) {
      set = new Set()
      this.remoteWorkDirs.set(target, set)
    }
    set.add(dir)
  }

  _cleanupSshRemoteDirs() {
    for (const [target, dirSet] of this.remoteWorkDirs.entries()) {
      const dirs = [...dirSet]
      if (dirs.length === 0) continue
      for (const dir of dirs) {
        assertSafePath(dir)
      }
      this.execSyncFn([
        'ssh',
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=5',
        target,
        `rm -rf -- ${dirs.map(shellQuote).join(' ')}`
      ])
    }
  }

  // Returns the descriptor for a node or compactor id.
  getSpec(nodeId) {
    const hit =
      this.topology.nodes.find((n) => n.nodeId === nodeId) ??
      this.topology.compactors.find((c) => c.nodeId === nodeId)
    if (!hit) throw new Error(`unknown cluster nodeId ${nodeId}`)
    return hit
  }

  // Lists currently running data/witness nodes (`anydbd`).
  runningNodes() {
    return this.topology.nodes.filter((n) => {
      const handle = this.procs.get(n.nodeId)
      return handle && handle.alive
    })
  }

  // Lists currently running stateless compactor daemons.
  runningCompactors() {
    return this.topology.compactors.filter((c) => {
      const handle = this.procs.get(c.nodeId)
      return handle && handle.alive
    })
  }

  // Starts all data/witness nodes and stateless compactors cleanly.
  async startAll({ waitReady = true, timeoutMs = DEFAULT_READY_TIMEOUT_MS } = {}) {
    mkdirSync(this.logDir, { recursive: true })
    for (const node of this.topology.nodes) {
      await this.startNode(node.nodeId, { waitReady: false })
    }
    for (const comp of this.topology.compactors) {
      await this.startNode(comp.nodeId, { waitReady: false })
    }
    if (waitReady) {
      for (const node of this.topology.nodes) {
        await this.waitReady(node.nodeId, timeoutMs)
      }
      for (const comp of this.topology.compactors) {
        await this.waitReady(comp.nodeId, timeoutMs)
      }
    }
  }

  // Launches a single `anydbd` or `anydb-compactd` instance by nodeId.
  async startNode(nodeId, { waitReady = true, timeoutMs = DEFAULT_READY_TIMEOUT_MS } = {}) {
    const spec = this.getSpec(nodeId)
    assertSafePath(spec.confDir)
    assertSafePath(spec.dataDir)
    if (spec.diskDir) assertSafePath(spec.diskDir)
    if (spec.compactWorkDir) assertSafePath(spec.compactWorkDir)
    if (this.procs.get(nodeId)?.alive) {
      throw new Error(`node ${nodeId} is already running`)
    }

    const next_boot = (this.bootIds.get(nodeId) ?? nodeId * 100) + 1
    this.bootIds.set(nodeId, next_boot)
    mkdirSync(this.logDir, { recursive: true })
    const log_path = join(this.logDir, `${spec.role}-${nodeId}-${next_boot}.log`)

    let handle
    if (this.mode === 'local') {
      handle = this._spawnLocal(spec, log_path, next_boot)
    } else if (this.mode === 'docker') {
      handle = this._spawnDocker(spec, log_path, next_boot)
    } else {
      handle = this._spawnSsh(spec, log_path, next_boot)
    }
    this.procs.set(nodeId, handle)
    if (waitReady) {
      await this.waitReady(nodeId, timeoutMs)
    }
    return handle
  }

  _spawnLocal(spec, log_path, boot_id) {
    const bin = spec.role === 'compact' ? this.compactBin : this.bin,
      fd = openSync(log_path, 'a'),
      env = {
        ...process.env,
        ANYDB_CONF_DIR: spec.confDir,
        ANYDB_POSTGRESQL_PASSWORD: this.pgPassword
      }
    delete env.ANYDB_ADMIN_TOKEN
    if (spec.role !== 'compact') {
      env.ANYDB_INIT_USER = this.pgUser
      env.ANYDB_INIT_PASSWORD = this.pgPassword
    }
    let ready_file = null
    if (spec.role === 'compact') {
      ready_file = join(spec.dataDir, 'ready.flag')
      rmSync(ready_file, { force: true })
      env.ANYDB_READY_FILE = ready_file
    }
    const child = this.spawnFn([bin, '--conf-dir', spec.confDir], {
      env,
      stdout: fd,
      stderr: fd
    })
    closeSync(fd)

    const handle = {
      nodeId: spec.nodeId,
      role: spec.role,
      bootId: boot_id,
      mode: 'local',
      logPath: log_path,
      readyFile: ready_file,
      child,
      alive: true,
      exitPromise: null
    }
    handle.exitPromise = Promise.resolve(child.exited).then((code) => {
      handle.alive = false
      return code
    })
    return handle
  }

  _spawnDocker(spec, log_path, boot_id) {
    assertSafePath(spec.confDir)
    assertSafePath(spec.dataDir)
    const container = `${this.dockerProject}-${spec.role}-${spec.nodeId}`,
      entrypoint =
        spec.role === 'compact' ? '/usr/local/bin/anydb-compactd' : '/usr/local/bin/anydbd',
      extra_env = [],
      extra_mounts = []
    if (spec.diskDir) {
      assertSafePath(spec.diskDir)
      extra_mounts.push('-v', `${spec.diskDir}:${spec.diskDir}`)
    }
    if (spec.compactWorkDir) {
      assertSafePath(spec.compactWorkDir)
      extra_mounts.push('-v', `${spec.compactWorkDir}:${spec.compactWorkDir}`)
    }
    if (spec.role !== 'compact') {
      extra_env.push(
        '-e',
        `ANYDB_INIT_USER=${this.pgUser}`,
        '-e',
        `ANYDB_INIT_PASSWORD=${this.pgPassword}`
      )
    }
    let ready_file = null
    if (spec.role === 'compact') {
      ready_file = join(spec.dataDir, 'ready.flag')
      rmSync(ready_file, { force: true })
      extra_env.push('-e', `ANYDB_READY_FILE=${ready_file}`)
    }
    this.execSyncFn(['docker', 'rm', '-f', container])
    const res = this.execSyncFn([
      'docker',
      'run',
      '-d',
      '--name',
      container,
      '--network',
      'host',
      '-e',
      `ANYDB_POSTGRESQL_PASSWORD=${this.pgPassword}`,
      ...extra_env,
      '-v',
      `${spec.confDir}:/etc/anydb:ro`,
      '-v',
      `${spec.dataDir}:${spec.dataDir}:rw`,
      ...extra_mounts,
      '--entrypoint',
      entrypoint,
      this.dockerImage,
      '--conf-dir',
      '/etc/anydb'
    ])
    if (res.exitCode !== 0) {
      throw new Error(
        `docker run ${container} failed (${res.exitCode}): ${res.stderr?.toString() ?? ''}`
      )
    }
    this.ownedContainers.add(container)
    return {
      nodeId: spec.nodeId,
      role: spec.role,
      bootId: boot_id,
      mode: 'docker',
      container,
      logPath: log_path,
      readyFile: ready_file,
      alive: true
    }
  }

  _spawnSsh(spec, log_path, boot_id) {
    const target = this._sshTarget(spec),
      bin = spec.role === 'compact' ? this.compactBin : this.bin,
      pid_file = join(spec.dataDir, `${spec.role}-${spec.nodeId}.pid`),
      ready_file = spec.role === 'compact' ? join(spec.dataDir, 'ready.flag') : null,
      remote_dirs = [
        ...new Set(
          [spec.confDir, spec.dataDir, spec.diskDir, spec.compactWorkDir, this.logDir].filter(
            Boolean
          )
        )
      ]

    assertSafePath(log_path)
    for (const dir of remote_dirs) {
      this._trackRemoteDir(target, dir)
    }
    if (this.topology.rootDir) {
      this._trackRemoteDir(target, this.topology.rootDir)
    }

    const mkdir_res = this.execSyncFn([
      'ssh',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=5',
      target,
      `mkdir -p ${remote_dirs.map(shellQuote).join(' ')}`
    ])
    if (mkdir_res.exitCode !== 0) {
      throw new Error(
        `ssh start on ${target} failed during remote mkdir (${mkdir_res.exitCode}): ${mkdir_res.stderr?.toString() ?? ''}`
      )
    }

    if (existsSync(spec.confDir)) {
      const tar_res = this.execSyncFn(['tar', '-cf', '-', '-C', spec.confDir, '.'])
      if (tar_res.exitCode !== 0) {
        throw new Error(
          `ssh start on ${target} failed packing confDir ${spec.confDir} (${tar_res.exitCode}): ${tar_res.stderr?.toString() ?? ''}`
        )
      }
      const sync_res = this.execSyncFn(
        [
          'ssh',
          '-o',
          'BatchMode=yes',
          '-o',
          'ConnectTimeout=5',
          target,
          `tar -xf - -C ${shellQuote(spec.confDir)}`
        ],
        { stdin: tar_res.stdout }
      )
      if (sync_res.exitCode !== 0) {
        throw new Error(
          `ssh start on ${target} failed syncing confDir ${spec.confDir} (${sync_res.exitCode}): ${sync_res.stderr?.toString() ?? ''}`
        )
      }
    }

    const ready_prefix = ready_file
        ? `rm -f ${shellQuote(ready_file)}; ANYDB_READY_FILE=${shellQuote(ready_file)} `
        : '',
      init_prefix =
        spec.role !== 'compact'
          ? `ANYDB_INIT_USER=${shellQuote(this.pgUser)} ANYDB_INIT_PASSWORD=${shellQuote(this.pgPassword)} `
          : '',
      remote_cmd =
        `${ready_prefix}${init_prefix}` +
        `ANYDB_POSTGRESQL_PASSWORD=${shellQuote(this.pgPassword)} ` +
        `nohup ${shellQuote(bin)} --conf-dir ${shellQuote(spec.confDir)} >${shellQuote(log_path)} 2>&1 & ` +
        `echo $! >${shellQuote(pid_file)}`
    const res = this.execSyncFn([
      'ssh',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=5',
      target,
      remote_cmd
    ])
    if (res.exitCode !== 0) {
      throw new Error(
        `ssh start on ${target} failed (${res.exitCode}): ${res.stderr?.toString() ?? ''}`
      )
    }
    this.remotePids.set(spec.nodeId, { target, pidFile: pid_file })
    return {
      nodeId: spec.nodeId,
      role: spec.role,
      bootId: boot_id,
      mode: 'ssh',
      target,
      pidFile: pid_file,
      readyFile: ready_file,
      logPath: log_path,
      alive: true
    }
  }

  // Stops a node gracefully (`SIGTERM`) or kills it abruptly (`SIGKILL`),
  // recording its exit status for UL1_34 verification.
  async stopNode(nodeId, { kind = 'graceful', timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS } = {}) {
    const handle = this.procs.get(nodeId)
    if (!handle || !handle.alive) return null

    const signal = kind === 'kill' ? 'SIGKILL' : 'SIGTERM'
    let exit_code = 0,
      stderr_text = ''

    if (handle.mode === 'local') {
      handle.child.kill(signal)
      const outcome = await Promise.race([
        handle.exitPromise.then((code) => ({ done: true, code })),
        this.sleepFn(timeoutMs).then(() => ({ done: false, code: null }))
      ])
      if (!outcome.done) {
        handle.child.kill('SIGKILL')
        exit_code = await handle.exitPromise
        stderr_text = `graceful drain timed out after ${timeoutMs}ms`
      } else {
        exit_code = outcome.code ?? 0
      }
      if (existsSync(handle.logPath)) {
        stderr_text = await Bun.file(handle.logPath).text()
      }
    } else if (handle.mode === 'docker') {
      const cmd =
        kind === 'kill'
          ? ['docker', 'kill', '-s', 'SIGKILL', handle.container]
          : ['docker', 'stop', '-t', String(Math.ceil(timeoutMs / 1000)), handle.container]
      const res = this.execSyncFn(cmd)
      exit_code = res.exitCode ?? 0
      const log_res = this.execSyncFn(['docker', 'logs', handle.container])
      stderr_text = log_res.stderr?.toString() ?? ''
    } else {
      const run_remote = (cmd) =>
          this.execSyncFn(['ssh', '-o', 'BatchMode=yes', handle.target, cmd]),
        quoted_pid_file = shellQuote(handle.pidFile),
        send_signal = (sig) =>
          run_remote(
            `kill -s ${sig.replace(/^SIG/, '')} "$(cat ${quoted_pid_file})" 2>/dev/null || true`
          ),
        alive_cmd = `kill -0 "$(cat ${quoted_pid_file})" 2>/dev/null`,
        wait_remote_exit = async (limit_ms) => {
          const started = Date.now()
          let virtual_elapsed = 0
          for (;;) {
            const probe = run_remote(alive_cmd)
            if (probe.exitCode !== 0) return true
            const elapsed = Math.max(Date.now() - started, virtual_elapsed)
            if (elapsed >= limit_ms) return false
            const step = Math.min(DEFAULT_POLL_STEP_MS, Math.max(1, limit_ms - elapsed)),
              before = Date.now()
            await this.sleepFn(step)
            // Injected test sleepers may resolve without advancing wall time.
            if (Date.now() === before) virtual_elapsed += step
          }
        }
      send_signal(signal)
      const exited = await wait_remote_exit(timeoutMs)
      if (exited) {
        exit_code = kind === 'kill' ? 137 : 0
      } else if (kind === 'kill') {
        exit_code = 137
        stderr_text = `remote process did not exit after SIGKILL within ${timeoutMs}ms`
      } else {
        send_signal('SIGKILL')
        const killed = await wait_remote_exit(timeoutMs)
        exit_code = 137
        stderr_text = killed
          ? `graceful drain timed out after ${timeoutMs}ms; escalated to SIGKILL`
          : `graceful drain timed out after ${timeoutMs}ms; SIGKILL did not exit remote process`
      }
    }

    handle.alive = false
    this.dataPlane?.invalidateNode?.(nodeId)
    const record = {
      nodeId,
      role: handle.role,
      bootId: handle.bootId,
      kind,
      signal,
      exitCode: exit_code,
      stderr: stderr_text
    }
    this.processExits.push(record)
    return record
  }

  // Stops multiple nodes in parallel after sending all stop signals together
  // (respecting UL1_34 concurrent drain barrier semantics).
  async stopAllGraceful(timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS) {
    const active = [...this.procs.values()]
      .filter((h) => h.alive)
      .sort((a, b) => (a.role === 'compact' ? -1 : b.role === 'compact' ? 1 : 0))
    return Promise.all(active.map((h) => this.stopNode(h.nodeId, { kind: 'graceful', timeoutMs })))
  }

  // Simulates isolated disk removal inside the temporary topology workspace.
  async detachDisk(nodeId) {
    const spec = this.getSpec(nodeId)
    if (!spec.diskDir) {
      throw new Error(`node ${nodeId} has no isolated diskDir`)
    }
    assertSafePath(spec.diskDir)
    const detached_path = `${spec.diskDir}.detached`
    assertSafePath(detached_path)
    if (this.mode === 'ssh') {
      const target = this._sshTarget(spec),
        qDisk = shellQuote(spec.diskDir),
        qDetached = shellQuote(detached_path),
        remote_cmd = `if [ -e ${qDisk} ] && [ ! -e ${qDetached} ]; then mv ${qDisk} ${qDetached}; fi`
      this._trackRemoteDir(target, spec.diskDir)
      this._trackRemoteDir(target, detached_path)
      const res = this.execSyncFn([
        'ssh',
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=5',
        target,
        remote_cmd
      ])
      if (res.exitCode !== 0) {
        throw new Error(
          `ssh detachDisk on ${target} failed (${res.exitCode}): ${res.stderr?.toString() ?? ''}`
        )
      }
      this.detachedDisks.set(nodeId, {
        mode: 'ssh',
        target,
        diskDir: spec.diskDir,
        detachedPath: detached_path
      })
      return detached_path
    }
    if (existsSync(spec.diskDir)) {
      renameSync(spec.diskDir, detached_path)
    }
    this.detachedDisks.set(nodeId, {
      mode: this.mode,
      diskDir: spec.diskDir,
      detachedPath: detached_path
    })
    return detached_path
  }

  // Restores a previously detached isolated disk directory.
  async reattachDisk(nodeId) {
    const entry = this.detachedDisks.get(nodeId)
    if (!entry) return false
    assertSafePath(entry.diskDir)
    assertSafePath(entry.detachedPath)
    if (this.mode === 'ssh' || entry.mode === 'ssh') {
      const target = entry.target ?? this._sshTarget(this.getSpec(nodeId)),
        qDisk = shellQuote(entry.diskDir),
        qDetached = shellQuote(entry.detachedPath),
        remote_cmd = `if [ -e ${qDetached} ] && [ ! -e ${qDisk} ]; then mv ${qDetached} ${qDisk}; fi`
      const res = this.execSyncFn([
        'ssh',
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=5',
        target,
        remote_cmd
      ])
      if (res.exitCode !== 0) {
        throw new Error(
          `ssh reattachDisk on ${target} failed (${res.exitCode}): ${res.stderr?.toString() ?? ''}`
        )
      }
      this.detachedDisks.delete(nodeId)
      return true
    }
    if (existsSync(entry.detachedPath) && !existsSync(entry.diskDir)) {
      renameSync(entry.detachedPath, entry.diskDir)
    }
    this.detachedDisks.delete(nodeId)
    return true
  }

  // Mints a root cluster-admin `adb1.*` token via PG SQL using `anydb.token_new`.
  async _queryMintToken(spec) {
    if (this.pgQueryFn) {
      const res = await this.pgQueryFn({
        nodeId: spec.nodeId,
        host: spec.bindIp,
        port: spec.pgPort,
        user: this.pgLoginUser,
        password: this.pgPassword,
        database: 'postgres',
        sql: MINT_TOKEN_SQL
      })
      if (typeof res === 'string') return extractMintedToken(res)
      if (res?.error) {
        throw new Error(`PG token_new failed: ${res.error.message || res.error.code}`)
      }
      const raw = res?.row_li?.[0]?.[0] ?? res?.token ?? res
      return extractMintedToken(raw)
    }
    const client = await this.pgConnectFn({
      host: spec.bindIp,
      port: spec.pgPort,
      user: this.pgLoginUser,
      password: this.pgPassword,
      database: 'postgres',
      raw_rows: true
    })
    try {
      const res = await client.query(MINT_TOKEN_SQL)
      if (res.error) {
        throw new Error(`PG token_new failed: ${res.error.message || res.error.code}`)
      }
      return extractMintedToken(res.row_li?.[0]?.[0] ?? null)
    } finally {
      client.close()
    }
  }

  // Ensures a cached `adb1.*` Bearer token is available, minting via PG if needed.
  async mintAdminToken(nodeId = null) {
    if (this._mintedToken) return this._mintedToken
    if (this._mintPromise) return this._mintPromise
    this._mintPromise = (async () => {
      const candidates = []
      if (nodeId !== null && nodeId !== undefined) {
        const primary = this.getSpec(nodeId)
        if (primary.role !== 'compact' && primary.pgPort) {
          candidates.push(primary)
        }
      }
      for (const node of this.runningNodes()) {
        if (!candidates.some((c) => c.nodeId === node.nodeId) && node.pgPort) {
          candidates.push(node)
        }
      }
      if (candidates.length === 0) {
        for (const node of this.topology.nodes) {
          if (!candidates.some((c) => c.nodeId === node.nodeId) && node.pgPort) {
            candidates.push(node)
          }
        }
      }
      if (candidates.length === 0) {
        throw new Error('no anydbd node with pgPort available to mint adb1 admin token')
      }
      let last_err = null
      for (const spec of candidates) {
        try {
          const token = await this._queryMintToken(spec)
          if (typeof token !== 'string' || !token.startsWith('adb1.')) {
            throw new Error(`unexpected token_new result on node ${spec.nodeId}: ${String(token)}`)
          }
          this._mintedToken = token
          return token
        } catch (err) {
          last_err = err
        }
      }
      throw last_err ?? new Error('failed to mint adb1 admin token via PG')
    })()
    try {
      return await this._mintPromise
    } finally {
      this._mintPromise = null
    }
  }

  // Sends an HTTP request to one node's admin endpoint with Bearer auth.
  async adminRequest(nodeId, method, path, body = null) {
    const spec = this.getSpec(nodeId),
      url = `http://${spec.bindIp}:${spec.adminPort}${path}`,
      has_explicit_token = typeof this.adminToken === 'string' && this.adminToken.length > 0,
      needs_auth = path !== '/healthz' && path !== '/livez',
      sendOnce = async (token) => {
        const headers = {}
        if (token) {
          headers.authorization = `Bearer ${token}`
        }
        if (body !== null) {
          headers['content-type'] = 'application/json'
        }
        return this.fetchFn(url, {
          method,
          headers,
          body: body !== null ? JSON.stringify(body) : undefined
        })
      }

    let token = has_explicit_token
      ? this.adminToken
      : needs_auth
        ? (this._mintedToken ?? (await this.mintAdminToken(nodeId)))
        : null

    let resp = await sendOnce(token)
    if (resp.status === 401 && !has_explicit_token && needs_auth) {
      this._mintedToken = null
      token = await this.mintAdminToken(nodeId)
      resp = await sendOnce(token)
    }

    const text = await resp.text()
    let json = null
    if (text && resp.headers?.get?.('content-type')?.includes('json')) {
      json = JSON.parse(text)
    } else if (text.trim().startsWith('{')) {
      json = JSON.parse(text)
    }
    return { status: resp.status, text, json }
  }

  // Probes `/healthz` readiness (`200` ready, `503` draining/uninitialized).
  async probeHealthz(nodeId) {
    const res = await this.adminRequest(nodeId, 'GET', '/healthz')
    return { ok: res.status === 200, status: res.status, body: res.text }
  }

  // Probes `/livez` process liveness.
  async probeLivez(nodeId) {
    const res = await this.adminRequest(nodeId, 'GET', '/livez')
    return { ok: res.status === 200, status: res.status, body: res.text }
  }

  // Polls `/healthz` (for `anydbd`) or `ANYDB_READY_FILE` (for `anydb-compactd`)
  // until ready or timeout/early process exit.
  async waitReady(nodeId, timeoutMs = DEFAULT_READY_TIMEOUT_MS) {
    const spec = this.getSpec(nodeId),
      deadline = Date.now() + timeoutMs
    for (;;) {
      const handle = this.procs.get(nodeId)
      if (!handle || !handle.alive) {
        const tail = readLogTail(handle?.logPath)
        throw new Error(
          tail
            ? `node ${nodeId} exited before becoming ready:\n${tail}`
            : `node ${nodeId} exited before becoming ready`
        )
      }
      if (spec.role === 'compact') {
        const ready_file = handle.readyFile ?? join(spec.dataDir, 'ready.flag')
        if (handle.mode === 'ssh') {
          const res = this.execSyncFn([
            'ssh',
            '-o',
            'BatchMode=yes',
            handle.target,
            `test -s ${shellQuote(ready_file)}`
          ])
          if (res.exitCode === 0) return true
        } else if (existsSync(ready_file) && readFileSync(ready_file, 'utf8').trim().length > 0) {
          return true
        }
        if (Date.now() >= deadline) {
          throw new Error(
            `timed out waiting ${timeoutMs}ms for compactor ${nodeId} ready file ${ready_file}`
          )
        }
      } else {
        try {
          const probe = await this.probeHealthz(nodeId)
          if (probe.ok) return true
        } catch {
          // Listener not bound yet; retry until deadline.
        }
        if (Date.now() >= deadline) {
          throw new Error(`timed out waiting ${timeoutMs}ms for node ${nodeId} /healthz`)
        }
      }
      await this.sleepFn(DEFAULT_POLL_STEP_MS)
    }
  }

  async witnessStatus(nodeId) {
    const res = await this.adminRequest(nodeId, 'GET', '/api/v1/witness/status')
    if (res.status !== 200) {
      throw new Error(`witness status failed on node ${nodeId}: HTTP ${res.status} ${res.text}`)
    }
    return assertWitnessStatus(res.json, nodeId)
  }

  async witnessAddCandidate(nodeId, candidateId, addr) {
    const res = await this.adminRequest(nodeId, 'POST', '/api/v1/witness/add-candidate', {
      node_id: candidateId,
      addr
    })
    if (res.status !== 200 || res.json?.ok !== true) {
      throw new Error(
        `witness add-candidate failed on node ${nodeId}: HTTP ${res.status} ${res.text}`
      )
    }
    return res.json
  }

  async witnessBeginReconfig(nodeId, voters, candidates = []) {
    const res = await this.adminRequest(nodeId, 'POST', '/api/v1/witness/begin-reconfig', {
      voters,
      candidates
    })
    if (res.status !== 200 || res.json?.ok !== true) {
      throw new Error(
        `witness begin-reconfig failed on node ${nodeId}: HTTP ${res.status} ${res.text}`
      )
    }
    return res.json
  }

  // Executes a local `0600` admin UDS challenge-response request alongside HTTP Bearer APIs.
  async adminUdsRequest(
    nodeId,
    buildRequest,
    { socketPath = null, timeoutMs = DEFAULT_UDS_TIMEOUT_MS, verifySocketMode = true } = {}
  ) {
    const spec = this.getSpec(nodeId),
      targetSocket = socketPath ?? spec.adminUds
    if (!targetSocket) {
      throw new Error(`node ${nodeId} has no adminUds socket path`)
    }
    assertSafePath(targetSocket)
    if (verifySocketMode) {
      assertAdminSocketMode(targetSocket)
    }
    return exchangeAdminUds(targetSocket, buildRequest, { timeoutMs })
  }

  async adminUdsWitnessStatus(nodeId, options = {}) {
    const resp = await this.adminUdsRequest(nodeId, () => ({ kind: 'WitnessStatus' }), options)
    if (!resp.ok) {
      throw new Error(`adminUds witness status failed on node ${nodeId}: ${resp.message}`)
    }
    return assertWitnessStatus(JSON.parse(resp.message), nodeId)
  }

  async adminUdsWitnessAddCandidate(nodeId, candidateId, addr, options = {}) {
    const resp = await this.adminUdsRequest(
      nodeId,
      () => ({ kind: 'WitnessAddCandidate', node_id: candidateId, addr }),
      options
    )
    if (!resp.ok) {
      throw new Error(`adminUds witness add-candidate failed on node ${nodeId}: ${resp.message}`)
    }
    return resp
  }

  async adminUdsWitnessBeginReconfig(nodeId, voters, candidates = [], options = {}) {
    const resp = await this.adminUdsRequest(
      nodeId,
      () => ({
        kind: 'WitnessBeginReconfig',
        voters,
        candidates
      }),
      options
    )
    if (!resp.ok) {
      throw new Error(`adminUds witness begin-reconfig failed on node ${nodeId}: ${resp.message}`)
    }
    return resp
  }

  async adminUdsInit(
    nodeId,
    {
      adminUser = this.pgUser,
      password = this.pgPassword,
      engineMask = 0xffff_ffff_ffff_ffffn
    } = {},
    options = {}
  ) {
    const resp = await this.adminUdsRequest(
      nodeId,
      () => ({
        kind: 'Init',
        admin_user: adminUser,
        password,
        engine_mask: BigInt(engineMask)
      }),
      options
    )
    if (!resp.ok) {
      throw new Error(`adminUds init failed on node ${nodeId}: ${resp.message}`)
    }
    return resp
  }

  async adminUdsRecoverRoot(
    nodeId,
    { nodeKey, adminUser = this.pgUser, newPassword },
    options = {}
  ) {
    const cleanedKey = cleanNodePrivateKey(nodeKey)
    if (!cleanedKey) {
      throw new Error('node private key must not be empty')
    }
    const resp = await this.adminUdsRequest(
      nodeId,
      (challenge) => ({
        kind: 'RecoverRoot',
        nonce: challenge.nonce,
        ts_ms: challenge.ts_ms,
        admin_user: adminUser,
        new_password: newPassword,
        signature: signRecoverRequest(
          cleanedKey,
          challenge.nonce,
          challenge.ts_ms,
          adminUser,
          newPassword
        )
      }),
      options
    )
    if (!resp.ok) {
      throw new Error(`adminUds recover-root failed on node ${nodeId}: ${resp.message}`)
    }
    return resp
  }

  // Strictly cleans up every process, detached dir, container, and temp root.
  async cleanup() {
    if (this.cleaned) return
    this.cleaned = true
    try {
      await this.dataPlane?.close?.()
    } finally {
      try {
        await this.stopAllGraceful()
      } finally {
        try {
          for (const nodeId of Array.from(this.detachedDisks.keys())) {
            try {
              await this.reattachDisk(nodeId)
            } catch {
              // Best-effort reattach on teardown; protected paths still fail below.
            }
          }
          for (const container of this.ownedContainers) {
            this.execSyncFn(['docker', 'rm', '-f', container])
          }
          this.ownedContainers.clear()
          for (const spec of [...this.topology.nodes, ...this.topology.compactors]) {
            assertSafePath(spec.confDir)
            assertSafePath(spec.dataDir)
            if (spec.diskDir) assertSafePath(spec.diskDir)
            if (spec.compactWorkDir) assertSafePath(spec.compactWorkDir)
          }
          if (this.logDir) assertSafePath(this.logDir)
          if (this.topology.rootDir) assertSafePath(this.topology.rootDir)
          if (this.mode === 'ssh') {
            this._cleanupSshRemoteDirs()
          }
        } finally {
          if (this.topology.cleanup) {
            this.topology.cleanup()
          } else if (this.topology.rootDir && existsSync(this.topology.rootDir)) {
            assertSafePath(this.topology.rootDir)
            rmSync(this.topology.rootDir, { recursive: true, force: true })
          }
        }
      }
    }
  }
}
