// Multi-node chaos and continuous-write handoff orchestration for P05 and
// UL1_05.
//
// Drives random entry routing, pre-commit vs post-ack owner exits,
// stale-generation fencing checks, same-nodeId rejoin, disk pull/reattach,
// membership reconfiguration, and stateless compactor restarts, then feeds
// all observations into `WriteLedger` and `assertClusterRun`.

import { lstatSync } from 'node:fs'
import { WriteLedger, namespaceCreate, scopedKey, sha256Hex } from './ledger.js'
import { assertClusterRun } from './verifier.js'

export const FAULT_SCENARIO_LI = [
  'kill_primary',
  'kill_coordinator',
  'disk_pull',
  'scale_out_in',
  'compact_restart'
]

// Deterministic xorshift32 PRNG for reproducible chaos sequences.
const createRng = (seed = 0x51a7_c0de) => {
  let state = seed >>> 0 || 1
  const nextU32 = () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return state >>> 0
  }
  return {
    nextU32,
    nextFloat: () => nextU32() / 0x1_0000_0000,
    nextInt: (max) => (max <= 0 ? 0 : nextU32() % max),
    pick: (arr) => arr[arr.length <= 1 ? 0 : nextU32() % arr.length]
  }
}

const monotonicNs = (() => {
  let cursor = 1_000_000
  return () => {
    cursor += 250_000
    return cursor
  }
})()

// Picks a random currently running `anydbd` node for entry query routing.
const pickEntryNode = (driver, rng) => {
  const active = driver.runningNodes()
  if (active.length === 0) {
    throw new Error('no running anydbd nodes available for entry routing')
  }
  return rng.pick(active)
}

// Seeds key shapes covering prefix boundaries, trailing `\0`, and embedded `\0`.
const buildChaosKeyLi = (namespace) => [
  scopedKey(namespace, new Uint8Array([0x70])),
  scopedKey(namespace, new Uint8Array([0x70, 0x00])),
  scopedKey(namespace, new Uint8Array([0x70, 0x00, 0x01])),
  scopedKey(namespace, new Uint8Array([0x70, 0x01])),
  scopedKey(namespace, 'overwrite-hot'),
  scopedKey(namespace, 'cas-counter')
]

