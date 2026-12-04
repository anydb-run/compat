#!/usr/bin/env -S bun --no-env-file
// Starts a mock anydbd when needed and runs the psycopg 3 wire suite.
//
// Usage:
//   bun pg/psycopg/run.js
//   bun pg/psycopg/run.js --build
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

// Returns the directory that contains the importable `psycopg` package. The
// reference checkout nests the package under `psycopg/psycopg`; a pip source
// tree keeps it at the repository root. Both layouts are supported.
const psycopgDir = () => {
    const env = process.env.PSYCOPG_PATH
    if (env) return env
    const outer = join(REPO_ROOT, 'ref', 'eco', 'app', 'psycopg'),
      inner = join(outer, 'psycopg')
    return existsSync(join(inner, 'psycopg', '__init__.py')) ? inner : outer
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
  // Builds the daemon unless an explicit binary is supplied.
  buildDaemon = async (bin, force) => {
    if (!force && existsSync(bin)) return
    console.log('building anydbd')
    await $`cargo build -p anydb_srv`.cwd(ANYDB_DIR)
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
  parse = () => {
    const { values } = parseArgs({
      args: Bun.argv.slice(2),
      options: {
        dsn: { type: 'string' },
        host: { type: 'string', default: DEFAULT_HOST },
        port: { type: 'string', default: DEFAULT_PORT },
        bin: { type: 'string' },
        python: { type: 'string' },
        build: { type: 'boolean', default: false },
        'no-start': { type: 'boolean', default: false },
        help: { type: 'boolean', default: false }
      },
      strict: true
    })
    return values
  },
  help = () => {
    console.log(`psycopg 3 wire suite

Options:
  --dsn <dsn>      connection string (default: mock anydbd on 127.0.0.1:5432)
  --host <host>    mock listener host (default: 127.0.0.1)
  --port <port>    mock listener port (default: 5432)
  --bin <path>     anydbd binary (default: anydb/target/debug/anydbd)
  --python <path>  Python interpreter (default: python3)
  --build          rebuild anydbd before starting it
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
    const host = argv.host,
      port = argv.port,
      bin = argv.bin ?? process.env.ANYDBD_BIN ?? DEFAULT_BIN,
      python = argv.python ?? process.env.PSYCOPG_PYTHON ?? 'python3',
      dsn =
        argv.dsn ??
        process.env.ANYDB_DSN ??
        `host=${host} port=${port} user=${DEFAULT_USER} password=${DEFAULT_PASSWORD} dbname=${DEFAULT_DB}`,
      running = await listening(host, port)
    let daemon = null

    if (!running) {
      if (argv['no-start']) {
        console.error(`no anydbd listening on ${host}:${port}`)
        return 1
      }
      await buildDaemon(bin, argv.build)
      console.log(`starting ${bin} on ${host}:${port}`)
      daemon = startDaemon(bin, host, port)
      if (!(await waitReady(host, port))) {
        console.error(`anydbd did not become ready; see ${daemon.log}`)
        daemon.child.kill()
        await daemon.child.exited
        closeSync(daemon.log_fd)
        return 1
      }
    }

    const pyPath = psycopgDir(),
      existing = process.env.PYTHONPATH,
      child = Bun.spawn([python, SUITE], {
        cwd: DIR,
        env: {
          ...process.env,
          ANYDB_DSN: dsn,
          PYTHONPATH: existing ? `${pyPath}:${existing}` : pyPath
        },
        stdout: 'inherit',
        stderr: 'inherit'
      }),
      code = await child.exited

    if (daemon) {
      daemon.child.kill()
      await daemon.child.exited
      closeSync(daemon.log_fd)
    }
    return code
  }

process.exit(await main())
