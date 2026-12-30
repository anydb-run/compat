import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { ClusterDriver, shellQuote } from './driver.js'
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
          `ANYDB_ADMIN_TOKEN=${shellQuote(value)}; printf %s "$ANYDB_ADMIN_TOKEN"`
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
      admin_token = "admin'tok $HOME `id` ; $(echo pwned)",
      pg_password = "pg'pass && echo pwned",
      calls = []

    node.confDir = join(topology.rootDir, "node's conf")
    node.dataDir = join(topology.rootDir, "node's data")
    comp.dataDir = join(topology.rootDir, "compact's data")

    const driver = new ClusterDriver({
      topology,
      mode: 'ssh',
      adminToken: admin_token,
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

      const node_remote = calls[0].at(-1),
        comp_remote = calls[1].at(-1),
        ready_remote = calls[2].at(-1),
        pid_file = join(node.dataDir, 'anydbd-1.pid'),
        ready_file = join(comp.dataDir, 'ready.flag')

      expect(calls[0].slice(0, 5)).toEqual([
        'ssh',
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=5'
      ])
      expect(calls[0][5]).toBe('root@node-a')
      expect(node_remote).toContain(
        `ANYDB_ADMIN_TOKEN=${shellQuote(admin_token)}`
      )
      expect(node_remote).toContain(
        `ANYDB_POSTGRESQL_PASSWORD=${shellQuote(pg_password)}`
      )
      expect(node_remote).toContain(
        `nohup ${shellQuote(driver.bin)} --conf-dir ${shellQuote(node.confDir)} `
      )
      expect(node_remote).toContain(`echo $! >${shellQuote(pid_file)}`)
      expect(node_remote).not.toContain(`'${admin_token}'`)

      expect(comp_remote).toContain(
        `rm -f ${shellQuote(ready_file)} && ANYDB_READY_FILE=${shellQuote(ready_file)} `
      )
      expect(comp_remote).toContain(
        `ANYDB_ADMIN_TOKEN=${shellQuote(admin_token)}`
      )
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
          if (remote.includes('kill -s SIGTERM')) return ok()
          if (remote.includes('kill -s SIGKILL')) {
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
        `kill -s SIGTERM "$(cat ${shellQuote(pid_file)})" 2>/dev/null || true`
      )
      expect(remote_cmds).toContain(
        `kill -0 "$(cat ${shellQuote(pid_file)})" 2>/dev/null`
      )
      expect(remote_cmds.some((cmd) => cmd.includes('kill -s SIGKILL'))).toBe(
        false
      )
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
        if (remote.includes('kill -s SIGTERM')) {
          signals.push('SIGTERM')
          return ok()
        }
        if (remote.includes('kill -s SIGKILL')) {
          signals.push('SIGKILL')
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
        expect(signals).not.toContain('SIGKILL')
      }
    })

    try {
      handle = await driver.startNode(1, { waitReady: false })
      const record = await driver.stopNode(1, {
        kind: 'graceful',
        timeoutMs: 200
      })

      expect(probes).toBeGreaterThanOrEqual(4)
      expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
      expect(record.exitCode).toBe(137)
      expect(record.signal).toBe('SIGTERM')
      expect(record.stderr).toContain('escalated to SIGKILL')
      expect(handle.alive).toBe(false)
    } finally {
      await driver.cleanup()
      topology.cleanup()
    }
  })
})
