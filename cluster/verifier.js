// Truth verifier for P05 (multi-node chaos) and UL1_05 (continuous write
// handoff and same-nodeId rejoin).
//
// Consumes the write ledger snapshot alongside cluster consensus samples,
// object SHA-256 digests, process exit records (UL1_34), and rejoin metrics,
// failing explicitly on any data loss, duplicate apply, split-brain write, or
// non-monotonic consensus/membership transition.

import { bytesEqual, compareBytes, hexToBytes } from './ledger.js'

const GRACEFUL_ERR_RE =
  /usage operation timed out|panicked at|fatal runtime error|SIGSEGV|SIGABRT/i

const makeViolation = (code, message, detail = {}) => ({
  code,
  message,
  detail
})

const bytesFromHex = (hex) => (hex === null || hex === undefined ? null : hexToBytes(hex))

const isAllowedAmbiguous = (observed_bytes, pre_bytes, ambiguous_li) => {
  if (!ambiguous_li || ambiguous_li.length === 0) return false
  if (bytesEqual(observed_bytes, pre_bytes)) return true
  return ambiguous_li.some((item) => {
    const cand = item.candidate ? bytesFromHex(hexOrRaw(item.candidate)) : null
    return bytesEqual(observed_bytes, cand)
  })
}

const hexOrRaw = (val) => {
  if (val instanceof Uint8Array) {
    let out = ''
    for (const byte of val) out += byte.toString(16).padStart(2, '0')
    return out
  }
  return val
}

const normalizeMembers = (members) =>
  Array.isArray(members) ? [...members].map(String).sort().join(',') : ''

