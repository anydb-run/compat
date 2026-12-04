#!/usr/bin/env -S bun --no-env-file
// Starts a mock anydbd when needed and runs the pgjdbc wire suite.
//
// Usage:
//   bun pg/pgjdbc/run.js
//   bun pg/pgjdbc/run.js --build
//   bun pg/pgjdbc/run.js --no-start --host 10.0.0.5 --port 5432
//   bun pg/pgjdbc/run.js --jar /path/to/postgresql-42.7.15.jar

import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import {
  DEFAULT_DB,
  DEFAULT_HOST,
  DEFAULT_PASSWORD,
  DEFAULT_PORT,
  DEFAULT_USER,
  JAR_NAME,
  JAR_SHA256,
  JAR_URL,
  SUITE_CLASS,
  daemonArgv,
  jdbcEnv,
  jarCandidateList
} from './config.js'

const DIR = import.meta.dirname,
  REPO_ROOT = join(DIR, '..', '..', '..'),
  ANYDB_DIR = join(REPO_ROOT, 'anydb'),
  DEFAULT_BIN = join(ANYDB_DIR, 'target', 'debug', 'anydbd'),
  READY_TIMEOUT_MS = 30_000,
  READY_STEP_MS = 200,
  SUITE = join(DIR, SUITE_CLASS + '.java')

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
  runInherit = async (argv, cwd, env) => {
    const child = Bun.spawn(argv, {
      cwd,
      env: env ?? process.env,
      stdout: 'inherit',
      stderr: 'inherit'
    })
    return child.exited
  },
  buildDaemon = async () => {
    console.log('building anydbd')
    return runInherit(['cargo', 'build', '-p', 'anydb_srv'], ANYDB_DIR)
  },
  startDaemon = (bin, host, port) => {
    const log = join(tmpdir(), 'anydb-pgjdbc-anydbd.log'),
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
  sha256 = async (path) => {
    const bytes = await Bun.file(path).arrayBuffer(),
      hasher = new Bun.CryptoHasher('sha256')
    hasher.update(bytes)
    return hasher.digest('hex')
  },
  downloadJar = async (target) => {
    console.log('downloading ' + JAR_URL)
    const response = await fetch(JAR_URL)
    if (!response.ok) {
      throw new Error('cannot download ' + JAR_URL + ': ' + response.status)
    }
    mkdirSync(dirname(target), { recursive: true })
    await Bun.write(target, response)
    const digest = await sha256(target)
    if (digest !== JAR_SHA256) {
      throw new Error('jar checksum mismatch: ' + digest)
    }
    return target
  },
  jarResolve = async (dir, explicit_li) => {
    for (const path of jarCandidateList(dir, REPO_ROOT, explicit_li)) {
      if (existsSync(path)) return path
    }
    return downloadJar(join(dir, 'lib', JAR_NAME))
  },
  compile = (jar, out_dir) =>
    runInherit(
      [
        'javac',
        '-encoding',
        'UTF-8',
        '-cp',
        jar,
        '-d',
        out_dir,
        SUITE
      ],
      DIR
    ),
  parse = () => {
    const { values } = parseArgs({
      args: Bun.argv.slice(2),
      options: {
        host: { type: 'string', default: DEFAULT_HOST },
        port: { type: 'string', default: DEFAULT_PORT },
        db: { type: 'string', default: DEFAULT_DB },
        user: { type: 'string', default: DEFAULT_USER },
        password: { type: 'string', default: DEFAULT_PASSWORD },
        bin: { type: 'string' },
        jar: { type: 'string' },
        java: { type: 'string', default: 'java' },
        build: { type: 'boolean', default: false },
        'no-build': { type: 'boolean', default: false },
        'no-start': { type: 'boolean', default: false },
        help: { type: 'boolean', default: false }
      },
      strict: true
    })
    return values
  },
  help = () => {
    console.log(`pgjdbc wire suite

Options:
  --host <host>        anydbd address (default: 127.0.0.1)
  --port <port>        PostgreSQL port (default: 5432)
  --db <db>            database name (default: anydb)
  --user <user>        login role (default: anydb)
  --password <pass>    login password (default: secret)
  --bin <path>         anydbd binary (default: anydb/target/debug/anydbd)
  --jar <path>         pgjdbc driver jar (default: cached ${JAR_NAME})
  --java <path>        Java launcher (default: java)
  --build              rebuild anydbd before starting it
  --no-build           reuse the existing anydbd binary
  --no-start           connect to an already running anydbd
  --help               show this help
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
      explicit_li = [argv.jar, process.env.PGJDBC_JAR].filter(Boolean),
      jar = await jarResolve(DIR, explicit_li),
      running = await listening(host, port)
    let daemon = null

    if (!running) {
      if (argv['no-start']) {
        console.error(`no anydbd listening on ${host}:${port}`)
        return 1
      }
      if (argv['no-build'] && !existsSync(bin)) {
        console.error(`anydbd binary not found: ${bin}`)
        return 1
      }
      if (!argv['no-build']) {
        if ((await buildDaemon()) !== 0) return 1
      }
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

    const out_dir = mkdtempSync(join(tmpdir(), 'anydb-pgjdbc-classes-'))
    try {
      if ((await compile(jar, out_dir)) !== 0) return 1
      const code = await runInherit(
        [argv.java, '-cp', out_dir + ':' + jar, SUITE_CLASS],
        DIR,
        {
          ...process.env,
          ...jdbcEnv(host, port, argv.db, argv.user, argv.password)
        }
      )
      return code
    } finally {
      rmSync(out_dir, { recursive: true, force: true })
      if (daemon) {
        daemon.child.kill()
        await daemon.child.exited
        closeSync(daemon.log_fd)
      }
    }
  }

process.exit(await main())
