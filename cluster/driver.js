// Multi-node process, Docker, and SSH driver for P05 and UL1_05.
//
// Manages isolated `anydbd` and `anydb-compactd` lifecycles using generated
// `--conf-dir` directories, `/healthz` + `/livez` readiness probes, and
// Bearer-authenticated witness control APIs.

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs'
import { join } from 'node:path'

export const MODE_LI = ['local', 'docker', 'ssh'],
  DEFAULT_READY_TIMEOUT_MS = 30_000,
  DEFAULT_POLL_STEP_MS = 100,
  DEFAULT_DRAIN_TIMEOUT_MS = 10_000

const PROTECTED_PATH_RE = /^\/(?:etc\/anydb|opt|var\/lib\/anydb|dev\/anydb)(?:\/|$)/,
  EXIT_LOG_TAIL_BYTES = 2048,
  EXIT_LOG_TAIL_LINES = 30

// Quotes a value as one literal POSIX shell argument, escaping single quotes.
export const shellQuote = (value) =>
  `'${String(value).replaceAll("'", "'\\''")}'`

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Reads at most the trailing `maxBytes` / `maxLines` from a daemon log file.
const readLogTail = (
  logPath,
  maxBytes = EXIT_LOG_TAIL_BYTES,
  maxLines = EXIT_LOG_TAIL_LINES
) => {
  if (!logPath || !existsSync(logPath)) return ''
  let fd
  try {
    const size = statSync(logPath).size
    if (size <= 0) return ''
    const start = Math.max(0, size - maxBytes),
      len = size - start,
      buf = Buffer.allocUnsafe(len)
    fd = openSync(logPath, 'r')
    const read = readSync(fd, buf, 0, len, start)
    return buf
      .subarray(0, read)
      .toString('utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-maxLines)
      .join('\n')
      .trim()
  } catch {
    return ''
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors after read failure.
      }
    }
  }
}

// Guards against unsafe paths or host system services.
const assertSafePath = (path) => {
  if (PROTECTED_PATH_RE.test(path)) {
    throw new Error(`refusing operation on protected host path: ${path}`)
  }
}

export class ClusterDriver {
  constructor({
    topology,
    mode = 'local',
    bin = 'anydbd',
    compactBin = 'anydb-compactd',
    anydbCliBin = 'anydb',
    adminToken = 'cluster-chaos-admin-token',
    pgPassword = null,
    dockerImage = 'anydb/chaos:latest',
    dockerProject = null,
    sshTargets = {},
    spawnFn = null,
    execSyncFn = null,
    fetchFn = null,
    sleepFn = null,
    dataPlane = null
  }) {
    if (!MODE_LI.includes(mode)) {
      throw new Error(`unsupported driver mode ${JSON.stringify(mode)}`)
    }
    this.topology = topology
    this.mode = mode
    this.bin = bin
    this.compactBin = compactBin
    this.anydbCliBin = anydbCliBin
    this.adminToken = adminToken
    this.pgPassword = pgPassword ?? process.env.ANYDB_POSTGRESQL_PASSWORD ?? 'secret'
    this.dockerImage = dockerImage
    this.dockerProject =
      dockerProject ?? `anydb-chaos-${topology.keyspacePrefix}`
    this.sshTargets = sshTargets
    this.spawnFn = spawnFn ?? ((cmd, opts) => Bun.spawn(cmd, opts))
    this.execSyncFn = execSyncFn ?? ((cmd, opts) => Bun.spawnSync(cmd, opts))
    this.fetchFn = fetchFn ?? ((url, init) => fetch(url, init))
    this.sleepFn = sleepFn ?? sleepMs
    this.dataPlane = dataPlane

    this.procs = new Map()
    this.bootIds = new Map()
    this.processExits = []
    this.detachedDisks = new Map()
    this.ownedContainers = new Set()
    this.remotePids = new Map()
    this.cleaned = false
    this.logDir = join(topology.rootDir, 'logs')
  }

  // Returns the descriptor for a node or compactor id.
  getSpec(nodeId) {
    const hit =
      this.topology.nodes.find((n) => n.nodeId === nodeId) ??
      this.topology.compactors.find((c) => c.nodeId === nodeId)
    if (!hit) throw new Error(`unknown cluster nodeId ${nodeId}`)
    return hit
  }

