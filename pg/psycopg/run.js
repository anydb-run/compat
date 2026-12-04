#!/usr/bin/env -S bun --no-env-file
// Builds anydbd, starts a standalone mock instance when needed, then runs the
// psycopg 3 wire suite.
//
// Two deployment modes:
//
// - Standalone mock (default): `bun pg/psycopg/run.js` rebuilds
//   `anydb_srv` and starts `anydbd --mock` on `--host:--port`. The mock
//   backend is deterministic and needs no TiKV cluster.
// - External cluster: pass `--dsn` (or set `ANYDB_DSN`) for an anydbd that
//   already runs against TiKV. No local build or process is started; the
//   caller owns daemon freshness, and the readiness probe targets the host
//   and port carried by the connection string.
//
// Usage:
//   bun pg/psycopg/run.js
//   bun pg/psycopg/run.js --no-build
//   bun pg/psycopg/run.js --no-start --no-build
//   bun pg/psycopg/run.js --dsn "host=127.0.0.1 port=5432 user=anydb password=secret dbname=anydb"

import { closeSync, existsSync, openSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { $ } from 'zx'

const DIR = import.meta.dirname,
  REPO_ROOT = join(DIR, '..', '..', '..'),
  ANYDB_DIR = join(REPO_ROOT, 'anydb'),
  DEFAULT_BIN = join(ANYDB_DIR, 'target', 'debug', 'anydbd'),
  DEFAULT_HOST = '127.0.0.1',
  DEFAULT_PORT = '5432',
  DEFAULT_USER = 'anydb',
  DEFAULT_PASSWORD = 'secret',
  DEFAULT_DB = 'anydb',
  READY_TIMEOUT_MS = 30_000,
  READY_STEP_MS = 200,
  SUITE = join(DIR, 'suite.py')

// Builds the connection string used by the standalone mock instance.
export const defaultDsn = (host, port) =>
  `host=${host} port=${port} user=${DEFAULT_USER} password=${DEFAULT_PASSWORD} dbname=${DEFAULT_DB}`

// Splits a libpq keyword/value connection string into ordered key/value
// pairs. Single quotes group a value and a backslash escapes the next
// character, matching the libpq connection-string grammar.
const dsnPairParse = (dsn) => {
  const pair_li = []
  let key = '',
    val = '',
    has_val = false,
    quoted = false
  for (let i = 0; i < dsn.length; ++i) {
    const ch = dsn[i]
    if (quoted) {
      if (ch === '\\' && i + 1 < dsn.length) val += dsn[++i]
      else if (ch === "'") quoted = false
      else val += ch
    } else if (ch === "'") {
      has_val = quoted = true
    } else if (ch === '=' && !has_val) {
      has_val = true
    } else if (/\s/.test(ch)) {
      if (key) pair_li.push([key, has_val ? val : ''])
      key = val = ''
      has_val = false
    } else if (has_val && ch === '\\' && i + 1 < dsn.length) {
      val += dsn[++i]
    } else if (has_val) {
      val += ch
    } else {
      key += ch
    }
  }
  if (key) pair_li.push([key, has_val ? val : ''])
  return pair_li
}

// Resolves the TCP endpoint the readiness probe must reach. Both libpq
// keyword/value strings (`host=... port=...`) and PostgreSQL URIs
// (`postgresql://[user[:pass]@]host[:port][/db]`) are accepted. Missing host
// or port falls back to the local defaults.
export const dsnEndpoint = (dsn) => {
  if (/^postgres(ql)?:\/\//.test(dsn)) {
    const authority = dsn.slice(dsn.indexOf('://') + 3).split(/[/?#]/, 1)[0],
      first = authority.split(',', 1)[0],
      at = first.lastIndexOf('@'),
      target = at < 0 ? first : first.slice(at + 1)
    if (target.startsWith('[')) {
      const end = target.indexOf(']'),
        host = target.slice(1, end),
        port = target.slice(end + 1).replace(/^:/, '')
      return { host: host || DEFAULT_HOST, port: port || DEFAULT_PORT }
    }
    const colon = target.lastIndexOf(':'),
      host = colon < 0 ? target : target.slice(0, colon),
      port = colon < 0 ? '' : target.slice(colon + 1)
    return { host: host || DEFAULT_HOST, port: port || DEFAULT_PORT }
  }
  const pair_li = dsnPairParse(dsn),
    host = pair_li.find(([k]) => k === 'host')?.[1],
    port = pair_li.find(([k]) => k === 'port')?.[1]
  return { host: host || DEFAULT_HOST, port: port || DEFAULT_PORT }
}

// Returns the directory that contains the importable `psycopg` package. The
// reference checkout nests the package under `psycopg/psycopg`; a pip source
// tree keeps it at the repository root. Both layouts are supported.
export const psycopgDir = (env = process.env) => {
    const path = env.PSYCOPG_PATH
    if (path) return path
    const outer = join(REPO_ROOT, 'ref', 'eco', 'app', 'psycopg'),
      inner = join(outer, 'psycopg')
    return existsSync(join(inner, 'psycopg', '__init__.py')) ? inner : outer
  },
  // Resolves pure runtime configuration from parsed arguments and environment.
  // `start` decides whether a local mock is spawned; `build` therefore only
  // applies to runs that spawn it.
  configResolve = (opt, env = process.env) => {
    const host = opt.host,
      port = opt.port,
      dsn = opt.dsn ?? env.ANYDB_DSN ?? defaultDsn(host, port),
      external = opt.dsn !== undefined || env.ANYDB_DSN !== undefined,
      start = !opt['no-start'] && !external,
      // An external DSN names the daemon to probe; a local run probes the
      // requested listener directly.
      { host: probe_host, port: probe_port } = external
        ? dsnEndpoint(dsn)
        : { host, port }
    return {
      host,
      port,
      dsn,
      external,
      start,
      build: start && !opt['no-build'],
      bin: opt.bin ?? env.ANYDBD_BIN ?? DEFAULT_BIN,
      python: opt.python ?? env.PSYCOPG_PYTHON ?? 'python3',
      probe_host,
      probe_port
    }
  },
  parse = (arg_li = Bun.argv.slice(2)) => {
    const { values: opt } = parseArgs({
      args: arg_li,
      options: {
        dsn: { type: 'string' },
        host: { type: 'string', default: DEFAULT_HOST },
        port: { type: 'string', default: DEFAULT_PORT },
        bin: { type: 'string' },
        python: { type: 'string' },
        'no-build': { type: 'boolean', default: false },
        'no-start': { type: 'boolean', default: false },
        help: { type: 'boolean', default: false }
      },
      strict: true
    })
    return opt
  },
  // Whether a TCP endpoint accepts connections.
  listening = async (host, port) => {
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
  },
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  // Waits until anydbd accepts connections or the deadline expires.
  waitReady = async (host, port) => {
    const deadline = Date.now() + READY_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (await listening(host, port)) return true
      await sleep(READY_STEP_MS)
    }
    return false
  },
  // Rebuilds the daemon so a run never validates a stale binary.
  buildDaemon = async () => {
    console.log('building anydbd')
    await $({ cwd: ANYDB_DIR })`cargo build -p anydb_srv`
  },
  // Starts anydbd on the requested endpoint and returns the child process.
  startDaemon = (bin, host, port) => {
    const log = join(tmpdir(), 'anydb-psycopg-anydbd.log'),
      admin_port = Number(port) < 60000 ? Number(port) + 1000 : 19187,
      log_fd = openSync(log, 'a'),
      child = Bun.spawn(
        [
          bin,
          '--mock',
          '--pg-plain-listen',
          `${host}:${port}`,
          '--admin-listen',
          `${host}:${admin_port}`
        ],
        {
          cwd: ANYDB_DIR,
          env: {
            ...process.env,
            ANYDB_PASSWORD: process.env.ANYDB_PASSWORD ?? DEFAULT_PASSWORD
          },
          stdout: log_fd,
          stderr: log_fd
        }
      )
    return { child, log, log_fd }
  },
  stopDaemon = async (daemon) => {
    daemon.child.kill()
    await daemon.child.exited
    closeSync(daemon.log_fd)
  },
  help = () => {
    console.log(`psycopg 3 wire suite

Standalone mock (default): rebuilds anydbd and starts \`anydbd --mock\`.
The default run refuses an endpoint that already serves another daemon, so
it never validates a process it did not build.
External cluster: pass --dsn for an anydbd already running against TiKV;
run.js then skips both the build and process start, and probes the host and
port carried by the DSN. Reuse an existing local daemon with --no-start.

Options:
  --dsn <dsn>      connection string for an external cluster
                   (default: standalone mock on 127.0.0.1:5432)
  --host <host>    mock listener host (default: 127.0.0.1)
  --port <port>    mock listener port (default: 5432)
  --bin <path>     anydbd binary (default: anydb/target/debug/anydbd)
  --python <path>  Python interpreter (default: python3)
  --no-build       skip the default \`cargo build -p anydb_srv\`
  --no-start       connect to an already running anydbd
  --help           show this help
`)
  },
  main = async () => {
    const argv = parse()
    if (argv.help) {
      help()
      return 0
    }
    const {
        host,
        port,
        dsn,
        external,
        bin,
        python,
        build,
        start,
        probe_host,
        probe_port
      } = configResolve(argv),
      running = await listening(probe_host, probe_port)
    // Reusing an already listening endpoint would test a process run.js did
    // not build, so require the caller to opt in explicitly.
    if (running && start) {
      console.error(
        `${probe_host}:${probe_port} already serves a daemon; pass --no-start to reuse ` +
          `it, --dsn for an external cluster, or --port for another endpoint`
      )
      return 1
    }
    if (!running && !start) {
      console.error(
        external
          ? `no anydbd reachable at ${probe_host}:${probe_port} from the --dsn/ANYDB_DSN endpoint`
          : `no anydbd listening on ${probe_host}:${probe_port}; start one or drop --no-start`
      )
      return 1
    }
    if (build) await buildDaemon()

    let daemon = null
    if (!running) {
      if (await listening(host, port)) {
        console.error(`${host}:${port} became occupied while building`)
        return 1
      }
      console.log(`starting ${bin} on ${host}:${port}`)
      daemon = startDaemon(bin, host, port)
      if (!(await waitReady(host, port))) {
        console.error(`anydbd did not become ready; see ${daemon.log}`)
        await stopDaemon(daemon)
        return 1
      }
    }

    const py_path = psycopgDir(),
      existing = process.env.PYTHONPATH,
      child = Bun.spawn([python, SUITE], {
        cwd: DIR,
        env: {
          ...process.env,
          ANYDB_DSN: dsn,
          PYTHONPATH: existing ? `${py_path}:${existing}` : py_path
        },
        stdout: 'inherit',
        stderr: 'inherit'
      }),
      code = await child.exited

    if (daemon) await stopDaemon(daemon)
    return code
  }

if (import.meta.main) process.exit(await main())
