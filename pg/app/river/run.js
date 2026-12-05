#!/usr/bin/env -S bun --no-env-file
// Builds anydbd, starts a deterministic mock instance when needed, then runs
// the River job queue E2E suite.
//
// Usage:
//   bun pg/app/river/run.js
//   bun pg/app/river/run.js --no-build
//   bun pg/app/river/run.js --no-start --no-build
//   bun pg/app/river/run.js --dsn "host=127.0.0.1 port=5432 user=anydb password=secret dbname=anydb"

import { closeSync, openSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import {
  DEFAULT_DB,
  DEFAULT_HOST,
  DEFAULT_PASSWORD,
  DEFAULT_PORT,
  DEFAULT_SCHEMA,
  DEFAULT_TIMEOUT,
  DEFAULT_USER,
  daemonArgv,
  dsnBuild,
  suiteArgv
} from './config.js'

const DIR = import.meta.dirname,
  REPO_ROOT = join(DIR, '..', '..', '..', '..'),
  ANYDB_DIR = join(REPO_ROOT, 'anydb'),
  DEFAULT_BIN = join(ANYDB_DIR, 'target', 'debug', 'anydbd'),
  READY_TIMEOUT_MS = 30_000,
  READY_STEP_MS = 200

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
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
  waitReady = async (host, port) => {
    const deadline = Date.now() + READY_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (await listening(host, port)) return true
      await sleep(READY_STEP_MS)
    }
    return false
  },
  runInherit = async (argv, cwd) => {
    const child = Bun.spawn(argv, { cwd, stdout: 'inherit', stderr: 'inherit' })
    return child.exited
  },
  buildDaemon = async () => {
    console.log('building anydbd')
    return runInherit(['cargo', 'build', '-p', 'anydb_srv'], ANYDB_DIR)
  },
  startDaemon = (bin, host, port) => {
    const log = join(tmpdir(), 'anydb-river-anydbd.log'),
      log_fd = openSync(log, 'a'),
      child = Bun.spawn(daemonArgv(bin, host, port), {
        cwd: ANYDB_DIR,
        env: {
          ...process.env,
          ANYDB_PASSWORD: process.env.ANYDB_PASSWORD ?? DEFAULT_PASSWORD
        },
        stdout: log_fd,
        stderr: log_fd
      })
    return { child, log, log_fd }
  },
  stopDaemon = async (daemon) => {
    daemon.child.kill()
    await daemon.child.exited
    closeSync(daemon.log_fd)
  },
  parse = () => {
    const { values } = parseArgs({
      args: Bun.argv.slice(2),
      options: {
        dsn: { type: 'string' },
        host: { type: 'string', default: DEFAULT_HOST },
        port: { type: 'string', default: DEFAULT_PORT },
        db: { type: 'string', default: DEFAULT_DB },
        user: { type: 'string', default: DEFAULT_USER },
        password: { type: 'string', default: DEFAULT_PASSWORD },
        schema: { type: 'string', default: DEFAULT_SCHEMA },
        timeout: { type: 'string', default: DEFAULT_TIMEOUT },
        bin: { type: 'string' },
        go: { type: 'string', default: 'go' },
        keep: { type: 'boolean', default: false },
        'no-build': { type: 'boolean', default: false },
        'no-start': { type: 'boolean', default: false },
        help: { type: 'boolean', default: false }
      },
      strict: true
    })
    return values
  },
  help = () => {
    console.log(`River job queue E2E suite

Options:
  --dsn <dsn>        external anydbd connection string; skips build and start
  --host <host>      mock listener host (default: 127.0.0.1)
  --port <port>      PostgreSQL port (default: 5432)
  --db <db>          database name (default: anydb)
  --user <user>      login role (default: anydb)
  --password <pass>  login password (default: secret)
  --schema <name>    isolated River schema (default: river_e2e)
  --timeout <dur>    suite timeout (default: 2m)
  --bin <path>       anydbd binary (default: anydb/target/debug/anydbd)
  --go <path>        Go launcher (default: go)
  --keep             keep the isolated schema after the run
  --no-build         reuse the existing anydbd binary
  --no-start         connect to an already running anydbd
  --help             show this help
`)
  },
  main = async () => {
    const argv = parse()
    if (argv.help) {
      help()
      return 0
    }
    const external =
        argv.dsn !== undefined || process.env.ANYDB_DSN !== undefined,
      dsn =
        argv.dsn ??
        process.env.ANYDB_DSN ??
        dsnBuild(argv.host, argv.port, argv.db, argv.user, argv.password),
      bin = argv.bin ?? process.env.ANYDBD_BIN ?? DEFAULT_BIN,
      start = !external && !argv['no-start'],
      running = await listening(argv.host, argv.port)

    if (start && running) {
      console.error(
        `${argv.host}:${argv.port} already serves a daemon; pass --no-start to reuse it, ` +
          `--dsn for an external cluster, or --port for another endpoint`
      )
      return 1
    }
    if (!start && !external && !running) {
      console.error(`no anydbd listening on ${argv.host}:${argv.port}`)
      return 1
    }
    let daemon = null
    if (start) {
      if (!argv['no-build'] && (await buildDaemon()) !== 0) return 1
      console.log(`starting ${bin} on ${argv.host}:${argv.port}`)
      daemon = startDaemon(bin, argv.host, argv.port)
      if (!(await waitReady(argv.host, argv.port))) {
        console.error(`anydbd did not become ready; see ${daemon.log}`)
        await stopDaemon(daemon)
        return 1
      }
    }

    const arg_li = suiteArgv(dsn, argv.schema, argv.timeout, argv.keep),
      code = await runInherit([argv.go, 'run', ...arg_li], DIR)

    if (daemon) await stopDaemon(daemon)
    return code
  }

process.exit(await main())
