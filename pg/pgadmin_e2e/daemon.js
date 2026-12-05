// Lifecycle shared by the direct pgAdmin suite and its live runner.
//
// The suite needs a freshly built `anydbd`; this module builds it, starts a
// deterministic mock listener on a free port, waits for readiness and always
// stops the child it spawned. An external daemon (a `--dsn` endpoint or an
// explicit `--no-start`) is probed but never owned.

import { closeSync, existsSync, openSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const DIR = import.meta.dirname,
  REPO_ROOT = join(DIR, '..', '..', '..'),
  ANYDB_DIR = join(REPO_ROOT, 'anydb'),
  DEFAULT_BIN = join(ANYDB_DIR, 'target', 'debug', 'anydbd'),
  DEFAULT_HOST = '127.0.0.1',
  DEFAULT_PASSWORD = 'anydb',
  READY_TIMEOUT_MS = 30_000,
  READY_STEP_MS = 100,
  ADMIN_PORT_OFFSET = 1000,
  ADMIN_PORT_FALLBACK = 19187,
  SEVERITY_RE = /\b(ERROR|FATAL|PANIC):/

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Whether a TCP endpoint accepts a connection. */
export const listening = async (host, port) => {
  try {
    const socket = await Bun.connect({
      hostname: host,
      port: Number(port),
      socket: { data() {}, open() {}, close() {}, error() {} }
    })
    socket.end()
    return true
  } catch {
    return false
  }
}

/** Reserves an ephemeral loopback port and releases it for the daemon. */
export const freePort = (host = DEFAULT_HOST) => {
  const server = Bun.listen({
    hostname: host,
    port: 0,
    socket: { data() {}, open() {}, close() {}, error() {} }
  })
  try {
    return server.port
  } finally {
    server.stop(true)
  }
}

/** Waits until anydbd accepts connections or the deadline expires. */
export const waitReady = async (host, port, timeoutMs = READY_TIMEOUT_MS) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await listening(host, port)) return true
    await sleep(READY_STEP_MS)
  }
  return false
}

export const adminPortResolve = (port) =>
  Number(port) < 60_000 ? Number(port) + ADMIN_PORT_OFFSET : ADMIN_PORT_FALLBACK

/** Argument vector for one mock anydbd listener. */
export const daemonArgv = (bin, host, port) => [
  bin,
  '--mock',
  '--pg-plain-listen',
  `${host}:${port}`,
  '--admin-listen',
  `${host}:${adminPortResolve(port)}`
]

/** Rebuilds the daemon so a run never validates a stale binary. */
export const daemonBuild = async () => {
  console.log('building anydbd')
  const child = Bun.spawn(['cargo', 'build', '-p', 'anydb_srv'], {
    cwd: ANYDB_DIR,
    stdout: 'inherit',
    stderr: 'inherit'
  })
  return child.exited
}

/** Starts one mock anydbd and returns the owned child handle. */
export const daemonStart = ({
  bin = DEFAULT_BIN,
  host = DEFAULT_HOST,
  port,
  password = DEFAULT_PASSWORD,
  log_path = join(tmpdir(), `anydb-pgadmin-${process.pid}-${port}.log`)
}) => {
  const log_fd = openSync(log_path, 'w'),
    child = Bun.spawn(daemonArgv(bin, host, port), {
      cwd: ANYDB_DIR,
      env: { ...process.env, ANYDB_PASSWORD: password },
      stdout: log_fd,
      stderr: log_fd
    })
  return { child, log_fd, log_path }
}

/** Stops a daemon this module started; external daemons are never passed in. */
export const daemonStop = async (daemon) => {
  daemon.child.kill()
  await daemon.child.exited
  closeSync(daemon.log_fd)
}

export const daemonLogOffset = (path) =>
  path && existsSync(path) ? Bun.file(path).size : 0

/** Scans the log written by this run for PostgreSQL severity lines. */
export const daemonLogErrorLi = async (path, offset = 0) => {
  if (!path || !existsSync(path)) return []
  const allow = (process.env.PG_E2E_ALLOW_PG_ERROR ?? '')
    .split(',')
    .map((text) => text.trim())
    .filter(Boolean)
  return (await Bun.file(path).slice(offset).text())
    .split('\n')
    .filter((line) => SEVERITY_RE.test(line))
    .filter((line) => !allow.some((text) => line.includes(text)))
    .map((line) => line.trim())
}

/**
 * Ensures an anydbd endpoint is reachable.
 *
 * `start` owns the lifecycle: an occupied endpoint is rejected unless the
 * caller explicitly asked to reuse it. A returned `daemon` must be stopped by
 * the caller; `null` means the endpoint belonged to someone else.
 */
export const daemonEnsure = async ({
  host,
  port,
  bin = DEFAULT_BIN,
  build = true,
  start = true,
  password = DEFAULT_PASSWORD,
  log_path
}) => {
  const running = await listening(host, port)
  if (running && start)
    throw new Error(
      `${host}:${port} already serves a daemon; pass --no-start to reuse it, ` +
        '--dsn for an external cluster, or --port for another endpoint'
    )
  if (!running && !start)
    throw new Error(
      `no anydbd listening on ${host}:${port}; start one or drop --no-start`
    )
  if (running) return { daemon: null, log_path }
  if (build) {
    const code = await daemonBuild()
    if (code !== 0) throw new Error('cargo build -p anydb_srv failed')
    if (await listening(host, port))
      throw new Error(`${host}:${port} became occupied while building`)
  }
  const daemon = daemonStart({ bin, host, port, password, log_path })
  if (!(await waitReady(host, port))) {
    await daemonStop(daemon)
    throw new Error(`anydbd did not become ready; see ${daemon.log_path}`)
  }
  return { daemon, log_path: daemon.log_path }
}