  // Lists currently running data/witness nodes (`anydbd`).
  runningNodes() {
    return this.topology.nodes.filter((n) => {
      const handle = this.procs.get(n.nodeId)
      return handle && handle.alive
    })
  }

  // Lists currently running stateless compactor daemons.
  runningCompactors() {
    return this.topology.compactors.filter((c) => {
      const handle = this.procs.get(c.nodeId)
      return handle && handle.alive
    })
  }

  // Starts all data/witness nodes and stateless compactors cleanly.
  async startAll({ waitReady = true, timeoutMs = DEFAULT_READY_TIMEOUT_MS } = {}) {
    mkdirSync(this.logDir, { recursive: true })
    for (const node of this.topology.nodes) {
      await this.startNode(node.nodeId, { waitReady: false })
    }
    for (const comp of this.topology.compactors) {
      await this.startNode(comp.nodeId, { waitReady: false })
    }
    if (waitReady) {
      for (const node of this.topology.nodes) {
        await this.waitReady(node.nodeId, timeoutMs)
      }
      for (const comp of this.topology.compactors) {
        await this.waitReady(comp.nodeId, timeoutMs)
      }
    }
  }

  // Launches a single `anydbd` or `anydb-compactd` instance by nodeId.
  async startNode(
    nodeId,
    { waitReady = true, timeoutMs = DEFAULT_READY_TIMEOUT_MS } = {}
  ) {
    const spec = this.getSpec(nodeId)
    assertSafePath(spec.confDir)
    assertSafePath(spec.dataDir)
    if (this.procs.get(nodeId)?.alive) {
      throw new Error(`node ${nodeId} is already running`)
    }

    const next_boot = (this.bootIds.get(nodeId) ?? nodeId * 100) + 1
    this.bootIds.set(nodeId, next_boot)
    mkdirSync(this.logDir, { recursive: true })
    const log_path = join(this.logDir, `${spec.role}-${nodeId}-${next_boot}.log`)

    let handle
    if (this.mode === 'local') {
      handle = this._spawnLocal(spec, log_path, next_boot)
    } else if (this.mode === 'docker') {
      handle = this._spawnDocker(spec, log_path, next_boot)
    } else {
      handle = this._spawnSsh(spec, log_path, next_boot)
    }
    this.procs.set(nodeId, handle)
    if (waitReady) {
      await this.waitReady(nodeId, timeoutMs)
    }
    return handle
  }

  _spawnLocal(spec, log_path, boot_id) {
    const bin = spec.role === 'compact' ? this.compactBin : this.bin,
      fd = openSync(log_path, 'a'),
      env = {
        ...process.env,
        ANYDB_ADMIN_TOKEN: this.adminToken,
        ANYDB_CONF_DIR: spec.confDir,
        ANYDB_POSTGRESQL_PASSWORD: this.pgPassword
      }
    let ready_file = null
    if (spec.role === 'compact') {
      ready_file = join(spec.dataDir, 'ready.flag')
      rmSync(ready_file, { force: true })
      env.ANYDB_READY_FILE = ready_file
    }
    const child = this.spawnFn([bin, '--conf-dir', spec.confDir], {
      env,
      stdout: fd,
      stderr: fd
    })
    closeSync(fd)

    const handle = {
      nodeId: spec.nodeId,
      role: spec.role,
      bootId: boot_id,
      mode: 'local',
      logPath: log_path,
      readyFile: ready_file,
      child,
      alive: true,
      exitPromise: null
    }
    handle.exitPromise = Promise.resolve(child.exited).then((code) => {
      handle.alive = false
      return code
    })
    return handle
  }

