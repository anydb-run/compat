#!/usr/bin/env -S bun --no-env-file
// Builds anydbd when needed, then runs the S3 compatibility suite.
//
// Deployment modes:
//
// - Local node (`--mode single`, default): rebuilds `anydb_srv` and starts
//   `anydbd` on `--host:--port` with `--s3-enabled true`.
// - External instance: pass `--dsn` (or set `ANYDB_DSN`) for an already
//   running `anydbd` S3 endpoint (`http://...` or `s3://AK:SK@host:port`).
// - Multi-node batch: pass `--dsn-li <uri1,uri2,...>` (and `--mode single|multi|both`)
//   to reconcile single and/or multi-node targets in one structured report.
// - Manifest check only: `bun s3/run.js --scope manifest` verifies upstream
//   manifest coverage without starting a daemon.

import {
  DEFAULT_HOST,
  daemonCrashIn,
  daemonEnsure,
  daemonLogErrorLi,
  daemonLogOffset,
  daemonLogText,
  daemonSignalBind,
  daemonStop,
  optParse
} from '../lib/daemon.js'
import {
  DEFAULT_PORT,
  DEFAULT_REGION,
  DEFAULT_SCOPE,
  SCOPE_LI,
  S3_ENGINE,
  configResolve,
  encodeRootS3AccessKey,
  extractS3AccessKeyFromLog
} from './config.js'
import * as manifestMod from './manifest.js'
import { runSuite } from './suite.js'

export const MODE_LI = ['single', 'multi', 'both']

const S3_RUN_OPTION = {
  engine: { type: 'string', default: S3_ENGINE },
  'access-key': { type: 'string' },
  'secret-key': { type: 'string' },
  region: { type: 'string', default: DEFAULT_REGION },
  scope: { type: 'string', default: DEFAULT_SCOPE },
  json: { type: 'boolean', default: false },
  'dsn-li': { type: 'string' },
  mode: { type: 'string' }
}

export const help = () => {
  console.log(`S3 protocol compatibility suite

Local node: rebuilds anydbd and starts \`anydbd --s3-enabled true\`.
External instance: pass --dsn (http:// or s3://) for an already running S3 gateway.
Batch mode: pass --dsn-li <uri1,uri2,...> and --mode single|multi|both for reconciliation.

Options:
  --dsn <dsn>           S3 endpoint URI (default: local anydbd on ${DEFAULT_HOST}:${DEFAULT_PORT})
  --dsn-li <u1,u2,...>  Comma-separated S3 endpoint URIs for multi-node batch execution
  --mode <mode>         Execution mode: ${MODE_LI.join(', ')} (default: single, or multi/both with --dsn-li)
  --host <host>         local listener host (default: ${DEFAULT_HOST})
  --port <port>         local listener port (default: ${DEFAULT_PORT})
  --access-key <ak>     S3 access key (also AWS_ACCESS_KEY_ID)
  --secret-key <sk>     S3 secret key (also AWS_SECRET_ACCESS_KEY / ANYDB_PASSWORD)
  --region <region>     SigV4 signing region (default: ${DEFAULT_REGION})
  --scope <name>        one of: ${SCOPE_LI.join(', ')} (default: all)
  --json                emit structured JSON report
  --bin <path>          anydbd binary (default: anydb/target/debug/anydbd)
  --config <dir>        anydbd directory containing node.nt (or ANYDB_CONFIG)
  --no-build            skip \`cargo build -p anydb_srv\`
  --no-start            connect to an already running local anydbd
  --help                show this help
`)
}

export const parseRunArgs = (arg_li = Bun.argv.slice(2)) =>
  optParse(S3_RUN_OPTION, arg_li)

// Parses a comma-separated list of S3 DSNs and fails closed on empty entries.
export const parseDsnList = (raw) => {
  if (raw === undefined) return []
  const text = String(raw).trim()
  if (!text) {
    throw new Error('--dsn-li must be a non-empty comma-separated list of S3 DSNs')
  }
  const part_li = String(raw)
    .split(',')
    .map((item) => item.trim())
  if (part_li.some((item) => item.length === 0)) {
    throw new Error('--dsn-li contains an empty DSN entry')
  }
  return part_li
}

// Resolves single-node and multi-node execution targets from CLI flags and env.
export const resolveRunPlan = (argv = {}, env = process.env) => {
  const raw_dsn_li =
      argv['dsn-li'] !== undefined
        ? argv['dsn-li']
        : (env.ANYDB_S3_DSN_LI ?? env.ANYDB_DSN_LI),
    dsn_li = parseDsnList(raw_dsn_li),
    has_explicit_mode = argv.mode !== undefined,
    has_single_dsn = argv.dsn !== undefined || env.ANYDB_DSN !== undefined,
    mode =
      argv.mode ??
      (dsn_li.length > 0 ? (has_single_dsn ? 'both' : 'multi') : 'single'),
    has_batch_flags = has_explicit_mode || dsn_li.length > 0

  if (!MODE_LI.includes(mode)) {
    throw new Error(
      `unknown S3 mode "${mode}"; expected ${MODE_LI.join(', ')}`
    )
  }
  if ((mode === 'multi' || mode === 'both') && dsn_li.length === 0) {
    throw new Error(`--mode ${mode} requires --dsn-li <uri1,uri2,...>`)
  }

  const base_opt = { ...argv, 'dsn-li': undefined, mode: undefined },
    base_cfg = configResolve(base_opt, env),
    single_cfg = mode === 'single' || mode === 'both' ? base_cfg : null,
    multi_cfg_li =
      mode === 'multi' || mode === 'both'
        ? dsn_li.map((dsn) => configResolve({ ...base_opt, dsn }, env))
        : []

  return {
    mode,
    has_batch_flags,
    scope: base_cfg.scope,
    json: base_cfg.json,
    single_cfg,
    multi_cfg_li
  }
}

