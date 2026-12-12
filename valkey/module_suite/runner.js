#!/usr/bin/env -S bun
// Runs the upstream valkey-json and valkey-search pytest suites against one
// real anydbd listener.
//
// The runner owns the daemon lifecycle through `compat/lib/daemon.js`, loads a
// committed manifest that lists every collectable file as run or skip, and
// deselects the individual tests whose module-private or v1 path behaviour is
// outside the anydbd contract. Every remaining test keeps its upstream
// assertions; nothing is mocked and no C module is downloaded or loaded.

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import {
  daemonEnsure,
  daemonSignalBind,
  daemonStop,
  dsnEndpoint,
  freePort
} from '../../lib/daemon.js'
import {
  MANIFEST_PATH,
  LOG_DIR,
  SKIP_ACTION,
  SUITE_LI,
  TEST_RESULT_DIR,
  VENV_PYTHON,
  collectArgv,
  collectParse,
  manifestCheck,
  manifestCover,
  manifestDeselect,
  pytestArgv,
  pytestEnv,
  suiteMeta
} from './config.js'

const HELP = `anydb Valkey JSON/Search upstream suite runner

Options:
  --suite <json|search|all>  upstream suite to run (default all)
  --pd-endpoint-li <addr>    TiKV 9 PD endpoints for a real anydbd
  --config <file>            anydbd configuration instead of PD
  --host <host>              daemon host (default 127.0.0.1)
  --port <port>              valkey listener (default a free port)
  --password <pass>          anydbd valkey password
  --dsn <dsn>                external anydbd; skips build and start
  --bin <path>               anydbd binary
  --no-build                 reuse the existing anydbd binary
  --no-start                 reuse the listener on --host/--port
  --timeout <seconds>        per-test pytest timeout (default 30)
  --help                     show this text
`,
  OPTION = {
    suite: { type: 'string', default: 'all' },
    host: { type: 'string' },
    port: { type: 'string' },
    password: { type: 'string' },
    dsn: { type: 'string' },
    'pd-endpoint-li': { type: 'string' },
    config: { type: 'string' },
    bin: { type: 'string' },
    'no-build': { type: 'boolean', default: false },
    'no-start': { type: 'boolean', default: false },
    timeout: { type: 'string' },
    help: { type: 'boolean', default: false }
  }

// Rejects a missing venv before any build or collection starts.
const venvCheck = () => {
  if (existsSync(VENV_PYTHON)) return
  throw new Error(
    `${VENV_PYTHON} is missing; prepare the isolated venv with: ` +
      'bun compat/valkey/module_suite/prepare.js'
  )
}

// Loads and validates the committed manifest.
const manifestRead = () => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')),
    error_li = manifestCheck(manifest)
  if (error_li.length) throw new Error('invalid manifest:\n' + error_li.join('\n'))
  return manifest
}

const suiteList = (name) => {
  if (name === 'all') return SUITE_LI
  if (!SUITE_LI.includes(name))
    throw new Error(`unknown suite "${name}"; expected ${SUITE_LI.join(', ')}, all`)
  return [name]
}

// Resolves the endpoint and lifecycle intent of one run.
const cfgResolve = (value, env = process.env) => {
  const dsn = value.dsn ?? env.ANYDB_DSN,
    external = dsn !== undefined,
    { host: dsn_host, port: dsn_port } = external
      ? dsnEndpoint(dsn, 'valkey')
      : { host: '', port: undefined },
    host = value.host ?? env.ANYDBD_HOST ?? (dsn_host || '127.0.0.1'),
    port =
      value.port ??
      dsn_port ??
      (value['no-start'] === true ? undefined : freePort(host)),
    timeout_s = value.timeout === undefined ? undefined : Number(value.timeout)
  if (port === undefined)
    throw new Error('--no-start needs an explicit --port')
  if (!Number.isInteger(Number(port)) || Number(port) < 1)
    throw new Error(`--port must be a TCP port, got ${port}`)
  if (timeout_s !== undefined && (!Number.isInteger(timeout_s) || timeout_s <= 0))
    throw new Error('--timeout must be a positive integer')
  const cfg = {
    host,
    port: String(port),
    password: value.password ?? env.ANYDB_VALKEY_PASSWORD ?? 'secret',
    dsn,
    external,
    start: value['no-start'] !== true && !external,
    build: value['no-build'] !== true,
    pd_endpoint_li: value['pd-endpoint-li'] ?? env.ANYDB_PD_ENDPOINT_LI,
    config: value.config ?? env.ANYDB_CONFIG,
    bin: value.bin,
    timeout_s
  }
  if (cfg.start && cfg.pd_endpoint_li === undefined && cfg.config === undefined)
    throw new Error(
      'a real anydbd needs --pd-endpoint-li, ANYDB_PD_ENDPOINT_LI or --config'
    )
  return cfg
}