  _spawnDocker(spec, log_path, boot_id) {
    const container = `${this.dockerProject}-${spec.role}-${spec.nodeId}`,
      entrypoint =
        spec.role === 'compact'
          ? '/usr/local/bin/anydb-compactd'
          : '/usr/local/bin/anydbd',
      extra_env = []
    let ready_file = null
    if (spec.role === 'compact') {
      ready_file = join(spec.dataDir, 'ready.flag')
      rmSync(ready_file, { force: true })
      extra_env.push('-e', `ANYDB_READY_FILE=${ready_file}`)
    }
    this.execSyncFn(['docker', 'rm', '-f', container])
    const res = this.execSyncFn([
      'docker',
      'run',
      '-d',
      '--name',
      container,
      '--network',
      'host',
      '-e',
      `ANYDB_ADMIN_TOKEN=${this.adminToken}`,
      '-e',
      `ANYDB_POSTGRESQL_PASSWORD=${this.pgPassword}`,
      ...extra_env,
      '-v',
      `${spec.confDir}:/etc/anydb:ro`,
      '-v',
      `${spec.dataDir}:${spec.dataDir}:rw`,
      '--entrypoint',
      entrypoint,
      this.dockerImage,
      '--conf-dir',
      '/etc/anydb'
    ])
    if (res.exitCode !== 0) {
      throw new Error(
        `docker run ${container} failed (${res.exitCode}): ${res.stderr?.toString() ?? ''}`
      )
    }
    this.ownedContainers.add(container)
    return {
      nodeId: spec.nodeId,
      role: spec.role,
      bootId: boot_id,
      mode: 'docker',
      container,
      logPath: log_path,
      readyFile: ready_file,
      alive: true
    }
  }

  _spawnSsh(spec, log_path, boot_id) {
    const target = this.sshTargets[spec.hostId ?? spec.bindIp] ?? spec.bindIp,
      bin = spec.role === 'compact' ? this.compactBin : this.bin,
      pid_file = join(spec.dataDir, `${spec.role}-${spec.nodeId}.pid`),
      ready_file =
        spec.role === 'compact' ? join(spec.dataDir, 'ready.flag') : null,
      ready_prefix = ready_file
        ? `rm -f ${shellQuote(ready_file)} && ANYDB_READY_FILE=${shellQuote(ready_file)} `
        : '',
      remote_cmd =
        `${ready_prefix}ANYDB_ADMIN_TOKEN=${shellQuote(this.adminToken)} ` +
        `ANYDB_POSTGRESQL_PASSWORD=${shellQuote(this.pgPassword)} ` +
        `nohup ${shellQuote(bin)} --conf-dir ${shellQuote(spec.confDir)} >${shellQuote(log_path)} 2>&1 & ` +
        `echo $! >${shellQuote(pid_file)}`
    const res = this.execSyncFn([
      'ssh',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=5',
      target,
      remote_cmd
    ])
    if (res.exitCode !== 0) {
      throw new Error(
        `ssh start on ${target} failed (${res.exitCode}): ${res.stderr?.toString() ?? ''}`
      )
    }
    this.remotePids.set(spec.nodeId, { target, pidFile: pid_file })
    return {
      nodeId: spec.nodeId,
      role: spec.role,
      bootId: boot_id,
      mode: 'ssh',
      target,
      pidFile: pid_file,
      readyFile: ready_file,
      logPath: log_path,
      alive: true
    }
  }

