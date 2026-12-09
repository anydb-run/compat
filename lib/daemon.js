// Shared anydbd lifecycle and DSN parsing for every compatibility runner.
//
// A runner either owns a freshly built `anydbd --mock` process or probes an
// endpoint it must not touch: `--dsn` / `ANYDB_DSN` selects an external
// cluster, `--no-start` reuses a local listener and `--no-build` keeps the
// last build. The owned process is redirected to a log file and always stopped
// with SIGTERM, then SIGKILL when the grace period expires.

import { closeSync, existsSync, openSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

export const REPO_ROOT = join(import.meta.dirname, '..', '..'),
  ANYDB_DIR = join(REPO_ROOT, 'anydb'),
  DEFAULT_BIN = join(ANYDB_DIR, 'target', 'debug', 'anydbd'),
  DEFAULT_HOST = '127.0.0.1',
  DEFAULT_PORT = '5432',
  DEFAULT_USER = 'anydb',
  DEFAULT_PASSWORD = 'secret',
  DEFAULT_DB = 'anydb',
  READY_TIMEOUT_MS = 30_000,
  READY_STEP_MS = 100,
  SHUTDOWN_GRACE_MS = 5_000,
  ADMIN_PORT_OFFSET = 1000,
  ADMIN_PORT_FALLBACK = 19187,
  SEVERITY_RE = /\b(ERROR|FATAL|PANIC):/,
  PANIC_RE =
    /\bpanicked at\b|fatal runtime error|stack overflow|SIGSEGV|SIGABRT|core dumped/,
  URI_DSN_RE = /^postgres(ql)?:\/\//i,
  // Common lifecycle options every runner merges into its own argument set.
  LIFECYCLE_OPTION = {
    dsn: { type: 'string' },
    host: { type: 'string', default: DEFAULT_HOST },
    port: { type: 'string', default: DEFAULT_PORT },
    password: { type: 'string' },
    bin: { type: 'string' },
    'no-build': { type: 'boolean', default: false },
    'no-start': { type: 'boolean', default: false },
    help: { type: 'boolean', default: false }
  }

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Daemons this module started and has not stopped yet. A signal can arrive
// while `daemonEnsure` still waits for readiness, before the caller has
// assigned the returned handle, so signal cleanup walks this set instead of
// trusting the caller's reference. Entries are removed on `daemonStop` and
// when the child exits on its own.
const startedDaemonSet = new Set()

// Splits a libpq keyword/value connection string into ordered key/value
// pairs. Single quotes group a value and a backslash escapes the next
// character, matching the libpq connection-string grammar.
export const dsnPairParse = (dsn = '') => {
  const pair_li = [],
    spaceOf = (ch) => /\s/.test(ch)
  let index = 0
  while (index < dsn.length) {
    while (index < dsn.length && spaceOf(dsn[index])) ++index
    if (index >= dsn.length) break
    let key = ''
    while (index < dsn.length && dsn[index] !== '=' && !spaceOf(dsn[index]))
      key += dsn[index++]
    // libpq accepts whitespace around `=`, so `host = value` is one pair.
    while (index < dsn.length && spaceOf(dsn[index])) ++index
    let value = ''
    if (index < dsn.length && dsn[index] === '=') {
      ++index
      while (index < dsn.length && spaceOf(dsn[index])) ++index
      if (index < dsn.length && dsn[index] === "'") {
        ++index
        while (index < dsn.length) {
          const ch = dsn[index]
          if (ch === '\\' && index + 1 < dsn.length) {
            value += dsn[index + 1]
            index += 2
          } else if (ch === "'") {
            ++index
            break
          } else {
            value += ch
            ++index
          }
        }
      } else {
        while (index < dsn.length && !spaceOf(dsn[index])) {
          const ch = dsn[index]
          if (ch === '\\' && index + 1 < dsn.length) {
            value += dsn[index + 1]
            index += 2
          } else {
            value += ch
            ++index
          }
        }
      }
    }
    if (key) pair_li.push([key, value])
    else ++index
  }
  return pair_li
}

// Splits the authority target of a URI into host and port, handling bracketed
// IPv6 literals. Multi-host authorities are reduced to their first entry.
const hostPortParse = (target) => {
  if (target.startsWith('[')) {
    const end = target.indexOf(']'),
      host = target.slice(1, end),
      port = target.slice(end + 1).replace(/^:/, '')
    return { host, port }
  }
  const colon = target.lastIndexOf(':'),
    host = colon < 0 ? target : target.slice(0, colon),
    port = colon < 0 ? '' : target.slice(colon + 1)
  return { host, port }
}

const dsnUriParse = (dsn) => {
  const rest = dsn.slice(dsn.indexOf('://') + 3),
    hash_at = rest.indexOf('#'),
    no_hash = hash_at < 0 ? rest : rest.slice(0, hash_at),
    query_at = no_hash.indexOf('?'),
    body = query_at < 0 ? no_hash : no_hash.slice(0, query_at),
    query = query_at < 0 ? '' : no_hash.slice(query_at + 1),
    authority = body.split('/', 1)[0],
    first = authority.split(',', 1)[0],
    at = first.lastIndexOf('@'),
    credential = at < 0 ? '' : first.slice(0, at),
    target = at < 0 ? first : first.slice(at + 1),
    colon = credential.indexOf(':'),
    path = body.slice(authority.length).replace(/^\/+/, ''),
    { host, port } = hostPortParse(target),
    param = Object.fromEntries(
      query
        .split('&')
        .filter(Boolean)
        .map((part) => {
          const eq = part.indexOf('='),
            key = decodeURIComponent(eq < 0 ? part : part.slice(0, eq)),
            value = eq < 0 ? '' : decodeURIComponent(part.slice(eq + 1))
          return [key, value]
        })
    )
  return {
    // URI query parameters override the authority/path fields.
    host: param.host ?? host,
    port: param.port ?? port,
    user:
      param.user ??
      decodeURIComponent(colon < 0 ? credential : credential.slice(0, colon)),
    password:
      param.password ??
      decodeURIComponent(colon < 0 ? '' : credential.slice(colon + 1)),
    database: param.dbname ?? decodeURIComponent(path)
  }
}

const dsnKeywordParse = (dsn) => {
  const pair_li = dsnPairParse(dsn),
    // libpq keeps the last value of a repeated keyword.
    lastOf = (key) => {
      let found
      for (const [pair_key, value] of pair_li)
        if (pair_key === key) found = value
      return found
    }
  return {
    host: lastOf('hostaddr') || lastOf('host'),
    port: lastOf('port'),
    user: lastOf('user'),
    password: lastOf('password'),
    database: lastOf('dbname')
  }
}

// Whether a connection string is a PostgreSQL URI rather than keyword/value.
export const dsnUriCheck = (dsn) => URI_DSN_RE.test(dsn)

// Parses a libpq keyword/value string or a PostgreSQL URI into the fields
// every wire suite needs. Missing fields fall back to the caller defaults.
export const dsnParse = (dsn = '', default_cfg = {}) => {
  const fallback = {
      host: DEFAULT_HOST,
      port: DEFAULT_PORT,
      user: DEFAULT_USER,
      password: DEFAULT_PASSWORD,
      database: DEFAULT_DB,
      ...default_cfg
    },
    field = dsnUriCheck(dsn) ? dsnUriParse(dsn) : dsnKeywordParse(dsn)
  return {
    host: field.host || fallback.host,
    port: field.port || fallback.port,
    user: field.user || fallback.user,
    password: field.password || fallback.password,
    database: field.database || fallback.database
  }
}

// Resolves the TCP endpoint a readiness probe must reach.
export const dsnEndpoint = (dsn) => {
  const { host, port } = dsnParse(dsn)
  return { host, port }
}

// Quotes one libpq keyword/value field when it would otherwise split or
// change meaning. Backslashes and single quotes escape inside the quotes.
const dsnValueQuote = (value) => {
  const text = String(value)
  if (text !== '' && !/[\s'\\]/.test(text)) return text
  return `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`
}

// Builds the libpq keyword/value string used by the standalone mock.
export const dsnBuild = (
  host,
  port,
  user = DEFAULT_USER,
  password = DEFAULT_PASSWORD,
  database = DEFAULT_DB
) =>
  [
    ['host', host],
    ['port', port],
    ['user', user],
    ['password', password],
    ['dbname', database]
  ]
    .map(([key, value]) => `${key}=${dsnValueQuote(value)}`)
    .join(' ')

// Whether a TCP endpoint accepts a connection.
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

// Reserves an ephemeral loopback port and releases it for the daemon.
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

// Waits until anydbd accepts connections or the deadline expires.
export const waitReady = async (host, port, timeout_ms = READY_TIMEOUT_MS) => {
  const deadline = Date.now() + timeout_ms
  while (Date.now() < deadline) {
    if (await listening(host, port)) return true
    await sleep(READY_STEP_MS)
  }
  return false
}

// Returns the admin endpoint that never collides with the PostgreSQL port.
// High ports cannot take the normal offset without exceeding 65535, so they
// map into a distinct band above the fallback instead of sharing one value.
export const adminPort = (port) => {
  const num = Number(port)
  return num < 60_000
    ? num + ADMIN_PORT_OFFSET
    : ADMIN_PORT_FALLBACK + (num - 60_000)
}

// Argument vector for one mock anydbd listener.
export const daemonArgv = (bin, host, port) => [
  bin,
  '--mock',
  '--pg-plain-listen',
  `${host}:${port}`,
  '--admin-listen',
  `${host}:${adminPort(port)}`
]

// Rebuilds the daemon so a run never validates a stale binary.
export const daemonBuild = async ({ mock = true } = {}) => {
  console.log('building anydbd')
  const arg_li = ['cargo', 'build', '-p', 'anydb_srv']
  if (mock) arg_li.push('--features', 'mock')
  const child = Bun.spawn(arg_li, {
    cwd: ANYDB_DIR,
    stdout: 'inherit',
    stderr: 'inherit'
  })
  return child.exited
}

// Starts one mock anydbd and returns the owned child handle and log file.
export const daemonStart = ({
  bin = DEFAULT_BIN,
  host = DEFAULT_HOST,
  port,
  password = DEFAULT_PASSWORD,
  log_path = join(tmpdir(), `anydbd-${process.pid}-${port}.log`),
  truncate = true
}) => {
  if (truncate) writeFileSync(log_path, '')
  const log_fd = openSync(log_path, 'a')
  let child
  try {
    child = Bun.spawn(daemonArgv(bin, host, port), {
      cwd: ANYDB_DIR,
      // The caller already resolved --password, ANYDB_PASSWORD and the
      // default, so the daemon must see exactly that value.
      env: { ...process.env, ANYDB_PASSWORD: password },
      stdout: log_fd,
      stderr: log_fd
    })
  } catch (error) {
    // A synchronous spawn failure (for example ENOENT) would otherwise leak
    // the log descriptor.
    closeSync(log_fd)
    throw error
  }
  const daemon = { child, log_fd, log_path }
  startedDaemonSet.add(daemon)
  child.exited.then(() => startedDaemonSet.delete(daemon))
  return daemon
}

// Sends SIGTERM, escalates to SIGKILL after the grace period and returns the
// exit code. An already exited child is left untouched.
export const childStop = async (child, grace_ms = SHUTDOWN_GRACE_MS) => {
  if (child.exitCode !== null) return child.exitCode
  child.kill('SIGTERM')
  const timer = setTimeout(() => child.kill('SIGKILL'), grace_ms),
    code = await child.exited
  clearTimeout(timer)
  return code
}

// Stops a daemon this module started; external daemons are never passed in.
// The log descriptor is detached first so a signal handler and the runner's
// cleanup path can both call this without closing it twice.
export const daemonStop = async (daemon, grace_ms = SHUTDOWN_GRACE_MS) => {
  if (!daemon) return
  startedDaemonSet.delete(daemon)
  const log_fd = daemon.log_fd
  daemon.log_fd = undefined
  await childStop(daemon.child, grace_ms)
  if (log_fd !== undefined) closeSync(log_fd)
}

// Registers SIGINT/SIGTERM shutdown and a last-chance exit hook around a
// daemon reference the runner assigns later. Every daemon this module started
// is stopped as well, so a signal that arrives while `daemonEnsure` is still
// waiting for readiness cannot orphan the already spawned child.
export const daemonSignalBind = (daemonOf) => {
  const stop = async (code) => {
      await daemonStop(daemonOf())
      await Promise.all(
        [...startedDaemonSet].map((daemon) => daemonStop(daemon))
      )
      process.exit(code)
    },
    handler_li = [
      ['SIGINT', () => stop(130)],
      ['SIGTERM', () => stop(143)],
      [
        'exit',
        () => {
          const daemon = daemonOf()
          if (daemon?.child.exitCode === null) daemon.child.kill('SIGKILL')
          for (const started of startedDaemonSet)
            if (started.child.exitCode === null) started.child.kill('SIGKILL')
        }
      ]
    ]
  for (const [event, handler] of handler_li) process.once(event, handler)
  return () => {
    for (const [event, handler] of handler_li) process.off(event, handler)
  }
}

export const daemonLogOffset = (path) =>
  path && existsSync(path) ? Bun.file(path).size : 0

export const daemonLogText = async (path, offset = 0) =>
  path && existsSync(path) ? Bun.file(path).slice(offset).text() : ''

// Scans the log written by this run for PostgreSQL severity lines.
export const daemonLogErrorLi = async (path, offset = 0) => {
  const allow_li = (process.env.PG_E2E_ALLOW_PG_ERROR ?? '')
    .split(',')
    .map((text) => text.trim())
    .filter(Boolean)
  return (await daemonLogText(path, offset))
    .split('\n')
    .filter((line) => SEVERITY_RE.test(line))
    .filter((line) => !allow_li.some((text) => line.includes(text)))
    .map((line) => line.trim())
}

// Scans a daemon log for a crash signature.
export const daemonCrashIn = (text) => PANIC_RE.exec(text)?.[0] ?? ''

// Merges the shared lifecycle flags into one runner's argument set.
export const optParse = (option = {}, arg_li = Bun.argv.slice(2)) => {
  const { values } = parseArgs({
    args: arg_li,
    options: { ...LIFECYCLE_OPTION, ...option },
    strict: true
  })
  return values
}

// Resolves the probe endpoint and the build/start intent. `start` decides
// whether a local mock is spawned, so `build` only applies to such runs.
export const configResolve = (opt, env = process.env) => {
  const dsn = opt.dsn ?? env.ANYDB_DSN,
    external = dsn !== undefined,
    endpoint = external
      ? dsnEndpoint(dsn)
      : { host: opt.host ?? DEFAULT_HOST, port: opt.port ?? DEFAULT_PORT },
    start = !opt['no-start'] && !external
  return {
    host: endpoint.host,
    port: endpoint.port,
    dsn,
    external,
    start,
    build: start && !opt['no-build'],
    // Explicit --password wins over ANYDB_PASSWORD, which wins over the default.
    password: opt.password ?? env.ANYDB_PASSWORD ?? DEFAULT_PASSWORD,
    bin: opt.bin ?? env.ANYDBD_BIN ?? DEFAULT_BIN
  }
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
  if (build && (await daemonBuild()) !== 0)
    throw new Error('cargo build -p anydb_srv failed')
  if (await listening(host, port))
    throw new Error(`${host}:${port} became occupied while building`)
  console.log(`starting ${bin} on ${host}:${port}`)
  const daemon = daemonStart({ bin, host, port, password, log_path })
  if (!(await waitReady(host, port))) {
    await daemonStop(daemon)
    throw new Error(`anydbd did not become ready; see ${daemon.log_path}`)
  }
  return { daemon, log_path: daemon.log_path }
}
