// Isolated cluster topology, `--conf-dir` (.nt) generator, and same-host
// fault-domain correlation guard for P05 and UL1_05.
//
// Schema fields align strictly with `anydb/app/srv/src/config/dir_types.rs`
// (`#[serde(deny_unknown_fields)]`), `dir.rs`, and
// `anydb/app/compact/src/config.rs`.

import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const PROTECTED_SYSTEM_PREFIX_LI = ['/etc/anydb', '/opt', '/var/lib/anydb', '/dev/anydb']

const LOOPBACK_RE = /^(?:127\.\d+\.\d+\.\d+|::1|\[::1\]|localhost)$/i
const KEYSPACE_PREFIX_RE = /^[A-Za-z0-9_-]{1,12}$/
const formatHost = (host) => (host.includes(':') && !host.startsWith('[') ? `[${host}]` : host)

const defaultKeyspacePrefix = () => {
  const time_part = Date.now().toString(36).slice(-4).padStart(4, '0')
  const rand_part = randomBytes(4).readUInt32BE(0).toString(36).slice(-4).padStart(4, '0')
  return `iso_${time_part}${rand_part}`
}

// Renders a JavaScript object into NestedText (`.nt`) format matching serde_nt.
export const renderNt = (obj, indent = 0) => {
  const pad = ' '.repeat(indent),
    lines = []

  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      if (value.length === 0) continue
      lines.push(`${pad}${key}:`)
      for (const item of value) {
        if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
          lines.push(`${pad}  -`)
          lines.push(renderNt(item, indent + 4))
        } else {
          lines.push(`${pad}  - ${String(item)}`)
        }
      }
    } else if (typeof value === 'object') {
      const nested = renderNt(value, indent + 2)
      if (nested !== '') {
        lines.push(`${pad}${key}:`)
        lines.push(nested)
      }
    } else {
      lines.push(`${pad}${key}: ${String(value)}`)
    }
  }
  return lines.join('\n')
}

// Normalizes an IP/hostname into a physical host failure-domain key.
// Distinct loopback IPs (`127.0.0.1` vs `127.0.0.2`) collapse to `localhost`.
const physicalHostKey = (node) => {
  if (typeof node.hostId === 'string' && node.hostId.trim() !== '') {
    return node.hostId.trim()
  }
  const ip = String(node.bindIp ?? node.host ?? '127.0.0.1').trim()
  return LOOPBACK_RE.test(ip) ? 'localhost' : ip
}

// Evaluates correlated same-host failure domains across voter/data nodes.
// Ensures 5 co-located processes on one machine never report 5 independent
// failure domains.
export const analyzeFaultDomains = (node_li = []) => {
  const voters = node_li.filter((n) => n.role !== 'compact'),
    declared_set = new Set(),
    host_map = new Map()

  for (const node of voters) {
    const declared = String(node.faultDomain ?? `node-${node.nodeId}`),
      host_key = physicalHostKey(node)
    declared_set.add(declared)
    const bucket = host_map.get(host_key) ?? {
      hostKey: host_key,
      nodeIds: [],
      declaredDomains: new Set()
    }
    bucket.nodeIds.push(node.nodeId)
    bucket.declaredDomains.add(declared)
    host_map.set(host_key, bucket)
  }

  const voter_count = voters.length,
    quorum_size = voter_count > 0 ? Math.floor(voter_count / 2) + 1 : 0,
    host_buckets = [...host_map.values()],
    effective_host_domain_count = host_buckets.length,
    declared_domain_count = declared_set.size

  // Calculate how many physical host losses still preserve a voter quorum.
  const sizes_desc = host_buckets.map((b) => b.nodeIds.length).sort((a, b) => b - a)
  let remaining = voter_count,
    max_tolerable_host_failures = 0
  for (const size of sizes_desc) {
    if (remaining - size >= quorum_size) {
      remaining -= size
      max_tolerable_host_failures += 1
    } else {
      break
    }
  }

  const co_located_same_host = host_buckets.some((b) => b.nodeIds.length > 1),
    domain_spoof_detected = host_buckets.some((b) => b.declaredDomains.size > 1),
    effective_failure_domain_count = Math.min(declared_domain_count, effective_host_domain_count)

  return {
    voter_count,
    quorum_size,
    declared_domain_count,
    effective_host_domain_count,
    effective_failure_domain_count,
    co_located_same_host,
    domain_spoof_detected,
    max_tolerable_host_failures,
    host_groups: host_buckets.map((b) => ({
      hostKey: b.hostKey,
      nodeIds: b.nodeIds,
      declaredDomains: [...b.declaredDomains]
    })),
    correlation_warning: co_located_same_host
      ? `co-located processes share physical host(s): ${voter_count} nodes yield only ${effective_host_domain_count} independent host domain(s), not ${voter_count}`
      : null
  }
}

