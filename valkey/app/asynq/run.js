#!/usr/bin/env -S bun --no-env-file
// Builds anydbd and runs the upstream Asynq E2E suite against it.
//
// Reuse a listener with --no-start or supply --dsn.

import {
  DEFAULT_PASSWORD,
  configResolve,
  daemonEnsure,
  daemonSignalBind,
  daemonStop,
  dsnParse,
  optParse
} from '../../../lib/daemon.js'
import { DEFAULT_GO, DEFAULT_PORT, DEFAULT_TIMEOUT, goAddr, suiteArgv } from './config.js'

const DIR = import.meta.dirname

export const parse = (arg_li = Bun.argv.slice(2)) =>
  optParse(
    {
      port: { type: 'string', default: DEFAULT_PORT },
      timeout: { type: 'string', default: DEFAULT_TIMEOUT },
      go: { type: 'string', default: DEFAULT_GO }
    },
    arg_li
  )

export const targetResolve = (argv, env = process.env) => {
  const cfg = configResolve({ ...argv, engine: 'valkey' }, env),
    conn = cfg.dsn ? dsnParse(cfg.dsn, { password: cfg.password }, 'valkey') : cfg
  return { cfg, conn }
}

const runInherit = async (argv, cwd) => {
    const child = Bun.spawn(argv, { cwd, stdout: 'inherit', stderr: 'inherit' })
    return child.exited
  },
  help = () => {
    console.log(`Asynq E2E suite

Options:
  --dsn <dsn>              external cluster URI; skips build and start
  --host <host>            listener host (default: 127.0.0.1)
  --port <port>            Valkey port (default: ${DEFAULT_PORT})
  --password <password>    login password (default: ${DEFAULT_PASSWORD})
  --config <dir>           anydbd directory containing node.nt (or ANYDB_CONFIG)
  --timeout <duration>     overall suite timeout (default: ${DEFAULT_TIMEOUT})
  --go <path>              Go launcher (default: ${DEFAULT_GO})
  --no-build               reuse the existing anydbd binary
  --no-start               connect to an already running daemon
  --bin <path>             anydbd binary path
  --help                   show this help
`)
  },
  main = async () => {
    const argv = parse()
    if (argv.help) {
      help()
      return 0
    }
    const { cfg, conn } = targetResolve(argv)
    let daemon = null
    const unbind = daemonSignalBind(() => daemon)
    try {
      daemon = (
        await daemonEnsure({
          host: cfg.host,
          port: cfg.port,
          bin: cfg.bin,
          build: cfg.build,
          start: cfg.start,
          password: cfg.password,
          engine: 'valkey',
          config: cfg.config
        })
      ).daemon
      const vetCode = await runInherit([argv.go, 'vet', './...'], DIR)
      if (vetCode !== 0) return vetCode
      return await runInherit(
        [
          argv.go,
          'run',
          '.',
          ...suiteArgv(goAddr(conn.host, conn.port), conn.password, argv.timeout)
        ],
        DIR
      )
    } catch (error) {
      console.error(error.message)
      return 1
    } finally {
      unbind()
      await daemonStop(daemon)
    }
  }

if (import.meta.main) process.exit(await main())