// Executes one write + verification read/prefix-scan step through random entry nodes.
const runWorkloadStep = async ({
  driver,
  ledger,
  namespace,
  keyPool,
  trackedObjects,
  ownerState,
  rng,
  stepIdx
}) => {
  const dp = driver.dataPlane
  if (!dp) {
    throw new Error('driver.dataPlane is required for chaos workload execution')
  }
  const entry = pickEntryNode(driver, rng),
    key = rng.pick(keyPool),
    existing = ledger.expectedValue(key),
    op = existing !== null && stepIdx % 7 === 0 ? 'delete' : stepIdx % 3 === 0 ? 'cas' : 'put',
    use_cas = op === 'cas',
    val = op === 'delete' ? null : `val-${stepIdx}-${rng.nextU32().toString(16)}`,
    started = monotonicNs()

  const seq = ledger.beginWrite({
    op,
    key,
    value: val,
    expected: use_cas ? existing : undefined,
    hasExpected: use_cas,
    ownerId: ownerState.ownerId,
    generation: ownerState.generation,
    targetNode: entry.nodeId,
    startedAtNs: started
  })

  try {
    const ack = await dp.write({
      entryNodeId: entry.nodeId,
      op,
      key,
      value: val,
      expected: use_cas ? existing : undefined,
      hasExpected: use_cas,
      ownerId: ownerState.ownerId,
      generation: ownerState.generation,
      seq
    })
    if (ack.ok) {
      ledger.commitAck(seq, {
        generation: ack.generation ?? ownerState.generation,
        commitWatermark: ack.commitWatermark ?? seq,
        ackPosition: ack.ackPosition ?? seq,
        finishedAtNs: monotonicNs()
      })
    } else {
      ledger.recordAbort(seq, {
        reason: ack.reason ?? 'rejected',
        fencedRejected: Boolean(ack.fenced),
        finishedAtNs: monotonicNs()
      })
    }
  } catch (err) {
    ledger.recordAmbiguous(seq, {
      reason: err?.message ?? 'transport_error',
      finishedAtNs: monotonicNs()
    })
  }

  // Random-entry point read verification.
  const reader = pickEntryNode(driver, rng),
    point_res = await dp.readPoint({ entryNodeId: reader.nodeId, key })
  ledger.recordPointRead({
    key,
    present: point_res.present,
    value: point_res.value ?? null,
    readerNode: reader.nodeId,
    atNs: monotonicNs()
  })

  // Periodic byte-prefix scan verification covering `\0` keys (`UR7_01`).
  if (stepIdx % 2 === 0) {
    const scan_reader = pickEntryNode(driver, rng),
      prefix = scopedKey(namespace, new Uint8Array([0x70])),
      entries = await dp.scanPrefix({
        entryNodeId: scan_reader.nodeId,
        prefix
      })
    ledger.recordPrefixScan({
      prefix,
      entries,
      readerNode: scan_reader.nodeId,
      atNs: monotonicNs()
    })
  }

  // Periodic immutable object write for compaction/digest validation.
  if (stepIdx % 5 === 0 && dp.putObject) {
    const obj_entry = pickEntryNode(driver, rng),
      obj_id = `${driver.topology.keyspacePrefix}-obj-${stepIdx}`,
      payload = new Uint8Array(64).fill((stepIdx + 17) & 0xff)
    await dp.putObject({
      entryNodeId: obj_entry.nodeId,
      id: obj_id,
      payload
    })
    trackedObjects.push({
      id: obj_id,
      sha256: sha256Hex(payload),
      size: payload.length
    })
  }
}

const sameMemberSet = (left, right) => {
  if (!Array.isArray(left) || !Array.isArray(right)) return false
  if (left.length !== right.length) return false
  const a = [...left].map(Number).sort((x, y) => x - y),
    b = [...right].map(Number).sort((x, y) => x - y)
  return a.every((val, idx) => val === b[idx])
}

const hasLocalAdminUds = (driver, nodeId, methodName) => {
  if (driver?.mode !== 'local') return false
  if (typeof driver?.[methodName] !== 'function') return false
  const spec = typeof driver.getSpec === 'function' ? driver.getSpec(nodeId) : null
  if (!spec?.adminUds) return false
  try {
    lstatSync(spec.adminUds)
    return true
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return false
    }
    throw err
  }
}

const readWitnessStatus = (driver, nodeId) =>
  hasLocalAdminUds(driver, nodeId, 'adminUdsWitnessStatus')
    ? driver.adminUdsWitnessStatus(nodeId)
    : driver.witnessStatus(nodeId)

const addWitnessCandidate = (driver, nodeId, candidateId, addr) =>
  hasLocalAdminUds(driver, nodeId, 'adminUdsWitnessAddCandidate')
    ? driver.adminUdsWitnessAddCandidate(nodeId, candidateId, addr)
    : driver.witnessAddCandidate(nodeId, candidateId, addr)

const isRetryableReconfigErr = (err, usedUds) => {
  const msg = err?.message ?? ''
  if (usedUds) {
    return msg.includes('witness begin_reconfig')
  }
  return msg.includes('HTTP 400')
}

const waitForWitnessMembers = async (driver, nodeId, expectedMembers, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const st = await readWitnessStatus(driver, nodeId)
    if (Array.isArray(st?.member_li) && sameMemberSet(st.member_li, expectedMembers)) {
      return st
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `witness reconfig timed out waiting for members ${JSON.stringify(expectedMembers)} on node ${nodeId}: got ${JSON.stringify(st?.member_li)}`
      )
    }
    await driver.sleepFn(50)
  }
}

