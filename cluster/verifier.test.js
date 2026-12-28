import { describe, expect, test } from 'bun:test'
import {
  WriteLedger,
  namespaceCreate,
  scopedKey,
  sha256Hex
} from './ledger.js'
import { assertClusterRun, verifyClusterRun } from './verifier.js'

const buildCleanReport = () => {
  const ns = namespaceCreate('clean'),
    ledger = new WriteLedger({ namespace: ns }),
    k1 = scopedKey(ns, new Uint8Array([0x70])),
    k2 = scopedKey(ns, new Uint8Array([0x70, 0x00, 0x01]))

  const s1 = ledger.beginWrite({
    op: 'put',
    key: k1,
    value: 'alpha',
    ownerId: 1,
    generation: 1,
    startedAtNs: 1_000_000
  })
  ledger.commitAck(s1, { commitWatermark: 1, finishedAtNs: 2_000_000 })

  const s2 = ledger.beginWrite({
    op: 'cas',
    key: k2,
    value: 'beta',
    expected: null,
    ownerId: 2,
    generation: 2,
    startedAtNs: 3_000_000
  })
  ledger.commitAck(s2, { commitWatermark: 2, finishedAtNs: 4_500_000 })

  const s3 = ledger.beginWrite({
    op: 'put',
    key: k2,
    value: 'fenced-stale',
    ownerId: 1,
    generation: 1,
    expectFenced: true,
    startedAtNs: 5_000_000
  })
  ledger.recordAbort(s3, {
    reason: 'stale_generation',
    fencedRejected: true,
    finishedAtNs: 5_500_000
  })

  ledger.recordPointRead({ key: k1, present: true, value: 'alpha', readerNode: 3 })
  ledger.recordPrefixScan({
    prefix: k1,
    entries: [
      { key: k1, value: 'alpha' },
      { key: k2, value: 'beta' }
    ],
    readerNode: 4
  })

  const payload = new Uint8Array([1, 2, 3, 4])
  return {
    ledger: ledger.snapshot(),
    consensusSamples: [
      {
        step: 1,
        nodeId: 1,
        term: 3,
        memberEpoch: 1,
        members: [1, 2, 3],
        commitWatermark: 1,
        quorumCommitted: true,
        ownerId: 1,
        ownerGen: 1
      },
      {
        step: 1,
        nodeId: 2,
        term: 3,
        memberEpoch: 1,
        members: [1, 2, 3],
        commitWatermark: 1,
        quorumCommitted: true,
        ownerId: 1,
        ownerGen: 1
      },
      {
        step: 2,
        nodeId: 2,
        term: 4,
        memberEpoch: 2,
        members: [1, 2, 3, 4],
        commitWatermark: 2,
        quorumCommitted: true,
        ownerId: 2,
        ownerGen: 2
      }
    ],
    objects: {
      expected: [{ id: 'obj-1', sha256: sha256Hex(payload), size: 4 }],
      observed: [
        { id: 'obj-1', sha256: sha256Hex(payload), size: 4, nodeId: 1 },
        { id: 'obj-1', sha256: sha256Hex(payload), size: 4, nodeId: 4 }
      ]
    },
    processExits: [
      { nodeId: 1, role: 'anydbd', kind: 'graceful', exitCode: 0, stderr: '' },
      {
        nodeId: 101,
        role: 'anydb-compactd',
        kind: 'graceful',
        exitCode: 0,
        stderr: ''
      }
    ],
    rejoins: [
      {
        nodeId: 3,
        rejoinedNodeId: 3,
        priorBootId: 301,
        newBootId: 302,
        catchupMs: 420,
        switchoverMs: 110
      }
    ]
  }
}

