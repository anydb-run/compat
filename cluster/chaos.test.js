import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { runChaosDrill } from './chaos.js'
import { ClusterDriver } from './driver.js'
import {
  bytesEqual,
  compareBytes,
  hasBytePrefix,
  hexToBytes,
  keyToHex,
  sha256Hex,
  toBytes
} from './ledger.js'
import { parseCliArgs, runCli } from './run.js'
import { createClusterTopology } from './topology.js'

// Builds an in-memory mock cluster simulator wired into a real ClusterDriver.
const createMockHarness = ({
  nodeCount = 3,
  compactorCount = 1,
  gracefulExitCode = 0,
  acceptStaleGen = false,
  dropAckedWriteOnRound = null
} = {}) => {
  const topology = createClusterTopology({
    nodeCount,
    compactorCount,
    writeFiles: true
  })

  // Shared mock replicated KV/Object/Witness state.
  const kv_state = new Map(),
    obj_state = new Map(),
    applied_seqs = [],
    spawn_calls = [],
    witness_calls = [],
    mock_children = new Map()

  let current_owner = 1,
    current_gen = 1,
    current_term = 1,
    member_epoch = 1,
    commit_watermark = 0,
    members = topology.nodes.map((n) => n.nodeId),
    write_counter = 0

  const spawnFn = (cmd, opts) => {
    spawn_calls.push({ cmd, confDir: opts.env.ANYDB_CONF_DIR })
    const conf_dir = opts.env.ANYDB_CONF_DIR
    let resolve_exit
    const exited = new Promise((resolve) => {
      resolve_exit = resolve
    })
    const child = {
      killedWith: null,
      kill(sig) {
        this.killedWith = sig
        const code =
          sig === 'SIGKILL' ? 137 : gracefulExitCode
        resolve_exit(code)
      },
      exited
    }
    mock_children.set(conf_dir, child)
    return child
  }

  const fetchFn = async (url, init = {}) => {
    const parsed = new URL(url),
      port = Number(parsed.port),
      spec =
        topology.nodes.find((n) => n.adminPort === port) ??
        topology.compactors.find((c) => c.adminPort === port)

    if (!spec) {
      return new Response('not found', { status: 404 })
    }
    if (parsed.pathname === '/healthz' || parsed.pathname === '/livez') {
      return new Response('ok\n', { status: 200 })
    }
    if (parsed.pathname.startsWith('/api/v1/witness/')) {
      const auth = init.headers?.authorization ?? ''
      if (auth !== 'Bearer test-token') {
        return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), {
          status: 401,
          headers: { 'content-type': 'application/json' }
        })
      }
      if (parsed.pathname === '/api/v1/witness/status') {
        return new Response(
          JSON.stringify({
            nodeId: spec.nodeId,
            term: current_term,
            memberEpoch: member_epoch,
            members,
            commitWatermark: commit_watermark,
            quorumCommitted: true,
            ownerId: current_owner,
            ownerGen: current_gen
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      const body = JSON.parse(init.body ?? '{}')
      witness_calls.push({ path: parsed.pathname, body, nodeId: spec.nodeId })
      if (parsed.pathname === '/api/v1/witness/begin-reconfig') {
        member_epoch += 1
        members = [...body.voters]
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    return new Response('not found\n', { status: 404 })
  }

  const dataPlane = {
    async advanceOwner({ ownerId, generation }) {
      current_owner = ownerId
      current_gen = generation
      current_term += 1
    },
    async write({ op, key, value, expected, hasExpected, generation, seq }) {
      if (generation < current_gen && !acceptStaleGen) {
        return { ok: false, fenced: true, reason: 'fenced_stale_generation' }
      }
      write_counter += 1
      const k_hex = keyToHex(key),
        cur = kv_state.get(k_hex) ?? null
      if (op === 'cas' && hasExpected) {
        const exp_bytes = expected === null ? null : toBytes(expected)
        if (!bytesEqual(cur, exp_bytes)) {
          return { ok: false, fenced: false, reason: 'cas_mismatch' }
        }
      }
      if (dropAckedWriteOnRound !== write_counter) {
        kv_state.set(k_hex, toBytes(value))
      }
      commit_watermark = seq
      applied_seqs.push(seq)
      return {
        ok: true,
        generation,
        commitWatermark: commit_watermark,
        ackPosition: seq
      }
    },
    async readPoint({ key }) {
      const val = kv_state.get(keyToHex(key)) ?? null
      return {
        present: val !== null,
        value: val ? new Uint8Array(val) : null
      }
    },
    async scanPrefix({ prefix }) {
      const p_bytes = toBytes(prefix),
        hits = []
      for (const [k_hex, val] of kv_state.entries()) {
        const k_bytes = hexToBytes(k_hex)
        if (hasBytePrefix(k_bytes, p_bytes)) {
          hits.push({ key: k_bytes, value: new Uint8Array(val) })
        }
      }
      hits.sort((a, b) => compareBytes(a.key, b.key))
      return hits
    },
    async putObject({ id, payload }) {
      obj_state.set(id, new Uint8Array(payload))
    },
    async readObjectDigest({ id }) {
      const payload = obj_state.get(id)
      if (!payload) return null
      return { sha256: sha256Hex(payload), size: payload.length }
    },
    async syncNode() {},
    appliedSeqs: () => [...applied_seqs]
  }

  const driver = new ClusterDriver({
    topology,
    mode: 'local',
    adminToken: 'test-token',
    spawnFn,
    fetchFn,
    sleepFn: async () => {},
    dataPlane
  })

  return { topology, driver, spawn_calls, witness_calls }
}

describe('parseCliArgs', () => {
  test('resolves P05/UL1_05 flags and validates mode', () => {
    const cfg = parseCliArgs([
      '--mode',
      'docker',
      '--nodes',
      '5',
      '--compactors',
      '2',
      '--rounds',
      '100',
      '--bin',
      '/tmp/anydbd',
      '--compact-bin',
      '/tmp/anydb-compactd'
    ])
    expect(cfg.mode).toBe('docker')
    expect(cfg.nodes).toBe(5)
    expect(cfg.compactors).toBe(2)
    expect(cfg.rounds).toBe(100)
    expect(cfg.bin).toBe('/tmp/anydbd')
    expect(cfg.compactBin).toBe('/tmp/anydb-compactd')
    expect(() => parseCliArgs(['--mode', 'invalid'])).toThrow('--mode')
  })
})

describe('ClusterDriver and chaos 100-round state machine', () => {
  test('authenticates witness endpoints with Bearer token and verifies /healthz', async () => {
    const { topology, driver } = createMockHarness({ nodeCount: 3 })
    try {
      await driver.startAll({ waitReady: true })
      const health = await driver.probeHealthz(1),
        live = await driver.probeLivez(1),
        st = await driver.witnessStatus(1)
      expect(health.ok).toBe(true)
      expect(live.ok).toBe(true)
      expect(st.members).toEqual([1, 2, 3])
      driver.adminToken = 'wrong-token'
      await expect(driver.witnessStatus(1)).rejects.toThrow('HTTP 401')
    } finally {
      await driver.cleanup()
    }
    expect(existsSync(topology.rootDir)).toBe(false)
  })

  test('executes 100 rounds per fault scenario with 0 lost sync acks and cleans up', async () => {
    const { topology, driver, witness_calls } = createMockHarness({
      nodeCount: 3,
      compactorCount: 1
    })
    try {
      await driver.startAll({ waitReady: true })
      const { report, verification } = await runChaosDrill({
        driver,
        roundsPerFault: 100,
        seed: 42
      })
      expect(verification.ok).toBe(true)
      expect(report.faultSummary.scenarioCounts).toEqual({
        kill_primary: 100,
        kill_coordinator: 100,
        disk_pull: 100,
        scale_out_in: 100,
        compact_restart: 100
      })
      expect(report.ledger.stats.acked_ops).toBeGreaterThan(500)
      expect(report.rejoins.length).toBe(301)
      expect(witness_calls.length).toBe(300)
    } finally {
      await driver.cleanup()
    }
    expect(existsSync(topology.rootDir)).toBe(false)
  })

  test('detects lost acked writes, stale-gen bypass, and UL1_34 non-zero exit while still cleaning up', async () => {
    const { topology, driver } = createMockHarness({
      nodeCount: 3,
      gracefulExitCode: 1,
      acceptStaleGen: true,
      dropAckedWriteOnRound: 3
    })
    let failed = false
    try {
      await driver.startAll({ waitReady: true })
      await runChaosDrill({
        driver,
        roundsPerFault: 2,
        seed: 99
      })
    } catch (err) {
      failed = true
      expect(err.message).toContain('cluster verification failed')
      expect(err.message).toContain('stale_gen_accepted')
    } finally {
      await driver.cleanup()
    }
    expect(failed).toBe(true)
    expect(existsSync(topology.rootDir)).toBe(false)
  })

  test('cleans up temporary topology directory when validateTopologySafety rejects', async () => {
    let observedRoot = null
    let existedBeforeReject = false
    await expect(
      runCli(['--require-independent-domains', '--nodes', '3'], {
        onTopology(topology) {
          observedRoot = topology.rootDir
          existedBeforeReject = existsSync(topology.rootDir)
        }
      })
    ).rejects.toThrow(/fault-domain check failed/)

    expect(existedBeforeReject).toBe(true)
    expect(observedRoot).toBeTruthy()
    expect(existsSync(observedRoot)).toBe(false)
  })
})
