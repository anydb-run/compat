#!/usr/bin/env -S bun --no-env-file
// Builds anydbd and runs the upstream BullMQ E2E suite against it.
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
import { DEFAULT_PORT } from './config.js'
import { cachePrepare } from './prepare.js'

export const parse = (arg_li = Bun.argv.slice(2)) =>
  optParse(
    {
      port: { type: 'string', default: DEFAULT_PORT },
      scenario: { type: 'string', multiple: true, default: [] }
    },
    arg_li
  )

export const targetResolve = (argv, env = process.env) => {
  const cfg = configResolve({ ...argv, engine: 'valkey' }, env),
    parsed = cfg.dsn ? dsnParse(cfg.dsn, { password: cfg.password }, 'valkey') : cfg,
    conn = {
      ...parsed,
      password: argv.password ?? parsed.password
    }
  return { cfg, conn }
}

const help = () => {
    console.log(`BullMQ E2E suite

Options:
  --dsn <dsn>              external cluster URI; skips build and start
  --host <host>            listener host (default: 127.0.0.1)
  --port <port>            Valkey port (default: 6379)
  --password <password>    login password (default: ${DEFAULT_PASSWORD})
  --config <dir>           anydbd directory containing node.nt (or ANYDB_CONFIG)
  --scenario <name>        run only the named scenario; repeatable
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
    const cacheDir = await cachePrepare()
    console.log(`bullmq source cache: ${cacheDir}`)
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
      const { suiteRun } = await import('./suite.js')
      return await suiteRun({
        host: conn.host,
        port: conn.port,
        password: conn.password,
        pid: process.pid,
        scenario_li: argv.scenario
      })
    } catch (error) {
      console.error(error.message)
      return 1
    } finally {
      unbind()
      await daemonStop(daemon)
    }
  }

if (import.meta.main) process.exit(await main())