const witnessBeginReconfigWithRetry = async (
  driver,
  nodeId,
  voters,
  candidates = [],
  timeoutMs = 15_000
) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const useUds = hasLocalAdminUds(driver, nodeId, 'adminUdsWitnessBeginReconfig')
    try {
      return useUds
        ? await driver.adminUdsWitnessBeginReconfig(nodeId, voters, candidates)
        : await driver.witnessBeginReconfig(nodeId, voters, candidates)
    } catch (err) {
      if (Date.now() >= deadline || !isRetryableReconfigErr(err, useUds)) {
        throw err
      }
      await driver.sleepFn(100)
    }
  }
}

// Polls up to 3 active peers for consensus witness membership/watermark alignment.
export const sampleThreePartyConsensus = async (driver, stepIdx, consensusSamples) => {
  const active = driver.runningNodes().slice(0, 3)
  for (const node of active) {
    const st = await readWitnessStatus(driver, node.nodeId)
    if (!st || typeof st !== 'object') {
      throw new Error(`invalid witness status from node ${node.nodeId}`)
    }
    if (typeof st.self_id !== 'number' || !Number.isFinite(st.self_id)) {
      throw new Error(`invalid witness status from node ${node.nodeId}: missing numeric self_id`)
    }
    if (st.self_id !== node.nodeId) {
      throw new Error(`witness status node mismatch on ${node.nodeId}: got self_id=${st.self_id}`)
    }
    if (!Array.isArray(st.member_li)) {
      throw new Error(`invalid witness status from node ${node.nodeId}: missing member_li`)
    }
    if (!Array.isArray(st.comm_peer_li)) {
      throw new Error(`invalid witness status from node ${node.nodeId}: missing comm_peer_li`)
    }
    if (typeof st.fenced !== 'boolean') {
      throw new Error(`invalid witness status from node ${node.nodeId}: missing boolean fenced`)
    }
    if (
      st.committed_slot !== null &&
      (typeof st.committed_slot !== 'number' || !Number.isFinite(st.committed_slot))
    ) {
      throw new Error(`invalid witness status from node ${node.nodeId}: invalid committed_slot`)
    }
    if (typeof st.term !== 'number' || !Number.isFinite(st.term)) {
      throw new Error(`invalid witness status from node ${node.nodeId}: missing numeric term`)
    }
    if (typeof st.member_epoch !== 'number' || !Number.isFinite(st.member_epoch)) {
      throw new Error(
        `invalid witness status from node ${node.nodeId}: missing numeric member_epoch`
      )
    }

    // Current `/api/v1/witness/status` exposes `term`, `member_epoch`, and `committed_slot`,
    // without global shard lease `owner_id`. Read real server lease/fence state when exposed,
    // keeping `ownerId` null rather than fabricating client-side ownership.
    const server_lease =
      typeof driver.dataPlane?.readClusterLease === 'function'
        ? await driver.dataPlane.readClusterLease({ entryNodeId: node.nodeId })
        : null
    const server_fence =
      typeof driver.dataPlane?.readFenceState === 'function'
        ? await driver.dataPlane.readFenceState({ entryNodeId: node.nodeId })
        : null
    const owner_id =
      typeof st.owner_id === 'number' && Number.isFinite(st.owner_id)
        ? st.owner_id
        : typeof server_lease?.ownerId === 'number' && Number.isFinite(server_lease.ownerId)
          ? server_lease.ownerId
          : null
    const owner_gen =
      typeof st.owner_gen === 'number' && Number.isFinite(st.owner_gen)
        ? st.owner_gen
        : typeof server_lease?.ownerGen === 'number' && Number.isFinite(server_lease.ownerGen)
          ? server_lease.ownerGen
          : typeof server_fence?.gen === 'number' && Number.isFinite(server_fence.gen)
            ? server_fence.gen
            : null

    consensusSamples.push({
      step: stepIdx,
      groupId: 'default',
      nodeId: node.nodeId,
      selfId: st.self_id,
      localAddr: st.local_addr ?? null,
      term: st.term,
      memberEpoch: st.member_epoch,
      ownerId: owner_id,
      ownerGen: owner_gen,
      members: [...st.member_li],
      commPeers: [...st.comm_peer_li],
      fenced: st.fenced,
      commitWatermark: st.committed_slot ?? 0,
      quorumCommitted: !st.fenced && st.committed_slot !== null
    })
  }
}