// Rejects paths touching live production directories or unsafe fault domains.
export const validateTopologySafety = (
  topology,
  { requireIndependentDomains = false, minIndependentDomains = 3 } = {}
) => {
  const seen_ports = new Set()
  for (const proc of [...topology.nodes, ...topology.compactors]) {
    const paths_to_check = [
      proc.confDir,
      proc.dataDir,
      proc.diskDir,
      proc.compactWorkDir,
      proc.adminUds
    ].filter(Boolean)
    for (const p of paths_to_check) {
      const abs_path = resolve(p)
      for (const prefix of PROTECTED_SYSTEM_PREFIX_LI) {
        if (abs_path.startsWith(prefix)) {
          throw new Error(`refusing protected host path inside isolated topology: ${abs_path}`)
        }
      }
    }
    if (proc.role !== 'compact') {
      const node_ports = [
        proc.pgPort,
        proc.adminPort,
        proc.kvPort ?? proc.peerBasePort,
        proc.objPort,
        proc.witnessPort,
        proc.s3Port
      ].filter((p) => p !== undefined && p !== null)
      if (new Set(node_ports).size !== node_ports.length) {
        throw new Error(`duplicate endpoint port allocation on node ${proc.nodeId}`)
      }
    }
    for (const port of proc.reservedPorts) {
      const endpoint = `${proc.bindIp}:${port}`
      if (seen_ports.has(endpoint)) {
        throw new Error(`duplicate endpoint port allocation: ${endpoint}`)
      }
      seen_ports.add(endpoint)
    }
    for (const extra_port of [proc.pgPort, proc.s3Port]) {
      if (
        extra_port !== undefined &&
        extra_port !== null &&
        !proc.reservedPorts.includes(extra_port)
      ) {
        const endpoint = `${proc.bindIp}:${extra_port}`
        if (seen_ports.has(endpoint)) {
          throw new Error(`duplicate endpoint port allocation: ${endpoint}`)
        }
        seen_ports.add(endpoint)
      }
    }
  }

  const fault = topology.faultAnalysis
  if (requireIndependentDomains) {
    if (fault.co_located_same_host) {
      throw new Error(`fault-domain check failed: ${fault.correlation_warning}`)
    }
    if (fault.effective_failure_domain_count < minIndependentDomains) {
      throw new Error(
        `fault-domain check failed: need >= ${minIndependentDomains} independent domains, got ${fault.effective_failure_domain_count}`
      )
    }
  }
  return fault
}

// Builds `node.nt`, `pg.nt`, `s3.nt`, `obj.nt`, and `compact.nt` payloads for one node.
const buildNodeFiles = (spec, cluster) => {
  const consensus = {
    cluster_id: cluster.clusterId,
    seed_li: cluster.seedLi,
    witness_li: cluster.witnessLi,
    consensus_peer_li: cluster.witnessLi,
    shard_count: cluster.shardCount,
    lease_ttl_ms: cluster.leaseTtlMs,
    heartbeat_ms: cluster.heartbeatMs
  }

  const bindHost = formatHost(spec.bindIp)

  const node_nt = {
    node_id: spec.nodeId,
    worker_core_cnt: spec.workerCoreCnt,
    data_dir: spec.dataDir,
    keyspace_prefix: cluster.keyspacePrefix,
    admin_listen: `${bindHost}:${spec.adminPort}`,
    admin_uds: spec.adminUds,
    peer_listen: `${bindHost}:${spec.peerBasePort}`,
    shutdown_grace_ms: cluster.shutdownGraceMs,
    kv_enabled: true,
    consensus_enabled: true,
    kv_peer_li: cluster.kvPeerLi,
    obj_peer_li: cluster.objPeerLi,
    consensus
  }

  const pg_nt = {
    enabled: spec.pgEnabled,
    plain_listen: `${bindHost}:${spec.pgPort}`
  }

  const s3_nt = {
    enabled: spec.s3Enabled ?? true,
    plain_listen: `${bindHost}:${spec.s3Port}`
  }

  const obj_nt = {
    enabled: true,
    nvme_li: [{ path: spec.diskDir }],
    obj_peer_li: cluster.objPeerLi
  }

  const compact_nt = {
    enabled: !cluster.externalCompactorOnly,
    work_dir: spec.compactWorkDir,
    poll_ms: cluster.compactPollMs,
    heartbeat_ms: cluster.compactHeartbeatMs,
    lease_timeout_ms: cluster.compactLeaseTimeoutMs,
    gc_grace_ms: cluster.compactGcGraceMs,
    max_job_cnt: cluster.compactMaxJobCnt,
    bottommost_level: cluster.compactBottommostLevel
  }

  return {
    'node.nt': renderNt(node_nt) + '\n',
    'pg.nt': renderNt(pg_nt) + '\n',
    's3.nt': renderNt(s3_nt) + '\n',
    'obj.nt': renderNt(obj_nt) + '\n',
    'compact.nt': renderNt(compact_nt) + '\n'
  }
}

