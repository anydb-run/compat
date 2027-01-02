// Shared anydbd lifecycle and DSN parsing for every compatibility runner.
//
// A runner either owns a freshly built daemon process or probes an endpoint it
// must not touch: `--dsn` / `ANYDB_DSN` selects an external cluster,
// `--no-start` reuses a local listener and `--no-build` keeps the last build.
// Owned processes log to a file and stop on SIGTERM, with SIGKILL after the grace period.

import { closeSync, existsSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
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
    // server initializes that role.
    password_env: 'ANYDB_POSTGRESQL_PASSWORD',
    password_alias_env: 'ANYDB_PG_PASSWORD'
  },
  mariadb: {
    port: '3306',
    listen: '--mariadb-plain-listen',
    enabled_flag: '--mariadb-enabled',
    uri_prefix_li: ['mysql://', 'mariadb://'],
    uri_build: true,
    // MariaDB bootstraps its default role from a dedicated secret.
    password_env: 'ANYDB_MARIADB_PASSWORD'
  },
  oracle: {
    port: '1521',
    listen: '--oracle-plain-listen',
    enabled_flag: '--oracle-enabled',
    uri_prefix_li: ['oracle://'],
    uri_build: true,
    // Oracle logins also resolve org verifiers, so the runner keeps the
    // shared SQL default instead of reading another server variable.
    password_env: 'ANYDB_PASSWORD'
  },
  valkey: {
    port: '6379',
    listen: '--valkey-plain-listen',
    enabled_flag: '--valkey-enabled',
    uri_prefix_li: ['valkey://', 'redis://'],
    uri_build: true,
    // Valkey bootstraps its default org from a dedicated secret the server
    // reads directly.
    password_env: 'ANYDB_VALKEY_PASSWORD'
  },
  s3: {
    port: '9010',
    listen: '--s3-listen',
    enabled_flag: '--s3-enabled',
    uri_prefix_li: ['s3://', 'http://', 'https://'],
    uri_build: true,
    // S3 root credentials bootstrap from the cluster initialization secret.
    password_env: 'ANYDB_INIT_PASSWORD'
  }
}

const resolveRepoRoot = () => {
  const direct = join(import.meta.dirname, '..', '..')
  if (existsSync(join(direct, 'anydb'))) return direct
  const git_marker = join(import.meta.dirname, '..', '.git')
  if (existsSync(git_marker) && statSync(git_marker).isFile()) {
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(git_marker, 'utf8'))
    if (match) {
      const worktree_git = resolve(join(import.meta.dirname, '..'), match[1].trim()),
        marker = `${sep}.git${sep}worktrees${sep}`,
        idx = worktree_git.indexOf(marker)
      if (idx > 0) return dirname(worktree_git.slice(0, idx))
    }
  }
  return direct
}

export const REPO_ROOT = resolveRepoRoot(),
  ANYDB_DIR = join(REPO_ROOT, 'anydb'),
  DEFAULT_BIN = join(ANYDB_DIR, 'target', 'debug', 'anydbd'),
  DEFAULT_HOST = '127.0.0.1',
  ENGINE_DEFAULT = 'pg',
  DEFAULT_PORT = ENGINE_META.pg.port,
  DEFAULT_USER = 'root',
  DEFAULT_PASSWORD = 'secret',
  DEFAULT_DB = 'postgres'

const BIN_PROFILES = ['perf', 'release', 'debug']

// Normalizes optional string env values so blank strings count as absent.
export const cleanEnvText = (raw) => {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed === '' ? undefined : trimmed
}

export const defaultWhich = (name, env = process.env) => {
  const path_env = cleanEnvText(env?.PATH)
  return path_env ? Bun.which(name, { PATH: path_env }) : null
}