// Verifies point reads, prefix scans, fenced writes, aborted leaks, and apply uniqueness.
export const verifyLedgerSnapshot = (
  snapshot,
  { nodeApplySeqLi = null, requireSettled = true } = {}
) => {
  const violations = [],
    seen_seq = new Set()

  // 1. Check write operations for settled status, fencing, and duplicate acks.
  for (const op of snapshot.ops ?? []) {
    if (seen_seq.has(op.seq)) {
      violations.push(
        makeViolation('duplicate_ledger_seq', `duplicate ledger seq ${op.seq}`, {
          seq: op.seq
        })
      )
    }
    seen_seq.add(op.seq)

    if (requireSettled && op.state === 'pending') {
      violations.push(
        makeViolation(
          'unsettled_pending_write',
          `write seq ${op.seq} remained pending at verification`,
          { seq: op.seq, key_hex: op.key_hex }
        )
      )
    }
    if (op.expect_fenced && op.state === 'acked') {
      violations.push(
        makeViolation(
          'stale_gen_accepted',
          `stale-generation write seq ${op.seq} (gen=${op.generation}) was acked`,
          { seq: op.seq, generation: op.generation, owner_id: op.owner_id }
        )
      )
    }
  }

  // 2. Check ledger and optional node-reported apply logs for duplicate apply.
  const apply_sources = [snapshot.apply_log ?? []]
  if (Array.isArray(nodeApplySeqLi)) apply_sources.push(nodeApplySeqLi)

  for (let src_idx = 0; src_idx < apply_sources.length; src_idx += 1) {
    const applied = new Set()
    for (const entry of apply_sources[src_idx]) {
      const seq = typeof entry === 'number' ? entry : entry?.seq
      if (applied.has(seq)) {
        violations.push(
          makeViolation(
            'duplicate_apply',
            `duplicate apply detected for write seq ${seq}`,
            { seq, source: src_idx === 0 ? 'ledger' : 'node_apply_log' }
          )
        )
      }
      applied.add(seq)
    }
  }

  // 3. Check final truth map does not accidentally hold a pre-commit aborted value
  // unless a later acked write deliberately wrote the same value.
  const truth_map = new Map(snapshot.truth ?? [])
  for (const op of snapshot.ops ?? []) {
    if (op.state !== 'aborted' || op.op === 'delete' || op.value_hex === null) {
      continue
    }
    const later_same_ack = (snapshot.ops ?? []).some(
      (other) =>
        other.seq > op.seq &&
        other.state === 'acked' &&
        other.key_hex === op.key_hex &&
        other.value_hex === op.value_hex
    )
    if (
      !later_same_ack &&
      truth_map.get(op.key_hex) === op.value_hex &&
      op.pre_value_hex !== op.value_hex
    ) {
      violations.push(
        makeViolation(
          'aborted_write_leaked',
          `aborted write seq ${op.seq} leaked into ground truth`,
          { seq: op.seq, key_hex: op.key_hex }
        )
      )
    }
  }

  // 4. Check point reads and prefix scans recorded during and after handoffs.
  for (const check of snapshot.read_checks ?? []) {
    if (check.mode === 'point') {
      const observed = check.observed_present
          ? bytesFromHex(hexOrRaw(check.observed_value))
          : null,
        expected = check.expected_present
          ? bytesFromHex(hexOrRaw(check.expected_value))
          : null

      if (bytesEqual(observed, expected)) continue
      if (isAllowedAmbiguous(observed, expected, check.ambiguous_li)) continue

      if (check.expected_present && !check.observed_present) {
        violations.push(
          makeViolation(
            'missing_ack_write',
            `acked key ${check.key_hex} missing from read on node ${check.reader_node}`,
            { key_hex: check.key_hex, reader_node: check.reader_node }
          )
        )
      } else {
        violations.push(
          makeViolation(
            'point_read_mismatch',
            `point read mismatch for key ${check.key_hex} on node ${check.reader_node}`,
            { key_hex: check.key_hex, reader_node: check.reader_node }
          )
        )
      }
    } else if (check.mode === 'prefix') {
      const observed_li = (check.observed_entries ?? []).map((entry) => ({
          key_hex: entry.key_hex,
          key_bytes: bytesFromHex(hexOrRaw(entry.key_bytes)),
          value_bytes: bytesFromHex(hexOrRaw(entry.value_bytes))
        })),
        expected_li = (check.expected_entries ?? []).map((entry) => ({
          key_hex: entry.key_hex,
          key_bytes: bytesFromHex(hexOrRaw(entry.key_bytes)),
          value_bytes: bytesFromHex(hexOrRaw(entry.value_bytes))
        }))

      // Verify unsigned byte order of returned prefix keys.
      for (let idx = 1; idx < observed_li.length; idx += 1) {
        if (
          compareBytes(observed_li[idx - 1].key_bytes, observed_li[idx].key_bytes) >=
          0
        ) {
          violations.push(
            makeViolation(
              'prefix_order_violation',
              `prefix scan keys out of byte order or duplicated at index ${idx}`,
              { prefix_hex: check.prefix_hex, idx }
            )
          )
          break
        }
      }

      const observed_map = new Map(
          observed_li.map((entry) => [entry.key_hex, entry.value_bytes])
        ),
        expected_map = new Map(
          expected_li.map((entry) => [entry.key_hex, entry.value_bytes])
        ),
        ambiguous_map = check.ambiguous_map ?? {}

      for (const exp of expected_li) {
        if (!observed_map.has(exp.key_hex)) {
          if (
            isAllowedAmbiguous(null, exp.value_bytes, ambiguous_map[exp.key_hex])
          ) {
            continue
          }
          violations.push(
            makeViolation(
              'missing_prefix_key',
              `prefix scan ${check.prefix_hex} missed durable key ${exp.key_hex}`,
              {
                prefix_hex: check.prefix_hex,
                key_hex: exp.key_hex,
                reader_node: check.reader_node
              }
            )
          )
          continue
        }
        const obs_val = observed_map.get(exp.key_hex)
        if (
          !bytesEqual(obs_val, exp.value_bytes) &&
          !isAllowedAmbiguous(
            obs_val,
            exp.value_bytes,
            ambiguous_map[exp.key_hex]
          )
        ) {
          violations.push(
            makeViolation(
              'prefix_value_mismatch',
              `prefix scan ${check.prefix_hex} returned stale value for ${exp.key_hex}`,
              { prefix_hex: check.prefix_hex, key_hex: exp.key_hex }
            )
          )
        }
      }

      for (const obs of observed_li) {
        if (expected_map.has(obs.key_hex)) continue
        if (isAllowedAmbiguous(obs.value_bytes, null, ambiguous_map[obs.key_hex])) {
          continue
        }
        violations.push(
          makeViolation(
            'unexpected_prefix_entry',
            `prefix scan ${check.prefix_hex} returned unacked key ${obs.key_hex}`,
            { prefix_hex: check.prefix_hex, key_hex: obs.key_hex }
          )
        )
      }
    }
  }

  return violations
}

