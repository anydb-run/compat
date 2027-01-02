import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import {
  ADMIN_CHALLENGE_NONCE_LEN,
  ClusterDriver,
  MAX_UDS_FRAME_BYTE,
  UDS_FRAME_LEN_PREFIX_BYTE,
  cleanNodePrivateKey,
  decodeAdminUdsChallenge,
  decodeAdminUdsRequest,
  decodeAdminUdsResponse,
  decodeUdsFrameLen,
  encodeAdminUdsChallenge,
  encodeAdminUdsRequest,
  encodeAdminUdsResponse,
  encodeUdsFrame,
  recoverSigningMessage,
  shellQuote,
  signRecoverRequest
} from './driver.js'
import { createClusterTopology } from './topology.js'

const ok = () => ({
  exitCode: 0,
  stdout: Buffer.from(''),
  stderr: Buffer.from('')
})

const exitWith = (exitCode) => ({
  exitCode,
  stdout: Buffer.from(''),
  stderr: Buffer.from('')
})

describe('shellQuote', () => {
  test('passes single quotes and shell metacharacters strictly as one literal argument', () => {
    const samples = [
      'plain',
      "tok'en",
      "a'b''c",
      'p\'w $HOME `id` $(echo x) ; & | > < * ? [x] "dq" \\',
      'line1\nline2',
      ''
    ]
    for (const value of samples) {
      const direct = spawnSync('sh', ['-c', `printf %s ${shellQuote(value)}`]),
        assigned = spawnSync('sh', [
          '-c',
          `ANYDB_INIT_PASSWORD=${shellQuote(value)}; printf %s "$ANYDB_INIT_PASSWORD"`
        ])
      expect(direct.status).toBe(0)
      expect(direct.stdout.toString()).toBe(value)
      expect(assigned.status).toBe(0)
      expect(assigned.stdout.toString()).toBe(value)
    }
  })
})

