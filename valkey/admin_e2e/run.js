#!/usr/bin/env -S bun --no-env-file
// Runs the headless Tiny RDM administration suite against a real anydbd.
//
// The Go module in `suite/` replaces the `tinyrdm` module with the read-only
// `ref/eco/admin/tiny_rdm` checkout and compiles the `backend/services`
// packages under the `web` build tag. The runner owns a production anydbd
// (never `anydbd-mock`), executes `go vet`, then `go test`, and always stops
// the child it started.

import { join } from 'node:path'
import {
  configResolve,
  daemonEnsure,
  daemonSignalBind,
  daemonStop,
  dsnParse,
  optParse
} from '../../lib/daemon.js'
import {
  DEFAULT_GO,
  DEFAULT_HOST,
  DEFAULT_PASSWORD,
  DEFAULT_PD_ENDPOINT,
  DEFAULT_PORT,
  DEFAULT_TIMEOUT,
  endpointText,
  goTestArgv,
  goVetArgv
} from './config.js'

const DIR = import.meta.dirname,
  SUITE_DIR = join(DIR, 'suite')

export const parse = (arg_li = Bun.argv.slice(2)) =>
    optParse(
      {
        port: { type: 'string', default: DEFAULT_PORT },
        go: { type: 'string', default: DEFAULT_GO },
        timeout: { type: 'string', default: DEFAULT_TIMEOUT }
      },
      arg_li
    ),
  // Rejects the mock daemon: this suite exists to validate the production
  // Valkey listener and the real Tiny RDM service layer.
  mockReject = (argv) => {
    if (argv.mock === true)
      throw new Error(
        'admin_e2e runs only against a real anydbd; remove --mock'
      )
    return argv
  },
  // Only an owned local launch picks the real default PD endpoint; a reused
  // listener or an external cluster owns its own process and mode.
  localConfig = (argv) => {
    const external = argv.dsn ?? process.env.ANYDB_DSN,
      no_start = argv['no-start'] === true
    if (external !== undefined || no_start) return argv
    return {
      ...argv,
      'pd-endpoint-li':
        argv['pd-endpoint-li'] ??
        process.env.ANYDB_PD_ENDPOINT_LI ??
        DEFAULT_PD_ENDPOINT
    }
  },
  runInherit = async (argv, env = process.env) => {
    const child = Bun.spawn(argv, {
      cwd: SUITE_DIR,
      env,
      stdout: 'inherit',
      stderr: 'inherit'
    })
    return child.exited
  },
  help = () => {
    console.log(`Tiny RDM administration E2E suite

Options:
  --dsn <dsn>              external cluster URI; skips build and start
  --host <host>            listener host (default: ${DEFAULT_HOST})
  --port <port>            Valkey port (default: ${DEFAULT_PORT})
  --password <password>    login password (default: ${DEFAULT_PASSWORD})
  --pd-endpoint-li <list>  PD endpoints for a real daemon (default: ${DEFAULT_PD_ENDPOINT})
  --config <file>          anydbd configuration instead of PD
  --go <path>              Go toolchain (default: ${DEFAULT_GO})
  --timeout <duration>     Go test timeout (default: ${DEFAULT_TIMEOUT})
  --no-build               reuse the existing anydbd binary
  --no-start               connect to an already running daemon
  --bin <path>             anydbd binary path
  --help                   show this help
`)
  },
  main = async () => {
    const argv = mockReject(parse())
    if (argv.help) {
      help()
      return 0
    }
    const base = localConfig(argv),
      external = base.dsn ?? process.env.ANYDB_DSN,
      // A reused or external listener owns its process, so only an owned local
      // launch forces the real binary in the shared resolver.
      opt =
        external !== undefined || base['no-start'] === true
          ? base
          : { ...base, mock: false },
      cfg = configResolve({ ...opt, engine: 'valkey' }),
      conn = cfg.dsn ? dsnParse(cfg.dsn, {}, 'valkey') : cfg,
      addr = endpointText(conn.host, conn.port),
      env = {
        ...process.env,
        ANYDB_ADMIN_E2E_ADDR: addr,
        ANYDB_ADMIN_E2E_PASSWORD: conn.password
      }
    // The daemon runs one task per core; the default 2 MiB thread stack is
    // below the depth the administration replies reach.
    process.env.RUST_MIN_STACK ??= '16777216'
    let daemon = null
    const unbind = daemonSignalBind(() => daemon)
    try {
      daemon = (
        await daemonEnsure({
          host: conn.host,
          port: conn.port,
          bin: cfg.bin,
          build: cfg.build,
          start: cfg.start,
          password: conn.password,
          engine: 'valkey',
          mock: false,
          pd_endpoint_li: cfg.pd_endpoint_li,
          config: cfg.config
        })
      ).daemon
      console.log(`anydbd : ${addr}`)
      const vetCode = await runInherit(goVetArgv(argv.go), env)
      if (vetCode !== 0) return vetCode
      return await runInherit(goTestArgv(argv.go, argv.timeout), env)
    } catch (error) {
      console.error(`admin_e2e: ${error.message}`)
      return 1
    } finally {
      unbind()
      await daemonStop(daemon)
    }
  }

if (import.meta.main) process.exit(await main())