// Exercises pre-commit abort vs post-ack durability when the current owner exits.
const injectOwnerExit = async ({
  driver,
  ledger,
  keyPool,
  phase,
  ownerNodeId,
  ownerState,
  rng,
  rejoins
}) => {
  const dp = driver.dataPlane,
    target_key = rng.pick(keyPool),
    prior_boot = driver.bootIds.get(ownerNodeId) ?? ownerNodeId * 100,
    stale_gen = ownerState.generation,
    stale_owner = ownerNodeId,
    started_switch = Date.now()

  if (phase === 'pre_commit') {
    const pre_val = `precommit-inflight-${ownerState.generation}-${rng.nextU32()}`,
      seq = ledger.beginWrite({
        op: 'put',
        key: target_key,
        value: pre_val,
        ownerId: ownerNodeId,
        generation: ownerState.generation,
        targetNode: ownerNodeId,
        startedAtNs: monotonicNs()
      }),
      write_promise = dp.write({
        entryNodeId: ownerNodeId,
        op: 'put',
        key: target_key,
        value: pre_val,
        ownerId: ownerNodeId,
        generation: ownerState.generation,
        seq
      })
    const [write_outcome] = await Promise.allSettled([
      write_promise,
      driver.stopNode(ownerNodeId, { kind: 'kill' })
    ])
    if (write_outcome.status === 'fulfilled') {
      const ack = write_outcome.value
      if (ack?.ok) {
        ledger.commitAck(seq, {
          generation: ack.generation ?? ownerState.generation,
          commitWatermark: ack.commitWatermark ?? seq,
          ackPosition: ack.ackPosition ?? seq,
          finishedAtNs: monotonicNs()
        })
      } else if (ack?.ambiguous) {
        ledger.recordAmbiguous(seq, {
          reason: ack.reason ?? 'ambiguous_owner_killed',
          finishedAtNs: monotonicNs()
        })
      } else {
        ledger.recordAbort(seq, {
          reason: ack?.reason ?? 'owner_killed_pre_commit',
          fencedRejected: Boolean(ack?.fenced),
          finishedAtNs: monotonicNs()
        })
      }
    } else {
      const err = write_outcome.reason
      if (err?.aborted) {
        ledger.recordAbort(seq, {
          reason: err?.message ?? 'owner_killed_pre_commit',
          fencedRejected: Boolean(err?.fenced),
          finishedAtNs: monotonicNs()
        })
      } else {
        ledger.recordAmbiguous(seq, {
          reason: err?.message ?? 'owner_killed_in_flight',
          finishedAtNs: monotonicNs()
        })
      }
    }
  } else {
    const ack_val = `postack-durable-${ownerState.generation}-${rng.nextU32()}`,
      seq = ledger.beginWrite({
        op: 'put',
        key: target_key,
        value: ack_val,
        ownerId: ownerNodeId,
        generation: ownerState.generation,
        targetNode: ownerNodeId,
        startedAtNs: monotonicNs()
      }),
      ack = await dp.write({
        entryNodeId: ownerNodeId,
        op: 'put',
        key: target_key,
        value: ack_val,
        ownerId: ownerNodeId,
        generation: ownerState.generation,
        seq
      })
    if (!ack.ok) {
      throw new Error(`post-ack drill write unexpectedly failed: ${ack.reason}`)
    }
    ledger.commitAck(seq, {
      generation: ack.generation ?? ownerState.generation,
      commitWatermark: ack.commitWatermark ?? seq,
      ackPosition: ack.ackPosition ?? seq,
      finishedAtNs: monotonicNs()
    })
    await driver.stopNode(ownerNodeId, { kind: 'kill' })
  }

  // Advance owner generation on failover and fence the killed stale owner.
  const survivors = driver.runningNodes()
  if (survivors.length === 0) {
    throw new Error('no surviving nodes after owner exit')
  }
  const next_owner = survivors[0]
  ownerState.ownerId = next_owner.nodeId
  ownerState.generation += 1
  if (dp.advanceOwner) {
    await dp.advanceOwner({
      ownerId: ownerState.ownerId,
      generation: ownerState.generation
    })
  }

  // Probe stale-generation write rejection after failover.
  const fenced_seq = ledger.beginWrite({
      op: 'put',
      key: target_key,
      value: 'stale-gen-must-reject',
      ownerId: stale_owner,
      generation: stale_gen,
      targetNode: next_owner.nodeId,
      expectFenced: true,
      startedAtNs: monotonicNs()
    }),
    fenced_res = await dp.write({
      entryNodeId: next_owner.nodeId,
      op: 'put',
      key: target_key,
      value: 'stale-gen-must-reject',
      ownerId: stale_owner,
      generation: stale_gen,
      seq: fenced_seq
    })
  if (fenced_res.ok) {
    ledger.commitAck(fenced_seq, {
      generation: stale_gen,
      finishedAtNs: monotonicNs()
    })
  } else {
    ledger.recordAbort(fenced_seq, {
      reason: fenced_res.reason ?? 'fenced_stale_generation',
      fencedRejected: Boolean(fenced_res.fenced),
      finishedAtNs: monotonicNs()
    })
  }

  // Verify surviving node still holds acked state via random entry routing.
  const reader = pickEntryNode(driver, rng),
    verify_read = await dp.readPoint({
      entryNodeId: reader.nodeId,
      key: target_key
    })
  ledger.recordPointRead({
    key: target_key,
    present: verify_read.present,
    value: verify_read.value ?? null,
    readerNode: reader.nodeId,
    atNs: monotonicNs()
  })

  const switchover_ms = Date.now() - started_switch,
    started_catchup = Date.now()
  const restarted = await driver.startNode(ownerNodeId, { waitReady: true })
  if (dp.syncNode) {
    await dp.syncNode(ownerNodeId)
  }
  rejoins.push({
    nodeId: ownerNodeId,
    rejoinedNodeId: ownerNodeId,
    priorBootId: prior_boot,
    newBootId: restarted.bootId,
    switchoverMs: switchover_ms,
    catchupMs: Date.now() - started_catchup
  })
}

