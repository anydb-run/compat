// Shared isolated-namespace write ledger for P05 (multi-node chaos) and
// UL1_05 (continuous write handoff & rejoin verification).
//
// Keys are handled as raw byte sequences (encoded internally as lowercase hex)
// so prefix keys, trailing NUL bytes, and embedded `\0` bytes never collide or
// truncate in JavaScript maps.

import { createHash, randomUUID } from 'node:crypto'

const encoder = new TextEncoder(),
  decoder = new TextDecoder()

export const OP_KIND_LI = ['put', 'cas', 'delete'],
  WRITE_STATE_LI = ['pending', 'acked', 'aborted', 'ambiguous']

// Converts string, Uint8Array, or Buffer input into an owned Uint8Array.
export const toBytes = (input) => {
  if (input instanceof Uint8Array) return new Uint8Array(input)
  if (typeof input === 'string') return encoder.encode(input)
  throw new TypeError(`expected string or Uint8Array, got ${typeof input}`)
}

// Encodes arbitrary byte keys into an unambiguous lowercase hex representation.
export const keyToHex = (input) => {
  const bytes = toBytes(input)
  let out = ''
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0')
  return out
}

// Decodes a lowercase hex string back into raw bytes.
export const hexToBytes = (hex) => {
  if (typeof hex !== 'string' || hex.length % 2 !== 0) {
    throw new Error(`invalid hex byte sequence: ${JSON.stringify(hex)}`)
  }
  const out = new Uint8Array(hex.length / 2)
  for (let idx = 0; idx < out.length; idx += 1) {
    const byte = Number.parseInt(hex.slice(idx * 2, idx * 2 + 2), 16)
    if (Number.isNaN(byte)) {
      throw new Error(`invalid hex byte at offset ${idx * 2}`)
    }
    out[idx] = byte
  }
  return out
}

// Unsigned byte-wise lexicographical comparator matching KV key order.
export const compareBytes = (a, b) => {
  const left = toBytes(a),
    right = toBytes(b),
    min_len = Math.min(left.length, right.length)
  for (let idx = 0; idx < min_len; idx += 1) {
    if (left[idx] !== right[idx]) return left[idx] - right[idx]
  }
  return left.length - right.length
}

// Exact byte Equality check for Uint8Array values.
export const bytesEqual = (a, b) => {
  if (a === null || b === null || a === undefined || b === undefined) {
    return a === b
  }
  return compareBytes(a, b) === 0
}

// Prefix check over raw byte arrays (preserving `\0` bytes).
export const hasBytePrefix = (key, prefix) => {
  const k = toBytes(key),
    p = toBytes(prefix)
  if (k.length < p.length) return false
  for (let idx = 0; idx < p.length; idx += 1) {
    if (k[idx] !== p[idx]) return false
  }
  return true
}

// Computes SHA-256 hex digest of arbitrary binary payloads for object checks.
export const sha256Hex = (input) =>
  createHash('sha256').update(toBytes(input)).digest('hex')

// Generates an isolated namespace prefix so chaos/handoff tests never collide
// with pre-existing data.
export const namespaceCreate = (tag = 'iso') => {
  const clean = String(tag).replace(/[^A-Za-z0-9_.-]/g, '_'),
    raw = `ns:${clean}:${randomUUID()}\0`
  return encoder.encode(raw)
}

// Builds a namespaced binary key (`<namespace><logicalKey>`), keeping raw `\0`.
export const scopedKey = (namespace, logical_key) => {
  const ns = toBytes(namespace),
    key = toBytes(logical_key),
    out = new Uint8Array(ns.length + key.length)
  out.set(ns, 0)
  out.set(key, ns.length)
  return out
}

// Computes nearest-rank percentile on a sorted numeric array.
const percentile = (sorted, ratio) => {
  if (sorted.length === 0) return 0
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * ratio) - 1)
  )
  return sorted[idx]
}

