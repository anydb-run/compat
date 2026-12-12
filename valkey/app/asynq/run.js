#!/usr/bin/env -S bun --no-env-file
// Builds a real anydbd and runs the upstream Asynq E2E suite against it.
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
  dsnParse,
  optParse
} from '../../../lib/daemon.js'
import {
  DEFAULT_GO,
  DEFAULT_PD_ENDPOINT,
  DEFAULT_PORT,
  DEFAULT_TIMEOUT,
  goAddr,
  suiteArgv
} from './config.js'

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

const runInherit = async (argv, cwd) => {
    const child = Bun.spawn(argv, { cwd, stdout: 'inherit', stderr: 'inherit' })
    return child.exited
  },
  localConfig = (argv) => {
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
    console.log(`Asynq E2E suite

Options:
  --dsn <dsn>              external cluster URI; skips build and start
  --host <host>            listener host (default: 127.0.0.1)
  --port <port>            Valkey port (default: ${DEFAULT_PORT})
  --password <password>    login password (default: ${DEFAULT_PASSWORD})
  --pd-endpoint-li <list>  PD endpoints for a real daemon (default: ${DEFAULT_PD_ENDPOINT})
  --timeout <duration>     overall suite timeout (default: ${DEFAULT_TIMEOUT})
  --go <path>              Go launcher (default: ${DEFAULT_GO})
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
    const cfg = configResolve({ ...localConfig(argv), engine: 'valkey' }),
      conn = cfg.dsn ? dsnParse(cfg.dsn, {}, 'valkey') : cfg
    // The daemon runs one task per core; the default 2 MiB thread stack is
    // below the depth the queue scripts reach under concurrency.
    process.env.RUST_MIN_STACK ??= '16777216'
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