// Executes one round of the requested fault scenario while keeping writes alive.
const executeFaultRound = async ({
  scenario,
  roundIdx,
  driver,
  ledger,
  namespace,
  keyPool,
  trackedObjects,
  ownerState,
  rng,
  rejoins
}) => {
  await runWorkloadStep({
    driver,
    ledger,
    namespace,
    keyPool,
    trackedObjects,
    ownerState,
    rng,
    stepIdx: roundIdx
  })

  const dp = driver.dataPlane
  if (scenario === 'kill_primary') {
    const phase = roundIdx % 2 === 0 ? 'pre_commit' : 'post_ack'
    await injectOwnerExit({
      driver,
      ledger,
      keyPool,
      phase,
      ownerNodeId: ownerState.ownerId,
      ownerState,
      rng,
      rejoins
    })
  } else if (scenario === 'kill_coordinator') {
    const candidates = driver.runningNodes().filter((n) => n.nodeId !== ownerState.ownerId),
      victim = candidates.length > 0 ? rng.pick(candidates) : pickEntryNode(driver, rng),
      prior_boot = driver.bootIds.get(victim.nodeId) ?? victim.nodeId * 100
    await driver.stopNode(victim.nodeId, { kind: 'kill' })
    await runWorkloadStep({
      driver,
      ledger,
      namespace,
      keyPool,
      trackedObjects,
      ownerState,
      rng,
      stepIdx: roundIdx + 10_000
    })
    const t0 = Date.now(),
      restarted = await driver.startNode(victim.nodeId, { waitReady: true })
    if (dp.syncNode) await dp.syncNode(victim.nodeId)
    rejoins.push({
      nodeId: victim.nodeId,
      rejoinedNodeId: victim.nodeId,
      priorBootId: prior_boot,
      newBootId: restarted.bootId,
      catchupMs: Date.now() - t0,
      switchoverMs: 0
    })
  } else if (scenario === 'disk_pull') {
    const victim = pickEntryNode(driver, rng),
      prior_boot = driver.bootIds.get(victim.nodeId) ?? victim.nodeId * 100
    await driver.detachDisk(victim.nodeId)
    await driver.stopNode(victim.nodeId, { kind: 'kill' })
    await runWorkloadStep({
      driver,
      ledger,
      namespace,
      keyPool,
      trackedObjects,
      ownerState,
      rng,
      stepIdx: roundIdx + 20_000
    })
    await driver.reattachDisk(victim.nodeId)
    const t0 = Date.now(),
      restarted = await driver.startNode(victim.nodeId, { waitReady: true })
    if (dp.syncNode) await dp.syncNode(victim.nodeId)
    rejoins.push({
      nodeId: victim.nodeId,
      rejoinedNodeId: victim.nodeId,
      priorBootId: prior_boot,
      newBootId: restarted.bootId,
      catchupMs: Date.now() - t0,
      switchoverMs: 0
    })
  } else if (scenario === 'scale_out_in') {
    const leader = pickEntryNode(driver, rng),
      all_ids = driver.topology.nodes.map((n) => n.nodeId)
    if (all_ids.length >= 3) {
      const candidate = driver.topology.nodes[all_ids.length - 1],
        reduced = all_ids.slice(0, all_ids.length - 1)
      await witnessBeginReconfigWithRetry(driver, leader.nodeId, reduced, [])
      await waitForWitnessMembers(driver, leader.nodeId, reduced)
      await addWitnessCandidate(
        driver,
        leader.nodeId,
        candidate.nodeId,
        `${candidate.bindIp}:${candidate.witnessPort}`
      )
      await witnessBeginReconfigWithRetry(driver, leader.nodeId, all_ids, [
        {
          node_id: candidate.nodeId,
          addr: `${candidate.bindIp}:${candidate.witnessPort}`
        }
      ])
      await waitForWitnessMembers(driver, leader.nodeId, all_ids)
    }
  } else if (scenario === 'compact_restart') {
    const compactors = driver.runningCompactors()
    if (compactors.length > 0) {
      const comp = rng.pick(compactors)
      await driver.stopNode(comp.nodeId, { kind: 'kill' })
      await driver.startNode(comp.nodeId, { waitReady: true })
    }
  }
}