export class WriteLedger {
  constructor(options = {}) {
    this.namespace = toBytes(options.namespace ?? namespaceCreate('cluster'))
    this.next_seq = 1
    this.ack_watermark = 0
    this.max_observed_generation = 0
    this.ops = new Map()
    // Canonical ground-truth map: keyHex -> Uint8Array (absent key = deleted/never written).
    this.truth = new Map()
    // Ambiguous candidate values per keyHex when a client disconnects pre-ack.
    this.ambiguous = new Map()
    this.read_checks = []
    this.apply_log = []
    this.window_start_ns = null
    this.window_end_ns = null
  }

  // Ensures every key touched by this ledger stays inside its isolated namespace.
  assertInNamespace(key) {
    const bytes = toBytes(key)
    if (!hasBytePrefix(bytes, this.namespace)) {
      throw new Error(
        `key escaped isolated namespace ${JSON.stringify(decoder.decode(this.namespace))}`
      )
    }
    return bytes
  }

  // Begins tracking one write request before sending it to a cluster node.
  beginWrite({
    op,
    key,
    value = null,
    expected = undefined,
    hasExpected = false,
    ownerId = null,
    generation = 0,
    targetNode = null,
    expectFenced = false,
    startedAtNs = 0
  }) {
    if (!OP_KIND_LI.includes(op)) {
      throw new Error(`unsupported op kind ${JSON.stringify(op)}`)
    }
    const key_bytes = this.assertInNamespace(key),
      key_hex = keyToHex(key_bytes)
    if ((op === 'put' || op === 'cas') && value === null) {
      throw new Error(`op ${op} requires a non-null value`)
    }
    const seq = this.next_seq
    this.next_seq += 1

    const val_bytes = value === null ? null : toBytes(value),
      exp_bytes =
        expected === undefined || expected === null ? null : toBytes(expected),
      pre_bytes = this.truth.has(key_hex)
        ? new Uint8Array(this.truth.get(key_hex))
        : null

    if (this.window_start_ns === null || startedAtNs < this.window_start_ns) {
      if (startedAtNs > 0) this.window_start_ns = startedAtNs
    }

    const record = {
      seq,
      op,
      key_hex,
      key_bytes,
      value_bytes: val_bytes,
      has_expected: hasExpected || expected !== undefined,
      expected_bytes: exp_bytes,
      pre_value_bytes: pre_bytes,
      owner_id: ownerId,
      generation,
      target_node: targetNode,
      expect_fenced: expectFenced,
      started_at_ns: startedAtNs,
      finished_at_ns: null,
      state: 'pending',
      ack_position: null,
      commit_watermark: null,
      applied_seq_duplicate: false,
      fenced_rejected: false,
      abort_reason: null
    }
    this.ops.set(seq, record)
    return seq
  }

  // Records a durable server acknowledgement and advances ground truth.
  commitAck(
    seq,
    {
      generation = null,
      commitWatermark = null,
      finishedAtNs = 0,
      ackPosition = null
    } = {}
  ) {
    const rec = this.ops.get(seq)
    if (!rec) throw new Error(`unknown write seq ${seq}`)
    if (rec.state !== 'pending') {
      throw new Error(
        `cannot ack seq ${seq}: already in state ${rec.state}`
      )
    }
    if (rec.op === 'cas') {
      const current = this.truth.get(rec.key_hex) ?? null,
        expected = rec.expected_bytes
      if (rec.has_expected && !bytesEqual(current, expected)) {
        throw new Error(
          `ledger invariant breach: CAS seq ${seq} acked despite precondition mismatch`
        )
      }
    }

    if (generation !== null) {
      rec.generation = generation
    }
    if (rec.generation > this.max_observed_generation) {
      this.max_observed_generation = rec.generation
    }

    const resolved_ack = ackPosition ?? seq
    if (resolved_ack > this.ack_watermark) {
      this.ack_watermark = resolved_ack
    }

    if (rec.op === 'delete') {
      this.truth.delete(rec.key_hex)
    } else {
      this.truth.set(rec.key_hex, new Uint8Array(rec.value_bytes))
    }
    // A confirmed write supersedes prior ambiguous values for this key.
    this.ambiguous.delete(rec.key_hex)

    rec.state = 'acked'
    rec.ack_position = resolved_ack
    rec.commit_watermark = commitWatermark
    rec.finished_at_ns = finishedAtNs
    if (finishedAtNs > 0 && (this.window_end_ns === null || finishedAtNs > this.window_end_ns)) {
      this.window_end_ns = finishedAtNs
    }
    this.apply_log.push({
      seq,
      key_hex: rec.key_hex,
      generation: rec.generation,
      ack_position: resolved_ack
    })
    return resolved_ack
  }

