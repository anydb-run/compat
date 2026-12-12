#!/usr/bin/env -S bun --no-env-file
// Builds a real anydbd and runs the upstream BullMQ E2E suite against it.
//
// The default run starts a non-mock daemon backed by the PD endpoints, because
// the suite exists to validate the production Valkey listener. `--mock` is
// available for a quick local smoke, `--no-start` reuses a listener and
// `--dsn` targets an external cluster.

import {
  DEFAULT_PASSWORD,
  configResolve,
  daemonEnsure,
  daemonSignalBind,
  daemonStop,
  optParse
} from '../../../lib/daemon.js'
import { DEFAULT_PD_ENDPOINT, DEFAULT_PORT } from './config.js'
import { cachePrepare } from './prepare.js'

export const parse = (arg_li = Bun.argv.slice(2)) =>
  optParse(
    {
      port: { type: 'string', default: DEFAULT_PORT },
      scenario: { type: 'string', multiple: true, default: [] }
    },
    arg_li
  )

const localConfig = (argv) => {
    const external = argv.dsn ?? process.env.ANYDB_DSN,
      no_start = argv['no-start'] === true,
      mock = argv.mock ?? false,
      pd_endpoint_li =
        argv['pd-endpoint-li'] ??
        process.env.ANYDB_PD_ENDPOINT_LI ??
        DEFAULT_PD_ENDPOINT
    // Only an owned local launch picks the real default; a reused listener or
    // an external cluster owns its own process and mode.
    if (external !== undefined || no_start) return argv
    return {
      ...argv,
      mock,
      // A local real run needs a control plane; a mock run never does.
      'pd-endpoint-li': mock ? argv['pd-endpoint-li'] : pd_endpoint_li
    }
  },
  help = () => {
    console.log(`BullMQ E2E suite

Options:
  --dsn <dsn>              external cluster URI; skips build and start
  --host <host>            listener host (default: 127.0.0.1)
  --port <port>            Valkey port (default: 6379)
  --password <password>    login password (default: ${DEFAULT_PASSWORD})
  --pd-endpoint-li <list>  PD endpoints for a real daemon (default: ${DEFAULT_PD_ENDPOINT})
  --scenario <name>        run only the named scenario; repeatable
  --mock                   start anydbd-mock instead of anydbd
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
    const cfg = configResolve(localConfig(argv))
    // The daemon runs one task per core; the default 2 MiB thread stack is
    // below the depth the queue scripts reach under concurrency.
    process.env.RUST_MIN_STACK ??= '16777216'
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
          mock: cfg.mock,
          pd_endpoint_li: cfg.pd_endpoint_li,
          config: cfg.config
        })
      ).daemon
      const { suiteRun } = await import('./suite.js')
      return await suiteRun({
        host: cfg.host,
        port: cfg.port,
        password: cfg.password,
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
