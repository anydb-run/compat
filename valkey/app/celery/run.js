#!/usr/bin/env -S bun --no-env-file
// Builds anydbd and runs the upstream Celery E2E suite against it.
//
// Reuse a listener with --no-start or supply --dsn.

import { join } from 'node:path'
import {
  DEFAULT_PASSWORD,
  configResolve,
  daemonEnsure,
  daemonSignalBind,
  daemonStop,
  dsnParse,
  optParse
} from '../../../lib/daemon.js'
import { DEFAULT_PORT, DEFAULT_TIMEOUT, redisUrl, suiteArgv, suiteEnv } from './config.js'
import { cachePrepare } from './prepare.js'

const DIR = import.meta.dirname,
  SUITE = join(DIR, 'suite.py')

export const parse = (arg_li = Bun.argv.slice(2)) =>
  optParse(
    {
      port: { type: 'string', default: DEFAULT_PORT },
      timeout: { type: 'string', default: DEFAULT_TIMEOUT }
    },
    arg_li
  )

export const targetResolve = (argv, env = process.env) => {
  const cfg = configResolve({ ...argv, engine: 'valkey' }, env),
    conn = cfg.dsn ? dsnParse(cfg.dsn, { password: cfg.password }, 'valkey') : cfg
  return { cfg, conn }
}

const help = () => {
    console.log(`Celery E2E suite

Options:
  --dsn <dsn>              external cluster URI; skips build and start
  --host <host>            listener host (default: 127.0.0.1)
  --port <port>            Valkey port (default: ${DEFAULT_PORT})
  --password <password>    login password (default: ${DEFAULT_PASSWORD})
  --config <dir>           anydbd directory containing node.nt (or ANYDB_CONFIG)
  --timeout <seconds>      per-operation timeout (default: ${DEFAULT_TIMEOUT})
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
    const { cfg, conn } = targetResolve(argv),
      // An external URI already carries its credentials and database; only the
      // scheme is normalized because Celery speaks the redis:// spelling.
      broker =
        cfg.external && cfg.dsn.includes('://')
          ? cfg.dsn.replace(/^valkey:\/\//i, 'redis://')
          : redisUrl(conn.host, conn.port, conn.password)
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
      const python = await cachePrepare(),
        env = {
          ...process.env,
          ...Object.fromEntries(
            suiteEnv(broker, broker, undefined, argv.timeout, process.env.PYTHONPATH ?? '')
          )
        },
        child = Bun.spawn([python, ...suiteArgv(SUITE)], {
          cwd: DIR,
          env,
          stdout: 'inherit',
          stderr: 'inherit'
        })
      return await child.exited
    } catch (error) {
      console.error(error.message)
      return 1
    } finally {
      unbind()
      await daemonStop(daemon)
    }
  }

if (import.meta.main) process.exit(await main())
