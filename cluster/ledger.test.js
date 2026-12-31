import { describe, expect, test } from 'bun:test'
import {
  WriteLedger,
  bytesEqual,
  compareBytes,
  hasBytePrefix,
  hexToBytes,
  keyToHex,
  namespaceCreate,
  scopedKey,
  sha256Hex
} from './ledger.js'

describe('binary key encoding and prefix semantics', () => {
  test('preserves trailing and embedded NUL bytes without collision', () => {
    const k1 = new Uint8Array([0x6b]),
      k2 = new Uint8Array([0x6b, 0x00]),
      k3 = new Uint8Array([0x6b, 0x00, 0x01]),
      k4 = new Uint8Array([0x6b, 0x01])

    expect(keyToHex(k1)).toBe('6b')
    expect(keyToHex(k2)).toBe('6b00')
    expect(keyToHex(k3)).toBe('6b0001')
    expect(compareBytes(k1, k2)).toBeLessThan(0)
    expect(compareBytes(k2, k3)).toBeLessThan(0)
    expect(compareBytes(k3, k4)).toBeLessThan(0)
    expect(hasBytePrefix(k3, k2)).toBe(true)
    expect(hasBytePrefix(k4, k2)).toBe(false)
    expect(bytesEqual(hexToBytes(keyToHex(k3)), k3)).toBe(true)
  })
})

describe('WriteLedger', () => {
  test('tracks prefix keys, NUL keys, overwrite, and CAS preconditions', () => {
    const ns = namespaceCreate('ul1_05'),
      ledger = new WriteLedger({ namespace: ns }),
      k_plain = scopedKey(ns, new Uint8Array([0x61])),
      k_nul = scopedKey(ns, new Uint8Array([0x61, 0x00])),
      k_nul_child = scopedKey(ns, new Uint8Array([0x61, 0x00, 0x7a])),
      k_other = scopedKey(ns, new Uint8Array([0x61, 0x62]))

    // Create initial keys with CAS from null.
    const s1 = ledger.beginWrite({
      op: 'cas',
      key: k_plain,
      value: 'v1',
      expected: null,
      ownerId: 1,
      generation: 10,
      startedAtNs: 1_000_000
    })
    ledger.commitAck(s1, { commitWatermark: 1, finishedAtNs: 2_000_000 })

    // Overwrite existing key.
    const s2 = ledger.beginWrite({
      op: 'put',
      key: k_plain,
      value: 'v2',
      ownerId: 1,
      generation: 10,
      startedAtNs: 2_500_000
    })
    ledger.commitAck(s2, { commitWatermark: 2, finishedAtNs: 3_000_000 })

    // Insert NUL-byte key and nested child key.
    const s3 = ledger.beginWrite({
      op: 'put',
      key: k_nul,
      value: new Uint8Array([0x00, 0xff]),
      ownerId: 2,
      generation: 11,
      startedAtNs: 3_500_000
    })
    ledger.commitAck(s3, { commitWatermark: 3, finishedAtNs: 4_000_000 })

    const s4 = ledger.beginWrite({
      op: 'put',
      key: k_nul_child,
      value: 'child',
      ownerId: 2,
      generation: 11,
      startedAtNs: 4_500_000
    })
    ledger.commitAck(s4, { commitWatermark: 4, finishedAtNs: 5_500_000 })

    // Unrelated key sharing ASCII prefix 'a' but not 'a\0'.
    const s5 = ledger.beginWrite({
      op: 'put',
      key: k_other,
      value: 'sibling',
      ownerId: 2,
      generation: 11,
      startedAtNs: 6_000_000
    })
    ledger.commitAck(s5, { commitWatermark: 5, finishedAtNs: 7_000_000 })

    // Wrong CAS expectation must not be acked into ledger truth.
    const s6 = ledger.beginWrite({
      op: 'cas',
      key: k_plain,
      value: 'bad',
      expected: 'v1',
      ownerId: 1,
      generation: 10,
      startedAtNs: 7_500_000
    })
    expect(() => ledger.commitAck(s6, { commitWatermark: 6, finishedAtNs: 8_000_000 })).toThrow(
      'CAS seq'
    )
    ledger.recordAbort(s6, { reason: 'cas_mismatch', finishedAtNs: 8_000_000 })

    // Record prefix scan over `<ns>a\0`: only k_nul and k_nul_child match.
    ledger.recordPrefixScan({
      prefix: k_nul,
      entries: [
        { key: k_nul, value: new Uint8Array([0x00, 0xff]) },
        { key: k_nul_child, value: 'child' }
      ],
      readerNode: 3,
      atNs: 9_000_000
    })

    const snap = ledger.snapshot()
    expect(snap.ack_watermark).toBe(5)
    expect(snap.truth.length).toBe(4)
    expect(snap.read_checks[0].expected_entries.length).toBe(2)
    expect(snap.stats.acked_ops).toBe(5)
    expect(snap.stats.aborted_ops).toBe(1)
    expect(snap.stats.latency_ns.p99).toBe(1_000_000)
    expect(snap.stats.throughput_ops_sec).toBeGreaterThan(0)
  })

  test('enforces namespace isolation and supports ambiguous pre-ack outcomes', () => {
    const ns = namespaceCreate('p05'),
      ledger = new WriteLedger({ namespace: ns }),
      k = scopedKey(ns, 'obj-meta')

    expect(() =>
      ledger.beginWrite({
        op: 'put',
        key: 'foreign-key',
        value: 'oops'
      })
    ).toThrow('escaped isolated namespace')

    const s1 = ledger.beginWrite({
      op: 'put',
      key: k,
      value: 'initial',
      startedAtNs: 100
    })
    ledger.commitAck(s1, { finishedAtNs: 200 })

    // Holder killed after send, before ack arrives.
    const s2 = ledger.beginWrite({
      op: 'put',
      key: k,
      value: 'inflight-next',
      startedAtNs: 300
    })
    ledger.recordAmbiguous(s2, {
      reason: 'holder_killed_inflight',
      finishedAtNs: 400
    })
    ledger.recordPointRead({
      key: k,
      present: true,
      value: 'inflight-next',
      readerNode: 2
    })

    const snap = ledger.snapshot()
    expect(snap.read_checks[0].ambiguous_li.length).toBe(1)
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    )
  })
})
