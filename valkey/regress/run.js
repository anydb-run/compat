#!/usr/bin/env -S bun --no-env-file
// Unified Valkey upstream regression runner driving `cargo test`.
//
// Accepts `--dsn` / `--password` (or ANYDB_VALKEY_ENDPOINT / ANYDB_VALKEY_PASSWORD),
// probes or launches anydbd, and injects `ANYDB_VALKEY_ENDPOINT` and
// `ANYDB_VALKEY_PASSWORD` for the Rust replay harness.

import {
  DEFAULT_HOST,
  DEFAULT_PASSWORD,
  configResolve as daemonConfigResolve,
  daemonEnsure,
  daemonSignalBind,
  daemonStop,
  dsnParse,
  engineMeta,
  optParse
} from '../../lib/daemon.js'

const DIR = import.meta.dirname,
  VALKEY_ENGINE = 'valkey',
  DEFAULT_PORT = engineMeta(VALKEY_ENGINE).port

export const parse = (arg_li = Bun.argv.slice(2)) =>
  optParse(
    {
      engine: { type: 'string', default: VALKEY_ENGINE },
      file: { type: 'string' },
      case: { type: 'string' },
      trace: { type: 'boolean', default: false },
      test: { type: 'string' }
    },
    arg_li
  )

const endpointHost = (host) => (host.includes(':') && !host.startsWith('[') ? `[${host}]` : host)

export const configResolve = (opt = {}, env = process.env) => {
  const endpoint_env =
      opt.dsn === undefined && env.ANYDB_DSN === undefined && env.ANYDB_VALKEY_ENDPOINT
        ? `valkey://${env.ANYDB_VALKEY_ENDPOINT}`
        : undefined,
    cfg = daemonConfigResolve(
      {
        ...opt,
        engine: VALKEY_ENGINE,
        ...(endpoint_env ? { dsn: endpoint_env } : {})
      },
      env
    ),
    parsed = cfg.external ? dsnParse(cfg.dsn, { password: cfg.password }, VALKEY_ENGINE) : null,
    host = parsed?.host ?? cfg.host,
    port = String(parsed?.port ?? cfg.port),
    password = opt.password ?? parsed?.password ?? cfg.password
  return {
    ...cfg,
    host,
    port,
    password,
    endpoint: `${endpointHost(host)}:${port}`,
    file: opt.file ?? env.VALKEY_REGRESS_FILE,
    case_filter: opt.case ?? env.VALKEY_REGRESS_CASE,
    trace: opt.trace === true || env.VALKEY_REGRESS_TRACE !== undefined,
    test_filter: opt.test
  }
}

export const regressEnv = (cfg, base_env = process.env) => {
  const env = {
    ...base_env,
    ANYDB_VALKEY_ENDPOINT: cfg.endpoint,
    ANYDB_VALKEY_PASSWORD: cfg.password
  }
  if (cfg.file !== undefined) env.VALKEY_REGRESS_FILE = cfg.file
  if (cfg.case_filter !== undefined) env.VALKEY_REGRESS_CASE = cfg.case_filter
  if (cfg.trace) env.VALKEY_REGRESS_TRACE = '1'
  return env
}

export const cargoTestArgv = (cfg) => [
  'cargo',
  'test',
  ...(cfg.test_filter ? [cfg.test_filter] : [])
]

export const help = () => {
  console.log(`Valkey upstream regression runner

Options:
  --dsn <dsn>        external valkey/redis DSN; skips build and start
  --host <host>      local listener host (default: ${DEFAULT_HOST})
  --port <port>      Valkey listener port (default: ${DEFAULT_PORT})
  --password <pass>  Valkey password (also ANYDB_VALKEY_PASSWORD, default: ${DEFAULT_PASSWORD})
  --config <dir>     anydbd directory containing node.nt (or ANYDB_CONFIG)
  --bin <path>       anydbd binary (default: anydb/target/debug/anydbd)
  --no-build         reuse the existing anydbd binary
  --no-start         connect to an already running anydbd
  --file <name>      run only one converted upstream file (VALKEY_REGRESS_FILE)
  --case <text>      run only cases matching substring (VALKEY_REGRESS_CASE)
  --trace            enable VALKEY_REGRESS_TRACE=1
  --test <filter>    pass a cargo test target/filter
  --help             show this help
`)
}

export const main = async (arg_li = Bun.argv.slice(2), env = process.env) => {
  let argv
  try {
    argv = parse(arg_li)
  } catch (error) {
    console.error(`valkey/regress: ${error.message}`)
    return 1
  }
  if (argv.help) {
    help()
    return 0
  }
  let cfg
  try {
    cfg = configResolve(argv, env)
  } catch (error) {
    console.error(`valkey/regress: ${error.message}`)
    return 1
  }

  let daemon = null
  const unbind = daemonSignalBind(() => daemon)
  try {
    daemon = (
      await daemonEnsure({
        config: cfg.config,
        host: cfg.host,
        port: cfg.port,
        bin: cfg.bin,
        build: cfg.build,
        start: cfg.start,
        password: cfg.password,
        engine: VALKEY_ENGINE
      })
    ).daemon
    const child = Bun.spawn(cargoTestArgv(cfg), {
      cwd: DIR,
      env: regressEnv(cfg, env),
      stdout: 'inherit',
      stderr: 'inherit'
    })
    return await child.exited
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  } finally {
    unbind()
    await daemonStop(daemon)
  }
}

if (import.meta.main) process.exit(await main())