// Verifies three-party term, membership, commit watermark monotonicity, and
// single-owner generation uniqueness.
export const verifyConsensusTimeline = (sample_li = []) => {
  const violations = [],
    per_node = new Map(),
    by_step = new Map(),
    by_term_gen = new Map()
  let global_max_watermark = 0

  for (const sample of sample_li) {
    const node_key = String(sample.nodeId)
    if (per_node.has(node_key)) {
      const prev = per_node.get(node_key)
      if (sample.term < prev.term) {
        violations.push(
          makeViolation(
            'term_regression',
            `node ${node_key} term regressed from ${prev.term} to ${sample.term}`,
            { nodeId: sample.nodeId, prev: prev.term, curr: sample.term }
          )
        )
      }
      if (sample.memberEpoch < prev.memberEpoch) {
        violations.push(
          makeViolation(
            'member_epoch_regression',
            `node ${node_key} membership epoch regressed from ${prev.memberEpoch} to ${sample.memberEpoch}`,
            {
              nodeId: sample.nodeId,
              prev: prev.memberEpoch,
              curr: sample.memberEpoch
            }
          )
        )
      }
      if (sample.commitWatermark < prev.commitWatermark) {
        violations.push(
          makeViolation(
            'watermark_regression',
            `node ${node_key} commit watermark regressed from ${prev.commitWatermark} to ${sample.commitWatermark}`,
            {
              nodeId: sample.nodeId,
              prev: prev.commitWatermark,
              curr: sample.commitWatermark
            }
          )
        )
      }
    }
    per_node.set(node_key, sample)

    if (sample.quorumCommitted === true) {
      if (sample.commitWatermark < global_max_watermark) {
        violations.push(
          makeViolation(
            'commit_watermark_regression',
            `committed watermark regressed globally from ${global_max_watermark} to ${sample.commitWatermark}`,
            {
              step: sample.step,
              prev: global_max_watermark,
              curr: sample.commitWatermark
            }
          )
        )
      }
      if (sample.commitWatermark > global_max_watermark) {
        global_max_watermark = sample.commitWatermark
      }
    }

    if (
      sample.ownerId !== undefined &&
      sample.ownerId !== null &&
      sample.ownerGen !== undefined &&
      sample.ownerGen !== null
    ) {
      const fence_key = `${sample.groupId ?? 'default'}:${sample.term}:${sample.ownerGen}`,
        existing_owner = by_term_gen.get(fence_key)
      if (existing_owner !== undefined && existing_owner !== sample.ownerId) {
        violations.push(
          makeViolation(
            'split_brain_owner',
            `conflicting owners ${existing_owner} and ${sample.ownerId} at (${fence_key})`,
            {
              fence_key,
              owner_a: existing_owner,
              owner_b: sample.ownerId
            }
          )
        )
      }
      by_term_gen.set(fence_key, sample.ownerId)
    }

    if (sample.step !== undefined) {
      const step_key = `${sample.groupId ?? 'default'}:${sample.step}`,
        list = by_step.get(step_key) ?? []
      list.push(sample)
      by_step.set(step_key, list)
    }
  }

  // Three-party / settled-step checks: at the same step and term, peers must
  // not disagree on membership list for the same memberEpoch.
  for (const [step_key, group_samples] of by_step.entries()) {
    const by_term_epoch = new Map()
    for (const item of group_samples) {
      const te_key = `${item.term}:${item.memberEpoch}`,
        norm = normalizeMembers(item.members)
      if (!norm) continue
      if (by_term_epoch.has(te_key) && by_term_epoch.get(te_key) !== norm) {
        violations.push(
          makeViolation(
            'membership_divergence',
            `three-party membership mismatch at ${step_key} (${te_key})`,
            { step_key, te_key }
          )
        )
      }
      by_term_epoch.set(te_key, norm)
    }
  }

  return violations
}

// Verifies written object digests and byte lengths against survived/compacted reads.
export const verifyObjectDigests = ({ expected = [], observed = [] } = {}) => {
  const violations = [],
    obs_map = new Map()
  for (const item of observed) {
    const list = obs_map.get(item.id) ?? []
    list.push(item)
    obs_map.set(item.id, list)
  }

  for (const exp of expected) {
    const hits = obs_map.get(exp.id) ?? []
    if (hits.length === 0) {
      violations.push(
        makeViolation('object_missing', `object ${exp.id} missing after drill`, {
          id: exp.id
        })
      )
      continue
    }
    for (const hit of hits) {
      if (hit.sha256 !== exp.sha256) {
        violations.push(
          makeViolation(
            'object_digest_mismatch',
            `object ${exp.id} digest mismatch on node ${hit.nodeId}`,
            {
              id: exp.id,
              nodeId: hit.nodeId,
              expected: exp.sha256,
              actual: hit.sha256
            }
          )
        )
      }
      if (
        exp.size !== undefined &&
        hit.size !== undefined &&
        hit.size !== exp.size
      ) {
        violations.push(
          makeViolation(
            'object_size_mismatch',
            `object ${exp.id} size mismatch on node ${hit.nodeId}`,
            { id: exp.id, expected: exp.size, actual: hit.size }
          )
        )
      }
    }
  }
  return violations
}