  // Stops a node gracefully (`SIGTERM`) or kills it abruptly (`SIGKILL`),
  // recording its exit status for UL1_34 verification.
  async stopNode(
    nodeId,
    { kind = 'graceful', timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS } = {}
  ) {
    const handle = this.procs.get(nodeId)
    if (!handle || !handle.alive) return null

    const signal = kind === 'kill' ? 'SIGKILL' : 'SIGTERM'
    let exit_code = 0,
      stderr_text = ''

    if (handle.mode === 'local') {
      handle.child.kill(signal)
      const outcome = await Promise.race([
        handle.exitPromise.then((code) => ({ done: true, code })),
        this.sleepFn(timeoutMs).then(() => ({ done: false, code: null }))
      ])
      if (!outcome.done) {
        handle.child.kill('SIGKILL')
        exit_code = await handle.exitPromise
        stderr_text = `graceful drain timed out after ${timeoutMs}ms`
      } else {
        exit_code = outcome.code ?? 0
      }
      if (existsSync(handle.logPath)) {
        stderr_text = await Bun.file(handle.logPath).text()
      }
    } else if (handle.mode === 'docker') {
      const cmd =
        kind === 'kill'
          ? ['docker', 'kill', '-s', 'SIGKILL', handle.container]
          : ['docker', 'stop', '-t', String(Math.ceil(timeoutMs / 1000)), handle.container]
      const res = this.execSyncFn(cmd)
      exit_code = res.exitCode ?? 0
      const log_res = this.execSyncFn(['docker', 'logs', handle.container])
      stderr_text = log_res.stderr?.toString() ?? ''
    } else {
      const run_remote = (cmd) =>
          this.execSyncFn([
            'ssh',
            '-o',
            'BatchMode=yes',
            handle.target,
            cmd
          ]),
        quoted_pid_file = shellQuote(handle.pidFile),
        send_signal = (sig) =>
          run_remote(
            `kill -s ${sig} "$(cat ${quoted_pid_file})" 2>/dev/null || true`
          ),
        alive_cmd = `kill -0 "$(cat ${quoted_pid_file})" 2>/dev/null`,
        wait_remote_exit = async (limit_ms) => {
          const started = Date.now()
          let virtual_elapsed = 0
          for (;;) {
            const probe = run_remote(alive_cmd)
            if (probe.exitCode !== 0) return true
            const elapsed = Math.max(Date.now() - started, virtual_elapsed)
            if (elapsed >= limit_ms) return false
            const step = Math.min(
                DEFAULT_POLL_STEP_MS,
                Math.max(1, limit_ms - elapsed)
              ),
              before = Date.now()
            await this.sleepFn(step)
            // Injected test sleepers may resolve without advancing wall time.
            if (Date.now() === before) virtual_elapsed += step
          }
        }
      send_signal(signal)
      const exited = await wait_remote_exit(timeoutMs)
      if (exited) {
        exit_code = kind === 'kill' ? 137 : 0
      } else if (kind === 'kill') {
        exit_code = 137
        stderr_text = `remote process did not exit after SIGKILL within ${timeoutMs}ms`
      } else {
        send_signal('SIGKILL')
        const killed = await wait_remote_exit(timeoutMs)
        exit_code = 137
        stderr_text = killed
          ? `graceful drain timed out after ${timeoutMs}ms; escalated to SIGKILL`
          : `graceful drain timed out after ${timeoutMs}ms; SIGKILL did not exit remote process`
      }
    }

    handle.alive = false
    const record = {
      nodeId,
      role: handle.role,
      bootId: handle.bootId,
      kind,
      signal,
      exitCode: exit_code,
      stderr: stderr_text
    }
    this.processExits.push(record)
    return record
  }

  // Stops multiple nodes in parallel after sending all stop signals together
  // (respecting UL1_34 concurrent drain barrier semantics).
  async stopAllGraceful(timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS) {
    const active = [...this.procs.values()]
      .filter((h) => h.alive)
      .sort((a, b) => (a.role === 'compact' ? -1 : b.role === 'compact' ? 1 : 0))
    return Promise.all(
      active.map((h) => this.stopNode(h.nodeId, { kind: 'graceful', timeoutMs }))
    )
  }

  // Simulates isolated disk removal inside the temporary topology workspace.
  async detachDisk(nodeId) {
    const spec = this.getSpec(nodeId)
    if (!spec.diskDir) {
      throw new Error(`node ${nodeId} has no isolated diskDir`)
    }
    assertSafePath(spec.diskDir)
    const detached_path = `${spec.diskDir}.detached`
    if (existsSync(spec.diskDir)) {
      renameSync(spec.diskDir, detached_path)
    }
    this.detachedDisks.set(nodeId, {
      diskDir: spec.diskDir,
      detachedPath: detached_path
    })
    return detached_path
  }

  // Restores a previously detached isolated disk directory.
  async reattachDisk(nodeId) {
    const entry = this.detachedDisks.get(nodeId)
    if (!entry) return false
    if (existsSync(entry.detachedPath) && !existsSync(entry.diskDir)) {
      renameSync(entry.detachedPath, entry.diskDir)
    }
    this.detachedDisks.delete(nodeId)
    return true
  }

  // Sends an HTTP request to one node's admin endpoint with Bearer auth.
  async adminRequest(nodeId, method, path, body = null) {
    const spec = this.getSpec(nodeId),
      url = `http://${spec.bindIp}:${spec.adminPort}${path}`,
      headers = {
        authorization: `Bearer ${this.adminToken}`
      }
    if (body !== null) {
      headers['content-type'] = 'application/json'
    }
    const resp = await this.fetchFn(url, {
        method,
        headers,
        body: body !== null ? JSON.stringify(body) : undefined
      }),
      text = await resp.text()
    let json = null
    if (text && resp.headers?.get?.('content-type')?.includes('json')) {
      json = JSON.parse(text)
    } else if (text.trim().startsWith('{')) {
      json = JSON.parse(text)
    }
    return { status: resp.status, text, json }
  }

