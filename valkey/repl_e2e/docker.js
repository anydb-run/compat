// Docker lifecycle helpers of the replication E2E.
//
// Every container uses a fixed name and host networking, so a stale container
// from an interrupted run is removed idempotently and the daemon reaches it
// through loopback without NAT.

import { sleep } from '../../lib/daemon.js'
import { imageCheck } from './config.js'

export const RUN_CODE = 0,
  RUN_OUT = 1,
  RUN_ERR = 2,
  READY_STEP_MS = 100

// Runs one process synchronously and returns its exit code, stdout and stderr.
export const cmdRun = (arg_li) => {
  const child = Bun.spawnSync({
    cmd: arg_li,
    stdout: 'pipe',
    stderr: 'pipe'
  })
  return [
    child.exitCode ?? 1,
    child.stdout?.toString() ?? '',
    child.stderr?.toString() ?? ''
  ]
}

// Whether the Docker daemon answers.
export const dockerOk = () =>
  cmdRun(['docker', 'version', '--format', '{{.Server.Version}}'])[RUN_CODE] ===
  0

// Whether one image is already cached locally.
export const imagePresent = (image) =>
  cmdRun(['docker', 'image', 'inspect', image])[RUN_CODE] === 0

// Fails loudly when Docker or the pinned image is unavailable. The suite never
// pulls at run time, so a network failure can never turn into a skip.
export const prerequisiteCheck = (image) => {
  if (!dockerOk())
    throw new Error('docker daemon is not reachable; start Docker first')
  imageCheck(image, imagePresent(image))
}

// Removes one container, ignoring an absent one.
export const containerRemove = (name) => {
  cmdRun(['docker', 'rm', '-f', name])
}

// Starts one detached container under a fixed name, replacing a stale one.
export const containerStart = (name, image, arg_li) => {
  containerRemove(name)
  const [code, out, err] = cmdRun([
    'docker',
    'run',
    '-d',
    '--name',
    name,
    '--network',
    'host',
    image,
    ...arg_li
  ])
  if (code !== 0)
    throw new Error(
      `docker run ${name} failed with ${code}: ${(err || out).trim()}`
    )
  return out.trim()
}

// Returns the merged stdout and stderr of one container.
export const containerLog = (name) => {
  const [code, out, err] = cmdRun(['docker', 'logs', name])
  return code === 0 ? out + err : err
}

// Stops and removes every container owned by this suite.
export const containerCleanup = (name_li) => {
  for (const name of name_li) containerRemove(name)
}

// Waits until one endpoint accepts a TCP connection.
export const waitTcp = async (host, port, timeout_ms = 30_000) => {
  const deadline = Date.now() + timeout_ms
  for (;;) {
    try {
      const socket = await Bun.connect({
        hostname: host,
        port: Number(port),
        socket: { data() {}, open() {}, close() {}, error() {} }
      })
      socket.end()
      return true
    } catch {
      // The listener is not bound yet; retry until the deadline.
    }
    if (Date.now() >= deadline) return false
    await sleep(READY_STEP_MS)
  }
}
