import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  analyzeFaultDomains,
  createClusterTopology,
  renderNt,
  validateTopologySafety
} from './topology.js'

describe('renderNt', () => {
  test('renders scalar, array, and nested object fields without unsupported keys', () => {
    const out = renderNt({
      node_id: 1,
      peer_listen: '127.0.0.1:29102',
      consensus: {
        cluster_id: 1001,
        seed_li: ['127.0.0.1:29102', '127.0.0.1:29112']
      },
      pool_li: [{ name: 'default', ec: '1+0' }]
    })
    expect(out).toContain('node_id: 1')
    expect(out).toContain('  seed_li:\n    - 127.0.0.1:29102')
    expect(out).toContain('pool_li:\n  -\n    name: default\n    ec: 1+0')
  })
})

describe('createClusterTopology', () => {
  test('writes isolated conf-dir .nt files for anydbd and anydb-compactd', () => {
    const topo = createClusterTopology({
      nodeCount: 3,
      compactorCount: 1,
      writeFiles: true
    })
    try {
      expect(topo.nodes.length).toBe(3)
      expect(topo.compactors.length).toBe(1)
      expect(topo.faultAnalysis.effective_host_domain_count).toBe(1)
      expect(topo.faultAnalysis.co_located_same_host).toBe(true)

      const n1_conf = topo.nodes[0].confDir,
        c1_conf = topo.compactors[0].confDir

      expect(topo.nodes[0].peerBasePort).toBe(29102)
      expect(topo.nodes[0].kvPort).toBe(29102)
      expect(topo.nodes[0].objPort).toBe(29103)
      expect(topo.nodes[0].witnessPort).toBe(29104)
      expect(topo.nodes[0].s3Port).toBe(29105)

      expect(existsSync(join(n1_conf, 'node.nt'))).toBe(true)
      expect(existsSync(join(n1_conf, 'pg.nt'))).toBe(true)
      expect(existsSync(join(n1_conf, 's3.nt'))).toBe(true)
      expect(existsSync(join(n1_conf, 'obj.nt'))).toBe(true)
      expect(existsSync(join(n1_conf, 'compact.nt'))).toBe(true)
      expect(existsSync(join(c1_conf, 'node.nt'))).toBe(true)
      expect(existsSync(join(c1_conf, 'compact.nt'))).toBe(true)
      expect(existsSync(join(c1_conf, 'pg.nt'))).toBe(false)
      expect(existsSync(join(c1_conf, 's3.nt'))).toBe(false)

      const node_nt = readFileSync(join(n1_conf, 'node.nt'), 'utf8'),
        pg_nt = readFileSync(join(n1_conf, 'pg.nt'), 'utf8'),
        s3_nt = readFileSync(join(n1_conf, 's3.nt'), 'utf8'),
        obj_nt = readFileSync(join(n1_conf, 'obj.nt'), 'utf8'),
        comp_node_nt = readFileSync(join(c1_conf, 'node.nt'), 'utf8'),
        compact_nt = readFileSync(join(c1_conf, 'compact.nt'), 'utf8')

      // `election_timeout_ms` must never be emitted for leaderless witness consensus.
      expect(node_nt).not.toContain('election_timeout_ms')
      expect(node_nt).toContain(`admin_uds: ${join(topo.nodes[0].dataDir, 'admin.sock')}`)
      expect(topo.nodes[0].adminUds).toBe(join(topo.nodes[0].dataDir, 'admin.sock'))
      expect(pg_nt).toContain('enabled: true')
      expect(pg_nt).toContain(`plain_listen: 127.0.0.1:${topo.nodes[0].pgPort}`)
      expect(s3_nt).toContain('enabled: true')
      expect(s3_nt).toContain(`plain_listen: 127.0.0.1:${topo.nodes[0].s3Port}`)
      expect(topo.nodes[0].reservedPorts).toContain(topo.nodes[0].pgPort)
      expect(topo.nodes[0].reservedPorts).toContain(topo.nodes[0].s3Port)
      expect(topo.nodes[0].s3Endpoint).toBe(`http://127.0.0.1:${topo.nodes[0].s3Port}`)
      topo.nodes[0].s3Port = 39105
      expect(topo.nodes[0].s3Endpoint).toBe('http://127.0.0.1:39105')
      topo.nodes[0].s3Port = 29105
      topo.nodes[0].s3Endpoint = 'http://10.0.0.5:9010'
      expect(topo.nodes[0].s3Endpoint).toBe('http://10.0.0.5:9010')
      topo.nodes[0].s3Endpoint = undefined
      expect(topo.nodes[0].s3Endpoint).toBe('http://127.0.0.1:29105')
      topo.nodes[0].s3Enabled = false
      expect(topo.nodes[0].s3Endpoint).toBeNull()
      topo.nodes[0].s3Enabled = true
      expect(node_nt).toContain('kv_peer_li:\n  - 127.0.0.1:29102')
      expect(node_nt).toContain('obj_peer_li:\n  - 127.0.0.1:29103')
      expect(node_nt).toContain('witness_li:\n    - 1@127.0.0.1:29104')
      expect(node_nt).toContain('consensus_peer_li:')
      expect(obj_nt).not.toContain('pool_li')
      expect(obj_nt).toContain('nvme_li:')
      expect(obj_nt).toContain('obj_peer_li:\n  - 127.0.0.1:29103')
      // `anydb-compactd` dials `consensus.seed_li` directly as `ObjRpcServer` (`peer_listen + 1`).
      expect(comp_node_nt).toContain(
        '  seed_li:\n    - 127.0.0.1:29103\n    - 127.0.0.1:29113\n    - 127.0.0.1:29123'
      )
      expect(compact_nt).toContain('enabled: true')
      expect(compact_nt).toContain('lease_timeout_ms: 2000')
    } finally {
      topo.cleanup()
    }
    expect(existsSync(topo.rootDir)).toBe(false)
  })

  test('refuses protected system directories and duplicate pgPort allocations', () => {
    const topo = createClusterTopology({
      baseDir: '/tmp/anydb-safe-check',
      writeFiles: false
    })
    topo.nodes[0].dataDir = '/etc/anydb/bad'
    expect(() => validateTopologySafety(topo)).toThrow('refusing protected host path')

    const topo_uds = createClusterTopology({
      baseDir: '/tmp/anydb-safe-check-uds',
      writeFiles: false
    })
    topo_uds.nodes[0].adminUds = '/tmp/../etc/anydb/admin.sock'
    expect(() => validateTopologySafety(topo_uds)).toThrow('refusing protected host path')

    const topo_port = createClusterTopology({
      baseDir: '/tmp/anydb-safe-check-port',
      nodeCount: 2,
      compactorCount: 0,
      writeFiles: false
    })
    topo_port.nodes[1].pgPort = topo_port.nodes[0].pgPort
    expect(() => validateTopologySafety(topo_port)).toThrow('duplicate endpoint port allocation')

    const topo_intra = createClusterTopology({
      baseDir: '/tmp/anydb-safe-check-intra',
      nodeCount: 1,
      compactorCount: 0,
      writeFiles: false
    })
    topo_intra.nodes[0].pgPort = topo_intra.nodes[0].adminPort
    expect(() => validateTopologySafety(topo_intra)).toThrow('duplicate endpoint port allocation')

    const topo_s3 = createClusterTopology({
      baseDir: '/tmp/anydb-safe-check-s3-port',
      nodeCount: 2,
      compactorCount: 0,
      writeFiles: false
    })
    topo_s3.nodes[1].s3Port = topo_s3.nodes[0].s3Port
    expect(() => validateTopologySafety(topo_s3)).toThrow('duplicate endpoint port allocation')

    const topo_s3_intra = createClusterTopology({
      baseDir: '/tmp/anydb-safe-check-s3-intra',
      nodeCount: 1,
      compactorCount: 0,
      writeFiles: false
    })
    topo_s3_intra.nodes[0].s3Port = topo_s3_intra.nodes[0].adminPort
    expect(() => validateTopologySafety(topo_s3_intra)).toThrow(
      'duplicate endpoint port allocation'
    )
  })

  test('keeps default keyspacePrefix within 1..=12 valid ASCII bytes and rejects oversized prefixes', () => {
    const topo = createClusterTopology({ writeFiles: false })
    expect(Buffer.byteLength(topo.keyspacePrefix, 'utf8')).toBeGreaterThanOrEqual(1)
    expect(Buffer.byteLength(topo.keyspacePrefix, 'utf8')).toBeLessThanOrEqual(12)
    expect(topo.keyspacePrefix).toMatch(/^[A-Za-z0-9_-]{1,12}$/)
    expect(topo.nodes[0].files['node.nt']).toContain(`keyspace_prefix: ${topo.keyspacePrefix}`)
    expect(() =>
      createClusterTopology({
        keyspacePrefix: 'iso_too_long_prefix',
        writeFiles: false
      })
    ).toThrow('keyspacePrefix must be 1..=12')
  })

  test('supports optional compactorHosts for heterogeneous compactors while keeping fallback defaults when omitted', () => {
    const hosts = [
      { hostId: 'c1', bindIp: '10.0.1.11' },
      { hostId: 'c2', bindIp: '10.0.1.12' },
      { hostId: 'c3', bindIp: '10.0.1.13' }
    ]
    const faultDomains = ['az-1', 'az-2', 'az-3']

    const legacyTopo = createClusterTopology({
      nodeCount: 3,
      compactorCount: 1,
      hosts,
      faultDomains,
      writeFiles: false
    })
    try {
      expect(legacyTopo.compactors[0].bindIp).toBe('127.0.0.1')
      expect(legacyTopo.compactors[0].hostId).toBe('c1')
      expect(legacyTopo.compactors[0].faultDomain).toBe('az-1')
    } finally {
      legacyTopo.cleanup()
    }

    const heteroTopo = createClusterTopology({
      nodeCount: 3,
      compactorCount: 2,
      hosts,
      compactorHosts: [
        { hostId: 'n1', bindIp: '10.0.9.10', faultDomain: 'arm-n1' },
        { hostId: null, bindIp: '10.0.9.11' }
      ],
      faultDomains,
      writeFiles: false
    })
    try {
      expect(heteroTopo.compactors[0].bindIp).toBe('10.0.9.10')
      expect(heteroTopo.compactors[0].hostId).toBe('n1')
      expect(heteroTopo.compactors[0].faultDomain).toBe('arm-n1')
      expect(heteroTopo.compactors[0].files['node.nt']).toContain(
        `admin_listen: 10.0.9.10:${heteroTopo.compactors[0].adminPort}`
      )
      expect(heteroTopo.compactors[0].files['node.nt']).toContain(
        `peer_listen: 10.0.9.10:${heteroTopo.compactors[0].peerBasePort}`
      )
      expect(heteroTopo.compactors[0].files['node.nt']).toContain(
        `10.0.1.11:${heteroTopo.nodes[0].objPort}`
      )
      // Explicit compactor host entry with hostId: null must not inherit hosts[0].hostId.
      expect(heteroTopo.compactors[1].bindIp).toBe('10.0.9.11')
      expect(heteroTopo.compactors[1].hostId).toBeNull()
      expect(heteroTopo.compactors[1].faultDomain).toBe('az-1')
      expect(heteroTopo.faultAnalysis.effective_host_domain_count).toBe(3)
    } finally {
      heteroTopo.cleanup()
    }
  })
})