describe('verifyClusterRun', () => {
  test('accepts a clean multi-node handoff and object compaction report', () => {
    const report = buildCleanReport(),
      res = assertClusterRun(report, {
        rejoin: { maxCatchupMs: 5000, maxSwitchoverMs: 1000 }
      })
    expect(res.ok).toBe(true)
    expect(res.metrics.acked_ops).toBe(2)
  })

  test('rejects missing acked write and missing NUL prefix key', () => {
    const ns = namespaceCreate('miss'),
      ledger = new WriteLedger({ namespace: ns }),
      k1 = scopedKey(ns, new Uint8Array([0x61])),
      k2 = scopedKey(ns, new Uint8Array([0x61, 0x00, 0x02]))

    const s1 = ledger.beginWrite({ op: 'put', key: k1, value: '1' })
    ledger.commitAck(s1)
    const s2 = ledger.beginWrite({ op: 'put', key: k2, value: '2' })
    ledger.commitAck(s2)

    ledger.recordPointRead({ key: k1, present: false, readerNode: 2 })
    ledger.recordPrefixScan({
      prefix: k1,
      entries: [{ key: k1, value: '1' }],
      readerNode: 2
    })

    const res = verifyClusterRun({ ledger: ledger.snapshot() })
    expect(res.ok).toBe(false)
    expect(res.violations.map((v) => v.code)).toEqual([
      'missing_ack_write',
      'missing_prefix_key'
    ])
  })

  test('rejects duplicate apply, stale-gen write acceptance, and aborted leak', () => {
    const report = buildCleanReport()
    // Inject duplicate apply in nodeApplySeqLi and stale-gen acked write.
    report.ledger.ops.push({
      seq: 99,
      op: 'put',
      key_hex: report.ledger.truth[0][0],
      value_hex: report.ledger.truth[0][1],
      pre_value_hex: '00',
      owner_id: 1,
      generation: 1,
      expect_fenced: true,
      state: 'acked'
    })
    report.ledger.ops.push({
      seq: 100,
      op: 'put',
      key_hex: report.ledger.truth[0][0],
      value_hex: report.ledger.truth[0][1],
      pre_value_hex: '00',
      owner_id: 2,
      generation: 2,
      expect_fenced: false,
      state: 'aborted'
    })

    const res = verifyClusterRun(report, {
      ledger: { nodeApplySeqLi: [1, 2, 2] }
    })
    expect(res.ok).toBe(false)
    const codes = res.violations.map((v) => v.code)
    expect(codes).toContain('stale_gen_accepted')
    expect(codes).toContain('duplicate_apply')
    expect(codes).toContain('aborted_write_leaked')
  })

  test('rejects term/watermark regression, split-brain owner, and membership divergence', () => {
    const report = buildCleanReport()
    report.consensusSamples.push(
      {
        step: 3,
        nodeId: 2,
        term: 2,
        memberEpoch: 1,
        members: [1, 2],
        commitWatermark: 1,
        quorumCommitted: true,
        ownerId: 9,
        ownerGen: 2
      },
      {
        step: 2,
        nodeId: 4,
        term: 4,
        memberEpoch: 2,
        members: [1, 2, 3, 4],
        commitWatermark: 2,
        quorumCommitted: true,
        ownerId: 9,
        ownerGen: 2
      },
      {
        step: 1,
        nodeId: 3,
        term: 3,
        memberEpoch: 1,
        members: [1, 2, 9],
        commitWatermark: 1
      }
    )

    const res = verifyClusterRun(report)
    expect(res.ok).toBe(false)
    const codes = res.violations.map((v) => v.code)
    expect(codes).toContain('term_regression')
    expect(codes).toContain('member_epoch_regression')
    expect(codes).toContain('watermark_regression')
    expect(codes).toContain('commit_watermark_regression')
    expect(codes).toContain('split_brain_owner')
    expect(codes).toContain('membership_divergence')
  })

  test('rejects object digest mismatch, UL1_34 non-zero graceful exit, and nodeId change', () => {
    const report = buildCleanReport()
    report.objects.observed[1].sha256 = 'deadbeef'
    report.processExits[0] = {
      nodeId: 1,
      role: 'anydbd',
      kind: 'graceful',
      exitCode: 1,
      stderr: 'usage operation timed out: Statement'
    }
    report.rejoins[0].rejoinedNodeId = 99

    const res = verifyClusterRun(report)
    expect(res.ok).toBe(false)
    const codes = res.violations.map((v) => v.code)
    expect(codes).toContain('object_digest_mismatch')
    expect(codes).toContain('nonzero_graceful_exit')
    expect(codes).toContain('graceful_exit_error_signature')
    expect(codes).toContain('rejoin_node_id_changed')
    expect(() => assertClusterRun(report)).toThrow('cluster verification failed')
  })
})