// Reads manifest totals via `manifestSummary()` when exported, or falls back
// to `reconcileManifest()` so manifest reconciliation stays single-sourced.
export const manifestSummary = (repo_root) => {
  if (typeof manifestMod.manifestSummary === 'function') {
    const raw = manifestMod.manifestSummary(repo_root)
    return {
      implemented: raw?.implemented?.summary ?? raw?.implemented ?? raw,
      e2e: raw?.e2e?.summary ?? raw?.e2e
    }
  }
  const report = manifestMod.reconcileManifest(repo_root)
  return {
    implemented: report.implemented.summary,
    e2e: report.e2e.summary
  }
}

const normalizeCaseEntry = (item, target) => ({
  name: item.name,
  group: item.group,
  status: item.ok ? 'passed' : 'failed',
  ms: item.ms,
  target,
  ...(item.error ? { error: item.error } : {})
})

const aggregateEnvSection = (runs) => {
  if (runs === null) return null
  let passed = 0,
    failed = 0
  const cases = [],
    daemon_errors = [],
    target_li = []

  for (const run of runs) {
    const run_passed = Number(run.summary?.passed ?? 0),
      run_failed = Number(run.summary?.failed ?? 0),
      run_executed = run_passed + run_failed,
      run_errors = run.daemon_errors ?? []

    passed += run_passed
    failed += run_failed
    daemon_errors.push(...run_errors)
    target_li.push({
      target: run.endpoint,
      executed: run_executed,
      passed: run_passed,
      failed: run_failed,
      skipped: 0,
      daemon_errors: run_errors
    })
    for (const item of run.summary?.results ?? []) {
      cases.push(normalizeCaseEntry(item, run.endpoint))
    }
  }

  return {
    executed: passed + failed,
    passed,
    failed,
    skipped: 0,
    daemon_errors,
    target_li,
    cases
  }
}

// Builds a unified single + multi-node JSON reconciliation report.
export const summarizeBatchResults = ({
  mode,
  scope,
  implemented,
  e2e,
  single_runs = null,
  multi_runs = null
}) => {
  const single = aggregateEnvSection(single_runs),
    multi = aggregateEnvSection(multi_runs),
    executed = (single?.executed ?? 0) + (multi?.executed ?? 0),
    passed = (single?.passed ?? 0) + (multi?.passed ?? 0),
    failed = (single?.failed ?? 0) + (multi?.failed ?? 0),
    daemon_errors = [
      ...(single?.daemon_errors ?? []),
      ...(multi?.daemon_errors ?? [])
    ],
    cases = [...(single?.cases ?? []), ...(multi?.cases ?? [])]

  return {
    mode,
    scope,
    implemented,
    ...(e2e ? { e2e } : {}),
    executed,
    passed,
    failed,
    skipped: 0,
    daemon_errors,
    single,
    multi,
    cases
  }
}

const defaultDeps = () => ({
  daemonEnsure,
  daemonStop,
  daemonLogOffset,
  daemonLogText,
  daemonCrashIn,
  daemonLogErrorLi,
  daemonSignalBind,
  runSuite,
  manifestSummary
})

const runSuiteQuietly = async (run_suite, opts) => {
  const orig_log = console.log
  console.log = () => {}
  try {
    return await run_suite(opts)
  } finally {
    console.log = orig_log
  }
}

const collectDaemonErrors = async (daemon, log_offset, deps) => {
  if (!daemon?.log_path) return []
  const log_text = await deps.daemonLogText(daemon.log_path, log_offset),
    crash = deps.daemonCrashIn(log_text),
    error_li = await deps.daemonLogErrorLi(daemon.log_path, log_offset)
  if (!crash && error_li.length === 0) return []
  return crash ? [`panic/crash signature: ${crash}`, ...error_li] : error_li
}

