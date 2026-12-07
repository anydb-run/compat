#!/usr/bin/env -S bun --no-env-file
// Starts a mock anydbd when needed and runs the pgjdbc wire suite.
//
// Usage:
//   bun pg/pgjdbc/run.js
//   bun pg/pgjdbc/run.js --no-build
//   bun pg/pgjdbc/run.js --no-start --host 10.0.0.5 --port 5432
//   bun pg/pgjdbc/run.js --jar /path/to/postgresql-42.7.15.jar

import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  DEFAULT_DB,
  DEFAULT_PASSWORD,
  DEFAULT_USER,
  REPO_ROOT,
  configResolve,
  daemonEnsure,
  daemonSignalBind,
  daemonStop,
  optParse
} from '../../lib/daemon.js'
import {
  JAR_NAME,
  JAR_SHA256,
  JAR_URL,
  SUITE_CLASS,
  jdbcEnv,
  jarCandidateList
} from './config.js'

const DIR = import.meta.dirname,
  SUITE = join(DIR, SUITE_CLASS + '.java')

const runInherit = async (argv, cwd, env) => {
    const child = Bun.spawn(argv, {
      cwd,
      env: env ?? process.env,
      stdout: 'inherit',
      stderr: 'inherit'
    })
    return child.exited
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
      ['javac', '-encoding', 'UTF-8', '-cp', jar, '-d', out_dir, SUITE],
      DIR
    )

export const parse = (arg_li = Bun.argv.slice(2)) =>
  optParse(
    {
      db: { type: 'string', default: DEFAULT_DB },
      user: { type: 'string', default: DEFAULT_USER },
      password: { type: 'string', default: DEFAULT_PASSWORD },
      jar: { type: 'string' },
      java: { type: 'string', default: 'java' }
    },
    arg_li
  )

const help = () => {
  console.log(`pgjdbc wire suite

Options:
  --dsn <dsn>          external connection string; skips build and start
  --host <host>        anydbd address (default: 127.0.0.1)
  --port <port>        PostgreSQL port (default: 5432)
  --db <db>            database name (default: anydb)
  --user <user>        login role (default: anydb)
  --password <pass>    login password (default: secret)
  --bin <path>         anydbd binary (default: anydb/target/debug/anydbd)
  --jar <path>         pgjdbc driver jar (default: cached ${JAR_NAME})
  --java <path>        Java launcher (default: java)
  --no-build           reuse the existing anydbd binary
  --no-start           connect to an already running anydbd
  --help               show this help
`)
}

const main = async () => {
  const argv = parse()
  if (argv.help) {
    help()
    return 0
  }
  const cfg = configResolve(argv),
    explicit_li = [argv.jar, process.env.PGJDBC_JAR].filter(Boolean),
    jar = await jarResolve(DIR, explicit_li)
  let daemon = null,
    out_dir = ''
  const unbind = daemonSignalBind(() => daemon)
  try {
    daemon = (
      await daemonEnsure({
        host: cfg.host,
        port: cfg.port,
        bin: cfg.bin,
        build: cfg.build,
        start: cfg.start,
        password: argv.password
      })
    ).daemon
    out_dir = mkdtempSync(join(tmpdir(), 'anydb-pgjdbc-classes-'))
    if ((await compile(jar, out_dir)) !== 0) return 1
    return await runInherit(
      [argv.java, '-cp', out_dir + ':' + jar, SUITE_CLASS],
      DIR,
      {
        ...process.env,
        ...jdbcEnv(cfg.host, cfg.port, argv.db, argv.user, argv.password)
      }
    )
  } catch (error) {
    console.error(error.message)
    return 1
  } finally {
    unbind()
    await daemonStop(daemon)
    if (out_dir) rmSync(out_dir, { recursive: true, force: true })
  }
}

process.exit(await main())