  // Records a failed/aborted write (pre-commit holder kill, fenced gen, or CAS reject).
  recordAbort(
    seq,
    {
      reason = 'aborted',
      fencedRejected = false,
      finishedAtNs = 0
    } = {}
  ) {
    const rec = this.ops.get(seq)
    if (!rec) throw new Error(`unknown write seq ${seq}`)
    if (rec.state !== 'pending') {
      throw new Error(
        `cannot abort seq ${seq}: already in state ${rec.state}`
      )
    }
    rec.state = 'aborted'
    rec.abort_reason = reason
    rec.fenced_rejected = fencedRejected
    rec.finished_at_ns = finishedAtNs
    if (finishedAtNs > 0 && (this.window_end_ns === null || finishedAtNs > this.window_end_ns)) {
      this.window_end_ns = finishedAtNs
    }
  }

  // Records an ambiguous client outcome (e.g. coordinator/holder died after send,
  // before receiving ack): the verifier allows either pre-write or new value.
  recordAmbiguous(seq, { reason = 'disconnect_before_ack', finishedAtNs = 0 } = {}) {
    const rec = this.ops.get(seq)
    if (!rec) throw new Error(`unknown write seq ${seq}`)
    if (rec.state !== 'pending') {
      throw new Error(
        `cannot mark seq ${seq} ambiguous: already in state ${rec.state}`
      )
    }
    rec.state = 'ambiguous'
    rec.abort_reason = reason
    rec.finished_at_ns = finishedAtNs
    const list = this.ambiguous.get(rec.key_hex) ?? []
    list.push({
      seq,
      op: rec.op,
      candidate: rec.op === 'delete' ? null : new Uint8Array(rec.value_bytes)
    })
    this.ambiguous.set(rec.key_hex, list)
  }

  // Records a point read observation for verifier checking.
  recordPointRead({
    key,
    present,
    value = null,
    readerNode = null,
    atNs = 0
  }) {
    const key_bytes = this.assertInNamespace(key),
      key_hex = keyToHex(key_bytes),
      expected = this.truth.has(key_hex)
        ? new Uint8Array(this.truth.get(key_hex))
        : null,
      ambiguous_li = (this.ambiguous.get(key_hex) ?? []).map((item) => ({
        seq: item.seq,
        op: item.op,
        candidate: item.candidate ? new Uint8Array(item.candidate) : null
      }))
    this.read_checks.push({
      mode: 'point',
      key_hex,
      reader_node: readerNode,
      at_ns: atNs,
      observed_present: present,
      observed_value: present && value !== null ? toBytes(value) : null,
      expected_present: expected !== null,
      expected_value: expected,
      ambiguous_li
    })
  }

