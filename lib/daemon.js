// Shared anydbd lifecycle and DSN parsing for every compatibility runner.
//
// A runner either owns a freshly built daemon process or probes an endpoint it
// must not touch: `--dsn` / `ANYDB_DSN` selects an external cluster,
// `--no-start` reuses a local listener and `--no-build` keeps the last build.
// A local mock mode builds and starts the standalone `anydbd-mock` binary,
// while a real run builds and starts the production `anydbd` binary. The owned
// process is redirected to a log file and always stopped with SIGTERM, then
// SIGKILL when the grace period expires.

import { closeSync, existsSync, openSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

// One row per engine drives argument parsing, DSN defaults and daemon wiring,
// so adding a protocol never scatters another branch through this module.
// The key order is the canonical listener order every daemon command follows.
const ENGINE_META = {
  pg: {
    port: '5432',
    listen: '--pg-plain-listen',
    enabled_flag: '--pg-enabled',
    uri_prefix_li: ['postgres://', 'postgresql://'],
    uri_build: false,
    // PostgreSQL seeds the default role verifier from this variable while the
    // server initializes that role; MariaDB and Oracle only use it as the
    // compat runner default, and all three share the same variable name.
    password_env: 'ANYDB_PASSWORD'
  },
  mariadb: {
    port: '3306',
    listen: '--mariadb-plain-listen',
    enabled_flag: '--mariadb-enabled',
    uri_prefix_li: ['mysql://', 'mariadb://'],
    uri_build: true,
    // MariaDB logins use the same cluster tenant verifiers as PostgreSQL; the
    // shared variable is a runner-side default, not a server credential input.
    password_env: 'ANYDB_PASSWORD'
  },
  oracle: {
    port: '1521',
    listen: '--oracle-plain-listen',
    enabled_flag: '--oracle-enabled',
    uri_prefix_li: ['oracle://'],
    uri_build: true,
    // Oracle logins also resolve tenant verifiers, so the runner keeps the
    // shared SQL default instead of reading another server variable.
    password_env: 'ANYDB_PASSWORD'
  },
  valkey: {
    port: '6379',
    listen: '--valkey-plain-listen',
    enabled_flag: '--valkey-enabled',
    uri_prefix_li: ['valkey://', 'redis://'],
    uri_build: true,
    // Valkey bootstraps its default tenant from a dedicated secret the server
    // reads directly.
    password_env: 'ANYDB_VALKEY_PASSWORD'
  }
}

export const REPO_ROOT = join(import.meta.dirname, '..', '..'),
  ANYDB_DIR = join(REPO_ROOT, 'anydb'),
  DEFAULT_BIN = join(ANYDB_DIR, 'target', 'debug', 'anydbd'),
  DEFAULT_MOCK_BIN = join(ANYDB_DIR, 'target', 'debug', 'anydbd-mock'),
  DEFAULT_HOST = '127.0.0.1',
  ENGINE_DEFAULT = 'pg',
  DEFAULT_PORT = ENGINE_META.pg.port,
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
  URI_SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//,
  URI_DSN_RE = URI_SCHEME_RE,
  SRV_PKG = 'anydb_srv',
  SRV_MOCK_PKG = 'anydb_srv_mock',
  // Common lifecycle options every runner merges into its own argument set.
  LIFECYCLE_OPTION = {
    dsn: { type: 'string' },
    engine: { type: 'string', default: ENGINE_DEFAULT },
    host: { type: 'string', default: DEFAULT_HOST },
    // The default port follows --engine, so optParse fills it after parsing.
    port: { type: 'string' },
    password: { type: 'string' },
    mock: { type: 'boolean' },
    'no-mock': { type: 'boolean', default: false },
    'pd-endpoint-li': { type: 'string' },
    config: { type: 'string' },
    bin: { type: 'string' },
    'no-build': { type: 'boolean', default: false },
    'no-start': { type: 'boolean', default: false },
    help: { type: 'boolean', default: false }
  }

// Returns the metadata row of one engine and rejects unknown names loudly.
export const engineMeta = (engine = ENGINE_DEFAULT) => {
  if (Object.hasOwn(ENGINE_META, engine)) return ENGINE_META[engine]
  throw new Error(
    `unknown engine "${engine}"; expected ${Object.keys(ENGINE_META).join(', ')}`
  )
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
    // A missing password stays undefined so dsnParse can fall back; an
    // explicit empty password (`user:@host` or `?password=`) stays ''.
    password:
      param.password ??
      (colon < 0 ? undefined : decodeURIComponent(credential.slice(colon + 1))),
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

// Whether a connection string starts with a URI scheme this engine accepts.
export const dsnUriCheck = (dsn = '', engine = ENGINE_DEFAULT) => {
  const meta = engineMeta(engine),
    text = String(dsn).toLowerCase()
  return meta.uri_prefix_li.some((prefix) => text.startsWith(prefix))
}

// Parses a libpq keyword/value string or an engine URI into the fields every
// wire suite needs. Missing fields fall back to engine defaults.
export const dsnParse = (
  dsn = '',
  default_cfg = {},
  engine = ENGINE_DEFAULT
) => {
  const meta = engineMeta(engine),
    fallback = {
      host: DEFAULT_HOST,
      port: meta.port,
      user: DEFAULT_USER,
      password: DEFAULT_PASSWORD,
      database: DEFAULT_DB,
      ...default_cfg
    },
    uri = dsnUriCheck(dsn, engine),
    scheme = URI_SCHEME_RE.exec(dsn)?.[1]
  // A foreign URI scheme must not silently degrade into a keyword DSN.
  if (!uri && scheme !== undefined)
    throw new Error(`engine "${engine}" does not accept a "${scheme}://" DSN`)
  const field = uri ? dsnUriParse(dsn) : dsnKeywordParse(dsn)
  return {
    host: field.host || fallback.host,
    port: field.port || fallback.port,
    user: field.user || fallback.user,
    // Only a missing password falls back; an explicit empty one is preserved.
    password: field.password ?? fallback.password,
    database: field.database || fallback.database
  }
}

// Resolves the TCP endpoint a readiness probe must reach.
export const dsnEndpoint = (dsn, engine = ENGINE_DEFAULT) => {
  const { host, port } = dsnParse(dsn, {}, engine)
  return { host, port }
}

// Quotes one libpq keyword/value field when it would otherwise split or
// change meaning. Backslashes and single quotes escape inside the quotes.
const dsnValueQuote = (value) => {
    const text = String(value)
    if (text !== '' && !/[\s'\\]/.test(text)) return text
    return `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`
  },
  uriPart = (value) => encodeURIComponent(String(value)),
  // Brackets a bare IPv6 literal so the URI authority stays unambiguous.
  uriHost = (host) =>
    host.includes(':') && !host.startsWith('[') ? `[${host}]` : host

// Builds the connection string used by the standalone mock. PostgreSQL keeps
// the libpq keyword/value form every existing caller expects; the other
// engines use their canonical URI scheme.
export const dsnBuild = (
  host,
  port,
  user = DEFAULT_USER,
  password = DEFAULT_PASSWORD,
  database = DEFAULT_DB,
  engine = ENGINE_DEFAULT
) => {
  const meta = engineMeta(engine)
  if (!meta.uri_build)
    return [
      ['host', host],
      ['port', port],
      ['user', user],
      ['password', password],
      ['dbname', database]
    ]
      .map(([key, value]) => `${key}=${dsnValueQuote(value)}`)
      .join(' ')
  const auth =
    user === '' && password === ''
      ? ''
      : `${uriPart(user)}:${uriPart(password)}@`
  return `${meta.uri_prefix_li[0]}${auth}${uriHost(host)}:${port}/${uriPart(database)}`
}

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

// Returns the last few log lines so a startup failure carries its reason.
const daemonLogTail = async (path, line_cnt = 8) => {
  const text = await daemonLogText(path)
  return text.split('\n').filter(Boolean).slice(-line_cnt).join('\n')
}

// Builds the error raised when the owned child exits before readiness.
const daemonExitError = async (child, log_path) => {
  const code = child.exitCode ?? (await child.exited),
    tail = await daemonLogTail(log_path)
  return new Error(
    `anydbd exited with code ${code} before becoming ready` +
      (tail ? `; last log lines:\n${tail}` : '')
  )
}

// Waits until anydbd accepts connections or the deadline expires. A zero or
// negative timeout still probes once, and a supplied child aborts the wait as
// soon as it exits instead of burning the whole deadline.
export const waitReady = async (
  host,
  port,
  timeout_ms = READY_TIMEOUT_MS,
  child,
  log_path
) => {
  const deadline = Date.now() + Math.max(timeout_ms, 0)
  for (;;) {
    if (await listening(host, port)) return true
    if (child && child.exitCode !== null)
      throw await daemonExitError(child, log_path)
    if (Date.now() >= deadline) return false
    if (!child) {
      await sleep(READY_STEP_MS)
      continue
    }
    const exited = await Promise.race([
      child.exited.then(() => true),
      sleep(READY_STEP_MS).then(() => false)
    ])
    if (exited) throw await daemonExitError(child, log_path)
  }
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

// Normalizes a control-plane endpoint value into its argv text. An empty
// array or blank-only text counts as absent so every caller agrees on what
// "provided" means.
const pdEndpointText = (pd_endpoint_li) => {
    const text = Array.isArray(pd_endpoint_li)
      ? pd_endpoint_li.join(',')
      : pd_endpoint_li
    return typeof text === 'string' && text.trim() === '' ? undefined : text
  },
  configText = (config) =>
    typeof config === 'string' && config.trim() === '' ? undefined : config

// Argument vector for one owned anydbd listener. Every engine is disabled
// except the target so concurrent runs never collide on the default ports.
// A real (non-mock) daemon needs a TiKV control plane, and MariaDB has no
// real-cluster adapter yet, so both cases fail before spawning.
export const daemonArgv = (
  bin,
  host,
  port,
  engine = ENGINE_DEFAULT,
  mock = true,
  { pd_endpoint_li, config } = {}
) => {
  const { listen } = engineMeta(engine),
    pd_text = pdEndpointText(pd_endpoint_li),
    config_text = configText(config),
    has_pd = pd_text !== undefined,
    has_config = config_text !== undefined
  if (!mock && engine === 'mariadb')
    throw new Error(
      'mariadb requires --mock; the real-cluster adapter is not implemented'
    )
  if (!mock && !has_pd && !has_config)
    throw new Error('a non-mock anydbd requires --pd-endpoint-li or --config')
  const arg_li = [bin]
  arg_li.push(
    listen,
    `${host}:${port}`,
    '--admin-listen',
    `${host}:${adminPort(port)}`
  )
  for (const [name, meta] of Object.entries(ENGINE_META))
    arg_li.push(meta.enabled_flag, name === engine ? 'true' : 'false')
  if (has_pd) arg_li.push('--pd-endpoint-li', pd_text)
  if (has_config) arg_li.push('--config', config_text)
  return arg_li
}

// Command that rebuilds the daemon so a run never validates a stale binary.
export const daemonBuildArgv = (engine = ENGINE_DEFAULT, mock = true) => {
  engineMeta(engine)
  return mock
    ? ['cargo', 'build', '-p', SRV_MOCK_PKG, '--bin', 'anydbd-mock']
    : ['cargo', 'build', '-p', SRV_PKG, '--bin', 'anydbd']
}

// Rebuilds the daemon; only the local mock mode enables the mock feature.
export const daemonBuild = async ({
  engine = ENGINE_DEFAULT,
  mock = true
} = {}) => {
  console.log(mock ? 'building anydbd-mock' : 'building anydbd')
  const arg_li = daemonBuildArgv(engine, mock),
    child = Bun.spawn(arg_li, {
      cwd: ANYDB_DIR,
      stdout: 'inherit',
      stderr: 'inherit'
    }),
    code = await child.exited
  if (code !== 0)
    throw new Error(`${arg_li.join(' ')} failed with exit code ${code}`)
  return code
}

// Starts one owned anydbd and returns the child handle and log file.
export const daemonStart = ({
  bin,
  host = DEFAULT_HOST,
  port,
  password = DEFAULT_PASSWORD,
  engine = ENGINE_DEFAULT,
  mock = true,
  pd_endpoint_li,
  config,
  log_path = join(tmpdir(), `anydbd-${process.pid}-${port}.log`),
  truncate = true
}) => {
  const meta = engineMeta(engine),
    // Validates the non-mock control plane and MariaDB support before any
    // log file or child process exists.
    resolved_bin = bin ?? (mock ? DEFAULT_MOCK_BIN : DEFAULT_BIN),
    arg_li = daemonArgv(resolved_bin, host, port, engine, mock, {
      pd_endpoint_li,
      config
    })
  if (truncate) writeFileSync(log_path, '')
  const log_fd = openSync(log_path, 'a')
  let child
  try {
    child = Bun.spawn(arg_li, {
      cwd: ANYDB_DIR,
      // The caller already resolved --password and the engine variable, so
      // the daemon must see exactly that value.
      env: { ...process.env, [meta.password_env]: password },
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
  // A repeated signal must not run the shutdown cleanup twice.
  let stopping = false
  const stop = async (code) => {
      if (stopping) return
      stopping = true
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
    }),
    meta = engineMeta(values.engine ?? ENGINE_DEFAULT)
  if (values['no-mock']) {
    if (values.mock === true)
      throw new Error('--mock cannot be combined with --no-mock')
    // Fold the negation into the single boolean every consumer reads.
    values.mock = false
  }
  // The engine port applies only when the runner keeps the shared --port
  // option, so an engine-neutral caller can still leave it unset.
  if (values.port === undefined && option.port === undefined)
    values.port = meta.port
  return values
}

// Resolves the probe endpoint and the build/start intent. `start` decides
// whether a local daemon is spawned, so `build` only applies to such runs.
export const configResolve = (opt, env = process.env) => {
  const engine = opt.engine ?? ENGINE_DEFAULT,
    meta = engineMeta(engine),
    dsn = opt.dsn ?? env.ANYDB_DSN,
    external = dsn !== undefined,
    no_start = opt['no-start'] === true,
    // optParse folds --no-mock into mock=false, so any defined value or an
    // explicit --no-mock means the caller requested a local launch mode.
    mock_requested = opt.mock !== undefined || opt['no-mock'] === true,
    // An external cluster owns its process, so mock never applies there.
    mock = opt.mock ?? !external,
    // Blank flags and environment values count as absent, matching daemonArgv.
    pd_endpoint_li =
      pdEndpointText(opt['pd-endpoint-li']) ??
      pdEndpointText(env.ANYDB_PD_ENDPOINT_LI),
    config = configText(opt.config) ?? configText(env.ANYDB_CONFIG)
  if (mock_requested && external)
    throw new Error(
      '--mock and --no-mock cannot be combined with --dsn or ANYDB_DSN; ' +
        'the external cluster owns its process'
    )
  if (mock_requested && no_start)
    throw new Error(
      '--mock and --no-mock cannot be combined with --no-start; ' +
        'the reused listener owns its process'
    )
  const endpoint = external
      ? dsnEndpoint(dsn, engine)
      : { host: opt.host ?? DEFAULT_HOST, port: opt.port ?? meta.port },
    start = !no_start && !external
  // Only a locally owned, non-mock MariaDB launch is unsupported: an external
  // DSN or a reused listener owns the server and needs no local adapter.
  if (start && engine === 'mariadb' && !mock)
    throw new Error(
      'mariadb requires --mock; the real-cluster adapter is not implemented'
    )
  if (start && !mock && pd_endpoint_li === undefined && config === undefined)
    throw new Error('a non-mock anydbd requires --pd-endpoint-li or --config')
  return {
    engine,
    host: endpoint.host,
    port: endpoint.port,
    dsn,
    external,
    start,
    build: start && !opt['no-build'],
    mock: start && mock,
    pd_endpoint_li,
    config,
    // Explicit --password wins over the engine variable, then the default.
    password: opt.password ?? env[meta.password_env] ?? DEFAULT_PASSWORD,
    bin:
      opt.bin ??
      env.ANYDBD_BIN ??
      (mock ? DEFAULT_MOCK_BIN : DEFAULT_BIN)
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
  bin,
  build = true,
  start = true,
  password = DEFAULT_PASSWORD,
  engine = ENGINE_DEFAULT,
  mock = true,
  pd_endpoint_li,
  config,
  log_path
}) => {
  engineMeta(engine)
  const resolved_bin = bin ?? (mock ? DEFAULT_MOCK_BIN : DEFAULT_BIN),
    running = await listening(host, port)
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
  if (build) await daemonBuild({ engine, mock })
  if (await listening(host, port))
    throw new Error(`${host}:${port} became occupied while building`)
  console.log(`starting ${resolved_bin} on ${host}:${port}`)
  const daemon = daemonStart({
    bin: resolved_bin,
    host,
    port,
    password,
    engine,
    mock,
    pd_endpoint_li,
    config,
    log_path
  })
  try {
    if (
      !(await waitReady(
        host,
        port,
        READY_TIMEOUT_MS,
        daemon.child,
        daemon.log_path
      ))
    )
      throw new Error(`anydbd did not become ready; see ${daemon.log_path}`)
  } catch (error) {
    await daemonStop(daemon)
    throw error
  }
  return { daemon, log_path: daemon.log_path }
}