// Builds `node.nt` + `compact.nt` for a stateless `anydb-compactd` instance.
// `app/compact/src/config.rs` requires `consensus.cluster_id > 0`,
// non-empty `consensus.seed_li`, and all numeric timing fields in `compact.nt`.
const buildCompactorFiles = (spec, cluster) => {
  const bindHost = formatHost(spec.bindIp)
  const node_nt = {
    node_id: spec.nodeId,
    worker_core_cnt: 1,
    data_dir: spec.dataDir,
    keyspace_prefix: cluster.keyspacePrefix,
    admin_listen: `${bindHost}:${spec.adminPort}`,
    peer_listen: `${bindHost}:${spec.peerBasePort}`,
    shutdown_grace_ms: cluster.shutdownGraceMs,
    consensus: {
      cluster_id: cluster.clusterId,
      seed_li: cluster.objPeerLi
    }
  }

  const compact_nt = {
    enabled: true,
    work_dir: spec.compactWorkDir,
    poll_ms: cluster.compactPollMs,
    heartbeat_ms: cluster.compactHeartbeatMs,
    lease_timeout_ms: cluster.compactLeaseTimeoutMs,
    gc_grace_ms: cluster.compactGcGraceMs,
    max_job_cnt: cluster.compactMaxJobCnt,
    bottommost_level: cluster.compactBottommostLevel
  }

  return {
    'node.nt': renderNt(node_nt) + '\n',
    'compact.nt': renderNt(compact_nt) + '\n'
  }
}