  // Records a prefix scan observation and freezes the expected byte-prefix set.
  recordPrefixScan({ prefix, entries = [], readerNode = null, atNs = 0 }) {
    const prefix_bytes = this.assertInNamespace(prefix),
      expected_entries = []
    for (const [key_hex, val_bytes] of this.truth.entries()) {
      const key_bytes = hexToBytes(key_hex)
      if (hasBytePrefix(key_bytes, prefix_bytes)) {
        expected_entries.push({
          key_hex,
          key_bytes,
          value_bytes: new Uint8Array(val_bytes)
        })
      }
    }
    expected_entries.sort((a, b) => compareBytes(a.key_bytes, b.key_bytes))

    const observed_entries = entries.map((entry) => {
      const key_bytes = toBytes(entry.key)
      return {
        key_hex: keyToHex(key_bytes),
        key_bytes,
        value_bytes: toBytes(entry.value)
      }
    })

    const ambiguous_map = {}
    for (const [k_hex, cand_li] of this.ambiguous.entries()) {
      if (hasBytePrefix(hexToBytes(k_hex), prefix_bytes)) {
        ambiguous_map[k_hex] = cand_li.map((item) => ({
          seq: item.seq,
          op: item.op,
          candidate: item.candidate ? new Uint8Array(item.candidate) : null
        }))
      }
    }

    this.read_checks.push({
      mode: 'prefix',
      prefix_hex: keyToHex(prefix_bytes),
      reader_node: readerNode,
      at_ns: atNs,
      observed_entries,
      expected_entries,
      ambiguous_map
    })
  }

  // Returns current durable state for one key inside the isolated namespace.
  expectedValue(key) {
    const key_hex = keyToHex(this.assertInNamespace(key)),
      val = this.truth.get(key_hex)
    return val ? new Uint8Array(val) : null
  }

  // Computes steady-state throughput and latency percentiles across acked ops.
  stats() {
    const latencies = []
    let acked = 0,
      aborted = 0,
      ambiguous = 0,
      pending = 0
    for (const rec of this.ops.values()) {
      if (rec.state === 'acked') {
        acked += 1
        if (rec.started_at_ns > 0 && rec.finished_at_ns >= rec.started_at_ns) {
          latencies.push(rec.finished_at_ns - rec.started_at_ns)
        }
      } else if (rec.state === 'aborted') {
        aborted += 1
      } else if (rec.state === 'ambiguous') {
        ambiguous += 1
      } else {
        pending += 1
      }
    }
    latencies.sort((a, b) => a - b)
    const elapsed_ns =
        this.window_start_ns !== null &&
        this.window_end_ns !== null &&
        this.window_end_ns > this.window_start_ns
          ? this.window_end_ns - this.window_start_ns
          : 0,
      throughput_ops_sec =
        elapsed_ns > 0 ? acked / (elapsed_ns / 1_000_000_000) : 0

    return {
      total_ops: this.ops.size,
      acked_ops: acked,
      aborted_ops: aborted,
      ambiguous_ops: ambiguous,
      pending_ops: pending,
      ack_watermark: this.ack_watermark,
      truth_key_count: this.truth.size,
      read_check_count: this.read_checks.length,
      throughput_ops_sec,
      latency_ns: {
        count: latencies.length,
        min: latencies[0] ?? 0,
        p50: percentile(latencies, 0.5),
        p95: percentile(latencies, 0.95),
        p99: percentile(latencies, 0.99),
        max: latencies[latencies.length - 1] ?? 0
      }
    }
  }

  // Exports an immutable snapshot consumable by verifier.js and NDJSON logs.
  snapshot() {
    return {
      namespace_hex: keyToHex(this.namespace),
      ack_watermark: this.ack_watermark,
      max_observed_generation: this.max_observed_generation,
      ops: [...this.ops.values()].map((rec) => ({
        seq: rec.seq,
        op: rec.op,
        key_hex: rec.key_hex,
        value_hex: rec.value_bytes ? keyToHex(rec.value_bytes) : null,
        pre_value_hex: rec.pre_value_bytes ? keyToHex(rec.pre_value_bytes) : null,
        owner_id: rec.owner_id,
        generation: rec.generation,
        target_node: rec.target_node,
        expect_fenced: rec.expect_fenced,
        state: rec.state,
        ack_position: rec.ack_position,
        commit_watermark: rec.commit_watermark,
        fenced_rejected: rec.fenced_rejected,
        abort_reason: rec.abort_reason
      })),
      truth: [...this.truth.entries()]
        .map(([k, v]) => [k, keyToHex(v)])
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
      read_checks: this.read_checks,
      apply_log: this.apply_log,
      stats: this.stats()
    }
  }
}
