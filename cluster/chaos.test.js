import { describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { createServer } from 'node:net'
import {
  createMonotonicClock,
  executeFaultRound,
  runChaosDrill,
  runChaosMatrix,
  sampleThreePartyConsensus
} from './chaos.js'
import {
  ADMIN_CHALLENGE_NONCE_LEN,
  ClusterDriver,
  UDS_FRAME_LEN_PREFIX_BYTE,
  decodeAdminUdsRequest,
  decodeUdsFrameLen,
  encodeAdminUdsChallenge,
  encodeAdminUdsResponse,
  encodeUdsFrame
} from './driver.js'
import {
  WriteLedger,
  bytesEqual,
  compareBytes,
  hasBytePrefix,
  hexToBytes,
  keyToHex,
  namespaceCreate,
  scopedKey,
  sha256Hex,
  toBytes
} from './ledger.js'
import {
  createPgCliDataPlane,
  parseCliArgs,
  resolveDefaultAnydbdBin,
  resolveDefaultCliBin,
  resolveDefaultCompactBin,
  runCli
} from './run.js'
import { encodeRootS3AccessKey } from '../s3/config.js'
import { createClusterTopology } from './topology.js'

const EXPECTED_AK2_CRED = encodeRootS3AccessKey(1n, 5)

const encodePgFrame = (type, payload) => {
  const hdr = Buffer.alloc(5)
  hdr.write(type, 0, 'latin1')
  hdr.writeInt32BE(payload.length + 4, 1)
  return Buffer.concat([hdr, payload])
}

const encodePgAuth = (code) => {
  const buf = Buffer.alloc(4)
  buf.writeInt32BE(code, 0)
  return encodePgFrame('R', buf)
}

const encodePgReady = (status = 'I') => encodePgFrame('Z', Buffer.from(status, 'latin1'))

const encodePgRowDesc = (cols) => {
  const parts = [Buffer.alloc(2)]
  parts[0].writeInt16BE(cols.length, 0)
  for (const col of cols) {
    parts.push(Buffer.from(`${col}\0`, 'utf8'), Buffer.alloc(18))
  }
  return encodePgFrame('T', Buffer.concat(parts))
}

const encodePgDataRow = (vals) => {
  const parts = [Buffer.alloc(2)]
  parts[0].writeInt16BE(vals.length, 0)
  for (const v of vals) {
    if (v === null || v === undefined) {
      const lenBuf = Buffer.alloc(4)
      lenBuf.writeInt32BE(-1, 0)
      parts.push(lenBuf)
    } else {
      const raw = Buffer.from(String(v), 'utf8'),
        lenBuf = Buffer.alloc(4)
      lenBuf.writeInt32BE(raw.length, 0)
      parts.push(lenBuf, raw)
    }
  }
  return encodePgFrame('D', Buffer.concat(parts))
}

const encodePgCmdComplete = (tag) => encodePgFrame('C', Buffer.from(`${tag}\0`, 'utf8'))

const encodePgError = (msg) =>
  encodePgFrame('E', Buffer.from(`SERROR\0C42000\0M${msg}\0\0`, 'utf8'))

// Spins up an in-process PostgreSQL v3 TCP wire server with transactional fence/ledger state.
const startMockPgWireServer = async ({ expectedPassword }) => {
  const fence = { gen: 1, watermark: 0 },
    kv = new Map(),
    seenSql = []
  let connectionCount = 0

  const execSqlOnServer = (sql, txnState) => {
    const trimmed = sql.trim()
    seenSql.push(trimmed)
    if (trimmed === 'BEGIN') {
      txnState.active = true
      txnState.snapshotKv = new Map(kv)
      txnState.snapshotFence = { ...fence }
      return { cols: [], rows: [], tag: 'BEGIN' }
    }
    if (trimmed === 'COMMIT') {
      txnState.active = false
      txnState.snapshotKv = null
      txnState.snapshotFence = null
      return { cols: [], rows: [], tag: 'COMMIT' }
    }
    if (trimmed === 'ROLLBACK') {
      if (txnState.active && txnState.snapshotKv && txnState.snapshotFence) {
        kv.clear()
        for (const [k, v] of txnState.snapshotKv.entries()) kv.set(k, v)
        fence.gen = txnState.snapshotFence.gen
        fence.watermark = txnState.snapshotFence.watermark
      }
      txnState.active = false
      txnState.snapshotKv = null
      txnState.snapshotFence = null
      return { cols: [], rows: [], tag: 'ROLLBACK' }
    }
    if (trimmed.startsWith('CREATE TABLE IF NOT EXISTS')) {
      return { cols: [], rows: [], tag: 'CREATE TABLE' }
    }
    if (trimmed.includes('chaos_fence_') && trimmed.startsWith('INSERT INTO')) {
      const m = /VALUES \('active',\s*(\d+),\s*0\)/.exec(trimmed)
      const nextGen = m ? Number(m[1]) : 1
      if (trimmed.includes('DO UPDATE SET gen = EXCLUDED.gen') && fence.gen < nextGen) {
        fence.gen = nextGen
      }
      return { cols: [], rows: [], tag: 'INSERT 0 1' }
    }
    if (trimmed.includes('chaos_fence_') && trimmed.startsWith('SELECT gen, watermark')) {
      return {
        cols: ['gen', 'watermark'],
        rows: [[String(fence.gen), String(fence.watermark)]],
        tag: 'SELECT 1'
      }
    }
    if (trimmed.includes('chaos_fence_') && trimmed.startsWith('UPDATE')) {
      const m = /SET watermark = (\d+)/.exec(trimmed)
      fence.watermark = Number(m[1])
      return {
        cols: ['watermark'],
        rows: [[String(fence.watermark)]],
        tag: 'UPDATE 1'
      }
    }
    if (trimmed.includes('chaos_ledger_') && trimmed.startsWith('INSERT INTO')) {
      const m = /VALUES \('([^']*)',\s*'([^']*)',\s*(\d+)\)/.exec(trimmed)
      const k = m[1],
        v = m[2],
        g = Number(m[3])
      if (trimmed.includes('ON CONFLICT (k) DO NOTHING')) {
        if (kv.has(k)) {
          return { cols: ['k'], rows: [], tag: 'INSERT 0 0' }
        }
        kv.set(k, { v, gen: g })
        return { cols: ['k'], rows: [[k]], tag: 'INSERT 0 1' }
      }
      if (trimmed.includes('DO UPDATE') && trimmed.includes('.gen <= EXCLUDED.gen')) {
        const cur = kv.get(k)
        if (cur && cur.gen > g) {
          return { cols: ['k'], rows: [], tag: 'INSERT 0 0' }
        }
        kv.set(k, { v, gen: g })
        return { cols: ['k'], rows: [[k]], tag: 'INSERT 0 1' }
      }
      kv.set(k, { v, gen: g })
      return { cols: [], rows: [], tag: 'INSERT 0 1' }
    }
    if (trimmed.includes('chaos_ledger_') && trimmed.startsWith('UPDATE')) {
      const m =
        /SET v = '([^']*)',\s*gen = (\d+) WHERE k = '([^']*)' AND v = '([^']*)'(?:\s+AND gen <= (\d+))?/.exec(
          trimmed
        )
      const v = m[1],
        g = Number(m[2]),
        k = m[3],
        e = m[4],
        maxGen = m[5] !== undefined ? Number(m[5]) : null,
        cur = kv.get(k)
      if (!cur || cur.v !== e || (maxGen !== null && cur.gen > maxGen)) {
        return { cols: ['k'], rows: [], tag: 'UPDATE 0' }
      }
      kv.set(k, { v, gen: g })
      return { cols: ['k'], rows: [[k]], tag: 'UPDATE 1' }
    }
    if (trimmed.includes('chaos_ledger_') && trimmed.startsWith('DELETE FROM')) {
      const m = /WHERE k = '([^']*)'(?:\s+AND gen <= (\d+))?/.exec(trimmed)
      const cur = kv.get(m[1])
      if (cur && m[2] !== undefined && cur.gen > Number(m[2])) {
        return {
          cols: trimmed.includes('RETURNING k') ? ['k'] : [],
          rows: [],
          tag: 'DELETE 0'
        }
      }
      const existed = kv.delete(m[1])
      return {
        cols: trimmed.includes('RETURNING k') ? ['k'] : [],
        rows: existed && trimmed.includes('RETURNING k') ? [[m[1]]] : [],
        tag: existed ? 'DELETE 1' : 'DELETE 0'
      }
    }
    if (trimmed.includes('chaos_ledger_') && trimmed.startsWith('SELECT gen FROM')) {
      const m = /WHERE k = '([^']*)'/.exec(trimmed)
      const cur = kv.get(m[1])
      return {
        cols: ['gen'],
        rows: cur ? [[String(cur.gen)]] : [],
        tag: cur ? 'SELECT 1' : 'SELECT 0'
      }
    }
    if (trimmed.includes('chaos_ledger_') && trimmed.startsWith('SELECT v FROM')) {
      const m = /WHERE k = '([^']*)'/.exec(trimmed)
      const cur = kv.get(m[1])
      return {
        cols: ['v'],
        rows: cur ? [[cur.v]] : [],
        tag: cur ? 'SELECT 1' : 'SELECT 0'
      }
    }
    if (trimmed.startsWith('SELECT anydb.s3_key_new(')) {
      return {
        cols: ['s3_key_new'],
        rows: [
          [
            JSON.stringify({
              ok: true,
              access_key: EXPECTED_AK2_CRED,
              credential_id: 5,
              tenant_id: 1,
              principal_id: 1
            })
          ]
        ],
        tag: 'SELECT 1'
      }
    }
    if (trimmed.includes('chaos_ledger_') && trimmed.startsWith('SELECT k, v FROM')) {
      const m = /WHERE k LIKE '([^']*)%'/.exec(trimmed),
        p = m[1],
        hits = []
      for (const [k, row] of kv.entries()) {
        if (k.startsWith(p)) hits.push([k, row.v])
      }
      hits.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      return { cols: ['k', 'v'], rows: hits, tag: `SELECT ${hits.length}` }
    }
    throw new Error(`unsupported test SQL: ${trimmed}`)
  }

  const sockets = new Set()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    connectionCount += 1
    let buf = Buffer.alloc(0),
      authed = false
    const txnState = { active: false, snapshotKv: null, snapshotFence: null }

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, Buffer.from(chunk)])
      for (;;) {
        if (!authed) {
          if (buf.length < 8) return
          const len = buf.readInt32BE(0)
          if (buf.length < len) return
          buf = buf.subarray(len)
          authed = 'await_pw'
          socket.write(encodePgAuth(3))
          continue
        }
        if (buf.length < 5) return
        const msgType = String.fromCharCode(buf[0]),
          msgLen = buf.readInt32BE(1)
        if (buf.length < 1 + msgLen) return
        const payload = buf.subarray(5, 1 + msgLen)
        buf = buf.subarray(1 + msgLen)

        if (authed === 'await_pw' && msgType === 'p') {
          const pw = payload.toString('utf8').replace(/\0+$/, '')
          if (pw !== expectedPassword) {
            socket.write(encodePgError('password authentication failed'))
            socket.end()
            return
          }
          authed = true
          socket.write(Buffer.concat([encodePgAuth(0), encodePgReady('I')]))
          continue
        }
        if (msgType === 'X') {
          socket.end()
          return
        }
        if (msgType === 'Q') {
          const sql = payload.toString('utf8').replace(/\0+$/, '')
          try {
            const res = execSqlOnServer(sql, txnState),
              out = []
            if (res.cols.length > 0) {
              out.push(encodePgRowDesc(res.cols))
              for (const r of res.rows) out.push(encodePgDataRow(r))
            }
            out.push(encodePgCmdComplete(res.tag))
            out.push(encodePgReady(txnState.active ? 'T' : 'I'))
            socket.write(Buffer.concat(out))
          } catch (err) {
            socket.write(
              Buffer.concat([
                encodePgError(err.message),
                encodePgReady(txnState.active ? 'E' : 'I')
              ])
            )
          }
        }
      }
    })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    port,
    fence,
    kv,
    seenSql,
    getConnectionCount: () => connectionCount,
    close: () => {
      for (const s of sockets) s.destroy()
      return new Promise((resolve) => server.close(resolve))
    }
  }
}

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
    spawn_calls = [],
    witness_calls = [],
    mock_children = new Map()

  let current_gen = 1,
    commit_watermark = 0,
    term = 1,
    member_epoch = 1,
    members = topology.nodes.map((n) => n.nodeId),
    write_counter = 0

  const spawnFn = (cmd, opts) => {
    spawn_calls.push({
      cmd,
      confDir: opts.env.ANYDB_CONF_DIR,
      env: opts.env
    })
    const conf_dir = opts.env.ANYDB_CONF_DIR
    if (opts.env.ANYDB_READY_FILE) {
      writeFileSync(opts.env.ANYDB_READY_FILE, `ready node=compact seed=mock\n`, 'utf8')
    }
    let resolve_exit
    const exited = new Promise((resolve) => {
      resolve_exit = resolve
    })
    const child = {
      killedWith: null,
      kill(sig) {
        this.killedWith = sig
        const code = sig === 'SIGKILL' ? 137 : gracefulExitCode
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
      spec = topology.nodes.find((n) => n.adminPort === port)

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
            self_id: spec.nodeId,
            local_addr: `${spec.bindIp}:${spec.witnessPort}`,
            local_addr_li: [`${spec.bindIp}:${spec.witnessPort}`],
            member_li: members,
            comm_peer_li: members,
            fenced: false,
            committed_slot: commit_watermark === 0 ? null : commit_watermark,
            term,
            member_epoch
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      const body = JSON.parse(init.body ?? '{}')
      witness_calls.push({ path: parsed.pathname, body, nodeId: spec.nodeId })
      if (parsed.pathname === '/api/v1/witness/begin-reconfig') {
        members = [...body.voters]
        member_epoch += 1
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    return new Response('not found\n', { status: 404 })
  }

  let driver = null
  const dataPlane = {
    async advanceOwner({ generation }) {
      current_gen = generation
      term = generation
    },
    async write({ entryNodeId, op, key, value, expected, hasExpected, generation, seq }) {
      // Yield one tick so concurrent pre_commit stopNode('kill') can abort in-flight writes.
      await Promise.resolve()
      if (driver && entryNodeId && !driver.procs.get(entryNodeId)?.alive) {
        return { ok: false, fenced: false, reason: 'owner_killed_pre_commit' }
      }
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
      if (op === 'delete') {
        kv_state.delete(k_hex)
      } else if (dropAckedWriteOnRound !== write_counter) {
        kv_state.set(k_hex, toBytes(value))
      }
      commit_watermark = Math.max(commit_watermark + 1, seq)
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
    async readFenceState() {
      return { id: 'active', gen: current_gen, watermark: commit_watermark }
    },
    async putObject({ id, payload }) {
      obj_state.set(id, new Uint8Array(payload))
    },
    async readObjectDigest({ id }) {
      const payload = obj_state.get(id)
      if (!payload) return null
      return { sha256: sha256Hex(payload), size: payload.length }
    },
    async syncNode() {}
  }

  driver = new ClusterDriver({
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
    expect(() => parseCliArgs(['--nodes', ''])).toThrow('--nodes')
    expect(() => parseCliArgs(['--compactors', ''])).toThrow('--compactors')
    expect(() => parseCliArgs(['--compactors', '   '])).toThrow('--compactors')
    expect(() => parseCliArgs(['--seed', ''])).toThrow('--seed')
    expect(() => parseCliArgs(['--seed', '   '])).toThrow('--seed')
    expect(() => parseCliArgs(['--seed', '-1'])).toThrow('--seed')
    expect(() => parseCliArgs(['--seed', '1.5'])).toThrow('--seed')
  })

  test('resolves app workspace binary path by default with root target fallback', () => {
    const def = parseCliArgs([], {}, () => false)
    expect(def.bin.endsWith('/anydb/app/target/debug/anydbd')).toBe(true)
    expect(def.compactBin.endsWith('/anydb/app/target/debug/anydb-compactd')).toBe(true)
    expect(def.cliBin.endsWith('/anydb/app/target/debug/anydb')).toBe(true)
    expect(def.adminToken).toBeNull()

    const fallback_anydbd = resolveDefaultAnydbdBin((p) => p.endsWith('/anydb/target/debug/anydbd'))
    expect(fallback_anydbd.endsWith('/anydb/target/debug/anydbd')).toBe(true)
    expect(fallback_anydbd.endsWith('/app/target/debug/anydbd')).toBe(false)

    const fallback_compact = resolveDefaultCompactBin((p) =>
      p.endsWith('/anydb/target/debug/anydb-compactd')
    )
    expect(fallback_compact.endsWith('/anydb/target/debug/anydb-compactd')).toBe(true)
    expect(fallback_compact.endsWith('/app/target/debug/anydb-compactd')).toBe(false)

    const fallback_cli = resolveDefaultCliBin((p) => p.endsWith('/anydb/target/debug/anydb'))
    expect(fallback_cli.endsWith('/anydb/target/debug/anydb')).toBe(true)
    expect(fallback_cli.endsWith('/app/target/debug/anydb')).toBe(false)

    expect(resolveDefaultAnydbdBin(() => true).endsWith('/anydb/app/target/debug/anydbd')).toBe(
      true
    )
    expect(
      resolveDefaultCompactBin(() => true).endsWith('/anydb/app/target/debug/anydb-compactd')
    ).toBe(true)
    expect(resolveDefaultCliBin(() => true).endsWith('/anydb/app/target/debug/anydb')).toBe(true)

    const overridden = parseCliArgs([], {
      ANYDBD_BIN: '/custom/anydbd',
      ANYDB_COMPACTD_BIN: '/custom/compactd',
      ANYDB_CLI_BIN: '/custom/anydb',
      ANYDB_ADMIN_TOKEN: 'ignored-static-token'
    })
    expect(overridden.bin).toBe('/custom/anydbd')
    expect(overridden.compactBin).toBe('/custom/compactd')
    expect(overridden.cliBin).toBe('/custom/anydb')
    expect(overridden.adminToken).toBeNull()

    const explicit_tok = parseCliArgs(['--admin-token', 'adb1.explicit'])
    expect(explicit_tok.adminToken).toBe('adb1.explicit')
    expect(() => parseCliArgs(['--admin-token', 'static-token'])).toThrow('adb1.*')
  })

  test('parses --hosts and --ssh-targets for ssh mode while preserving local defaults', () => {
    const local_def = parseCliArgs([], {})
    expect(local_def.mode).toBe('local')
    expect(local_def.hosts).toBeNull()
    expect(local_def.sshTargets).toEqual({})

    const pos = parseCliArgs(
      [
        '--mode',
        'ssh',
        '--nodes',
        '3',
        '--hosts',
        '10.0.1.11,10.0.1.12,10.0.1.13',
        '--ssh-targets',
        'ops@10.0.1.11,ops@10.0.1.12,ops@10.0.1.13',
        '--require-independent-domains'
      ],
      {}
    )
    expect(pos.mode).toBe('ssh')
    expect(pos.hosts).toEqual([
      { bindIp: '10.0.1.11', hostId: null },
      { bindIp: '10.0.1.12', hostId: null },
      { bindIp: '10.0.1.13', hostId: null }
    ])
    expect(pos.sshTargets).toEqual({
      '10.0.1.11': 'ops@10.0.1.11',
      '10.0.1.12': 'ops@10.0.1.12',
      '10.0.1.13': 'ops@10.0.1.13'
    })

    const keyed = parseCliArgs([], {
      ANYDB_CLUSTER_HOSTS: 'c1=10.0.2.11,c2=10.0.2.12,c3=10.0.2.13',
      ANYDB_SSH_TARGETS: 'c1=root@c1,c2=root@c2,c3=root@c3'
    })
    expect(keyed.hosts).toEqual([
      { hostId: 'c1', bindIp: '10.0.2.11' },
      { hostId: 'c2', bindIp: '10.0.2.12' },
      { hostId: 'c3', bindIp: '10.0.2.13' }
    ])
    expect(keyed.sshTargets).toEqual({
      c1: 'root@c1',
      c2: 'root@c2',
      c3: 'root@c3'
    })

    expect(() => parseCliArgs(['--nodes', '3', '--hosts', '10.0.1.11,10.0.1.12'], {})).toThrow(
      '--hosts count (2) must match --nodes (3)'
    )
    expect(() =>
      parseCliArgs(['--nodes', '3', '--ssh-targets', 'ops@10.0.1.11,ops@10.0.1.12'], {})
    ).toThrow('requires --hosts')
    expect(() =>
      parseCliArgs(
        [
          '--nodes',
          '2',
          '--hosts',
          '10.0.1.11,10.0.1.12',
          '--ssh-targets',
          '10.0.1.11=ops@10.0.1.11,ops@10.0.1.12'
        ],
        {}
      )
    ).toThrow('cannot mix')
  })

  test('parses --compactor-hosts and --compactor-ssh-targets with env fallbacks and validation', () => {
    const omitted = parseCliArgs([], {})
    expect(omitted.compactorHosts).toBeNull()
    expect(omitted.compactorSshTargets).toEqual({})

    const cliPos = parseCliArgs(
      [
        '--mode',
        'ssh',
        '--nodes',
        '3',
        '--compactors',
        '1',
        '--hosts',
        'c1=10.0.1.11,c2=10.0.1.12,c3=10.0.1.13',
        '--ssh-targets',
        'ops@c1,ops@c2,ops@c3',
        '--compactor-hosts',
        'n1=10.0.9.10',
        '--compactor-ssh-targets',
        'ops@n1'
      ],
      {}
    )
    expect(cliPos.compactorHosts).toEqual([{ hostId: 'n1', bindIp: '10.0.9.10' }])
    expect(cliPos.compactorSshTargets).toEqual({ n1: 'ops@n1' })

    const envKeyed = parseCliArgs([], {
      ANYDB_COMPACTOR_HOSTS: 'n1=10.0.9.10',
      ANYDB_COMPACTOR_SSH_TARGETS: 'n1=root@n1'
    })
    expect(envKeyed.compactorHosts).toEqual([{ hostId: 'n1', bindIp: '10.0.9.10' }])
    expect(envKeyed.compactorSshTargets).toEqual({ n1: 'root@n1' })

    const defaultSinglePos = parseCliArgs(['--compactor-ssh-targets', 'ops@n1'], {})
    expect(defaultSinglePos.compactorHosts).toBeNull()
    expect(defaultSinglePos.compactorSshTargets).toEqual({ '127.0.0.1': 'ops@n1' })

    expect(() =>
      parseCliArgs(['--compactors', '0', '--compactor-hosts', 'n1=10.0.9.10'], {})
    ).toThrow('--compactor-hosts cannot be set when --compactors is 0')
    expect(() =>
      parseCliArgs(['--compactors', '2', '--compactor-hosts', 'n1=10.0.9.10'], {})
    ).toThrow('--compactor-hosts count (1) must match --compactors (2)')
    expect(() =>
      parseCliArgs(['--compactors', '2', '--compactor-ssh-targets', 'ops@n1,ops@n2'], {})
    ).toThrow('requires --compactor-hosts')
  })
})

describe('ClusterDriver and chaos 100-round state machine', () => {
  test('authenticates witness endpoints with Bearer token and verifies /healthz + compactor ready file', async () => {
    const { topology, driver, spawn_calls } = createMockHarness({
      nodeCount: 3,
      compactorCount: 1
    })
    try {
      await driver.startAll({ waitReady: true })
      const health = await driver.probeHealthz(1),
        live = await driver.probeLivez(1),
        st = await driver.witnessStatus(1)
      expect(health.ok).toBe(true)
      expect(live.ok).toBe(true)
      expect(st.self_id).toBe(1)
      expect(st.member_li).toEqual([1, 2, 3])
      expect(st.fenced).toBe(false)
      const node_spawn = spawn_calls.find((c) => !c.cmd[0].includes('anydb-compactd')),
        comp_spawn = spawn_calls.find((c) => c.cmd[0].includes('anydb-compactd'))
      expect(node_spawn?.env?.ANYDB_ADMIN_TOKEN).toBeUndefined()
      expect(node_spawn?.env?.ANYDB_INIT_USER).toBe('anydb')
      expect(node_spawn?.env?.ANYDB_INIT_PASSWORD).toBe('cluster-chaos-test-pw')
      expect(comp_spawn?.env?.ANYDB_READY_FILE).toContain('ready.flag')
      expect(comp_spawn?.env?.ANYDB_POSTGRESQL_PASSWORD).toBe('cluster-chaos-test-pw')
      driver.adminToken = 'wrong-token'
      await expect(driver.witnessStatus(1)).rejects.toThrow('HTTP 401')
    } finally {
      await driver.cleanup()
    }
    expect(existsSync(topology.rootDir)).toBe(false)
  })

  test('uses persistent PG wire + server row-lock fencing + real S3 HTTP SigV4 and fails closed without S3 endpoint', async () => {
    const pgServer = await startMockPgWireServer({ expectedPassword: 'custom-pass' })
    const s3Objects = new Map(),
      s3Buckets = new Set(),
      s3Reqs = []
    const s3Server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const url = new URL(req.url),
          auth = req.headers.get('authorization') ?? '',
          amzDate = req.headers.get('x-amz-date') ?? '',
          contentHash = req.headers.get('x-amz-content-sha256') ?? '',
          anydbHdrs = { 'x-amz-request-id': 'req-0001-0000000000000001' }
        s3Reqs.push({ method: req.method, path: url.pathname, auth, amzDate, contentHash })
        if (req.method === 'HEAD' && url.pathname === '/') {
          return new Response('', { status: 200, headers: anydbHdrs })
        }
        if (
          !auth.startsWith(`AWS4-HMAC-SHA256 Credential=${EXPECTED_AK2_CRED}/`) ||
          !amzDate ||
          !contentHash
        ) {
          return new Response('missing sigv4', { status: 403, headers: anydbHdrs })
        }
        const parts = url.pathname.split('/').filter(Boolean)
        if (parts.length === 1 && req.method === 'PUT') {
          s3Buckets.add(parts[0])
          return new Response('', { status: 200, headers: anydbHdrs })
        }
        if (parts.length === 2 && req.method === 'PUT') {
          const key = `${parts[0]}/${parts[1]}`
          s3Objects.set(key, new Uint8Array(await req.arrayBuffer()))
          return new Response('', { status: 200, headers: anydbHdrs })
        }
        if (parts.length === 2 && req.method === 'GET') {
          const key = `${parts[0]}/${parts[1]}`,
            val = s3Objects.get(key)
          if (!val) return new Response('not found', { status: 404, headers: anydbHdrs })
          return new Response(val, { status: 200, headers: anydbHdrs })
        }
        return new Response('bad request', { status: 400, headers: anydbHdrs })
      }
    })

    const topology = createClusterTopology({
        nodeCount: 3,
        compactorCount: 0,
        writeFiles: true
      }),
      cli_calls = []
    for (const node of topology.nodes) {
      node.pgPort = pgServer.port
      node.s3Port = s3Server.port
    }

    const driver = new ClusterDriver({
      topology,
      mode: 'local',
      adminToken: 'test-token',
      pgPassword: 'custom-pass',
      spawnFn: (_cmd, opts) => {
        let resolve_exit
        const exited = new Promise((resolve) => {
          resolve_exit = resolve
        })
        return {
          kill() {
            resolve_exit(0)
          },
          exited,
          confDir: opts.env.ANYDB_CONF_DIR
        }
      },
      execSyncFn: (cmd) => {
        cli_calls.push(cmd)
        return { exitCode: 0, stdout: Buffer.from(''), stderr: Buffer.from('') }
      },
      sleepFn: async () => {}
    })

    try {
      await driver.startAll({ waitReady: false })
      const dp = createPgCliDataPlane(driver)
      driver.dataPlane = dp
      await dp.init()

      // Must never spawn CLI subprocesses for SQL.
      expect(cli_calls.length).toBe(0)
      expect(pgServer.getConnectionCount()).toBe(1)

      // Write + CAS + delete + pointRead + scanPrefix reuse the persistent PG wire session.
      const w1 = await dp.write({
        entryNodeId: 1,
        op: 'put',
        key: 'k1',
        value: 'v1',
        generation: 1,
        seq: 10
      })
      expect(w1).toEqual({ ok: true, generation: 1, commitWatermark: 10, ackPosition: 10 })
      expect(pgServer.fence.watermark).toBe(10)

      const wCasBad = await dp.write({
        entryNodeId: 1,
        op: 'cas',
        key: 'k1',
        value: 'v2',
        expected: 'wrong',
        hasExpected: true,
        generation: 1,
        seq: 11
      })
      expect(wCasBad).toEqual({ ok: false, fenced: false, reason: 'cas_mismatch' })

      const wCasOk = await dp.write({
        entryNodeId: 1,
        op: 'cas',
        key: 'k1',
        value: 'v2',
        expected: 'v1',
        hasExpected: true,
        generation: 1,
        seq: 12
      })
      expect(wCasOk).toEqual({ ok: true, generation: 1, commitWatermark: 12, ackPosition: 12 })

      // Advance owner generation on server fence table and verify stale write is rejected by server.
      const adv = await dp.advanceOwner({ ownerId: 1, generation: 2 })
      expect(adv.generation).toBe(2)
      expect(pgServer.fence.gen).toBe(2)

      const stale = await dp.write({
        entryNodeId: 1,
        op: 'put',
        key: 'k1',
        value: 'stale',
        generation: 1,
        seq: 13
      })
      expect(stale).toEqual({
        ok: false,
        fenced: true,
        reason: 'fenced_stale_generation',
        serverGeneration: 2
      })

      // Delete branch removes the key on the server.
      const delRes = await dp.write({
        entryNodeId: 1,
        op: 'delete',
        key: 'k1',
        value: null,
        generation: 2,
        seq: 14
      })
      expect(delRes).toEqual({ ok: true, generation: 2, commitWatermark: 14, ackPosition: 14 })
      expect(await dp.readPoint({ entryNodeId: 1, key: 'k1' })).toEqual({
        present: false,
        value: null
      })

      // When server watermark is already ahead of client seq, both commitWatermark and ackPosition
      // reflect the server RETURNING watermark rather than echoing client seq.
      const advSeqRes = await dp.write({
        entryNodeId: 1,
        op: 'put',
        key: 'k-wm-ahead',
        value: 'v-ahead',
        generation: 2,
        seq: 1
      })
      expect(advSeqRes).toEqual({ ok: true, generation: 2, commitWatermark: 15, ackPosition: 15 })
      expect(pgServer.fence.watermark).toBe(15)

      // Defense-in-depth: conditional ON CONFLICT DO UPDATE refuses overwriting a higher-gen row.
      pgServer.kv.set(keyToHex('k-row-guard'), { v: keyToHex('newer-val'), gen: 5 })
      const guardedPut = await dp.write({
        entryNodeId: 1,
        op: 'put',
        key: 'k-row-guard',
        value: 'stale-row-val',
        generation: 2,
        seq: 16
      })
      expect(guardedPut).toEqual({ ok: false, fenced: true, reason: 'fenced_stale_generation' })
      expect(pgServer.kv.get(keyToHex('k-row-guard')).v).toBe(keyToHex('newer-val'))

      // Defense-in-depth: cas on a higher-gen row returns fenced_stale_generation rather than cas_mismatch,
      // both with an explicit expected value and with absent expected (`!hasExpected || expected == null`).
      const guardedCas = await dp.write({
        entryNodeId: 1,
        op: 'cas',
        key: 'k-row-guard',
        value: 'stale-cas-val',
        expected: 'newer-val',
        hasExpected: true,
        generation: 2,
        seq: 16
      })
      expect(guardedCas).toEqual({ ok: false, fenced: true, reason: 'fenced_stale_generation' })
      expect(pgServer.kv.get(keyToHex('k-row-guard')).v).toBe(keyToHex('newer-val'))

      const guardedCasAbsentExpected = await dp.write({
        entryNodeId: 1,
        op: 'cas',
        key: 'k-row-guard',
        value: 'stale-cas-absent-val',
        expected: null,
        hasExpected: false,
        generation: 2,
        seq: 16
      })
      expect(guardedCasAbsentExpected).toEqual({
        ok: false,
        fenced: true,
        reason: 'fenced_stale_generation'
      })
      expect(pgServer.kv.get(keyToHex('k-row-guard')).v).toBe(keyToHex('newer-val'))

      const normalCasAbsentMismatch = await dp.write({
        entryNodeId: 1,
        op: 'cas',
        key: 'k-wm-ahead',
        value: 'should-not-overwrite',
        expected: null,
        hasExpected: false,
        generation: 2,
        seq: 16
      })
      expect(normalCasAbsentMismatch).toEqual({ ok: false, fenced: false, reason: 'cas_mismatch' })

      // Defense-in-depth: delete on a higher-gen row rolls back and returns fenced_stale_generation,
      // while delete on an absent key advances watermark normally.
      const guardedDel = await dp.write({
        entryNodeId: 1,
        op: 'delete',
        key: 'k-row-guard',
        value: null,
        generation: 2,
        seq: 17
      })
      expect(guardedDel).toEqual({ ok: false, fenced: true, reason: 'fenced_stale_generation' })
      expect(pgServer.kv.get(keyToHex('k-row-guard')).v).toBe(keyToHex('newer-val'))
      expect(pgServer.fence.watermark).toBe(15)

      const absentDel = await dp.write({
        entryNodeId: 1,
        op: 'delete',
        key: 'k-absent-del',
        value: null,
        generation: 2,
        seq: 18
      })
      expect(absentDel).toEqual({ ok: true, generation: 2, commitWatermark: 18, ackPosition: 18 })
      expect(pgServer.fence.watermark).toBe(18)

      // Still only 1 persistent PG connection opened on node 1 across all queries!
      expect(pgServer.getConnectionCount()).toBe(1)
      // Cross-node read reuses a second persistent connection on node 2.
      await dp.scanPrefix({ entryNodeId: 2, prefix: 'k' })
      expect(pgServer.getConnectionCount()).toBe(2)
      await dp.readFenceState({ entryNodeId: 2 })
      expect(pgServer.getConnectionCount()).toBe(2)

      // Real S3 HTTP SigV4 putObject & readObjectDigest (not stored in PG table).
      const payload = new Uint8Array([1, 2, 3, 4, 5])
      await dp.putObject({ entryNodeId: 1, id: 'obj-1', payload })
      const digest = await dp.readObjectDigest({ entryNodeId: 2, id: 'obj-1' })
      expect(digest).toEqual({ sha256: sha256Hex(payload), size: 5 })
      expect(await dp.readObjectDigest({ entryNodeId: 2, id: 'missing-obj' })).toBeNull()
      expect(s3Buckets.size).toBe(1)
      expect(s3Reqs.length).toBeGreaterThanOrEqual(4)
      expect(EXPECTED_AK2_CRED).toMatch(/^AK2[0-9A-F]{48}$/)
      expect(
        pgServer.seenSql.filter((s) => s.startsWith('SELECT anydb.s3_key_new('))
      ).toHaveLength(1)
      expect(
        s3Reqs
          .filter((r) => r.method !== 'HEAD')
          .every((r) => r.auth.startsWith(`AWS4-HMAC-SHA256 Credential=${EXPECTED_AK2_CRED}/`))
      ).toBe(true)

      // Fail closed when S3 endpoint is disabled or missing s3Port (never falls back to PG table).
      topology.nodes[2].s3Enabled = false
      await expect(dp.putObject({ entryNodeId: 3, id: 'obj-2', payload })).rejects.toThrow(
        'refusing PG table fallback'
      )
      await expect(dp.readObjectDigest({ entryNodeId: 3, id: 'obj-1' })).rejects.toThrow(
        'refusing PG table fallback'
      )
      topology.nodes[2].s3Enabled = true
      topology.nodes[2].s3Port = null
      await expect(dp.putObject({ entryNodeId: 3, id: 'obj-2', payload })).rejects.toThrow(
        'missing S3 endpoint for node 3; refusing PG table fallback'
      )
      await expect(dp.readObjectDigest({ entryNodeId: 3, id: 'obj-1' })).rejects.toThrow(
        'missing S3 endpoint for node 3; refusing PG table fallback'
      )
      topology.nodes[2].s3Port = s3Server.port
      topology.nodes[2].s3Endpoint = null
      const prevEnvS3Dsn = process.env.ANYDB_S3_DSN
      process.env.ANYDB_S3_DSN = `http://127.0.0.1:${s3Server.port}`
      try {
        await expect(dp.putObject({ entryNodeId: 3, id: 'obj-2', payload })).rejects.toThrow(
          'missing S3 endpoint for node 3; refusing PG table fallback'
        )
        const dsnFallbackDp = createPgCliDataPlane(driver, {
          verifyS3Endpoint: false,
          s3Dsn: `http://127.0.0.1:${s3Server.port}`
        })
        await expect(
          dsnFallbackDp.putObject({ entryNodeId: 3, id: 'obj-2', payload })
        ).rejects.toThrow('missing S3 endpoint for node 3; refusing PG table fallback')
        await dsnFallbackDp.close()
      } finally {
        if (prevEnvS3Dsn === undefined) delete process.env.ANYDB_S3_DSN
        else process.env.ANYDB_S3_DSN = prevEnvS3Dsn
      }
      topology.nodes[2].s3Endpoint = undefined
      const emptySecretDp = createPgCliDataPlane(driver, {
        verifyS3Endpoint: false,
        s3SecretKey: ''
      })
      await expect(
        emptySecretDp.putObject({ entryNodeId: 1, id: 'obj-empty-sk', payload })
      ).rejects.toThrow('S3 target requires valid accessKey and secretKey')
      await emptySecretDp.close()

      // Fail closed when S3 returns 404 NoSuchBucket or PG returns blank/non-numeric/non-primitive fence row.
      let mockFenceRow = ['   ', '0']
      let mockReturningRow = [['1']]
      const strictDp = createPgCliDataPlane(driver, {
        verifyS3Endpoint: false,
        s3AccessKey: EXPECTED_AK2_CRED,
        fetchImpl: async () =>
          new Response('<Error><Code>NoSuchBucket</Code></Error>', { status: 404 }),
        pgConnectImpl: async () => ({
          async query(sql) {
            if (sql.includes('SELECT gen, watermark')) {
              return { column_li: ['gen', 'watermark'], row_li: [mockFenceRow], tag: 'SELECT 1' }
            }
            if (sql.includes('RETURNING watermark')) {
              return { column_li: ['watermark'], row_li: mockReturningRow, tag: 'UPDATE 1' }
            }
            if (sql.includes('RETURNING k')) {
              return { column_li: ['k'], row_li: [['k']], tag: 'INSERT 0 1' }
            }
            return { column_li: [], row_li: [], tag: 'OK' }
          },
          close() {}
        })
      })
      await strictDp.init()
      await expect(strictDp.readObjectDigest({ entryNodeId: 1, id: 'obj-1' })).rejects.toThrow(
        'NoSuchBucket'
      )
      await expect(strictDp.readFenceState({ entryNodeId: 1 })).rejects.toThrow(
        'invalid server fence state on node 1'
      )
      mockFenceRow = [false, []]
      await expect(strictDp.readFenceState({ entryNodeId: 1 })).rejects.toThrow(
        'invalid server fence state on node 1'
      )
      mockFenceRow = ['   ', '0']
      await expect(
        strictDp.write({
          entryNodeId: 1,
          op: 'put',
          key: 'k-bad',
          value: 'v-bad',
          generation: 1,
          seq: 1
        })
      ).rejects.toThrow('invalid server fence state on node 1')
      mockFenceRow = ['2', '   ']
      await expect(strictDp.advanceOwner({ ownerId: 1, generation: 2 })).rejects.toThrow(
        'invalid server fence state on node 1'
      )
      mockFenceRow = ['2', '5']
      mockReturningRow = [['   ']]
      await expect(
        strictDp.write({
          entryNodeId: 1,
          op: 'put',
          key: 'k-bad-wm',
          value: 'v-bad-wm',
          generation: 2,
          seq: 6
        })
      ).rejects.toThrow('invalid server RETURNING watermark on node 1')
      await strictDp.close()
      await dp.close()
    } finally {
      await driver.cleanup()
      s3Server.stop(true)
      await pgServer.close()
    }
    expect(existsSync(topology.rootDir)).toBe(false)
  })

  test('sampleThreePartyConsensus enforces real WitnessStatus term and member_epoch fail-closed without fallback', async () => {
    const topology = createClusterTopology({
      nodeCount: 3,
      compactorCount: 0,
      writeFiles: true
    })
    let statusBody = { self_id: 1 }
    const driver = new ClusterDriver({
      topology,
      mode: 'local',
      adminToken: 'test-token',
      spawnFn: () => {
        let resolve_exit
        const exited = new Promise((resolve) => {
          resolve_exit = resolve
        })
        return {
          kill() {
            resolve_exit(0)
          },
          exited
        }
      },
      fetchFn: async (url) => {
        const parsed = new URL(url)
        if (parsed.pathname === '/healthz') return new Response('ok\n', { status: 200 })
        return new Response(JSON.stringify(statusBody), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      },
      sleepFn: async () => {},
      dataPlane: {
        async readFenceState() {
          return { id: 'active', gen: 4, watermark: 22 }
        }
      }
    })
    try {
      await driver.startAll({ waitReady: true })
      await expect(sampleThreePartyConsensus(driver, 1, [])).rejects.toThrow('missing member_li')

      statusBody = {
        self_id: 1,
        local_addr: '127.0.0.1:29104',
        local_addr_li: ['127.0.0.1:29104'],
        member_li: [1, 2, 3],
        comm_peer_li: [1, 2, 3],
        fenced: false,
        committed_slot: 9
      }
      await expect(sampleThreePartyConsensus(driver, 1, [])).rejects.toThrow('missing numeric term')

      statusBody.term = 3
      await expect(sampleThreePartyConsensus(driver, 1, [])).rejects.toThrow(
        'missing numeric member_epoch'
      )

      statusBody.member_epoch = 5
      statusBody.local_addr = ''
      await expect(sampleThreePartyConsensus(driver, 1, [])).rejects.toThrow('missing local_addr')

      statusBody.local_addr = '127.0.0.1:29104'
      statusBody.local_addr_li = []
      await expect(sampleThreePartyConsensus(driver, 1, [])).rejects.toThrow(
        'missing local_addr_li'
      )

      // Only node 1 running for deterministic single-node status check.
      await driver.stopNode(2, { kind: 'kill' })
      await driver.stopNode(3, { kind: 'kill' })
      statusBody.local_addr_li = ['127.0.0.1:29104']
      const samples = []
      await sampleThreePartyConsensus(driver, 7, samples)
      expect(samples).toEqual([
        {
          step: 7,
          groupId: 'default',
          nodeId: 1,
          selfId: 1,
          localAddr: '127.0.0.1:29104',
          localAddrLi: ['127.0.0.1:29104'],
          term: 3,
          memberEpoch: 5,
          ownerId: null,
          ownerGen: 4,
          members: [1, 2, 3],
          commPeers: [1, 2, 3],
          fenced: false,
          commitWatermark: 9,
          quorumCommitted: true
        }
      ])
    } finally {
      await driver.cleanup()
    }
    expect(existsSync(topology.rootDir)).toBe(false)
  })

  test('readClusterLease and sampleThreePartyConsensus resolve paired lease fields without mixing fenced_epoch', async () => {
    const topology = createClusterTopology({
      nodeCount: 2,
      compactorCount: 0,
      writeFiles: true
    })
    let statusByNode = new Map()
    let udsMode = false
    const udsServer = await startMockAdminUdsServer(
      topology.nodes[0],
      {
        members: [1, 2],
        term: 5,
        memberEpoch: 2,
        watermark: 10,
        statusOverrideByNode: new Map([
          [
            1,
            {
              self_id: 1,
              local_addr: '127.0.0.1:29104',
              local_addr_li: ['127.0.0.1:29104'],
              member_li: [1, 2],
              comm_peer_li: [1, 2],
              fenced: false,
              committed_slot: 10,
              term: 5,
              member_epoch: 2,
              owner_id: 1,
              owner_gen: 7
            }
          ]
        ])
      },
      null
    )
    // Start with UDS removed unless udsMode=true.
    rmSync(udsServer.sockPath, { force: true })

    const driver = new ClusterDriver({
      topology,
      mode: 'local',
      adminToken: 'test-token',
      spawnFn: () => {
        let resolve_exit
        const exited = new Promise((resolve) => {
          resolve_exit = resolve
        })
        return {
          kill() {
            resolve_exit(0)
          },
          exited
        }
      },
      fetchFn: async (url) => {
        const parsed = new URL(url)
        if (parsed.pathname === '/healthz') return new Response('ok\n', { status: 200 })
        const spec = topology.nodes.find((n) => n.adminPort === Number(parsed.port))
        return new Response(JSON.stringify(statusByNode.get(spec.nodeId)), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      },
      sleepFn: async () => {}
    })

    try {
      await driver.startAll({ waitReady: true })
      await driver.stopNode(2, { kind: 'kill' })

      const dp = createPgCliDataPlane(driver)

      // 1. Paired finite integers -> returns { ownerId, ownerGen }.
      statusByNode.set(1, {
        self_id: 1,
        local_addr: '127.0.0.1:29104',
        local_addr_li: ['127.0.0.1:29104'],
        member_li: [1, 2],
        comm_peer_li: [1, 2],
        fenced: false,
        committed_slot: 10,
        term: 5,
        member_epoch: 2,
        owner_id: 1,
        owner_gen: 8
      })
      expect(await dp.readClusterLease({ entryNodeId: 1 })).toEqual({ ownerId: 1, ownerGen: 8 })

      // 2. Missing, non-integer, or < 1 owner_id / owner_gen (even with fenced_epoch present) -> returns null.
      for (const incomplete of [
        { owner_id: 1, fenced_epoch: 99 },
        { owner_gen: 8, fenced_epoch: 99 },
        { owner_id: '1', owner_gen: 8 },
        { owner_id: 1, owner_gen: 8.5 },
        { owner_id: 0, owner_gen: 8 },
        { owner_id: 1, owner_gen: 0 },
        { owner_id: -1, owner_gen: 8 },
        { fenced_epoch: 99 }
      ]) {
        statusByNode.set(1, {
          self_id: 1,
          local_addr: '127.0.0.1:29104',
          local_addr_li: ['127.0.0.1:29104'],
          member_li: [1, 2],
          comm_peer_li: [1, 2],
          fenced: false,
          committed_slot: 10,
          term: 5,
          member_epoch: 2,
          ...incomplete
        })
        expect(await dp.readClusterLease({ entryNodeId: 1 })).toBeNull()
      }

      // 3. sampleThreePartyConsensus adopts st.(owner_id, owner_gen) directly without calling readClusterLease.
      let readLeaseCalls = 0
      driver.dataPlane = {
        async readClusterLease() {
          readLeaseCalls += 1
          return { ownerId: 99, ownerGen: 99 }
        },
        async readFenceState() {
          return { id: 'active', gen: 44, watermark: 10 }
        }
      }
      statusByNode.set(1, {
        self_id: 1,
        local_addr: '127.0.0.1:29104',
        local_addr_li: ['127.0.0.1:29104'],
        member_li: [1, 2],
        comm_peer_li: [1, 2],
        fenced: false,
        committed_slot: 10,
        term: 5,
        member_epoch: 2,
        owner_id: 1,
        owner_gen: 12
      })
      const pairedSamples = []
      await sampleThreePartyConsensus(driver, 1, pairedSamples)
      expect(readLeaseCalls).toBe(0)
      expect(pairedSamples[0].ownerId).toBe(1)
      expect(pairedSamples[0].ownerGen).toBe(12)

      // 4. When st misses owner_gen (even with owner_id + fenced_epoch), never mix st.owner_id with fenced_epoch/server_fence.
      statusByNode.set(1, {
        self_id: 1,
        local_addr: '127.0.0.1:29104',
        local_addr_li: ['127.0.0.1:29104'],
        member_li: [1, 2],
        comm_peer_li: [1, 2],
        fenced: false,
        committed_slot: 10,
        term: 5,
        member_epoch: 2,
        owner_id: 1,
        fenced_epoch: 99
      })
      driver.dataPlane = { readClusterLease: dp.readClusterLease }
      const unmixedSamples = []
      await sampleThreePartyConsensus(driver, 2, unmixedSamples)
      expect(unmixedSamples[0].ownerId).toBeNull()
      expect(unmixedSamples[0].ownerGen).toBeNull()

      // 5. Fallback readFenceState gen never pairs with partial st.owner_id.
      driver.dataPlane = {
        readClusterLease: dp.readClusterLease,
        async readFenceState() {
          return { id: 'active', gen: 44, watermark: 10 }
        }
      }
      const fenceFallbackSamples = []
      await sampleThreePartyConsensus(driver, 3, fenceFallbackSamples)
      expect(fenceFallbackSamples[0].ownerId).toBeNull()
      expect(fenceFallbackSamples[0].ownerGen).toBe(44)

      // 6. When 0600 Admin UDS exists in local mode, readClusterLease uses UDS channel.
      const udsServerLive = await startMockAdminUdsServer(
        topology.nodes[0],
        {
          members: [1, 2],
          term: 5,
          memberEpoch: 2,
          watermark: 10,
          statusOverrideByNode: new Map([
            [
              1,
              {
                self_id: 1,
                local_addr: '127.0.0.1:29104',
                local_addr_li: ['127.0.0.1:29104'],
                member_li: [1, 2],
                comm_peer_li: [1, 2],
                fenced: false,
                committed_slot: 10,
                term: 5,
                member_epoch: 2,
                owner_id: 1,
                owner_gen: 77
              }
            ]
          ])
        },
        () => {
          udsMode = true
        }
      )
      try {
        expect(await dp.readClusterLease({ entryNodeId: 1 })).toEqual({ ownerId: 1, ownerGen: 77 })
        expect(udsMode).toBe(true)
      } finally {
        await udsServerLive.close()
      }
    } finally {
      await udsServer.close()
      await driver.cleanup()
    }
    expect(existsSync(topology.rootDir)).toBe(false)
  })

  test('injectOwnerExit pre_commit issues concurrent in-flight write before kill and records abort or ambiguous', async () => {
    const topology = createClusterTopology({
      nodeCount: 3,
      compactorCount: 0,
      writeFiles: true
    })
    let writeCalls = 0,
      failMode = 'transport_err',
      currentGen = 1,
      watermark = 0
    const kv = new Map()
    const driver = new ClusterDriver({
      topology,
      mode: 'local',
      adminToken: 'test-token',
      spawnFn: () => {
        let resolve_exit
        const exited = new Promise((resolve) => {
          resolve_exit = resolve
        })
        return {
          kill(sig) {
            resolve_exit(sig === 'SIGKILL' ? 137 : 0)
          },
          exited
        }
      },
      fetchFn: async (url) => {
        const parsed = new URL(url)
        if (parsed.pathname === '/healthz' || parsed.pathname === '/livez') {
          return new Response('ok\n', { status: 200 })
        }
        const port = Number(parsed.port),
          spec = topology.nodes.find((n) => n.adminPort === port)
        return new Response(
          JSON.stringify({
            self_id: spec.nodeId,
            local_addr: `${spec.bindIp}:${spec.witnessPort}`,
            local_addr_li: [`${spec.bindIp}:${spec.witnessPort}`],
            member_li: [1, 2, 3],
            comm_peer_li: [1, 2, 3],
            fenced: false,
            committed_slot: watermark || null,
            term: currentGen,
            member_epoch: 1
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      },
      sleepFn: async () => {},
      dataPlane: {
        async advanceOwner({ generation }) {
          currentGen = generation
        },
        async write({ op, key, value, generation, seq }) {
          writeCalls += 1
          if (String(value).startsWith('precommit-inflight-')) {
            await Promise.resolve()
            if (failMode === 'transport_err') {
              throw new Error('socket closed during SIGKILL')
            }
            return { ok: false, fenced: false, reason: 'precommit_aborted' }
          }
          if (generation < currentGen) {
            return { ok: false, fenced: true, reason: 'fenced_stale_generation' }
          }
          if (op === 'delete') {
            kv.delete(keyToHex(key))
          } else {
            kv.set(keyToHex(key), toBytes(value))
          }
          watermark = Math.max(watermark + 1, seq)
          return { ok: true, generation, commitWatermark: watermark, ackPosition: seq }
        },
        async readPoint({ key }) {
          const val = kv.get(keyToHex(key)) ?? null
          return { present: val !== null, value: val ? new Uint8Array(val) : null }
        },
        async scanPrefix({ prefix }) {
          const p_bytes = toBytes(prefix),
            hits = []
          for (const [k_hex, val] of kv.entries()) {
            const k_bytes = hexToBytes(k_hex)
            if (hasBytePrefix(k_bytes, p_bytes)) {
              hits.push({ key: k_bytes, value: new Uint8Array(val) })
            }
          }
          hits.sort((a, b) => compareBytes(a.key, b.key))
          return hits
        },
        async readFenceState() {
          return { id: 'active', gen: currentGen, watermark }
        }
      }
    })
    try {
      await driver.startAll({ waitReady: true })
      const { report } = await runChaosDrill({
        driver,
        roundsPerFault: 2,
        scenarios: ['kill_primary'],
        seed: 7,
        gracefulShutdownAtEnd: false
      })
      expect(writeCalls).toBeGreaterThanOrEqual(6)
      expect(report.ledger.ops.some((op) => op.state === 'ambiguous')).toBe(true)

      // Also verify explicit pre-commit abort (ok: false) records state === 'aborted'.
      failMode = 'explicit_abort'
      currentGen = 1
      watermark = 0
      kv.clear()
      const { report: abortReport } = await runChaosDrill({
        driver,
        roundsPerFault: 2,
        scenarios: ['kill_primary'],
        seed: 11
      })
      expect(
        abortReport.ledger.ops.some(
          (op) => op.state === 'aborted' && op.abort_reason === 'precommit_aborted'
        )
      ).toBe(true)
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
      expect(report.ledger.ops.some((op) => op.op === 'delete' && op.state === 'acked')).toBe(true)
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

  test('runCli wires --hosts and --ssh-targets into topology and ssh driver without breaking local cleanup', async () => {
    let seenTopology = null
    const sshCalls = []
    await expect(
      runCli(
        [
          '--mode',
          'ssh',
          '--nodes',
          '3',
          '--compactors',
          '0',
          '--hosts',
          '10.0.1.11,10.0.1.12,10.0.1.13',
          '--ssh-targets',
          'ops@10.0.1.11,ops@10.0.1.12,ops@10.0.1.13',
          '--require-independent-domains'
        ],
        {
          onTopology(topology) {
            seenTopology = topology
          },
          driverOptions: {
            execSyncFn(cmd) {
              sshCalls.push(cmd)
              return { exitCode: 1, stdout: Buffer.from(''), stderr: Buffer.from('mock ssh stop') }
            }
          }
        }
      )
    ).rejects.toThrow(/ssh start on ops@10\.0\.1\.11 failed/)

    expect(seenTopology.nodes.map((n) => n.bindIp)).toEqual(['10.0.1.11', '10.0.1.12', '10.0.1.13'])
    expect(seenTopology.faultAnalysis.effective_host_domain_count).toBe(3)
    expect(sshCalls[0][5]).toBe('ops@10.0.1.11')
    expect(existsSync(seenTopology.rootDir)).toBe(false)
  })

  test('runCli routes heterogeneous compactor to n1 via --compactor-hosts and --compactor-ssh-targets without touching hosts[0]', async () => {
    let seenTopology = null
    const sshCalls = []
    await expect(
      runCli(
        [
          '--mode',
          'ssh',
          '--nodes',
          '3',
          '--compactors',
          '1',
          '--hosts',
          'c1=10.0.1.11,c2=10.0.1.12,c3=10.0.1.13',
          '--ssh-targets',
          'ops@c1,ops@c2,ops@c3',
          '--compactor-hosts',
          'n1=10.0.9.10',
          '--compactor-ssh-targets',
          'ops@n1',
          '--require-independent-domains'
        ],
        {
          onTopology(topology) {
            seenTopology = topology
          },
          driverOptions: {
            execSyncFn(cmd) {
              sshCalls.push(cmd)
              if (cmd[0] === 'tar') {
                return { exitCode: 0, stdout: Buffer.from('tar'), stderr: Buffer.from('') }
              }
              if (cmd[0] === 'ssh' && cmd.at(-1).includes('kill -0')) {
                return { exitCode: 1, stdout: Buffer.from(''), stderr: Buffer.from('') }
              }
              if (cmd[0] === 'ssh' && cmd.at(-1).startsWith('test -s ')) {
                return { exitCode: 1, stdout: Buffer.from(''), stderr: Buffer.from('') }
              }
              return { exitCode: 0, stdout: Buffer.from(''), stderr: Buffer.from('') }
            },
            fetchFn: async (url) => {
              if (new URL(url).pathname === '/healthz') {
                return new Response('ok\n', { status: 200 })
              }
              return new Response('not found', { status: 404 })
            },
            sleepFn: async () => {
              throw new Error('stop waitReady loop after compactor probe')
            }
          }
        }
      )
    ).rejects.toThrow('stop waitReady loop after compactor probe')

    expect(seenTopology.compactors).toHaveLength(1)
    expect(seenTopology.compactors[0].bindIp).toBe('10.0.9.10')
    expect(seenTopology.compactors[0].hostId).toBe('n1')
    const compConfDir = seenTopology.compactors[0].confDir
    expect(
      sshCalls.some((c) => c[0] === 'ssh' && c[5] === 'ops@n1' && c.at(-1).includes(compConfDir))
    ).toBe(true)
    expect(
      sshCalls.some((c) => c[0] === 'ssh' && c[5] === 'ops@c1' && c.at(-1).includes(compConfDir))
    ).toBe(false)
    expect(existsSync(seenTopology.rootDir)).toBe(false)
  })

  test('runCli preserves legacy compactor routing to hosts[0] when --compactor-hosts and --compactor-ssh-targets are omitted', async () => {
    let seenTopology = null
    let seenCreateOpts = null
    const sshCalls = []
    await expect(
      runCli(
        [
          '--mode',
          'ssh',
          '--nodes',
          '3',
          '--compactors',
          '1',
          '--hosts',
          'c1=10.0.1.11,c2=10.0.1.12,c3=10.0.1.13',
          '--ssh-targets',
          'ops@c1,ops@c2,ops@c3',
          '--require-independent-domains'
        ],
        {
          createTopology(opts) {
            seenCreateOpts = opts
            seenTopology = createClusterTopology(opts)
            return seenTopology
          },
          driverOptions: {
            execSyncFn(cmd) {
              sshCalls.push(cmd)
              if (cmd[0] === 'tar') {
                return { exitCode: 0, stdout: Buffer.from('tar'), stderr: Buffer.from('') }
              }
              if (cmd[0] === 'ssh' && cmd.at(-1).includes('kill -0')) {
                return { exitCode: 1, stdout: Buffer.from(''), stderr: Buffer.from('') }
              }
              if (cmd[0] === 'ssh' && cmd.at(-1).startsWith('test -s ')) {
                return { exitCode: 1, stdout: Buffer.from(''), stderr: Buffer.from('') }
              }
              return { exitCode: 0, stdout: Buffer.from(''), stderr: Buffer.from('') }
            },
            fetchFn: async (url) => {
              if (new URL(url).pathname === '/healthz') {
                return new Response('ok\n', { status: 200 })
              }
              return new Response('not found', { status: 404 })
            },
            sleepFn: async () => {
              throw new Error('stop waitReady loop after legacy compactor probe')
            }
          }
        }
      )
    ).rejects.toThrow('stop waitReady loop after legacy compactor probe')

    expect('compactorHosts' in seenCreateOpts).toBe(false)
    expect(seenTopology.compactors[0].bindIp).toBe('127.0.0.1')
    expect(seenTopology.compactors[0].hostId).toBe('c1')
    const compConfDir = seenTopology.compactors[0].confDir
    expect(
      sshCalls.some((c) => c[0] === 'ssh' && c[5] === 'ops@c1' && c.at(-1).includes(compConfDir))
    ).toBe(true)
    expect(existsSync(seenTopology.rootDir)).toBe(false)
  })

  test('waitReady includes bounded log tail when node exits early and tolerates missing logs', async () => {
    const topology = createClusterTopology({
      nodeCount: 1,
      compactorCount: 0,
      writeFiles: true
    })
    const driver = new ClusterDriver({
      topology,
      spawnFn(_cmd, opts) {
        writeSync(
          opts.stdout,
          `${[
            ...Array.from({ length: 40 }, (_, i) => `boot line ${i + 1} ${'x'.repeat(80)}`),
            'error: role `compact` is enabled in configuration directory but is not compiled into this binary'
          ].join('\n')}\n`
        )
        return {
          kill() {},
          exited: Promise.resolve(1)
        }
      }
    })
    try {
      const handle = await driver.startNode(1, { waitReady: false })
      await handle.exitPromise
      let caught = null
      try {
        await driver.waitReady(1, 500)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeTruthy()
      expect(caught.message).toContain('node 1 exited before becoming ready:')
      expect(caught.message).toContain(
        'error: role `compact` is enabled in configuration directory but is not compiled into this binary'
      )
      expect(caught.message).not.toContain('boot line 1 ')

      // Also verify missing log files do not mask the early-exit error.
      handle.logPath = `${handle.logPath}.missing`
      await expect(driver.waitReady(1, 500)).rejects.toThrow(
        /^node 1 exited before becoming ready$/
      )
    } finally {
      await driver.cleanup()
    }
  })
})

const startMockAdminUdsServer = async (spec, state, onRequest) => {
  const sockPath = spec.adminUds,
    sockets = new Set()
  rmSync(sockPath, { force: true })
  const server = createServer((conn) => {
    sockets.add(conn)
    conn.on('close', () => sockets.delete(conn))
    const nonce = randomBytes(ADMIN_CHALLENGE_NONCE_LEN),
      tsMs = BigInt(Date.now())
    conn.write(encodeUdsFrame(encodeAdminUdsChallenge({ nonce, ts_ms: tsMs })))

    let buf = Buffer.alloc(0)
    conn.on('data', (chunk) => {
      buf = Buffer.concat([buf, Buffer.from(chunk)])
      if (buf.length < UDS_FRAME_LEN_PREFIX_BYTE) return
      const len = decodeUdsFrameLen(buf.subarray(0, UDS_FRAME_LEN_PREFIX_BYTE))
      if (buf.length < UDS_FRAME_LEN_PREFIX_BYTE + len) return
      const req = decodeAdminUdsRequest(
        buf.subarray(UDS_FRAME_LEN_PREFIX_BYTE, UDS_FRAME_LEN_PREFIX_BYTE + len)
      )
      onRequest?.(spec.nodeId, req)

      let reply
      if (req.kind === 'WitnessStatus') {
        const override = state.statusOverrideByNode?.get(spec.nodeId)
        reply = {
          ok: true,
          message: JSON.stringify(
            override ?? {
              self_id: spec.nodeId,
              local_addr: `${spec.bindIp}:${spec.witnessPort}`,
              local_addr_li: [`${spec.bindIp}:${spec.witnessPort}`],
              member_li: state.members,
              comm_peer_li: state.members,
              fenced: false,
              committed_slot: state.watermark === 0 ? null : state.watermark,
              term: state.term,
              member_epoch: state.memberEpoch
            }
          ),
          api_token: null
        }
      } else if (req.kind === 'WitnessAddCandidate') {
        reply = { ok: true, message: 'candidate added', api_token: null }
      } else if (req.kind === 'WitnessBeginReconfig') {
        if (state.failFirstBeginReconfig && !state.retriedOnce) {
          state.retriedOnce = true
          reply = {
            ok: false,
            message: 'witness begin_reconfig failed: waiting for candidate catchup',
            api_token: null
          }
        } else {
          state.members = [...req.voters]
          state.memberEpoch += 1
          reply = { ok: true, message: 'reconfiguration started', api_token: null }
        }
      } else {
        reply = { ok: false, message: `unsupported ${req.kind}`, api_token: null }
      }
      conn.write(encodeUdsFrame(encodeAdminUdsResponse(reply)))
      conn.end()
    })
  })
  await new Promise((resolve) => server.listen(sockPath, resolve))
  chmodSync(sockPath, 0o600)
  let closed = false
  return {
    sockPath,
    close: () => {
      if (closed) return Promise.resolve()
      closed = true
      for (const s of sockets) s.destroy()
      return new Promise((resolve) => {
        server.close(() => {
          rmSync(sockPath, { force: true })
          resolve()
        })
      })
    }
  }
}

describe('chaos witness channel routing (local Admin UDS vs HTTP Bearer)', () => {
  test('local mode prefers 0600 Admin UDS for consensus sampling and scale_out_in without HTTP fallback', async () => {
    const topology = createClusterTopology({
      nodeCount: 3,
      compactorCount: 0,
      writeFiles: true
    })
    const state = {
      members: [1, 2, 3],
      term: 3,
      memberEpoch: 1,
      watermark: 12,
      failFirstBeginReconfig: true,
      retriedOnce: false,
      statusOverrideByNode: new Map()
    }
    const udsReqs = [],
      httpWitnessCalls = [],
      kv = new Map()
    let currentGen = 1
    const servers = await Promise.all(
      topology.nodes.map((spec) =>
        startMockAdminUdsServer(spec, state, (nodeId, req) => {
          udsReqs.push({ nodeId, kind: req.kind })
        })
      )
    )

    const driver = new ClusterDriver({
      topology,
      mode: 'local',
      spawnFn: () => {
        let resolve_exit
        const exited = new Promise((resolve) => {
          resolve_exit = resolve
        })
        return {
          kill() {
            resolve_exit(0)
          },
          exited
        }
      },
      pgQueryFn: async () => {
        throw new Error('PG token minting must not be called when local Admin UDS is active')
      },
      fetchFn: async (url) => {
        const parsed = new URL(url)
        if (parsed.pathname === '/healthz' || parsed.pathname === '/livez') {
          return new Response('ok\n', { status: 200 })
        }
        httpWitnessCalls.push(parsed.pathname)
        throw new Error(`unexpected HTTP call ${parsed.pathname} in local Admin UDS mode`)
      },
      sleepFn: async () => {},
      dataPlane: {
        async advanceOwner({ generation }) {
          currentGen = generation
        },
        async write({ op, key, value, generation, seq }) {
          if (op === 'delete') {
            kv.delete(keyToHex(key))
          } else {
            kv.set(keyToHex(key), toBytes(value))
          }
          state.watermark = Math.max(state.watermark + 1, seq)
          return { ok: true, generation, commitWatermark: state.watermark, ackPosition: seq }
        },
        async readPoint({ key }) {
          const val = kv.get(keyToHex(key)) ?? null
          return { present: val !== null, value: val ? new Uint8Array(val) : null }
        },
        async scanPrefix({ prefix }) {
          const p_bytes = toBytes(prefix),
            hits = []
          for (const [k_hex, val] of kv.entries()) {
            const k_bytes = hexToBytes(k_hex)
            if (hasBytePrefix(k_bytes, p_bytes)) {
              hits.push({ key: k_bytes, value: new Uint8Array(val) })
            }
          }
          hits.sort((a, b) => compareBytes(a.key, b.key))
          return hits
        },
        async readFenceState() {
          return { id: 'active', gen: currentGen, watermark: state.watermark }
        }
      }
    })

    try {
      await driver.startAll({ waitReady: true })

      // Consensus sampling uses 0600 Admin UDS directly on all 3 nodes.
      const samples = []
      await sampleThreePartyConsensus(driver, 1, samples)
      expect(samples).toHaveLength(3)
      expect(samples.map((s) => s.nodeId)).toEqual([1, 2, 3])
      expect(samples[0].term).toBe(3)
      expect(samples[0].memberEpoch).toBe(1)
      expect(samples[0].ownerGen).toBe(1)
      expect(httpWitnessCalls).toEqual([])
      expect(udsReqs.map((r) => r.kind)).toEqual([
        'WitnessStatus',
        'WitnessStatus',
        'WitnessStatus'
      ])

      // Full scale_out_in round exercises UDS reconfig retry, add-candidate, and consensus sampling.
      udsReqs.length = 0
      const { report, verification } = await runChaosDrill({
        driver,
        roundsPerFault: 1,
        scenarios: ['scale_out_in'],
        seed: 5
      })
      expect(verification.ok).toBe(true)
      expect(httpWitnessCalls).toEqual([])
      expect(state.retriedOnce).toBe(true)
      expect(state.memberEpoch).toBe(3)
      expect(report.consensusSamples.at(-1).memberEpoch).toBe(3)
      expect(udsReqs.some((r) => r.kind === 'WitnessBeginReconfig')).toBe(true)
      expect(udsReqs.some((r) => r.kind === 'WitnessAddCandidate')).toBe(true)

      // Fail-closed: missing required `term` over Admin UDS rejects instead of fabricating defaults.
      await driver.startAll({ waitReady: true })
      state.statusOverrideByNode.set(1, {
        self_id: 1,
        local_addr: '127.0.0.1:29104',
        local_addr_li: ['127.0.0.1:29104'],
        member_li: [1, 2, 3],
        comm_peer_li: [1, 2, 3],
        fenced: false,
        committed_slot: 1,
        member_epoch: 3
      })
      await expect(sampleThreePartyConsensus(driver, 2, [])).rejects.toThrow('missing numeric term')
      state.statusOverrideByNode.delete(1)

      // Fail-closed: relaxed 0644 socket mode must error rather than falling back to HTTP.
      chmodSync(topology.nodes[0].adminUds, 0o644)
      await expect(sampleThreePartyConsensus(driver, 3, [])).rejects.toThrow(
        'must keep 0600 permissions'
      )
      expect(httpWitnessCalls).toEqual([])
    } finally {
      await Promise.all(servers.map((s) => s.close()))
      await driver.cleanup()
    }
    expect(existsSync(topology.rootDir)).toBe(false)
  })

  test('non-local docker mode and local without UDS use HTTP Bearer witness plane and fail closed without endpoints', async () => {
    const topology = createClusterTopology({
      nodeCount: 3,
      compactorCount: 0,
      writeFiles: true
    })
    const state = {
      members: [1, 2, 3],
      term: 4,
      memberEpoch: 2,
      watermark: 20,
      failFirstBeginReconfig: false,
      retriedOnce: false
    }
    const udsReqs = [],
      httpWitnessCalls = [],
      kv = new Map()
    let currentGen = 1
    const servers = await Promise.all(
      topology.nodes.map((spec) =>
        startMockAdminUdsServer(spec, state, (nodeId, req) => {
          udsReqs.push({ nodeId, kind: req.kind })
        })
      )
    )

    const driver = new ClusterDriver({
      topology,
      mode: 'docker',
      adminToken: 'adb1.docker-bearer',
      execSyncFn: () => ({ exitCode: 0, stdout: Buffer.from(''), stderr: Buffer.from('') }),
      fetchFn: async (url, init = {}) => {
        const parsed = new URL(url)
        if (parsed.pathname === '/healthz' || parsed.pathname === '/livez') {
          return new Response('ok\n', { status: 200 })
        }
        if (init.headers?.authorization !== 'Bearer adb1.docker-bearer') {
          return new Response(JSON.stringify({ error: 'unauthorized' }), {
            status: 401,
            headers: { 'content-type': 'application/json' }
          })
        }
        const spec = topology.nodes.find((n) => n.adminPort === Number(parsed.port))
        httpWitnessCalls.push(parsed.pathname)
        if (parsed.pathname === '/api/v1/witness/status') {
          return new Response(
            JSON.stringify({
              self_id: spec.nodeId,
              local_addr: `${spec.bindIp}:${spec.witnessPort}`,
              local_addr_li: [`${spec.bindIp}:${spec.witnessPort}`],
              member_li: state.members,
              comm_peer_li: state.members,
              fenced: false,
              committed_slot: state.watermark,
              term: state.term,
              member_epoch: state.memberEpoch
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        const body = JSON.parse(init.body ?? '{}')
        if (parsed.pathname === '/api/v1/witness/begin-reconfig') {
          state.members = [...body.voters]
          state.memberEpoch += 1
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      },
      sleepFn: async () => {},
      dataPlane: {
        async advanceOwner({ generation }) {
          currentGen = generation
        },
        async write({ op, key, value, generation, seq }) {
          if (op === 'delete') {
            kv.delete(keyToHex(key))
          } else {
            kv.set(keyToHex(key), toBytes(value))
          }
          state.watermark = Math.max(state.watermark + 1, seq)
          return { ok: true, generation, commitWatermark: state.watermark, ackPosition: seq }
        },
        async readPoint({ key }) {
          const val = kv.get(keyToHex(key)) ?? null
          return { present: val !== null, value: val ? new Uint8Array(val) : null }
        },
        async scanPrefix({ prefix }) {
          const p_bytes = toBytes(prefix),
            hits = []
          for (const [k_hex, val] of kv.entries()) {
            const k_bytes = hexToBytes(k_hex)
            if (hasBytePrefix(k_bytes, p_bytes)) {
              hits.push({ key: k_bytes, value: new Uint8Array(val) })
            }
          }
          hits.sort((a, b) => compareBytes(a.key, b.key))
          return hits
        },
        async readFenceState() {
          return { id: 'active', gen: currentGen, watermark: state.watermark }
        }
      }
    })

    try {
      await driver.startAll({ waitReady: true })

      // Even with 0600 UDS sockets present on host, docker mode stays on HTTP Bearer.
      const { report, verification } = await runChaosDrill({
        driver,
        roundsPerFault: 1,
        scenarios: ['scale_out_in'],
        seed: 9
      })
      expect(verification.ok).toBe(true)
      expect(udsReqs).toEqual([])
      expect(httpWitnessCalls).toContain('/api/v1/witness/begin-reconfig')
      expect(httpWitnessCalls).toContain('/api/v1/witness/add-candidate')
      expect(httpWitnessCalls).toContain('/api/v1/witness/status')
      expect(report.consensusSamples.at(-1).memberEpoch).toBe(4)

      // Local mode without UDS sockets uses explicit HTTP Bearer when configured,
      // and fails closed if neither UDS nor HTTP/PG endpoint is reachable.
      await Promise.all(servers.map((s) => s.close()))
      const makeMockSpawn = () => () => {
        let resolve_exit
        const exited = new Promise((resolve) => {
          resolve_exit = resolve
        })
        return {
          kill() {
            resolve_exit(0)
          },
          exited
        }
      }
      const localHttpOnly = new ClusterDriver({
        topology,
        mode: 'local',
        adminToken: 'adb1.docker-bearer',
        spawnFn: makeMockSpawn(),
        fetchFn: driver.fetchFn,
        sleepFn: async () => {}
      })
      try {
        await localHttpOnly.startNode(1, { waitReady: true })
        const localSamples = []
        await sampleThreePartyConsensus(localHttpOnly, 1, localSamples)
        expect(localSamples).toHaveLength(1)
        expect(localSamples[0].term).toBe(4)
      } finally {
        await localHttpOnly.stopAllGraceful()
      }

      const unconfiguredDriver = new ClusterDriver({
        topology,
        mode: 'local',
        spawnFn: makeMockSpawn(),
        fetchFn: async () => new Response('ok\n', { status: 200 }),
        pgQueryFn: async () => {
          throw new Error('PG unreachable')
        },
        sleepFn: async () => {}
      })
      try {
        await unconfiguredDriver.startNode(1, { waitReady: true })
        await expect(sampleThreePartyConsensus(unconfiguredDriver, 1, [])).rejects.toThrow(
          'PG unreachable'
        )
      } finally {
        await unconfiguredDriver.stopAllGraceful()
      }
    } finally {
      await Promise.all(servers.map((s) => s.close()))
      await driver.cleanup()
    }
    expect(existsSync(topology.rootDir)).toBe(false)
  })

  test('verifyS3Endpoint rejects stray or RustFS gateways before S3 put/get and supports opt-out', async () => {
    const strayReqs = []
    let mode = 'stray'
    const mockS3 = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        strayReqs.push({ method: req.method, url: new URL(req.url).pathname })
        if (mode === 'rustfs') {
          return new Response('', {
            status: 403,
            headers: {
              server: 'RustFS',
              'x-amz-request-id': '00000000-0000-0000-0000-000000000001'
            }
          })
        }
        return new Response('', { status: 200 })
      }
    })
    const topology = createClusterTopology({
      nodeCount: 1,
      compactorCount: 0,
      writeFiles: true
    })
    topology.nodes[0].s3Port = mockS3.port
    const driver = new ClusterDriver({
      topology,
      mode: 'local',
      adminToken: 'test-token',
      sleepFn: async () => {}
    })
    try {
      const dpStrict = createPgCliDataPlane(driver)
      await expect(
        dpStrict.putObject({ entryNodeId: 1, id: 'obj-stray', payload: new Uint8Array([1, 2]) })
      ).rejects.toThrow('is not an AnyDB S3 gateway')
      await expect(dpStrict.readObjectDigest({ entryNodeId: 1, id: 'obj-stray' })).rejects.toThrow(
        'is not an AnyDB S3 gateway'
      )
      expect(strayReqs).toEqual([
        { method: 'HEAD', url: '/' },
        { method: 'HEAD', url: '/' }
      ])

      mode = 'rustfs'
      await expect(
        dpStrict.putObject({ entryNodeId: 1, id: 'obj-rustfs', payload: new Uint8Array([1, 2]) })
      ).rejects.toThrow('refusing reference RustFS endpoint')

      // Explicit verifyS3Endpoint: false skips the HEAD probe when opted out.
      strayReqs.length = 0
      mode = 'stray'
      const dpOptOut = createPgCliDataPlane(driver, {
        verifyS3Endpoint: false,
        s3AccessKey: EXPECTED_AK2_CRED,
        s3SecretKey: 'optout-secret'
      })
      await dpOptOut.putObject({
        entryNodeId: 1,
        id: 'obj-optout',
        payload: new Uint8Array([1, 2])
      })
      expect(strayReqs.some((r) => r.method === 'HEAD')).toBe(false)
      expect(strayReqs.some((r) => r.method === 'PUT')).toBe(true)
    } finally {
      mockS3.stop(true)
      await driver.cleanup()
    }
    expect(existsSync(topology.rootDir)).toBe(false)
  })

  test('rejects legacy AK1 keys and fails closed on invalid s3_key_new SQL provisioning responses', async () => {
    const topology = createClusterTopology({
      nodeCount: 1,
      compactorCount: 0,
      writeFiles: true
    })
    topology.nodes[0].s3Port = 39015
    const anydbHeaders = { 'x-amz-request-id': 'req-0001-0000000000000001' }
    const s3Fetch = async () => new Response('', { status: 200, headers: anydbHeaders })
    const ak1Key = ['AK', '0000000000000001', '00000005AABBCCDD'].join('')
    const driver = new ClusterDriver({
      topology,
      mode: 'local',
      adminToken: ['adb1', 'ak2-test'].join('.'),
      fetchFn: s3Fetch,
      sleepFn: async () => {}
    })

    try {
      const ak1ExplicitDp = createPgCliDataPlane(driver, {
        s3AccessKey: ak1Key,
        s3SecretKey: 'secret'
      })
      await expect(
        ak1ExplicitDp.putObject({ entryNodeId: 1, id: 'obj-ak1', payload: new Uint8Array([1]) })
      ).rejects.toThrow(/legacy AK1 S3 access key is unsupported/)
      await ak1ExplicitDp.close()

      const ak1DsnDp = createPgCliDataPlane(driver, {
        s3Endpoints: { 1: `s3://${ak1Key}:secret@127.0.0.1:39015` }
      })
      await expect(ak1DsnDp.readObjectDigest({ entryNodeId: 1, id: 'obj-ak1' })).rejects.toThrow(
        /legacy AK1 S3 access key is unsupported/
      )
      await ak1DsnDp.close()

      const malformedExplicitDp = createPgCliDataPlane(driver, {
        s3AccessKey: ['AK2', 'SHORT'].join(''),
        s3SecretKey: 'secret'
      })
      await expect(
        malformedExplicitDp.putObject({
          entryNodeId: 1,
          id: 'obj-bad-ak2',
          payload: new Uint8Array([1])
        })
      ).rejects.toThrow(/invalid S3 access key format/)
      await malformedExplicitDp.close()

      for (const rows of [
        [],
        [['not-json']],
        [[JSON.stringify({ ok: false, access_key: EXPECTED_AK2_CRED })]],
        [[JSON.stringify({ ok: true, access_key: ak1Key })]],
        [[JSON.stringify({ ok: true, access_key: ['AK2', 'SHORT'].join('') })]]
      ]) {
        const badSqlDp = createPgCliDataPlane(driver, {
          pgConnectImpl: async () => ({
            async query() {
              return { column_li: ['s3_key_new'], row_li: rows, tag: 'SELECT 1' }
            },
            close() {}
          })
        })
        await expect(
          badSqlDp.putObject({ entryNodeId: 1, id: 'obj-bad-sql', payload: new Uint8Array([1]) })
        ).rejects.toThrow()
        await badSqlDp.close()
      }

      const nulSecretDp = createPgCliDataPlane(driver, {
        s3SecretKey: 'bad\0secret'
      })
      await expect(
        nulSecretDp.putObject({ entryNodeId: 1, id: 'obj-nul', payload: new Uint8Array([1]) })
      ).rejects.toThrow(/valid non-empty secret key/)
      await nulSecretDp.close()

      let capturedSql = ''
      const quoteSecretDp = createPgCliDataPlane(driver, {
        s3SecretKey: "s3'secret",
        pgConnectImpl: async () => ({
          async query(sql) {
            capturedSql = sql
            return {
              column_li: ['s3_key_new'],
              row_li: [[JSON.stringify({ ok: true, access_key: EXPECTED_AK2_CRED })]],
              tag: 'SELECT 1'
            }
          },
          close() {}
        })
      })
      await quoteSecretDp.putObject({
        entryNodeId: 1,
        id: 'obj-quote',
        payload: new Uint8Array([1, 2])
      })
      expect(capturedSql).toBe("SELECT anydb.s3_key_new(1::bigint, 's3''secret')::text")
      await quoteSecretDp.close()
    } finally {
      await driver.cleanup()
    }
    expect(existsSync(topology.rootDir)).toBe(false)
  })

  test('reconnects once on stale idle PG socket before BEGIN but never retries mid-transaction transport errors', async () => {
    const topology = createClusterTopology({
      nodeCount: 1,
      compactorCount: 0,
      writeFiles: true
    })
    const driver = new ClusterDriver({
      topology,
      mode: 'local',
      adminToken: 'test-token',
      sleepFn: async () => {}
    })

    let connSeq = 0
    let failMode = 'none'
    const queryLog = []
    const dp = createPgCliDataPlane(driver, {
      pgConnectImpl: async () => {
        connSeq += 1
        const cid = connSeq
        return {
          async query(sql) {
            const trimmed = sql.trim()
            queryLog.push({ cid, sql: trimmed })
            if (failMode === 'idle_first_packet' && cid === 1 && trimmed === 'BEGIN') {
              failMode = 'none'
              throw new Error('ECONNRESET on stale idle socket')
            }
            if (failMode === 'mid_txn_insert' && trimmed.startsWith('INSERT INTO chaos_ledger_')) {
              throw new Error('ECONNRESET mid-txn')
            }
            if (trimmed.startsWith('SELECT gen, watermark')) {
              return { column_li: ['gen', 'watermark'], row_li: [['1', '0']], tag: 'SELECT 1' }
            }
            if (trimmed.includes('RETURNING watermark')) {
              return { column_li: ['watermark'], row_li: [['10']], tag: 'UPDATE 1' }
            }
            if (trimmed.includes('RETURNING k')) {
              return { column_li: ['k'], row_li: [['k']], tag: 'INSERT 0 1' }
            }
            return { column_li: [], row_li: [], tag: 'OK' }
          },
          close() {}
        }
      }
    })

    try {
      await dp.init()
      expect(connSeq).toBe(1)

      // Pooled idle connection #1 breaks on BEGIN -> reconnects once to #2 and succeeds.
      failMode = 'idle_first_packet'
      const okRes = await dp.write({
        entryNodeId: 1,
        op: 'put',
        key: 'k-idle',
        value: 'v1',
        generation: 1,
        seq: 10
      })
      expect(okRes).toEqual({ ok: true, generation: 1, commitWatermark: 10, ackPosition: 10 })
      expect(connSeq).toBe(2)

      // Mid-transaction error after BEGIN must NOT retry (prevents duplicate/non-idempotent writes).
      failMode = 'mid_txn_insert'
      await expect(
        dp.write({
          entryNodeId: 1,
          op: 'put',
          key: 'k-mid',
          value: 'v2',
          generation: 1,
          seq: 11
        })
      ).rejects.toThrow('ECONNRESET mid-txn')
      expect(connSeq).toBe(2)
      await dp.close()
    } finally {
      await driver.cleanup()
    }
    expect(existsSync(topology.rootDir)).toBe(false)
  })

  test('runChaosDrill checks readFenceState on every active node and rejects non-first node lag or null state', async () => {
    const cases = [
      {
        label: 'null on node 2',
        override: () => null,
        err: /missing or invalid server fence state on node 2/
      },
      {
        label: 'lagging gen on node 2',
        override: ({ watermark }) => ({ id: 'active', gen: 0, watermark }),
        err: /server fence generation 0 on node 2 lagged/
      },
      {
        label: 'lagging watermark on node 2',
        override: ({ gen }) => ({ id: 'active', gen, watermark: 0 }),
        err: /server watermark 0 on node 2 lagged/
      }
    ]

    for (const tc of cases) {
      const { topology, driver } = createMockHarness({ nodeCount: 3, compactorCount: 0 })
      const origReadFence = driver.dataPlane.readFenceState.bind(driver.dataPlane)
      driver.dataPlane.readFenceState = async ({ entryNodeId } = {}) => {
        const base = await origReadFence({ entryNodeId })
        if (entryNodeId === 2) return tc.override(base)
        return base
      }
      try {
        await driver.startAll({ waitReady: true })
        await expect(
          runChaosDrill({
            driver,
            roundsPerFault: 1,
            scenarios: ['compact_restart'],
            seed: 17,
            gracefulShutdownAtEnd: false
          })
        ).rejects.toThrow(tc.err)
      } finally {
        await driver.cleanup()
      }
      expect(existsSync(topology.rootDir)).toBe(false)
    }
  })

  test('scale_out_in never selects candidate.nodeId as reconfig control leader and fails closed without non-candidate', async () => {
    const { topology, driver, witness_calls } = createMockHarness({
      nodeCount: 3,
      compactorCount: 0
    })
    const candidateId = topology.nodes[topology.nodes.length - 1].nodeId
    const reducedPollNodes = []
    const origWitnessStatus = driver.witnessStatus.bind(driver)
    driver.witnessStatus = async (nodeId) => {
      const st = await origWitnessStatus(nodeId)
      if (st.member_li.length < 3) {
        reducedPollNodes.push(nodeId)
      }
      return st
    }

    try {
      await driver.startAll({ waitReady: true })
      await runChaosDrill({
        driver,
        roundsPerFault: 30,
        scenarios: ['scale_out_in'],
        seed: 2027,
        gracefulShutdownAtEnd: false
      })
      expect(witness_calls.length).toBe(90)
      for (const call of witness_calls) {
        expect(call.nodeId).not.toBe(candidateId)
      }
      expect(reducedPollNodes.length).toBe(30)
      for (const polledId of reducedPollNodes) {
        expect(polledId).not.toBe(candidateId)
      }

      // Fail closed when only the candidate node is left running.
      await driver.stopNode(1, { kind: 'kill' })
      await driver.stopNode(2, { kind: 'kill' })
      const ns = namespaceCreate('scale-guard')
      await expect(
        executeFaultRound({
          scenario: 'scale_out_in',
          roundIdx: 1,
          driver,
          ledger: new WriteLedger({ namespace: ns }),
          namespace: ns,
          keyPool: [scopedKey(ns, 'k')],
          trackedObjects: [],
          ownerState: { ownerId: 3, generation: 1 },
          rng: { nextU32: () => 1, pick: (arr) => arr[0] },
          rejoins: [],
          nowNs: createMonotonicClock()
        })
      ).rejects.toThrow('no running non-candidate anydbd node available for scale_out_in control')
    } finally {
      await driver.cleanup()
    }
    expect(existsSync(topology.rootDir)).toBe(false)
  })

  test('uses real monotonic clock by default and supports deterministic opts.nowNs injection', async () => {
    // 1. Default clock uses process.hrtime.bigint() relative to origin with exact Number precision.
    const realClock = createMonotonicClock()
    const t0 = realClock()
    await new Promise((resolve) => setTimeout(resolve, 2))
    const t1 = realClock()
    expect(t0).toBe(1)
    expect(t1).toBeGreaterThan(1_000_000)
    expect(Number.isSafeInteger(t1)).toBe(true)

    // Real clock inside runChaosDrill measures genuine async write latency & throughput.
    const realHarness = createMockHarness({ nodeCount: 3, compactorCount: 0 })
    const origWrite = realHarness.driver.dataPlane.write.bind(realHarness.driver.dataPlane)
    realHarness.driver.dataPlane.write = async (args) => {
      await new Promise((resolve) => setTimeout(resolve, 1))
      return origWrite(args)
    }
    try {
      await realHarness.driver.startAll({ waitReady: true })
      const { report } = await runChaosDrill({
        driver: realHarness.driver,
        roundsPerFault: 2,
        scenarios: ['compact_restart'],
        seed: 13
      })
      expect(report.ledger.stats.latency_ns.p50).toBeGreaterThan(0)
      expect(report.ledger.stats.latency_ns.p99).toBeGreaterThanOrEqual(
        report.ledger.stats.latency_ns.p50
      )
      expect(report.ledger.stats.throughput_ops_sec).toBeGreaterThan(0)
    } finally {
      await realHarness.driver.cleanup()
    }

    // 2. Injected opts.nowNs clock produces deterministic latency percentiles and throughput.
    const mockHarness = createMockHarness({ nodeCount: 3, compactorCount: 0 })
    let tickNs = 10_000_000_000n
    const injectedNowNs = () => {
      tickNs += 500_000n
      return tickNs
    }
    try {
      await mockHarness.driver.startAll({ waitReady: true })
      const { report } = await runChaosDrill({
        driver: mockHarness.driver,
        roundsPerFault: 3,
        scenarios: ['compact_restart'],
        seed: 19,
        nowNs: injectedNowNs
      })
      // Each write takes exactly 1 clock step (500_000 ns) between beginWrite and commitAck.
      expect(report.ledger.stats.latency_ns.min).toBe(500_000)
      expect(report.ledger.stats.latency_ns.p50).toBe(500_000)
      expect(report.ledger.stats.latency_ns.p95).toBe(500_000)
      expect(report.ledger.stats.latency_ns.p99).toBe(500_000)
      expect(report.ledger.stats.latency_ns.max).toBe(500_000)
      expect(report.ledger.stats.throughput_ops_sec).toBeGreaterThan(0)
    } finally {
      await mockHarness.driver.cleanup()
    }
    expect(existsSync(mockHarness.topology.rootDir)).toBe(false)
  })

  test('runChaosMatrix and runChaosDrill({ baseline: true }) emit baselineGroup + faultGroup comparison structure', async () => {
    const { topology, driver } = createMockHarness({ nodeCount: 3, compactorCount: 1 })
    let tickNs = 0n
    const nowNs = () => {
      tickNs += 250_000n
      return tickNs
    }
    try {
      await driver.startAll({ waitReady: true })
      const matrix = await runChaosMatrix({
        driver,
        baseline: true,
        baselineRounds: 5,
        roundsPerFault: 2,
        scenarios: ['kill_primary', 'scale_out_in'],
        seed: 31,
        gracefulShutdownAtEnd: false,
        nowNs
      })

      expect(matrix.baselineGroup.mode).toBe('baseline')
      expect(matrix.baselineGroup.ok).toBe(true)
      expect(matrix.baselineGroup.report.rejoins).toEqual([])
      expect(matrix.baselineGroup.report.processExits).toEqual([])
      expect(matrix.baselineGroup.summary.ackedOps).toBeGreaterThanOrEqual(5)

      expect(matrix.faultGroup.mode).toBe('fault')
      expect(matrix.faultGroup.ok).toBe(true)
      expect(matrix.faultGroup.report.faultSummary.scenarioCounts).toEqual({
        kill_primary: 2,
        scale_out_in: 2
      })
      expect(matrix.faultGroup.report.rejoins.length).toBeGreaterThan(0)

      expect(matrix.comparison.zeroSyncAckLoss).toBe(true)
      expect(matrix.comparison.baselineAckedOps).toBe(matrix.baselineGroup.summary.ackedOps)
      expect(matrix.comparison.faultAckedOps).toBe(matrix.faultGroup.summary.ackedOps)
      expect(matrix.comparison.throughputRatio).toBeGreaterThan(0)
      expect(matrix.comparison.latencyNs.p99Ratio).toBeGreaterThan(0)
      expect(matrix.comparison.rejoinCount).toBe(matrix.faultGroup.report.rejoins.length)
      expect(matrix.report).toBe(matrix.faultGroup.report)

      // Also verify runChaosDrill({ baseline: true }) returns the same matrix structure.
      const viaDrill = await runChaosDrill({
        driver,
        baseline: true,
        baselineRounds: 3,
        roundsPerFault: 1,
        scenarios: ['compact_restart'],
        seed: 37,
        nowNs
      })
      expect(viaDrill.baselineGroup.mode).toBe('baseline')
      expect(viaDrill.faultGroup.mode).toBe('fault')
      expect(viaDrill.comparison.zeroSyncAckLoss).toBe(true)
    } finally {
      await driver.cleanup()
    }
    expect(existsSync(topology.rootDir)).toBe(false)
  })

  test('runChaosDrill fails closed when dataPlane.write omits server generation, commitWatermark, or ackPosition', async () => {
    for (const missingField of ['generation', 'commitWatermark', 'ackPosition']) {
      const { topology, driver } = createMockHarness({ nodeCount: 3, compactorCount: 0 })
      const origWrite = driver.dataPlane.write.bind(driver.dataPlane)
      driver.dataPlane.write = async (args) => {
        const res = await origWrite(args)
        if (res.ok) {
          const copy = { ...res }
          delete copy[missingField]
          return copy
        }
        return res
      }
      try {
        await driver.startAll({ waitReady: true })
        await expect(
          runChaosDrill({
            driver,
            roundsPerFault: 1,
            scenarios: ['compact_restart'],
            seed: 41,
            gracefulShutdownAtEnd: false
          })
        ).rejects.toThrow(`dataPlane.write ack missing finite ${missingField}`)
      } finally {
        await driver.cleanup()
      }
      expect(existsSync(topology.rootDir)).toBe(false)
    }
  })

  test('runWorkloadStep only classifies isTransportError as ambiguous and rethrows PG/contract errors directly', async () => {
    // 1. Non-transport server/contract error (e.g. `pg error ...` or invalid fence state) throws immediately.
    const contractHarness = createMockHarness({ nodeCount: 3, compactorCount: 0 })
    contractHarness.driver.dataPlane.write = async () => {
      throw new Error('pg error [42000] missing server fence row on node 1')
    }
    try {
      await contractHarness.driver.startAll({ waitReady: true })
      await expect(
        runChaosDrill({
          driver: contractHarness.driver,
          roundsPerFault: 1,
          scenarios: ['compact_restart'],
          seed: 43,
          gracefulShutdownAtEnd: false
        })
      ).rejects.toThrow('pg error [42000] missing server fence row on node 1')
    } finally {
      await contractHarness.driver.cleanup()
    }
    expect(existsSync(contractHarness.topology.rootDir)).toBe(false)

    // 2. Explicit transport error (isTransportError === true) is recorded as ambiguous without throwing.
    const transportHarness = createMockHarness({ nodeCount: 3, compactorCount: 0 })
    const origTransportWrite = transportHarness.driver.dataPlane.write.bind(
      transportHarness.driver.dataPlane
    )
    let injectedTransportErr = false
    transportHarness.driver.dataPlane.write = async (args) => {
      if (!injectedTransportErr) {
        injectedTransportErr = true
        const err = new Error('socket closed mid-write')
        err.isTransportError = true
        throw err
      }
      return origTransportWrite(args)
    }
    try {
      await transportHarness.driver.startAll({ waitReady: true })
      const { report, verification } = await runChaosDrill({
        driver: transportHarness.driver,
        roundsPerFault: 1,
        scenarios: ['compact_restart'],
        seed: 47,
        gracefulShutdownAtEnd: false
      })
      expect(verification.ok).toBe(true)
      expect(
        report.ledger.ops.some(
          (op) => op.state === 'ambiguous' && op.abort_reason === 'socket closed mid-write'
        )
      ).toBe(true)
    } finally {
      await transportHarness.driver.cleanup()
    }
    expect(existsSync(transportHarness.topology.rootDir)).toBe(false)
  })

  test('acquireSession marks pgConnect failures as isTransportError and scale_out_in brackets IPv6 bindIp', async () => {
    const topo = createClusterTopology({
      nodeCount: 3,
      compactorCount: 0,
      hosts: [{ bindIp: '::1' }, { bindIp: '::1' }, { bindIp: '::1' }],
      writeFiles: false
    })
    const seenAddrs = []
    let members = [1, 2, 3]
    const driver = new ClusterDriver({
      topology: topo,
      mode: 'local',
      adminToken: ['adb1', 'ipv6-test'].join('.'),
      spawnFn: () => {
        let resolveExit
        const exited = new Promise((resolve) => {
          resolveExit = resolve
        })
        return {
          kill() {
            resolveExit(0)
          },
          exited
        }
      },
      fetchFn: async (url, init = {}) => {
        const parsed = new URL(url)
        if (parsed.pathname === '/healthz' || parsed.pathname === '/livez') {
          return new Response('ok\n', { status: 200 })
        }
        const spec = topo.nodes.find((n) => n.adminPort === Number(parsed.port))
        if (parsed.pathname === '/api/v1/witness/status') {
          return new Response(
            JSON.stringify({
              self_id: spec.nodeId,
              local_addr: `[::1]:${spec.witnessPort}`,
              local_addr_li: [`[::1]:${spec.witnessPort}`],
              member_li: members,
              comm_peer_li: members,
              fenced: false,
              committed_slot: 1,
              term: 1,
              member_epoch: 1
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        if (parsed.pathname === '/api/v1/witness/add-candidate') {
          seenAddrs.push(JSON.parse(init.body).addr)
        } else if (parsed.pathname === '/api/v1/witness/begin-reconfig') {
          const body = JSON.parse(init.body)
          members = [...body.voters]
          const cands = body.candidates ?? []
          for (const c of cands) seenAddrs.push(c.addr)
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      },
      sleepFn: async () => {}
    })

    const dp = createPgCliDataPlane(driver, {
      pgConnectImpl: async () => {
        throw new Error('connect ECONNREFUSED ::1')
      }
    })
    driver.dataPlane = dp

    try {
      await expect(dp.init()).rejects.toMatchObject({
        message: 'connect ECONNREFUSED ::1',
        isTransportError: true
      })

      await driver.startAll({ waitReady: true })
      const ledger = new WriteLedger({ namespace: namespaceCreate('ipv6-scale') })
      await executeFaultRound({
        scenario: 'scale_out_in',
        roundIdx: 1,
        driver: {
          ...driver,
          runningNodes: () => driver.runningNodes(),
          runningCompactors: () => [],
          getSpec: (id) => driver.getSpec(id),
          witnessStatus: (id) => driver.witnessStatus(id),
          witnessAddCandidate: (id, cid, addr) => driver.witnessAddCandidate(id, cid, addr),
          witnessBeginReconfig: (id, v, c) => driver.witnessBeginReconfig(id, v, c),
          sleepFn: driver.sleepFn,
          dataPlane: {
            async write({ seq }) {
              return { ok: true, generation: 1, commitWatermark: seq, ackPosition: seq }
            },
            async readPoint() {
              return { present: false, value: null }
            },
            async scanPrefix() {
              return []
            }
          }
        },
        ledger,
        namespace: ledger.namespace,
        keyPool: [scopedKey(ledger.namespace, 'k')],
        trackedObjects: [],
        ownerState: { ownerId: 1, generation: 1 },
        rng: { nextU32: () => 1, pick: (arr) => arr[0] },
        rejoins: [],
        nowNs: createMonotonicClock()
      })
      expect(seenAddrs).toEqual([
        `[::1]:${topo.nodes[2].witnessPort}`,
        `[::1]:${topo.nodes[2].witnessPort}`
      ])
    } finally {
      await dp.close()
      await driver.cleanup()
    }
    expect(existsSync(topo.rootDir)).toBe(false)
  })
})
