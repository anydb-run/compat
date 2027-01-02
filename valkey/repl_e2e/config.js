// Pure configuration of the bidirectional PSYNC2 replication E2E.
//
// Everything here is side-effect free so `config.test.js` can validate the
// argument space without Docker, a daemon or a network. The runner supplies the
// free-port allocator and the process environment.

import { dsnParse } from '../../lib/daemon.js'

export const VALKEY_IMAGE = 'valkey/valkey:9.2.2',
  CONTAINER_PRIMARY = 'anydb-repl-e2e-primary',
  CONTAINER_REPLICA = 'anydb-repl-e2e-replica'
const DEFAULT_HOST = '127.0.0.1',
  DEFAULT_PASSWORD = 'secret',
  MAX_PORT = 65535,
  CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/
// Parsed configuration slots. Callers destructure by name, never by literal
// position, so adding a field never shifts an existing one.
export const CFG_HOST = 0,
  CFG_ANYDB_PORT = 1,
  CFG_VALKEY_PORT = 2,
  CFG_CONFIG = 3,
  CFG_PASSWORD = 4,
  CFG_BUILD = 5,
  CFG_JSON = 6,
  CFG_EXTERNAL = 7,
  CFG_DSN = 8,
  CFG_ANNOUNCE_HOST = 9,
  CFG_REPLICA_PEER_HOST = 10

// Parses one TCP port argument, rejecting empty, fractional and out-of-range
// values before any socket is opened.
export const portParse = (name, raw) => {
  const text = typeof raw === 'number' ? String(raw) : String(raw ?? '').trim()
  if (text === '') throw new Error(`--${name} must be a TCP port, got an empty value`)
  const port = Number(text)
  if (!Number.isInteger(port) || port < 1 || port > MAX_PORT)
    throw new Error(`--${name} must be an integer in 1..${MAX_PORT}, got ${text}`)
  return port
}

// Validates one Docker container name used for idempotent cleanup.
export const containerCheck = (name) => {
  if (!CONTAINER_RE.test(name)) throw new Error(`invalid container name ${JSON.stringify(name)}`)
  return name
}

// Returns the first non-blank text, matching how the daemon treats empty flags.
const textPick = (...text_li) => {
  for (const text of text_li) if (typeof text === 'string' && text.trim() !== '') return text.trim()
  return undefined
}

// Splits the authority of one engine URI into host and port.
//
// Only the fields the E2E needs are extracted; a missing port stays undefined
// so the caller can demand an explicit `--port`.
const dsnTargetParse = (dsn) => {
  const match = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^:/,]+)(?::(\d+))?/.exec(
    String(dsn ?? '')
  )
  if (match === null) throw new Error(`invalid DSN ${JSON.stringify(dsn)}`)
  return [match[1].replace(/^\[|\]$/g, ''), match[2] === undefined ? undefined : Number(match[2])]
}

// Resolves the endpoint, credentials and lifecycle intent of one run.
//
// `value` is the object returned by `node:util` `parseArgs`; `free_port` is
// injected so the caller owns the actual port allocation. The result is a flat
// tuple indexed by the `CFG_*` constants.
export const cfgResolve = (value = {}, env = {}, free_port) => {
  const dsn = textPick(value.dsn, env.ANYDB_DSN),
    external = dsn !== undefined,
    [dsn_host, dsn_port] = external ? dsnTargetParse(dsn) : [undefined, undefined],
    host = textPick(value.host, env.ANYDBD_HOST) ?? dsn_host ?? DEFAULT_HOST,
    fallback_password =
      textPick(
        value.password,
        env.ANYDB_VALKEY_PASSWORD,
        env.ANYDB_INIT_PASSWORD,
        env.ANYDB_PASSWORD
      ) ?? DEFAULT_PASSWORD,
    parsed = external ? dsnParse(dsn, { password: fallback_password }, 'valkey') : null,
    password = textPick(value.password) ?? parsed?.password ?? fallback_password,
    config = textPick(value.config, env.ANYDB_CONFIG, env.ANYDB_CONF_DIR),
    announce_host = textPick(value['announce-host'], env.ANYDB_REPL_ANNOUNCE_HOST) ?? host,
    replica_peer_host = textPick(value['replica-peer-host'], env.ANYDB_REPLICA_PEER_HOST) ?? host,
    anydb_port =
      value.port !== undefined
        ? portParse('port', value.port)
        : dsn_port !== undefined
          ? portParse('port', dsn_port)
          : portParse('port', free_port(host)),
    valkey_port =
      value['repl-port'] !== undefined
        ? portParse('repl-port', value['repl-port'])
        : portParse('repl-port', free_port(host))
  if (anydb_port === valkey_port)
    throw new Error(
      `the anydbd port ${anydb_port} must differ from the valkey-server port ${valkey_port}`
    )
  return [
    host,
    anydb_port,
    valkey_port,
    config,
    password,
    value['no-build'] !== true,
    value.json === true,
    external,
    dsn,
    announce_host,
    replica_peer_host
  ]
}

// Reports whether both required local images are present.
//
// The suite never pulls at run time: a missing image is a hard failure with the
// exact pre-pull command, so a network outage can never look like a skipped
// test or a single-node success.
export const imageCheck = (image, present) => {
  if (!present)
    throw new Error(`docker image ${image} is not present; pre-pull it with: docker pull ${image}`)
  return image
}

// Builds the IPv4 loopback address of one port.
export const endpointText = (host, port) => `${host}:${port}`