// Resolves a default AnyDB binary across explicit bin/target overrides, workspace
// outputs, repo targets, and PATH without silently falling back past ANYDB_BIN_DIR.
export const resolveDefaultBin = (
  name = 'anydbd',
  existsFn = existsSync,
  env = process.env,
  whichFn = defaultWhich,
  options = {}
) => {
  const bin_dir = cleanEnvText(env?.ANYDB_BIN_DIR)
  if (bin_dir !== undefined) return join(bin_dir, name)

  const candidate_li = [
      join(ANYDB_DIR, 'app', 'target', 'debug', name),
      join(ANYDB_DIR, 'target', 'debug', name)
    ],
    cargo_target_dir = cleanEnvText(env?.CARGO_TARGET_DIR)
  if (cargo_target_dir !== undefined) {
    for (const profile of BIN_PROFILES) candidate_li.push(join(cargo_target_dir, profile, name))
  }

  candidate_li.push(
    join(ANYDB_DIR, 'app', 'target', 'perf', name),
    join(ANYDB_DIR, 'app', 'target', 'release', name),
    join(ANYDB_DIR, 'target', 'perf', name),
    join(ANYDB_DIR, 'target', 'release', name)
  )

  for (const profile of BIN_PROFILES) candidate_li.push(join(REPO_ROOT, 'target', profile, name))

  for (const candidate of candidate_li) {
    if (existsFn(candidate)) return candidate
  }

  const from_path = whichFn?.(name, env)
  if (from_path && existsFn(from_path)) return from_path

  return options.fallback ?? join(ANYDB_DIR, 'app', 'target', 'debug', name)
}
const READY_TIMEOUT_MS = 30_000,
  READY_STEP_MS = 100,
  SHUTDOWN_GRACE_MS = 5_000,
  ADMIN_PORT_OFFSET = 1000,
  ADMIN_PORT_FALLBACK = 19187,
  SEVERITY_RE = /\b(ERROR|FATAL|PANIC):/,
  PANIC_RE = /\bpanicked at\b|fatal runtime error|stack overflow|SIGSEGV|SIGABRT|core dumped/
export const URI_SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//,
  URI_DSN_RE = URI_SCHEME_RE
const SRV_PKG = 'anydb_srv',
  // Common lifecycle options every runner merges into its own argument set.
  LIFECYCLE_OPTION = {
    dsn: { type: 'string' },
    engine: { type: 'string', default: ENGINE_DEFAULT },
    host: { type: 'string', default: DEFAULT_HOST },
    // The default port follows --engine, so optParse fills it after parsing.
    port: { type: 'string' },
    password: { type: 'string' },
    config: { type: 'string' },
    bin: { type: 'string' },
    'no-build': { type: 'boolean', default: false },
    'no-start': { type: 'boolean', default: false },
    help: { type: 'boolean', default: false }
  }

// Returns the metadata row of one engine and rejects unknown names loudly.
export const engineMeta = (engine = ENGINE_DEFAULT) => {
  if (Object.hasOwn(ENGINE_META, engine)) return ENGINE_META[engine]
  throw new Error(`unknown engine "${engine}"; expected ${Object.keys(ENGINE_META).join(', ')}`)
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
    while (index < dsn.length && dsn[index] !== '=' && !spaceOf(dsn[index])) key += dsn[index++]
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
    const end = target.indexOf(']')
    if (end < 2)
      throw new Error(`invalid IPv6 host in URI target "${target}": expected non-empty "[...]"`)
    const rest = target.slice(end + 1)
    if (rest !== '' && !rest.startsWith(':'))
      throw new Error(
        `invalid IPv6 port separator in URI target "${target}": expected ":" after "]"`
      )
    return { host: target.slice(1, end), port: rest.slice(1) }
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
    user: param.user ?? decodeURIComponent(colon < 0 ? credential : credential.slice(0, colon)),
    // A missing password stays undefined so dsnParse can fall back; an
    // explicit empty password (`user:@host` or `?password=`) stays ''.
    password:
      param.password ?? (colon < 0 ? undefined : decodeURIComponent(credential.slice(colon + 1))),
    database: param.dbname ?? decodeURIComponent(path)
  }
}