// Generates an isolated multi-node + anydb-compactd cluster configuration under
// a disposable temporary root directory.
export const createClusterTopology = ({
  baseDir = null,
  nodeCount = 3,
  compactorCount = 1,
  basePort = 29_100,
  clusterId = 1001,
  shardCount = 4,
  ecSpec = '1+0',
  keyspacePrefix = null,
  hosts = null,
  compactorHosts = null,
  faultDomains = null,
  writeFiles = false
} = {}) => {
  if (!Number.isInteger(nodeCount) || nodeCount < 1) {
    throw new Error(`nodeCount must be >= 1, got ${nodeCount}`)
  }
  if (!Number.isInteger(compactorCount) || compactorCount < 0) {
    throw new Error(`compactorCount must be >= 0, got ${compactorCount}`)
  }

  const owns_root = baseDir === null,
    root_dir = owns_root ? mkdtempSync(join(tmpdir(), 'anydb-cluster-')) : resolve(baseDir),
    prefix = keyspacePrefix ?? defaultKeyspacePrefix()

  if (typeof prefix !== 'string' || !KEYSPACE_PREFIX_RE.test(prefix)) {
    throw new Error(
      `keyspacePrefix must be 1..=12 ASCII alphanumeric/'_'/'-' characters, got ${String(prefix)}`
    )
  }

  // Reserve a 10-port stride per process to guarantee pg, admin, peer
  // triple (+0 kv, +1 obj, +2 witness), and s3 never collide.
  let next_port = basePort
  const allocNodePorts = () => {
    const start = next_port
    next_port += 10
    return {
      pgPort: start,
      adminPort: start + 1,
      peerBasePort: start + 2,
      kvPort: start + 2,
      objPort: start + 3,
      witnessPort: start + 4,
      s3Port: start + 5,
      reservedPorts: [start, start + 1, start + 2, start + 3, start + 4, start + 5]
    }
  }

  const nodes = []
  for (let idx = 0; idx < nodeCount; idx += 1) {
    const node_id = idx + 1,
      ports = allocNodePorts(),
      host_spec = hosts?.[idx] ?? {},
      bind_ip = host_spec.bindIp ?? '127.0.0.1',
      node_dir = join(root_dir, `node-${node_id}`),
      conf_dir = join(node_dir, 'conf'),
      data_dir = join(node_dir, 'data')

    let customS3Endpoint
    nodes.push({
      nodeId: node_id,
      role: 'anydbd',
      bindIp: bind_ip,
      hostId: host_spec.hostId ?? null,
      faultDomain: faultDomains?.[idx] ?? `domain-${node_id}`,
      pgEnabled: true,
      s3Enabled: true,
      workerCoreCnt: 1,
      confDir: conf_dir,
      adminUds: join(data_dir, 'admin.sock'),
      dataDir: data_dir,
      diskDir: join(node_dir, 'nvme-0'),
      compactWorkDir: join(node_dir, 'compact-work'),
      ...ports,
      get s3Endpoint() {
        if (customS3Endpoint !== undefined) return customS3Endpoint
        if (
          this.s3Enabled === false ||
          !Number.isInteger(this.s3Port) ||
          this.s3Port <= 0 ||
          !this.bindIp
        ) {
          return null
        }
        return `http://${formatHost(this.bindIp)}:${this.s3Port}`
      },
      set s3Endpoint(val) {
        customS3Endpoint = val
      }
    })
  }

  const compactors = []
  for (let idx = 0; idx < compactorCount; idx += 1) {
    const cid = 100 + idx + 1,
      ports = allocNodePorts(),
      comp_host = compactorHosts?.[idx] ?? null,
      c_dir = join(root_dir, `compact-${idx + 1}`)
    compactors.push({
      nodeId: cid,
      role: 'compact',
      bindIp: comp_host ? (comp_host.bindIp ?? '127.0.0.1') : '127.0.0.1',
      hostId: comp_host ? (comp_host.hostId ?? null) : (hosts?.[0]?.hostId ?? null),
      faultDomain: comp_host
        ? (comp_host.faultDomain ?? faultDomains?.[0] ?? 'domain-1')
        : (faultDomains?.[0] ?? 'domain-1'),
      confDir: join(c_dir, 'conf'),
      dataDir: join(c_dir, 'data'),
      compactWorkDir: join(c_dir, 'compact-work'),
      adminPort: ports.adminPort,
      peerBasePort: ports.peerBasePort,
      reservedPorts: [ports.adminPort, ports.peerBasePort]
    })
  }

  const cluster_meta = {
    clusterId,
    shardCount,
    ecSpec,
    keyspacePrefix: prefix,
    leaseTtlMs: 2_000,
    heartbeatMs: 300,
    shutdownGraceMs: 5_000,
    externalCompactorOnly: compactorCount > 0,
    compactPollMs: 200,
    compactHeartbeatMs: 500,
    compactLeaseTimeoutMs: 2_000,
    compactGcGraceMs: 1_000,
    compactMaxJobCnt: 2,
    compactBottommostLevel: 6,
    seedLi: nodes.map((n) => `${formatHost(n.bindIp)}:${n.peerBasePort}`),
    kvPeerLi: nodes.map((n) => `${formatHost(n.bindIp)}:${n.kvPort}`),
    objPeerLi: nodes.map((n) => `${formatHost(n.bindIp)}:${n.objPort}`),
    witnessLi: nodes.map((n) => `${n.nodeId}@${formatHost(n.bindIp)}:${n.witnessPort}`)
  }

  for (const node of nodes) {
    node.files = buildNodeFiles(node, cluster_meta)
  }
  for (const comp of compactors) {
    comp.files = buildCompactorFiles(comp, cluster_meta)
  }

  const topology = {
    rootDir: root_dir,
    keyspacePrefix: prefix,
    clusterId,
    nodes,
    compactors,
    faultAnalysis: analyzeFaultDomains(nodes),
    cleanup: () => {
      if (owns_root) rmSync(root_dir, { recursive: true, force: true })
    }
  }

  validateTopologySafety(topology, { requireIndependentDomains: false })

  if (writeFiles) {
    for (const node of nodes) {
      mkdirSync(node.confDir, { recursive: true })
      mkdirSync(node.dataDir, { recursive: true })
      mkdirSync(node.diskDir, { recursive: true })
      mkdirSync(node.compactWorkDir, { recursive: true })
      for (const [name, content] of Object.entries(node.files)) {
        writeFileSync(join(node.confDir, name), content, 'utf8')
      }
    }
    for (const comp of compactors) {
      mkdirSync(comp.confDir, { recursive: true })
      mkdirSync(comp.dataDir, { recursive: true })
      mkdirSync(comp.compactWorkDir, { recursive: true })
      for (const [name, content] of Object.entries(comp.files)) {
        writeFileSync(join(comp.confDir, name), content, 'utf8')
      }
    }
  }

  return topology
}