// Verifies process exit codes and UL1_34 graceful shutdown invariants.
export const verifyProcessExits = (exit_li = []) => {
  const violations = []
  for (const proc of exit_li) {
    if (proc.kind === 'graceful') {
      if (proc.exitCode !== 0) {
        violations.push(
          makeViolation(
            'nonzero_graceful_exit',
            `${proc.role ?? 'node'} ${proc.nodeId} exited with code ${proc.exitCode} during graceful shutdown`,
            {
              nodeId: proc.nodeId,
              role: proc.role,
              exitCode: proc.exitCode,
              signal: proc.signal ?? null
            }
          )
        )
      }
      if (proc.stderr && GRACEFUL_ERR_RE.test(proc.stderr)) {
        violations.push(
          makeViolation(
            'graceful_exit_error_signature',
            `${proc.role ?? 'node'} ${proc.nodeId} logged shutdown/flush error`,
            { nodeId: proc.nodeId, role: proc.role }
          )
        )
      }
    }
  }
  return violations
}

// Verifies UL1_05 same-nodeId rejoin invariants and catchup/switchover bounds.
export const verifyRejoins = (
  rejoin_li = [],
  { maxCatchupMs = null, maxSwitchoverMs = null } = {}
) => {
  const violations = []
  for (const rec of rejoin_li) {
    if (rec.rejoinedNodeId !== rec.nodeId) {
      violations.push(
        makeViolation(
          'rejoin_node_id_changed',
          `rejoin changed nodeId from ${rec.nodeId} to ${rec.rejoinedNodeId}`,
          rec
        )
      )
    }
    if (
      rec.priorBootId !== undefined &&
      rec.newBootId !== undefined &&
      rec.newBootId <= rec.priorBootId
    ) {
      violations.push(
        makeViolation(
          'rejoin_boot_id_not_advanced',
          `node ${rec.nodeId} bootId did not advance (${rec.priorBootId} -> ${rec.newBootId})`,
          rec
        )
      )
    }
    if (
      maxCatchupMs !== null &&
      typeof rec.catchupMs === 'number' &&
      rec.catchupMs > maxCatchupMs
    ) {
      violations.push(
        makeViolation(
          'catchup_sla_exceeded',
          `node ${rec.nodeId} catchup ${rec.catchupMs}ms exceeded ${maxCatchupMs}ms`,
          rec
        )
      )
    }
    if (
      maxSwitchoverMs !== null &&
      typeof rec.switchoverMs === 'number' &&
      rec.switchoverMs > maxSwitchoverMs
    ) {
      violations.push(
        makeViolation(
          'switchover_sla_exceeded',
          `node ${rec.nodeId} switchover ${rec.switchoverMs}ms exceeded ${maxSwitchoverMs}ms`,
          rec
        )
      )
    }
  }
  return violations
}

// Runs all verification phases on a complete cluster drill report.
export const verifyClusterRun = (report = {}, options = {}) => {
  const violations = [
    ...verifyLedgerSnapshot(report.ledger ?? {}, options.ledger),
    ...verifyConsensusTimeline(report.consensusSamples ?? []),
    ...verifyObjectDigests(report.objects ?? {}),
    ...verifyProcessExits(report.processExits ?? []),
    ...verifyRejoins(report.rejoins ?? [], options.rejoin)
  ]
  return {
    ok: violations.length === 0,
    violations,
    metrics: report.ledger?.stats ?? null
  }
}

// Throws a structured summary error if any invariant was violated.
export const assertClusterRun = (report = {}, options = {}) => {
  const result = verifyClusterRun(report, options)
  if (!result.ok) {
    const preview = result.violations
      .slice(0, 5)
      .map((v) => `[${v.code}] ${v.message}`)
      .join('; ')
    throw new Error(
      `cluster verification failed (${result.violations.length} violation(s)): ${preview}`
    )
  }
  return result
}
