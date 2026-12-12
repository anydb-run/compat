#!/usr/bin/env -S bun --no-env-file
// Builds a real anydbd and runs the headless Redisson E2E suite against it.
//
// The default run starts a non-mock daemon backed by the PD endpoints, because
// the suite exists to validate the production Valkey listener through the real
// Java Netty client. `--mock` is available for a quick local smoke, `--no-start`
// reuses a listener and `--dsn` targets an external cluster.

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
  DEFAULT_PD_ENDPOINT,
  DEFAULT_PORT,
  DEFAULT_TIMEOUT,
  M2_DIR,
  mavenArgv,
  suiteEnv
} from './config.js'
import { mavenEnsure } from './prepare.js'

const DIR = import.meta.dirname

export const parse = (arg_li = Bun.argv.slice(2)) =>
  optParse(
    {
      port: { type: 'string', default: DEFAULT_PORT },
      timeout: { type: 'string', default: DEFAULT_TIMEOUT }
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
    console.log(`Redisson E2E suite

Options:
  --dsn <dsn>              external cluster URI; skips build and start
  --host <host>            listener host (default: 127.0.0.1)
  --port <port>            Valkey port (default: ${DEFAULT_PORT})
  --password <password>    login password (default: ${DEFAULT_PASSWORD})
  --pd-endpoint-li <list>  PD endpoints for a real daemon (default: ${DEFAULT_PD_ENDPOINT})
  --timeout <seconds>      per-test timeout (default: ${DEFAULT_TIMEOUT})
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
      conn = cfg.dsn ? dsnParse(cfg.dsn, {}, 'valkey') : cfg,
      mvn = await mavenEnsure()
    // The daemon runs one task per core; the default 2 MiB thread stack is
    // below the depth the Lua scripts reach under contention.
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
      const env = {
          ...process.env,
          ...Object.fromEntries(
            suiteEnv(conn.host, conn.port, conn.password, argv.timeout)
          )
        },
        child = Bun.spawn(mavenArgv(DIR, M2_DIR, mvn, argv.timeout), {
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