// Runs the complete P05 + UL1_05 continuous-write handoff and chaos drill.
export const runChaosDrill = async ({
  driver,
  roundsPerFault = 100,
  scenarios = FAULT_SCENARIO_LI,
  seed = 0x51a7_c0de,
  namespace = null,
  maxCatchupMs = null,
  maxSwitchoverMs = null,
  gracefulShutdownAtEnd = true
}) => {
  const rng = createRng(seed),
    ns = namespace ?? namespaceCreate(driver.topology.keyspacePrefix),
    ledger = new WriteLedger({ namespace: ns }),
    keyPool = buildChaosKeyLi(ns),
    trackedObjects = [],
    consensusSamples = [],
    rejoins = [],
    scenario_counts = Object.fromEntries(scenarios.map((s) => [s, 0])),
    ownerState = {
      ownerId: driver.topology.nodes[0].nodeId,
      generation: 1
    }

  if (driver.dataPlane?.advanceOwner) {
    await driver.dataPlane.advanceOwner(ownerState)
  }

  // Initial graceful UL1_05 rejoin check on the highest-id node before loops.
  const rejoin_target = driver.topology.nodes[driver.topology.nodes.length - 1],
    prior_boot = driver.bootIds.get(rejoin_target.nodeId) ?? rejoin_target.nodeId * 100
  await driver.stopNode(rejoin_target.nodeId, { kind: 'graceful' })
  await runWorkloadStep({
    driver,
    ledger,
    namespace: ns,
    keyPool,
    trackedObjects,
    ownerState,
    rng,
    stepIdx: 0
  })
  const t_rejoin = Date.now(),
    restarted_init = await driver.startNode(rejoin_target.nodeId, {
      waitReady: true
    })
  if (driver.dataPlane?.syncNode) {
    await driver.dataPlane.syncNode(rejoin_target.nodeId)
  }
  rejoins.push({
    nodeId: rejoin_target.nodeId,
    rejoinedNodeId: rejoin_target.nodeId,
    priorBootId: prior_boot,
    newBootId: restarted_init.bootId,
    catchupMs: Date.now() - t_rejoin,
    switchoverMs: 0
  })

  // Execute `roundsPerFault` rounds across every requested fault scenario.
  let global_round = 1
  for (let round = 0; round < roundsPerFault; round += 1) {
    for (const scenario of scenarios) {
      await executeFaultRound({
        scenario,
        roundIdx: global_round,
        driver,
        ledger,
        namespace: ns,
        keyPool,
        trackedObjects,
        ownerState,
        rng,
        rejoins
      })
      scenario_counts[scenario] += 1
      await sampleThreePartyConsensus(driver, global_round, consensusSamples)
      global_round += 1
    }
  }

  // Verify every tracked object digest from surviving/rejoined storage nodes.
  const observed_objects = []
  if (driver.dataPlane?.readObjectDigest) {
    const active = driver.runningNodes()
    for (const obj of trackedObjects) {
      const target = rng.pick(active),
        got = await driver.dataPlane.readObjectDigest({
          entryNodeId: target.nodeId,
          id: obj.id
        })
      if (got) {
        observed_objects.push({
          id: obj.id,
          sha256: got.sha256,
          size: got.size,
          nodeId: target.nodeId
        })
      }
    }
  }

  let server_fence = null
  if (typeof driver.dataPlane?.readFenceState === 'function') {
    const active = driver.runningNodes()
    if (active.length === 0) {
      throw new Error('no running nodes available to verify server fence watermark')
    }
    const states = await Promise.all(
        active.map((n) => driver.dataPlane.readFenceState({ entryNodeId: n.nodeId }))
      ),
      snapshot = ledger.snapshot(),
      max_acked_wm = snapshot.ops.reduce(
        (acc, op) =>
          op.state === 'acked' && typeof op.commit_watermark === 'number'
            ? Math.max(acc, op.commit_watermark)
            : acc,
        0
      )
    for (let idx = 0; idx < active.length; idx += 1) {
      const node_id = active[idx].nodeId,
        st = states[idx]
      if (!st || !Number.isFinite(st.gen) || !Number.isFinite(st.watermark)) {
        throw new Error(`missing or invalid server fence state on node ${node_id}`)
      }
      if (st.gen < ownerState.generation) {
        throw new Error(
          `server fence generation ${st.gen} on node ${node_id} lagged behind owner generation ${ownerState.generation}`
        )
      }
      if (st.watermark < max_acked_wm) {
        throw new Error(
          `server watermark ${st.watermark} on node ${node_id} lagged behind max acked commitWatermark ${max_acked_wm}`
        )
      }
    }
    server_fence = states[0]
  }

  if (gracefulShutdownAtEnd) {
    await driver.stopAllGraceful()
  }

  const report = {
    ledger: ledger.snapshot(),
    serverFence: server_fence,
    consensusSamples,
    objects: {
      expected: trackedObjects,
      observed: observed_objects
    },
    processExits: driver.processExits,
    rejoins,
    faultSummary: {
      roundsPerFault,
      scenarioCounts: scenario_counts
    }
  }

  const verification = assertClusterRun(report, {
    rejoin: {
      maxCatchupMs,
      maxSwitchoverMs
    }
  })

  return {
    report,
    verification
  }
}
