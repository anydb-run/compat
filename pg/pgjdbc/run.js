#!/usr/bin/env -S bun --no-env-file
// Starts a TiKV-backed anydbd when needed and runs the pgjdbc wire suite.
//
// Usage:
//   bun pg/pgjdbc/run.js
//   bun pg/pgjdbc/run.js --no-build
//   bun pg/pgjdbc/run.js --no-start --host 10.0.0.5 --port 5432
//   bun pg/pgjdbc/run.js --jar /path/to/postgresql-42.7.15.jar

import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  REPO_ROOT,
  daemonEnsure,
  daemonSignalBind,
  daemonStop
} from '../../lib/daemon.js'
import {
  JAR_NAME,
  JAR_SHA256,
  JAR_URL,
  SUITE_CLASS,
  configResolve,
  jdbcEnv,
  jarCandidateList,
  parse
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
  sha256Of = async (path) => {
    const bytes = await Bun.file(path).arrayBuffer(),
      hasher = new Bun.CryptoHasher('sha256')
    hasher.update(bytes)
    return hasher.digest('hex')
  },
  // Verifies a downloaded artifact before atomically publishing it, so a
  // truncated or tampered file never lands at the cache path.
  jarInstall = async (tmp_path, target, expected_sha) => {
    try {
      const digest = await sha256Of(tmp_path)
      if (digest !== expected_sha) {
        throw new Error('jar checksum mismatch: ' + digest)
      }
      renameSync(tmp_path, target)
      return target
    } catch (error) {
      rmSync(tmp_path, { force: true })
      throw error
    }
  },
  downloadJar = async (target) => {
    console.log('downloading ' + JAR_URL)
    const response = await fetch(JAR_URL)
    if (!response.ok) {
      throw new Error('cannot download ' + JAR_URL + ': ' + response.status)
    }
    mkdirSync(dirname(target), { recursive: true })
    const tmp_path = target + '.' + process.pid + '.tmp'
    try {
      await Bun.write(tmp_path, response)
    } catch (error) {
      rmSync(tmp_path, { force: true })
      throw error
    }
    return jarInstall(tmp_path, target, JAR_SHA256)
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

export { jarInstall, sha256Of }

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
  --pd-endpoint-li <list>  test PD endpoints (or ANYDB_PD_ENDPOINT_LI)
  --config <path>          anydbd configuration (or ANYDB_CONFIG)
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
        pd_endpoint_li: cfg.pd_endpoint_li,
        config: cfg.config,
        host: cfg.host,
        port: cfg.port,
        bin: cfg.bin,
        build: cfg.build,
        start: cfg.start,
        password: cfg.password
      })
    ).daemon
    out_dir = mkdtempSync(join(tmpdir(), 'anydb-pgjdbc-classes-'))
    if ((await compile(jar, out_dir)) !== 0) return 1
    return await runInherit(
      [argv.java, '-cp', out_dir + ':' + jar, SUITE_CLASS],
      DIR,
      {
        ...process.env,
        ...jdbcEnv(cfg.host, cfg.port, cfg.database, cfg.user, cfg.password)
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

if (import.meta.main) process.exit(await main())