describe('ClusterDriver SSH quoting', () => {
  test('quotes start, compactor ready, and remote parameters without breaking single quotes', async () => {
    const topology = createClusterTopology({
        nodeCount: 1,
        compactorCount: 1,
        writeFiles: false
      }),
      node = topology.nodes[0],
      comp = topology.compactors[0],
      pg_user = "anydb'user $HOME",
      pg_password = "pg'pass && echo pwned",
      calls = []

    node.confDir = join(topology.rootDir, "node's conf")
    node.dataDir = join(topology.rootDir, "node's data")
    comp.dataDir = join(topology.rootDir, "compact's data")

    const driver = new ClusterDriver({
      topology,
      mode: 'ssh',
      pgUser: pg_user,
      pgPassword: pg_password,
      sshTargets: { '127.0.0.1': 'root@node-a' },
      execSyncFn: (cmd) => {
        calls.push(cmd)
        return ok()
      },
      sleepFn: async () => {}
    })

    try {
      await driver.startNode(node.nodeId, { waitReady: false })
      await driver.startNode(comp.nodeId, { waitReady: false })
      await driver.waitReady(comp.nodeId, 500)

      const mkdir_calls = calls.filter((c) => c.at(-1).startsWith('mkdir -p ')),
        nohup_calls = calls.filter((c) => c.at(-1).includes('nohup ')),
        ready_calls = calls.filter((c) => c.at(-1).startsWith('test -s ')),
        node_remote = nohup_calls[0].at(-1),
        comp_remote = nohup_calls[1].at(-1),
        ready_remote = ready_calls[0].at(-1),
        pid_file = join(node.dataDir, 'anydbd-1.pid'),
        ready_file = join(comp.dataDir, 'ready.flag')

      expect(mkdir_calls.length).toBe(2)
      expect(mkdir_calls[0].at(-1)).toContain(shellQuote(node.confDir))
      expect(mkdir_calls[0].at(-1)).toContain(shellQuote(node.dataDir))
      expect(mkdir_calls[0].at(-1)).toContain(shellQuote(node.diskDir))
      expect(mkdir_calls[0].at(-1)).toContain(shellQuote(node.compactWorkDir))
      expect(mkdir_calls[0].at(-1)).toContain(shellQuote(driver.logDir))
      expect(calls[0].slice(0, 5)).toEqual(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5'])
      expect(calls[0][5]).toBe('root@node-a')
      expect(node_remote).not.toContain('ANYDB_ADMIN_TOKEN')
      expect(node_remote).toContain(`ANYDB_INIT_USER=${shellQuote(pg_user)}`)
      expect(node_remote).toContain(`ANYDB_INIT_PASSWORD=${shellQuote(pg_password)}`)
      expect(node_remote).toContain(`ANYDB_POSTGRESQL_PASSWORD=${shellQuote(pg_password)}`)
      expect(node_remote).toContain(
        `nohup ${shellQuote(driver.bin)} --conf-dir ${shellQuote(node.confDir)} `
      )
      expect(node_remote).toContain(`echo $! >${shellQuote(pid_file)}`)
      expect(node_remote).not.toContain(`'${pg_password}'`)

      expect(comp_remote).toContain(
        `rm -f ${shellQuote(ready_file)}; ANYDB_READY_FILE=${shellQuote(ready_file)} `
      )
      expect(comp_remote).not.toContain('ANYDB_ADMIN_TOKEN')
      expect(comp_remote).not.toContain('ANYDB_INIT_USER')
      expect(ready_remote).toBe(`test -s ${shellQuote(ready_file)}`)
    } finally {
      await driver.cleanup()
      topology.cleanup()
    }
  })

  test('SSH stopNode polls kill -0 until remote exit and keeps alive true meanwhile', async () => {
    const topology = createClusterTopology({
        nodeCount: 1,
        compactorCount: 0,
        writeFiles: false
      }),
      node = topology.nodes[0]
    node.dataDir = join(topology.rootDir, "remote's data")

    let handle = null,
      remote_alive = true,
      probes = 0
    const remote_cmds = [],
      pid_file = join(node.dataDir, 'anydbd-1.pid'),
      driver = new ClusterDriver({
        topology,
        mode: 'ssh',
        sshTargets: { '127.0.0.1': 'root@node-a' },
        execSyncFn: (cmd) => {
          const remote = cmd.at(-1)
          remote_cmds.push(remote)
          if (remote.includes('kill -s TERM')) return ok()
          if (remote.includes('kill -s KILL')) {
            remote_alive = false
            return ok()
          }
          if (remote.includes('kill -0')) {
            probes += 1
            if (probes >= 3) remote_alive = false
            return exitWith(remote_alive ? 0 : 1)
          }
          return ok()
        },
        sleepFn: async () => {
          expect(remote_alive).toBe(true)
          expect(handle.alive).toBe(true)
        }
      })

    try {
      handle = await driver.startNode(node.nodeId, { waitReady: false })
      const pending = driver.stopNode(node.nodeId, {
        kind: 'graceful',
        timeoutMs: 5_000
      })
      expect(handle.alive).toBe(true)
      const record = await pending

      expect(probes).toBeGreaterThanOrEqual(3)
      expect(record.exitCode).toBe(0)
      expect(record.kind).toBe('graceful')
      expect(handle.alive).toBe(false)
      expect(driver.runningNodes()).toEqual([])
      expect(remote_cmds).toContain(
        `kill -s TERM "$(cat ${shellQuote(pid_file)})" 2>/dev/null || true`
      )
      expect(remote_cmds).toContain(`kill -0 "$(cat ${shellQuote(pid_file)})" 2>/dev/null`)
      expect(remote_cmds.some((cmd) => cmd.includes('kill -s KILL'))).toBe(false)
    } finally {
      await driver.cleanup()
      topology.cleanup()
    }
  })

  test('SSH stopNode escalates to SIGKILL after timeout and reports exit status', async () => {
    const topology = createClusterTopology({
        nodeCount: 1,
        compactorCount: 0,
        writeFiles: false
      }),
      signals = []
    let handle = null,
      remote_alive = true,
      probes = 0

    const driver = new ClusterDriver({
      topology,
      mode: 'ssh',
      sshTargets: { '127.0.0.1': 'root@node-a' },
      execSyncFn: (cmd) => {
        const remote = cmd.at(-1)
        if (remote.includes('kill -s TERM')) {
          signals.push('TERM')
          return ok()
        }
        if (remote.includes('kill -s KILL')) {
          signals.push('KILL')
          remote_alive = false
          return ok()
        }
        if (remote.includes('kill -0')) {
          probes += 1
          return exitWith(remote_alive ? 0 : 1)
        }
        return ok()
      },
      sleepFn: async () => {
        expect(handle.alive).toBe(true)
        expect(signals).not.toContain('KILL')
      }
    })

    try {
      handle = await driver.startNode(1, { waitReady: false })
      const record = await driver.stopNode(1, {
        kind: 'graceful',
        timeoutMs: 200
      })

      expect(probes).toBeGreaterThanOrEqual(4)
      expect(signals).toEqual(['TERM', 'KILL'])
      expect(record.exitCode).toBe(137)
      expect(record.signal).toBe('SIGTERM')
      expect(record.stderr).toContain('escalated to SIGKILL')
      expect(handle.alive).toBe(false)
    } finally {
      await driver.cleanup()
      topology.cleanup()
    }
  })

  test('SSH lifecycle constructs remote mkdir, tar conf sync, remote mv disk pull/reattach, and safe remote rm -rf cleanup', async () => {
    const topology = createClusterTopology({
        nodeCount: 2,
        compactorCount: 1,
        hosts: [
          { hostId: 'c1', bindIp: '10.0.1.11' },
          { hostId: 'c2', bindIp: '10.0.1.12' }
        ],
        writeFiles: true
      }),
      node1 = topology.nodes[0],
      node2 = topology.nodes[1],
      comp = topology.compactors[0],
      recorded = []

    const driver = new ClusterDriver({
      topology,
      mode: 'ssh',
      sshTargets: { c1: 'ops@c1', c2: 'ops@c2' },
      execSyncFn: (cmd, opts) => {
        recorded.push({ cmd, stdin: opts?.stdin ?? null })
        if (cmd[0] === 'tar') {
          return {
            exitCode: 0,
            stdout: Buffer.from(`tar-bytes:${cmd[4]}`),
            stderr: Buffer.from('')
          }
        }
        if (cmd[0] === 'ssh' && cmd.at(-1).includes('kill -0')) {
          return exitWith(1)
        }
        return ok()
      },
      sleepFn: async () => {}
    })

    try {
      await driver.startNode(node1.nodeId, { waitReady: false })
      await driver.startNode(node2.nodeId, { waitReady: false })
      await driver.startNode(comp.nodeId, { waitReady: false })

      const node1Calls = recorded.filter(
        (r) => r.cmd[0] === 'ssh' && r.cmd[5] === 'ops@c1' && r.cmd.at(-1).includes(node1.confDir)
      )
      // Order for node1: mkdir -p -> tar -xf sync -> nohup start.
      expect(node1Calls[0].cmd.at(-1)).toBe(
        `mkdir -p ${[node1.confDir, node1.dataDir, node1.diskDir, node1.compactWorkDir, driver.logDir].map(shellQuote).join(' ')}`
      )
      expect(node1Calls[1].cmd.at(-1)).toBe(`tar -xf - -C ${shellQuote(node1.confDir)}`)
      expect(Buffer.from(node1Calls[1].stdin).toString()).toBe(`tar-bytes:${node1.confDir}`)
      expect(node1Calls[2].cmd.at(-1)).toContain(
        `nohup ${shellQuote(driver.bin)} --conf-dir ${shellQuote(node1.confDir)}`
      )

      // Compactor uses hostId c1 -> ops@c1 and creates its own compactWorkDir/confDir/dataDir/logDir.
      const compCalls = recorded.filter(
        (r) => r.cmd[0] === 'ssh' && r.cmd[5] === 'ops@c1' && r.cmd.at(-1).includes(comp.confDir)
      )
      expect(compCalls[0].cmd.at(-1)).toBe(
        `mkdir -p ${[comp.confDir, comp.dataDir, comp.compactWorkDir, driver.logDir].map(shellQuote).join(' ')}`
      )
      expect(compCalls[1].cmd.at(-1)).toBe(`tar -xf - -C ${shellQuote(comp.confDir)}`)

      // Remote detachDisk / reattachDisk run ssh mv on remote target (not local renameSync).
      rmSync(node2.diskDir, { recursive: true, force: true })
      const detached = await driver.detachDisk(node2.nodeId)
      expect(detached).toBe(`${node2.diskDir}.detached`)
      const detachCall = recorded.find(
        (r) => r.cmd[0] === 'ssh' && r.cmd[5] === 'ops@c2' && r.cmd.at(-1).includes('mv ')
      )
      expect(detachCall.cmd.at(-1)).toBe(
        `if [ -e ${shellQuote(node2.diskDir)} ] && [ ! -e ${shellQuote(detached)} ]; then mv ${shellQuote(node2.diskDir)} ${shellQuote(detached)}; fi`
      )

      expect(await driver.reattachDisk(node2.nodeId)).toBe(true)
      const reattachCall = recorded.findLast(
        (r) => r.cmd[0] === 'ssh' && r.cmd[5] === 'ops@c2' && r.cmd.at(-1).includes('mv ')
      )
      expect(reattachCall.cmd.at(-1)).toBe(
        `if [ -e ${shellQuote(detached)} ] && [ ! -e ${shellQuote(node2.diskDir)} ]; then mv ${shellQuote(detached)} ${shellQuote(node2.diskDir)}; fi`
      )

      // cleanup() removes remote temp directories on every contacted target.
      await driver.cleanup()
      const rmCalls = recorded.filter(
        (r) => r.cmd[0] === 'ssh' && r.cmd.at(-1).startsWith('rm -rf -- ')
      )
      expect(rmCalls.map((r) => r.cmd[5]).sort()).toEqual(['ops@c1', 'ops@c2'])
      const c1Rm = rmCalls.find((r) => r.cmd[5] === 'ops@c1').cmd.at(-1),
        c2Rm = rmCalls.find((r) => r.cmd[5] === 'ops@c2').cmd.at(-1)
      expect(c1Rm).toContain(shellQuote(node1.confDir))
      expect(c1Rm).toContain(shellQuote(comp.confDir))
      expect(c1Rm).toContain(shellQuote(topology.rootDir))
      expect(c2Rm).toContain(shellQuote(node2.diskDir))
      expect(c2Rm).toContain(shellQuote(detached))
    } finally {
      await driver.cleanup()
      topology.cleanup()
    }
  })

  test('SSH cleanup refuses protected host paths before issuing remote rm -rf', async () => {
    for (const protectedPath of [
      '/etc/anydb/node-1',
      '/opt/anydb',
      '/var/lib/anydb/data',
      '/dev/anydb/nvme0',
      '/tmp/../etc/anydb/escape'
    ]) {
      const topology = createClusterTopology({
          nodeCount: 1,
          compactorCount: 0,
          writeFiles: false
        }),
        sshCalls = []
      const driver = new ClusterDriver({
        topology,
        mode: 'ssh',
        sshTargets: { '127.0.0.1': 'ops@node-a' },
        execSyncFn: (cmd) => {
          sshCalls.push(cmd)
          return ok()
        },
        sleepFn: async () => {}
      })
      const savedConf = topology.nodes[0].confDir
      try {
        await driver.startNode(1, { waitReady: false })
        sshCalls.length = 0
        topology.nodes[0].confDir = protectedPath
        await expect(driver.cleanup()).rejects.toThrow('refusing operation on protected host path')
        expect(sshCalls.some((c) => String(c.at(-1)).includes('rm -rf'))).toBe(false)
      } finally {
        topology.nodes[0].confDir = savedConf
        topology.cleanup()
      }
    }
  })

  test('routes role=compact SSH commands to compactorSshTargets before falling back to sshTargets', async () => {
    const topology = createClusterTopology({
        nodeCount: 2,
        compactorCount: 2,
        hosts: [
          { hostId: 'c1', bindIp: '10.0.1.11' },
          { hostId: 'c2', bindIp: '10.0.1.12' }
        ],
        compactorHosts: [
          { hostId: 'n1', bindIp: '10.0.9.10' },
          { hostId: null, bindIp: '10.0.9.11' }
        ],
        writeFiles: true
      }),
      node1 = topology.nodes[0],
      comp1 = topology.compactors[0],
      comp2 = topology.compactors[1],
      sshCalls = []

    const driver = new ClusterDriver({
      topology,
      mode: 'ssh',
      sshTargets: { c1: 'ops@c1', c2: 'ops@c2', '10.0.9.11': 'ops@fallback-c2' },
      compactorSshTargets: { n1: 'ops@n1' },
      execSyncFn: (cmd) => {
        sshCalls.push(cmd)
        if (cmd[0] === 'tar') {
          return { exitCode: 0, stdout: Buffer.from('tar'), stderr: Buffer.from('') }
        }
        if (cmd[0] === 'ssh' && cmd.at(-1).includes('kill -0')) {
          return exitWith(1)
        }
        return ok()
      },
      sleepFn: async () => {}
    })

    try {
      await driver.startNode(node1.nodeId, { waitReady: false })
      await driver.startNode(comp1.nodeId, { waitReady: false })
      await driver.startNode(comp2.nodeId, { waitReady: false })
      await driver.waitReady(comp1.nodeId, 500)
      await driver.stopNode(comp1.nodeId, { kind: 'graceful', timeoutMs: 500 })

      const n1Start = sshCalls.filter(
        (c) => c[0] === 'ssh' && c[5] === 'ops@n1' && c.at(-1).includes(comp1.confDir)
      )
      expect(n1Start.length).toBeGreaterThanOrEqual(3)
      // Must route to ops@n1, never to hosts[0] (ops@c1).
      expect(
        sshCalls.some(
          (c) => c[0] === 'ssh' && c[5] === 'ops@c1' && c.at(-1).includes(comp1.confDir)
        )
      ).toBe(false)
      expect(
        sshCalls.some((c) => c[0] === 'ssh' && c[3] === 'ops@n1' && c.at(-1).startsWith('test -s '))
      ).toBe(true)
      // compactor 2 has no entry in compactorSshTargets, so it falls back to sshTargets[bindIp].
      expect(
        sshCalls.some(
          (c) => c[0] === 'ssh' && c[5] === 'ops@fallback-c2' && c.at(-1).includes(comp2.confDir)
        )
      ).toBe(true)

      await driver.cleanup()
      const rmN1 = sshCalls.find(
        (c) => c[0] === 'ssh' && c[5] === 'ops@n1' && c.at(-1).startsWith('rm -rf -- ')
      )
      expect(rmN1).toBeTruthy()
      expect(rmN1.at(-1)).toContain(shellQuote(comp1.confDir))
    } finally {
      await driver.cleanup()
      topology.cleanup()
    }
  })
})

describe('ClusterDriver real adb1 auth, path normalization, and Docker mounts', () => {
  test('injects ANYDB_INIT_USER/ANYDB_INIT_PASSWORD locally and mints/caches/re-mints adb1 tokens via PG', async () => {
    const topology = createClusterTopology({
        nodeCount: 2,
        compactorCount: 0,
        writeFiles: true
      }),
      spawned_envs = [],
      pg_calls = [],
      http_calls = []

    const prev_admin_env = process.env.ANYDB_ADMIN_TOKEN
    process.env.ANYDB_ADMIN_TOKEN = 'stale-static-env-token'
    let minted_seq = 0
    let active_valid_token = null

    const driver = new ClusterDriver({
      topology,
      mode: 'local',
      spawnFn: (_cmd, opts) => {
        spawned_envs.push(opts.env)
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
      pgQueryFn: async (params) => {
        pg_calls.push(params)
        minted_seq += 1
        active_valid_token = `adb1.minted_${minted_seq}`
        return { row_li: [[active_valid_token]], error: null }
      },
      fetchFn: async (url, init = {}) => {
        const parsed = new URL(url)
        http_calls.push({ path: parsed.pathname, auth: init.headers?.authorization ?? null })
        if (parsed.pathname === '/healthz' || parsed.pathname === '/livez') {
          return new Response('ok\n', { status: 200 })
        }
        if (init.headers?.authorization !== `Bearer ${active_valid_token}`) {
          return new Response(JSON.stringify({ error: 'unauthorized' }), {
            status: 401,
            headers: { 'content-type': 'application/json' }
          })
        }
        return new Response(
          JSON.stringify({
            self_id: 1,
            local_addr: '127.0.0.1:29104',
            member_li: [1, 2],
            comm_peer_li: [1, 2],
            fenced: false,
            committed_slot: 1,
            term: 1,
            member_epoch: 1,
            local_addr_li: ['127.0.0.1:29104']
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      },
      sleepFn: async () => {}
    })

    try {
      await driver.startNode(1, { waitReady: true })
      expect(spawned_envs[0].ANYDB_ADMIN_TOKEN).toBeUndefined()
      expect(spawned_envs[0].ANYDB_INIT_USER).toBe('anydb')
      expect(spawned_envs[0].ANYDB_INIT_PASSWORD).toBe('cluster-chaos-test-pw')
      // /healthz probe must not trigger PG token minting.
      expect(pg_calls.length).toBe(0)

      const st1 = await driver.witnessStatus(1)
      expect(st1.self_id).toBe(1)
      expect(st1.term).toBe(1)
      expect(st1.member_epoch).toBe(1)
      expect(st1.local_addr_li).toEqual(['127.0.0.1:29104'])
      expect(pg_calls.length).toBe(1)
      expect(pg_calls[0]).toEqual({
        nodeId: 1,
        host: '127.0.0.1',
        port: topology.nodes[0].pgPort,
        user: 'anydb@root',
        password: 'cluster-chaos-test-pw',
        database: 'postgres',
        sql: "SELECT (anydb.token_new('cluster-chaos', 65::bigint, 4611686018427387904::bigint))->>'token'"
      })
      expect(driver._mintedToken).toBe('adb1.minted_1')

      // Second call uses cached token without re-querying PG.
      const st2 = await driver.witnessStatus(1)
      expect(st2.term).toBe(1)
      expect(st2.member_epoch).toBe(1)
      expect(st2.local_addr_li).toEqual(['127.0.0.1:29104'])
      expect(pg_calls.length).toBe(1)

      // Simulate token revocation / 401: driver invalidates cache, re-mints, and retries.
      active_valid_token = 'adb1.force_refresh'
      const st3 = await driver.witnessStatus(1)
      expect(st3.self_id).toBe(1)
      expect(st3.term).toBe(1)
      expect(st3.member_epoch).toBe(1)
      expect(st3.local_addr_li).toEqual(['127.0.0.1:29104'])
      expect(pg_calls.length).toBe(2)
      expect(driver._mintedToken).toBe('adb1.minted_2')
      expect(http_calls.filter((c) => c.path === '/api/v1/witness/status').length).toBe(4)

      // Parses real `anydb.token_new` JSONB row payloads (`{"ok":true,...,"token":"adb1...."}`).
      driver._mintedToken = null
      driver.pgQueryFn = async () => ({
        row_li: [[JSON.stringify({ ok: true, credential_id: 7, token: 'adb1.from_json_row' })]],
        error: null
      })
      expect(await driver.mintAdminToken(1)).toBe('adb1.from_json_row')

      driver._mintedToken = null
      driver.pgQueryFn = async () => ({ ok: true, token: 'adb1.from_json_obj' })
      expect(await driver.mintAdminToken(1)).toBe('adb1.from_json_obj')

      // Rejects malformed non-adb1 token from PG.
      driver._mintedToken = null
      driver.pgQueryFn = async () => ({ row_li: [['not-adb1-token']], error: null })
      await expect(driver.mintAdminToken(1)).rejects.toThrow('unexpected token_new result')
    } finally {
      if (prev_admin_env === undefined) delete process.env.ANYDB_ADMIN_TOKEN
      else process.env.ANYDB_ADMIN_TOKEN = prev_admin_env
      await driver.cleanup()
      topology.cleanup()
    }
  })

  test('assertSafePath normalizes traversal paths before checking protected prefixes', async () => {
    const topology = createClusterTopology({
      nodeCount: 1,
      compactorCount: 0,
      writeFiles: false
    })
    const driver = new ClusterDriver({ topology, mode: 'local' })
    try {
      topology.nodes[0].confDir = '/tmp/../etc/anydb/x'
      await expect(driver.startNode(1, { waitReady: false })).rejects.toThrow(
        'refusing operation on protected host path'
      )

      const safe_topo = createClusterTopology({
        nodeCount: 1,
        compactorCount: 0,
        writeFiles: false
      })
      const safe_driver = new ClusterDriver({ topology: safe_topo, mode: 'local' })
      try {
        safe_topo.nodes[0].diskDir = '/tmp/sub/../../var/lib/anydb/nvme0'
        await expect(safe_driver.detachDisk(1)).rejects.toThrow(
          'refusing operation on protected host path'
        )
      } finally {
        safe_topo.nodes[0].diskDir = join(safe_topo.rootDir, 'node-1', 'nvme-0')
        await safe_driver.cleanup()
        safe_topo.cleanup()
      }
    } finally {
      topology.nodes[0].confDir = join(topology.rootDir, 'node-1', 'conf')
      await driver.cleanup()
      topology.cleanup()
    }
  })

  test('_spawnDocker bind-mounts diskDir and compactWorkDir after assertSafePath and omits ANYDB_ADMIN_TOKEN', async () => {
    const topology = createClusterTopology({
        nodeCount: 1,
        compactorCount: 1,
        writeFiles: true
      }),
      node = topology.nodes[0],
      comp = topology.compactors[0],
      docker_calls = []

    const driver = new ClusterDriver({
      topology,
      mode: 'docker',
      execSyncFn: (cmd) => {
        docker_calls.push(cmd)
        return ok()
      },
      sleepFn: async () => {}
    })

    try {
      await driver.startNode(node.nodeId, { waitReady: false })
      await driver.startNode(comp.nodeId, { waitReady: false })

      const node_run = docker_calls.find(
          (c) => c[1] === 'run' && c.includes('/usr/local/bin/anydbd')
        ),
        comp_run = docker_calls.find(
          (c) => c[1] === 'run' && c.includes('/usr/local/bin/anydb-compactd')
        )

      expect(node_run).toBeTruthy()
      expect(node_run.join(' ')).not.toContain('ANYDB_ADMIN_TOKEN')
      expect(node_run).toContain('ANYDB_INIT_USER=anydb')
      expect(node_run).toContain('ANYDB_INIT_PASSWORD=cluster-chaos-test-pw')
      expect(node_run).toContain(`${node.confDir}:/etc/anydb:ro`)
      expect(node_run).toContain(`${node.dataDir}:${node.dataDir}:rw`)
      expect(node_run).toContain(`${node.diskDir}:${node.diskDir}`)
      expect(node_run).toContain(`${node.compactWorkDir}:${node.compactWorkDir}`)

      expect(comp_run).toBeTruthy()
      expect(comp_run.join(' ')).not.toContain('ANYDB_ADMIN_TOKEN')
      expect(comp_run).toContain(`${comp.compactWorkDir}:${comp.compactWorkDir}`)

      // detachDisk + reattachDisk work cleanly with real isolated directories in docker mode.
      const detached = await driver.detachDisk(node.nodeId)
      expect(existsSync(node.diskDir)).toBe(false)
      expect(existsSync(detached)).toBe(true)
      expect(await driver.reattachDisk(node.nodeId)).toBe(true)
      expect(existsSync(node.diskDir)).toBe(true)

      // Unsafe diskDir is rejected before running docker.
      const saved_disk = node.diskDir
      node.diskDir = '/tmp/../etc/anydb/nvme0'
      await driver.stopNode(node.nodeId, { kind: 'kill' })
      await expect(driver.startNode(node.nodeId, { waitReady: false })).rejects.toThrow(
        'refusing operation on protected host path'
      )
      node.diskDir = saved_disk
    } finally {
      await driver.cleanup()
      topology.cleanup()
    }
  })
})

describe('adminUds challenge-response protocol and client', () => {
  test('encodes/decodes u32_le frames, icode payloads, and recover-root HMAC signatures', () => {
    expect(UDS_FRAME_LEN_PREFIX_BYTE).toBe(4)
    expect(MAX_UDS_FRAME_BYTE).toBe(64 * 1024)
    expect(() => decodeUdsFrameLen(Buffer.alloc(4, 0))).toThrow('out of bounds')
    const oversizedHdr = Buffer.alloc(4)
    oversizedHdr.writeUInt32LE(MAX_UDS_FRAME_BYTE + 1, 0)
    expect(() => decodeUdsFrameLen(oversizedHdr)).toThrow('out of bounds')

    const nonce = Uint8Array.from(
      { length: ADMIN_CHALLENGE_NONCE_LEN },
      (_, i) => (i * 15 + 3) & 0xff
    )
    const chPayload = encodeAdminUdsChallenge({ nonce, ts_ms: 1_735_000_000_123n })
    const chFrame = encodeUdsFrame(chPayload)
    expect(decodeUdsFrameLen(chFrame.subarray(0, 4))).toBe(chPayload.length)
    const decodedCh = decodeAdminUdsChallenge(chFrame.subarray(4))
    expect(Array.from(decodedCh.nonce)).toEqual(Array.from(nonce))
    expect(decodedCh.ts_ms).toBe(1_735_000_000_123n)

    // Trailing byte must be rejected strictly.
    expect(() => decodeAdminUdsChallenge(Buffer.concat([chPayload, Buffer.from([0])]))).toThrow()

    const nodeKey = cleanNodePrivateKey(Buffer.from('  node-secret-key\n\t'))
    expect(Buffer.from(nodeKey).toString('utf8')).toBe('node-secret-key')
    expect(cleanNodePrivateKey(Buffer.from(' \n\t'))).toBeNull()

    const msg = recoverSigningMessage(nonce, 42n, 'root', 'pw')
    expect(msg.subarray(0, 'recover-root:'.length).toString('utf8')).toBe('recover-root:')
    expect(msg.subarray(msg.length - ':42:root:pw'.length).toString('utf8')).toBe(':42:root:pw')
    const sig = signRecoverRequest(nodeKey, nonce, 42n, 'root', 'pw')
    expect(sig.length).toBe(32)

    const requests = [
      { kind: 'Init', admin_user: 'anydb', password: 'pw', engine_mask: 0xffff_ffff_ffff_ffffn },
      {
        kind: 'RecoverRoot',
        nonce,
        ts_ms: 42n,
        admin_user: 'anydb',
        new_password: 'pw2',
        signature: sig
      },
      { kind: 'CacheStats' },
      { kind: 'CacheResize', mem_max_byte: 1024n * 1024n },
      { kind: 'WitnessStatus' },
      { kind: 'WitnessAddCandidate', node_id: 4, addr: '127.0.0.1:29199' },
      {
        kind: 'WitnessBeginReconfig',
        voters: [1, 2, 4],
        candidates: [[4, '127.0.0.1:29199']]
      }
    ]
    for (const req of requests) {
      const encoded = encodeAdminUdsRequest(req)
      const roundtrip = decodeAdminUdsRequest(encoded)
      expect(roundtrip.kind).toBe(req.kind)
      if (req.kind === 'WitnessBeginReconfig') {
        expect(roundtrip.voters).toEqual([1, 2, 4])
        expect(roundtrip.candidates).toEqual([[4, '127.0.0.1:29199']])
      }
    }

    const resp = decodeAdminUdsResponse(
      encodeAdminUdsResponse({ ok: true, message: 'done', api_token: 'adb1.uds_tok' })
    )
    expect(resp).toEqual({ ok: true, message: 'done', api_token: 'adb1.uds_tok' })
    const respNoTok = decodeAdminUdsResponse(
      encodeAdminUdsResponse({ ok: false, message: 'denied', api_token: null })
    )
    expect(respNoTok).toEqual({ ok: false, message: 'denied', api_token: null })
  })

  test('executes real 0600 admin UDS challenge-response alongside HTTP Bearer plane and enforces 0600 mode', async () => {
    const topology = createClusterTopology({
        nodeCount: 3,
        compactorCount: 0,
        writeFiles: true
      }),
      spec = topology.nodes[0],
      sockPath = spec.adminUds,
      nodeKey = Buffer.from('uds-node-private-key'),
      seenReqs = []

    let members = [1, 2, 3],
      memberEpoch = 1
    const server = createServer((conn) => {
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
        seenReqs.push(req.kind)

        let reply
        if (req.kind === 'WitnessStatus') {
          reply = {
            ok: true,
            message: JSON.stringify({
              self_id: spec.nodeId,
              local_addr: `${spec.bindIp}:${spec.witnessPort}`,
              member_li: members,
              comm_peer_li: members,
              fenced: false,
              committed_slot: 7,
              term: 2,
              member_epoch: memberEpoch,
              local_addr_li: [`${spec.bindIp}:${spec.witnessPort}`]
            }),
            api_token: null
          }
        } else if (req.kind === 'WitnessAddCandidate') {
          reply = { ok: true, message: 'candidate added', api_token: null }
        } else if (req.kind === 'WitnessBeginReconfig') {
          members = [...req.voters]
          memberEpoch += 1
          reply = { ok: true, message: 'reconfiguration started', api_token: null }
        } else if (req.kind === 'Init') {
          reply = { ok: true, message: 'initialized', api_token: 'adb1.uds_init' }
        } else if (req.kind === 'RecoverRoot') {
          const expectedSig = signRecoverRequest(
            nodeKey,
            nonce,
            tsMs,
            req.admin_user,
            req.new_password
          )
          const valid =
            Buffer.from(req.nonce).equals(nonce) &&
            req.ts_ms === tsMs &&
            Buffer.from(req.signature).equals(Buffer.from(expectedSig))
          reply = valid
            ? { ok: true, message: 'rotated root', api_token: 'adb1.uds_recovered' }
            : { ok: false, message: 'invalid signature', api_token: null }
        } else {
          reply = { ok: false, message: 'unsupported', api_token: null }
        }
        conn.write(encodeUdsFrame(encodeAdminUdsResponse(reply)))
        conn.end()
      })
    })

    await new Promise((resolve) => server.listen(sockPath, resolve))
    chmodSync(sockPath, 0o600)

    const driver = new ClusterDriver({
      topology,
      mode: 'local',
      adminToken: 'adb1.http_token',
      fetchFn: async (url) => {
        const parsed = new URL(url)
        if (parsed.pathname === '/api/v1/witness/status') {
          return new Response(
            JSON.stringify({
              self_id: 1,
              local_addr: `${spec.bindIp}:${spec.witnessPort}`,
              member_li: members,
              comm_peer_li: members,
              fenced: false,
              committed_slot: 7,
              term: 2,
              member_epoch: memberEpoch,
              local_addr_li: [`${spec.bindIp}:${spec.witnessPort}`]
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        return new Response('not found', { status: 404 })
      }
    })

    try {
      const stUds = await driver.adminUdsWitnessStatus(1)
      expect(stUds.self_id).toBe(1)
      expect(stUds.term).toBe(2)
      expect(stUds.member_epoch).toBe(1)
      expect(stUds.local_addr_li).toEqual([`${spec.bindIp}:${spec.witnessPort}`])

      await driver.adminUdsWitnessAddCandidate(1, 4, '127.0.0.1:29199')
      await driver.adminUdsWitnessBeginReconfig(1, [1, 2, 4], [[4, '127.0.0.1:29199']])

      // HTTP Bearer plane and adminUds plane reflect the same updated server state.
      const stHttp = await driver.witnessStatus(1)
      expect(stHttp.member_li).toEqual([1, 2, 4])
      expect(stHttp.member_epoch).toBe(2)
      expect(stHttp.local_addr_li).toEqual([`${spec.bindIp}:${spec.witnessPort}`])

      const initResp = await driver.adminUdsInit(1)
      expect(initResp.api_token).toBe('adb1.uds_init')

      const recResp = await driver.adminUdsRecoverRoot(1, {
        nodeKey,
        newPassword: 'rotated-pw-mock'
      })
      expect(recResp.api_token).toBe('adb1.uds_recovered')
      expect(seenReqs).toEqual([
        'WitnessStatus',
        'WitnessAddCandidate',
        'WitnessBeginReconfig',
        'Init',
        'RecoverRoot'
      ])

      // Relaxed socket permissions (0644 instead of 0600) must fail closed.
      chmodSync(sockPath, 0o644)
      await expect(driver.adminUdsWitnessStatus(1)).rejects.toThrow('must keep 0600 permissions')
    } finally {
      server.close()
      rmSync(sockPath, { force: true })
      await driver.cleanup()
      topology.cleanup()
    }
  })

  test('witnessStatus, adminUdsWitnessStatus, and reconfig endpoints enforce strict contract', async () => {
    const topology = createClusterTopology({
        nodeCount: 1,
        compactorCount: 0,
        writeFiles: true
      }),
      spec = topology.nodes[0],
      sockPath = spec.adminUds

    let httpHandler = () => new Response('not found', { status: 404 }),
      udsStatusPayload = null

    const server = createServer((conn) => {
      const nonce = randomBytes(ADMIN_CHALLENGE_NONCE_LEN),
        tsMs = BigInt(Date.now())
      conn.write(encodeUdsFrame(encodeAdminUdsChallenge({ nonce, ts_ms: tsMs })))
      let buf = Buffer.alloc(0)
      conn.on('data', (chunk) => {
        buf = Buffer.concat([buf, Buffer.from(chunk)])
        if (buf.length < UDS_FRAME_LEN_PREFIX_BYTE) return
        const len = decodeUdsFrameLen(buf.subarray(0, UDS_FRAME_LEN_PREFIX_BYTE))
        if (buf.length < UDS_FRAME_LEN_PREFIX_BYTE + len) return
        decodeAdminUdsRequest(
          buf.subarray(UDS_FRAME_LEN_PREFIX_BYTE, UDS_FRAME_LEN_PREFIX_BYTE + len)
        )
        conn.write(
          encodeUdsFrame(
            encodeAdminUdsResponse({
              ok: true,
              message: JSON.stringify(udsStatusPayload),
              api_token: null
            })
          )
        )
        conn.end()
      })
    })
    await new Promise((resolve) => server.listen(sockPath, resolve))
    chmodSync(sockPath, 0o600)

    const driver = new ClusterDriver({
      topology,
      mode: 'local',
      adminToken: 'test-bearer-token',
      fetchFn: async (url, init) => httpHandler(new URL(url).pathname, init)
    })

    try {
      httpHandler = () => new Response('plain-text', { status: 200 })
      await expect(driver.witnessStatus(1)).rejects.toThrow('invalid witness status from node 1')

      httpHandler = () =>
        new Response(
          JSON.stringify({
            self_id: 1,
            local_addr: '127.0.0.1:29104',
            member_li: [1],
            comm_peer_li: [1],
            fenced: false,
            committed_slot: null,
            term: 1,
            member_epoch: 1
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      await expect(driver.witnessStatus(1)).rejects.toThrow('missing local_addr_li')

      udsStatusPayload = {
        self_id: 1,
        local_addr: '',
        local_addr_li: ['127.0.0.1:29104'],
        member_li: [1],
        comm_peer_li: [1],
        fenced: false,
        committed_slot: null,
        term: 1,
        member_epoch: 1
      }
      await expect(driver.adminUdsWitnessStatus(1)).rejects.toThrow('missing local_addr')

      httpHandler = () =>
        new Response(
          JSON.stringify({
            self_id: 1,
            local_addr: '127.0.0.1:29104',
            local_addr_li: ['127.0.0.1:29104'],
            member_li: [],
            comm_peer_li: [1],
            fenced: false,
            committed_slot: null,
            term: 1,
            member_epoch: 1
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      await expect(driver.witnessStatus(1)).rejects.toThrow('missing member_li')

      httpHandler = () =>
        new Response(
          JSON.stringify({
            self_id: 1,
            local_addr: '127.0.0.1:29104',
            local_addr_li: ['127.0.0.1:29104'],
            member_li: [1],
            comm_peer_li: [1],
            fenced: false,
            committed_slot: 1.5,
            term: 1,
            member_epoch: 1
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      await expect(driver.witnessStatus(1)).rejects.toThrow('invalid committed_slot')

      httpHandler = () =>
        new Response(
          JSON.stringify({
            self_id: 1,
            local_addr: '127.0.0.1:29104',
            local_addr_li: ['127.0.0.1:29104'],
            member_li: [1],
            comm_peer_li: [1],
            fenced: false,
            committed_slot: null,
            term: -1,
            member_epoch: 1
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      await expect(driver.witnessStatus(1)).rejects.toThrow('missing numeric term')

      httpHandler = () =>
        new Response(JSON.stringify({ ok: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      await expect(driver.witnessAddCandidate(1, 2, '127.0.0.1:29114')).rejects.toThrow(
        'witness add-candidate failed'
      )
      await expect(driver.witnessBeginReconfig(1, [1, 2], [])).rejects.toThrow(
        'witness begin-reconfig failed'
      )
    } finally {
      server.close()
      rmSync(sockPath, { force: true })
      await driver.cleanup()
      topology.cleanup()
    }
  })

  test('adminRequest brackets bare IPv6 bindIp literals into valid URLs', async () => {
    const topology = createClusterTopology({
      nodeCount: 1,
      compactorCount: 0,
      hosts: [{ bindIp: '::1' }],
      writeFiles: false
    })
    const seenUrls = []
    const driver = new ClusterDriver({
      topology,
      mode: 'local',
      adminToken: ['adb1', 'ipv6'].join('.'),
      fetchFn: async (url) => {
        seenUrls.push(url)
        return new Response('ok\n', { status: 200 })
      }
    })
    try {
      const probe = await driver.probeHealthz(1)
      expect(probe.ok).toBe(true)
      expect(seenUrls).toEqual([`http://[::1]:${topology.nodes[0].adminPort}/healthz`])
    } finally {
      topology.cleanup()
    }
  })
})