describe('analyzeFaultDomains', () => {
  test('detects 5 co-located processes on localhost as 1 host domain, not 5', () => {
    const topo = createClusterTopology({
      nodeCount: 5,
      compactorCount: 1,
      hosts: [
        { bindIp: '127.0.0.1' },
        { bindIp: '127.0.0.2' },
        { bindIp: '127.0.0.3' },
        { bindIp: '127.0.0.4' },
        { bindIp: '127.0.0.5' }
      ],
      faultDomains: ['az-a', 'az-b', 'az-c', 'az-d', 'az-e']
    })

    expect(topo.faultAnalysis.voter_count).toBe(5)
    expect(topo.faultAnalysis.declared_domain_count).toBe(5)
    expect(topo.faultAnalysis.effective_host_domain_count).toBe(1)
    expect(topo.faultAnalysis.effective_failure_domain_count).toBe(1)
    expect(topo.faultAnalysis.co_located_same_host).toBe(true)
    expect(topo.faultAnalysis.domain_spoof_detected).toBe(true)
    expect(topo.faultAnalysis.max_tolerable_host_failures).toBe(0)
    expect(topo.faultAnalysis.correlation_warning).toContain(
      '5 nodes yield only 1 independent host domain(s)'
    )
    expect(() =>
      validateTopologySafety(topo, {
        requireIndependentDomains: true,
        minIndependentDomains: 3
      })
    ).toThrow('fault-domain check failed')
  })

  test('reports 5 independent failure domains only when spread across 5 distinct physical hosts', () => {
    const fault = analyzeFaultDomains([
      { nodeId: 1, bindIp: '10.0.1.11', hostId: 'host-1', faultDomain: 'az-1' },
      { nodeId: 2, bindIp: '10.0.2.11', hostId: 'host-2', faultDomain: 'az-2' },
      { nodeId: 3, bindIp: '10.0.3.11', hostId: 'host-3', faultDomain: 'az-3' },
      { nodeId: 4, bindIp: '10.0.4.11', hostId: 'host-4', faultDomain: 'az-4' },
      { nodeId: 5, bindIp: '10.0.5.11', hostId: 'host-5', faultDomain: 'az-5' }
    ])
    expect(fault.effective_host_domain_count).toBe(5)
    expect(fault.effective_failure_domain_count).toBe(5)
    expect(fault.co_located_same_host).toBe(false)
    expect(fault.max_tolerable_host_failures).toBe(2)
    expect(fault.correlation_warning).toBeNull()
  })
})