const dsnKeywordParse = (dsn) => {
  const pair_li = dsnPairParse(dsn),
    // libpq keeps the last value of a repeated keyword.
    lastOf = (key) => {
      let found
      for (const [pair_key, value] of pair_li) if (pair_key === key) found = value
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
export const dsnParse = (dsn = '', default_cfg = {}, engine = ENGINE_DEFAULT) => {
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
  uriHost = (host) => (host.includes(':') && !host.startsWith('[') ? `[${host}]` : host)

// Builds the connection string used by the local daemon. PostgreSQL keeps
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
  const auth = user === '' && password === '' ? '' : `${uriPart(user)}:${uriPart(password)}@`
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
export const waitReady = async (host, port, timeout_ms = READY_TIMEOUT_MS, child, log_path) => {
  const deadline = Date.now() + Math.max(timeout_ms, 0)
  for (;;) {
    if (await listening(host, port)) return true
    if (child && child.exitCode !== null) throw await daemonExitError(child, log_path)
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
  return num < 60_000 ? num + ADMIN_PORT_OFFSET : ADMIN_PORT_FALLBACK + (num - 60_000)
}

const configText = (config) =>
  typeof config === 'string' && config.trim() === '' ? undefined : config

// Argument vector for one owned anydbd listener. Every engine is disabled
// except the target so concurrent runs never collide on the default ports.
export const daemonArgv = (bin, host, port, engine = ENGINE_DEFAULT, { config } = {}) => {
  const { listen } = engineMeta(engine),
    config_text = configText(config),
    has_config = config_text !== undefined
  // Bun spawns in the sibling AnyDB checkout, not in the runner directory.
  const arg_li = [bin.includes('/') ? resolve(bin) : bin]
  arg_li.push(
    listen,
    `${uriHost(host)}:${port}`,
    '--admin-listen',
    `${uriHost(host)}:${adminPort(port)}`
  )
  for (const [name, meta] of Object.entries(ENGINE_META))
    arg_li.push(meta.enabled_flag, name === engine ? 'true' : 'false')
  if (has_config) arg_li.push('--conf-dir', resolve(config_text))
  return arg_li
}

// Command that rebuilds the daemon so a run never validates a stale binary.
export const daemonBuildArgv = (engine = ENGINE_DEFAULT) => {
  engineMeta(engine)
  // The daemon belongs to the app workspace. Keep the shared binary location.
  return [
    'cargo',
    'build',
    '-p',
    SRV_PKG,
    '--bin',
    'anydbd',
    '--manifest-path',
    'app/Cargo.toml',
    '--target-dir',
    'target'
  ]
}

export const daemonBuild = async ({ engine = ENGINE_DEFAULT } = {}) => {
  console.log('building anydbd')
  const arg_li = daemonBuildArgv(engine),
    child = Bun.spawn(arg_li, {
      cwd: ANYDB_DIR,
      stdout: 'inherit',
      stderr: 'inherit'
    }),
    code = await child.exited
  if (code !== 0) throw new Error(`${arg_li.join(' ')} failed with exit code ${code}`)
  return code
}

const cleanInitText = (raw) => {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed === '' ? undefined : trimmed
}

// Starts one owned anydbd and returns the child handle and log file.
export const daemonStart = ({
  bin,
  host = DEFAULT_HOST,
  port,
  user,
  password = DEFAULT_PASSWORD,
  engine = ENGINE_DEFAULT,
  config,
  log_path = join(tmpdir(), `anydbd-${process.pid}-${port}.log`),
  truncate = true
}) => {
  const meta = engineMeta(engine),
    resolved_bin = bin ?? DEFAULT_BIN,
    init_user = cleanInitText(user) ?? cleanInitText(process.env.ANYDB_INIT_USER) ?? DEFAULT_USER,
    arg_li = daemonArgv(resolved_bin, host, port, engine, {
      config
    })
  const conf = configText(config)
  if (conf !== undefined && !statSync(conf, { throwIfNoEntry: false })?.isDirectory())
    throw new Error('--config requires a directory containing node.nt')
  if (truncate) writeFileSync(log_path, '')
  const log_fd = openSync(log_path, 'a')
  let child
  try {
    child = Bun.spawn(arg_li, {
      cwd: ANYDB_DIR,
      // Pass ANYDB_INIT_USER / ANYDB_INIT_PASSWORD for every engine so anydbd
      // auto-bootstraps without blocking boot_gate, alongside protocol env vars.
      env: {
        ...process.env,
        ANYDB_INIT_USER: init_user,
        ANYDB_INIT_PASSWORD: password,
        ANYDB_PASSWORD: password,
        [meta.password_env]: password
      },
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
      await Promise.all([...startedDaemonSet].map((daemon) => daemonStop(daemon)))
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

export const daemonLogOffset = (path) => (path && existsSync(path) ? Bun.file(path).size : 0)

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
  // The engine port applies only when the runner keeps the shared --port
  // option, so an engine-neutral caller can still leave it unset.
  if (values.port === undefined && option.port === undefined) values.port = meta.port
  return values
}

// Resolves the probe endpoint and the build/start intent. `start` decides
// whether a local daemon is spawned, so `build` only applies to such runs.
export const configResolve = (
  opt,
  env = process.env,
  existsFn = existsSync,
  whichFn = defaultWhich
) => {
  const engine = opt.engine ?? ENGINE_DEFAULT,
    meta = engineMeta(engine),
    dsn = opt.dsn ?? env.ANYDB_DSN,
    external = dsn !== undefined,
    no_start = opt['no-start'] === true,
    // Blank configuration values count as absent, matching daemonArgv.
    config =
      configText(opt.config) ?? configText(env.ANYDB_CONFIG) ?? configText(env.ANYDB_CONF_DIR)
  const endpoint = external
      ? dsnEndpoint(dsn, engine)
      : { host: opt.host ?? DEFAULT_HOST, port: opt.port ?? meta.port },
    start = !no_start && !external,
    build = start && !opt['no-build'],
    explicit_bin_dir = cleanEnvText(env.ANYDB_BIN_DIR),
    bin =
      opt.bin ??
      env.ANYDBD_BIN ??
      (explicit_bin_dir !== undefined || !build
        ? resolveDefaultBin('anydbd', existsFn, env, whichFn, { fallback: DEFAULT_BIN })
        : DEFAULT_BIN)
  return {
    engine,
    host: endpoint.host,
    port: endpoint.port,
    dsn,
    external,
    start,
    build,
    config,
    // Explicit --password wins over engine variables, ANYDB_INIT_PASSWORD, legacy fallback, then default.
    password:
      opt.password ??
      (meta.password_alias_env ? env[meta.password_alias_env] : undefined) ??
      env[meta.password_env] ??
      env.ANYDB_INIT_PASSWORD ??
      env.ANYDB_PASSWORD ??
      DEFAULT_PASSWORD,
    bin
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
  user,
  password = DEFAULT_PASSWORD,
  engine = ENGINE_DEFAULT,
  config,
  log_path
}) => {
  engineMeta(engine)
  const resolved_bin = bin ?? DEFAULT_BIN,
    running = await listening(host, port)
  if (running && start)
    throw new Error(
      `${host}:${port} already serves a daemon; pass --no-start to reuse it, ` +
        '--dsn for an external cluster, or --port for another endpoint'
    )
  if (!running && !start)
    throw new Error(`no anydbd listening on ${host}:${port}; start one or drop --no-start`)
  if (running) return { daemon: null, log_path }
  if (build) await daemonBuild({ engine })
  if (await listening(host, port)) throw new Error(`${host}:${port} became occupied while building`)
  console.log(`starting ${resolved_bin} on ${host}:${port}`)
  const daemon = daemonStart({
    bin: resolved_bin,
    host,
    port,
    user,
    password,
    engine,
    config,
    log_path
  })
  try {
    if (!(await waitReady(host, port, READY_TIMEOUT_MS, daemon.child, daemon.log_path)))
      throw new Error(`anydbd did not become ready; see ${daemon.log_path}`)
  } catch (error) {
    await daemonStop(daemon)
    throw error
  }
  return { daemon, log_path: daemon.log_path }
}