const spawnRun = async (arg_li, cwd, env) => {
  const child = Bun.spawn(arg_li, {
    cwd,
    env,
    stdout: 'inherit',
    stderr: 'inherit'
  })
  return child.exited
}

// Collects every node id of one suite from a bounded pytest dry run.
const collect = async (suite, cfg) => {
  const meta = suiteMeta(suite),
    child = Bun.spawn(collectArgv(), {
      cwd: meta.integration,
      env: pytestEnv(process.env, cfg, suite),
      stdout: 'pipe',
      stderr: 'pipe'
    }),
    [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited
    ])
  if (code !== 0)
    throw new Error(`pytest --collect-only failed for ${suite}:\n${err || out}`)
  return collectParse(out)
}

// Runs every manifest file marked run and reports the deselection counts.
const suiteRun = async (suite, manifest, cfg) => {
  const node_li = await collect(suite, cfg)
  if (node_li.length === 0) throw new Error(`suite ${suite} collected no test`)
  const [uncovered_li, unknown_li] = manifestCover(manifest, suite, node_li)
  if (uncovered_li.length)
    throw new Error(
      `manifest misses ${uncovered_li.length} ${suite} test(s):\n` +
        uncovered_li.slice(0, 20).join('\n')
    )
  if (unknown_li.length)
    throw new Error(
      `manifest lists ${unknown_li.length} unknown ${suite} selector(s):\n` +
        unknown_li.join('\n')
    )
  const meta = suiteMeta(suite)
  let deselect_cnt = 0,
    file_cnt = 0
  for (const [file, entry] of Object.entries(manifest[suite])) {
    if (entry.action === SKIP_ACTION) {
      console.log(`  skip ${file}: ${entry.reason}`)
      continue
    }
    const deselect_li = manifestDeselect(entry, node_li, file)
    deselect_cnt += deselect_li.length
    file_cnt += 1
    console.log(
      `  run  ${file}` +
        (deselect_li.length ? ` (${deselect_li.length} deselected)` : '')
    )
    const code = await spawnRun(
      pytestArgv({ file, deselect_li, timeout_s: cfg.timeout_s }),
      meta.integration,
      pytestEnv(process.env, cfg, suite, deselect_li)
    )
    if (code !== 0) return [code, file_cnt, deselect_cnt]
  }
  console.log(`  ${suite}: ${file_cnt} files, ${deselect_cnt} tests deselected`)
  return [0, file_cnt, deselect_cnt]
}

const main = async () => {
  let value
  try {
    value = parseArgs({
      args: Bun.argv.slice(2),
      options: OPTION,
      strict: true
    }).values
  } catch (error) {
    console.error(`module_suite: ${error.message}`)
    return 1
  }
  if (value.help) {
    console.log(HELP)
    return 0
  }
  let suite_li, manifest, cfg
  try {
    suite_li = suiteList(value.suite)
    manifest = manifestRead()
    venvCheck()
    cfg = cfgResolve(value)
  } catch (error) {
    console.error(`module_suite: ${error.message}`)
    return 1
  }
  mkdirSync(LOG_DIR, { recursive: true })
  mkdirSync(TEST_RESULT_DIR, { recursive: true })
  // The per-core worker needs the enlarged stack the repository test
  // environment injects; the default 2 MiB overflows on the storage path.
  process.env.RUST_MIN_STACK ??= '8388608'
  let daemon = null,
    failed = false
  const unbind = daemonSignalBind(() => daemon)
  try {
    if (!cfg.external) {
      const ensured = await daemonEnsure({
        host: cfg.host,
        port: cfg.port,
        bin: cfg.bin,
        build: cfg.build,
        start: cfg.start,
        password: cfg.password,
        engine: 'valkey',
        mock: false,
        pd_endpoint_li: cfg.pd_endpoint_li,
        config: cfg.config
      })
      daemon = ensured.daemon
    }
    console.log(`anydbd: ${cfg.host}:${cfg.port}`)
    for (const suite of suite_li) {
      console.log(`suite ${suite} (${suiteMeta(suite).label})`)
      const [code] = await suiteRun(suite, manifest, cfg)
      if (code !== 0) {
        failed = true
        break
      }
    }
  } catch (error) {
    console.error(`module_suite: ${error.message}`)
    failed = true
  } finally {
    unbind()
    await daemonStop(daemon)
  }
  console.log(`\nresult: ${failed ? 'FAILED' : 'passed'}`)
  return failed ? 1 : 0
}

if (import.meta.main) process.exit(await main())