const executeSingleTarget = async (cfg, { quiet_suite = false } = {}, deps) => {
  let daemon = null
  const unbind = deps.daemonSignalBind(() => daemon)
  try {
    const ensured = await deps.daemonEnsure({
      engine: S3_ENGINE,
      config: cfg.config,
      host: cfg.host,
      port: cfg.port,
      bin: cfg.bin,
      build: cfg.build,
      start: cfg.start,
      password: cfg.password
    })
    daemon = ensured.daemon
    const log_offset = daemon ? deps.daemonLogOffset(daemon.log_path) : 0
    let access_key = cfg.access_key
    if (!access_key && daemon?.log_path) {
      const log_text = await deps.daemonLogText(daemon.log_path)
      access_key =
        extractS3AccessKeyFromLog(log_text) ?? encodeRootS3AccessKey(1n, 5)
    } else if (!access_key && !cfg.external) {
      access_key = encodeRootS3AccessKey(1n, 5)
    }

    const suite_opts = {
        endpoint: cfg.endpoint,
        access_key,
        secret_key: cfg.secret_key,
        region: cfg.region,
        scope: cfg.scope,
        json: quiet_suite ? true : cfg.json
      },
      summary = quiet_suite
        ? await runSuiteQuietly(deps.runSuite, suite_opts)
        : await deps.runSuite(suite_opts),
      daemon_errors = await collectDaemonErrors(daemon, log_offset, deps)

    return {
      endpoint: cfg.endpoint,
      summary,
      daemon_errors
    }
  } finally {
    unbind()
    await deps.daemonStop(daemon)
  }
}

const executeBatchTarget = async (cfg, label, deps) => {
  if (!cfg.json) {
    console.log(`=== [${label}] ${cfg.endpoint} ===`)
  }
  const started = Date.now()
  try {
    return await executeSingleTarget(cfg, { quiet_suite: cfg.json }, deps)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      endpoint: cfg.endpoint,
      summary: {
        scope: cfg.scope,
        endpoint: cfg.endpoint,
        passed: 0,
        failed: 1,
        results: [
          {
            group: 'connectivity',
            name: 'target_init',
            ok: false,
            ms: Date.now() - started,
            error: message
          }
        ]
      },
      daemon_errors: [message]
    }
  }
}

// Executes single and/or multi-node S3 runs and produces the batch report.
export const runBatch = async (plan, custom_deps = {}) => {
  const deps = { ...defaultDeps(), ...custom_deps },
    totals = deps.manifestSummary()

  if (plan.scope === 'manifest') {
    const report = summarizeBatchResults({
      mode: plan.mode,
      scope: plan.scope,
      implemented: totals.implemented,
      e2e: totals.e2e,
      single_runs: plan.single_cfg ? [] : null,
      multi_runs: plan.multi_cfg_li.length > 0 ? [] : null
    })
    if (plan.json) console.log(JSON.stringify(report, null, 2))
    else {
      console.log(
        `manifest ok (${plan.mode}): implemented=${totals.implemented.total} ` +
          `(run=${totals.implemented.run}, blocked=${totals.implemented.blocked})`
      )
    }
    return { exit_code: 0, report }
  }

  const single_runs = plan.single_cfg
      ? [await executeBatchTarget(plan.single_cfg, 'single', deps)]
      : null,
    multi_runs = plan.multi_cfg_li.length > 0 ? [] : null

  if (multi_runs) {
    for (let idx = 0; idx < plan.multi_cfg_li.length; ++idx) {
      const cfg = plan.multi_cfg_li[idx]
      multi_runs.push(
        await executeBatchTarget(cfg, `multi ${idx + 1}/${plan.multi_cfg_li.length}`, deps)
      )
    }
  }

  const report = summarizeBatchResults({
    mode: plan.mode,
    scope: plan.scope,
    implemented: totals.implemented,
    e2e: totals.e2e,
    single_runs,
    multi_runs
  })

  if (plan.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(
      `s3 batch summary (${plan.mode}): executed=${report.executed}, passed=${report.passed}, failed=${report.failed}, skipped=${report.skipped}`
    )
  }

  if (report.daemon_errors.length > 0) {
    console.error(
      'anydbd errors logged during S3 run:\n' + report.daemon_errors.join('\n')
    )
  }

  const exit_code =
    report.failed === 0 && report.daemon_errors.length === 0 ? 0 : 1
  return { exit_code, report }
}

export const main = async (
  arg_li = Bun.argv.slice(2),
  env = process.env,
  custom_deps = {}
) => {
  const deps = { ...defaultDeps(), ...custom_deps }
  let plan
  try {
    const argv = parseRunArgs(arg_li)
    if (argv.help) {
      help()
      return 0
    }
    plan = resolveRunPlan(argv, env)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }

  if (plan.has_batch_flags) {
    const { exit_code } = await runBatch(plan, deps)
    return exit_code
  }

  const cfg = plan.single_cfg
  if (cfg.scope === 'manifest') {
    await deps.runSuite({
      endpoint: cfg.endpoint,
      access_key: cfg.access_key,
      secret_key: cfg.secret_key,
      region: cfg.region,
      scope: cfg.scope,
      json: cfg.json
    })
    return 0
  }

  try {
    const { summary, daemon_errors } = await executeSingleTarget(cfg, {}, deps)
    if (daemon_errors.length > 0) {
      console.error(
        'anydbd errors logged during S3 run:\n' + daemon_errors.join('\n')
      )
      return 1
    }
    return summary.failed === 0 ? 0 : 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }
}

if (import.meta.main) process.exit(await main())