  // Probes `/healthz` readiness (`200` ready, `503` draining/uninitialized).
  async probeHealthz(nodeId) {
    const res = await this.adminRequest(nodeId, 'GET', '/healthz')
    return { ok: res.status === 200, status: res.status, body: res.text }
  }

  // Probes `/livez` process liveness.
  async probeLivez(nodeId) {
    const res = await this.adminRequest(nodeId, 'GET', '/livez')
    return { ok: res.status === 200, status: res.status, body: res.text }
  }

  // Polls `/healthz` (for `anydbd`) or `ANYDB_READY_FILE` (for `anydb-compactd`)
  // until ready or timeout/early process exit.
  async waitReady(nodeId, timeoutMs = DEFAULT_READY_TIMEOUT_MS) {
    const spec = this.getSpec(nodeId),
      deadline = Date.now() + timeoutMs
    for (;;) {
      const handle = this.procs.get(nodeId)
      if (!handle || !handle.alive) {
        const tail = readLogTail(handle?.logPath)
        throw new Error(
          tail
            ? `node ${nodeId} exited before becoming ready:\n${tail}`
            : `node ${nodeId} exited before becoming ready`
        )
      }
      if (spec.role === 'compact') {
        const ready_file = handle.readyFile ?? join(spec.dataDir, 'ready.flag')
        if (handle.mode === 'ssh') {
          const res = this.execSyncFn([
            'ssh',
            '-o',
            'BatchMode=yes',
            handle.target,
            `test -s ${shellQuote(ready_file)}`
          ])
          if (res.exitCode === 0) return true
        } else if (
          existsSync(ready_file) &&
          readFileSync(ready_file, 'utf8').trim().length > 0
        ) {
          return true
        }
        if (Date.now() >= deadline) {
          throw new Error(
            `timed out waiting ${timeoutMs}ms for compactor ${nodeId} ready file ${ready_file}`
          )
        }
      } else {
        try {
          const probe = await this.probeHealthz(nodeId)
          if (probe.ok) return true
        } catch {
          // Listener not bound yet; retry until deadline.
        }
        if (Date.now() >= deadline) {
          throw new Error(
            `timed out waiting ${timeoutMs}ms for node ${nodeId} /healthz`
          )
        }
      }
      await this.sleepFn(DEFAULT_POLL_STEP_MS)
    }
  }

  async witnessStatus(nodeId) {
    const res = await this.adminRequest(nodeId, 'GET', '/api/v1/witness/status')
    if (res.status !== 200) {
      throw new Error(
        `witness status failed on node ${nodeId}: HTTP ${res.status} ${res.text}`
      )
    }
    return res.json
  }

  async witnessAddCandidate(nodeId, candidateId, addr) {
    const res = await this.adminRequest(
      nodeId,
      'POST',
      '/api/v1/witness/add-candidate',
      { node_id: candidateId, addr }
    )
    if (res.status !== 200) {
      throw new Error(
        `witness add-candidate failed on node ${nodeId}: HTTP ${res.status} ${res.text}`
      )
    }
    return res.json
  }

  async witnessBeginReconfig(nodeId, voters, candidates = []) {
    const res = await this.adminRequest(
      nodeId,
      'POST',
      '/api/v1/witness/begin-reconfig',
      { voters, candidates }
    )
    if (res.status !== 200) {
      throw new Error(
        `witness begin-reconfig failed on node ${nodeId}: HTTP ${res.status} ${res.text}`
      )
    }
    return res.json
  }

  // Strictly cleans up every process, detached dir, container, and temp root.
  async cleanup() {
    if (this.cleaned) return
    this.cleaned = true
    try {
      await this.stopAllGraceful()
    } finally {
      for (const nodeId of Array.from(this.detachedDisks.keys())) {
        await this.reattachDisk(nodeId)
      }
      for (const container of this.ownedContainers) {
        this.execSyncFn(['docker', 'rm', '-f', container])
      }
      this.ownedContainers.clear()
      for (const spec of [...this.topology.nodes, ...this.topology.compactors]) {
        assertSafePath(spec.dataDir)
      }
      if (this.topology.cleanup) {
        this.topology.cleanup()
      } else if (this.topology.rootDir && existsSync(this.topology.rootDir)) {
        assertSafePath(this.topology.rootDir)
        rmSync(this.topology.rootDir, { recursive: true, force: true })
      }
    }
  }
}
