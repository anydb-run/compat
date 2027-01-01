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

import { resolve } from 'node:path'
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
  DEFAULT_CASE_TIMEOUT_MS,
  DEFAULT_PORT,
  DEFAULT_REGION,
  DEFAULT_REQUEST_TIMEOUT_MS,
  S3_BASE_OPTION,
  SCOPE_LI,
  S3_ENGINE,
  assertDaemonProcessIdentity,
  configResolve,
  encodeRootS3AccessKey,
  extractS3AccessKeyFromLog,
  verifyS3Endpoint
} from './config.js'
import { CLIENT_LI, DEFAULT_ECO_TIMEOUT_MS, parseClientList, runEcoClients } from './eco_clients.js'
import * as manifestMod from './manifest.js'
import { runSuite } from './suite.js'

export const MODE_LI = ['single', 'multi', 'both']

const S3_RUN_OPTION = {
  ...S3_BASE_OPTION,
  'dsn-li': { type: 'string' },
  mode: { type: 'string' },
  eco: { type: 'boolean', default: false },
  'eco-clients': { type: 'string' },
  'eco-out': { type: 'string' }
}

export const help = () => {
  console.log(`S3 protocol compatibility suite

Local node: rebuilds anydbd and starts \`anydbd --s3-enabled true\`.
External instance: pass --dsn (http:// or s3://) for an already running S3 gateway.
Batch mode: pass --dsn-li <uri1,uri2,...> and --mode single|multi|both for reconciliation.

Options:
  --dsn <dsn>                  S3 endpoint URI (default: local anydbd on ${DEFAULT_HOST}:${DEFAULT_PORT})
  --dsn-li <u1,u2,...>         Comma-separated S3 endpoint URIs for multi-node batch execution
  --mode <mode>                Execution mode: ${MODE_LI.join(', ')} (default: single, or multi/both with --dsn-li)
  --host <host>                local listener host (default: ${DEFAULT_HOST})
  --port <port>                local listener port (default: ${DEFAULT_PORT})
  --access-key <ak>            S3 access key (also AWS_ACCESS_KEY_ID)
  --secret-key <sk>            S3 secret key (also AWS_SECRET_ACCESS_KEY / ANYDB_PASSWORD)
  --region <region>            SigV4 signing region (default: ${DEFAULT_REGION})
  --scope <name>               one of: ${SCOPE_LI.join(', ')} (default: all)
  --eco                        also run real ecosystem clients (rclone/restic/aws) when --scope all
  --eco-clients <c1,c2,...>    subset of ecosystem clients (${CLIENT_LI.join(', ')})
  --eco-out <path>             write sanitized JSON ecosystem report to file
  --json                       emit structured JSON report
  --progress                   emit unbuffered case progress diagnostics on stderr
  --request-timeout-ms <ms>    per-request HTTP timeout in ms (default: ${DEFAULT_REQUEST_TIMEOUT_MS})
  --case-timeout-ms <ms>       per-case execution/cleanup timeout in ms (default: ${DEFAULT_CASE_TIMEOUT_MS})
  --bin <path>                 anydbd binary (default: anydb/target/debug/anydbd)
  --config <dir>               anydbd directory containing node.nt (or ANYDB_CONFIG)
  --no-build                   skip \`cargo build -p anydb_srv\`
  --no-start                   connect to an already running local anydbd
  --help                       show this help
`)
}

export const parseRunArgs = (arg_li = Bun.argv.slice(2)) => optParse(S3_RUN_OPTION, arg_li)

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
      argv['dsn-li'] !== undefined ? argv['dsn-li'] : (env.ANYDB_S3_DSN_LI ?? env.ANYDB_DSN_LI),
    dsn_li = parseDsnList(raw_dsn_li),
    has_explicit_mode = argv.mode !== undefined,
    has_single_dsn = argv.dsn !== undefined || env.ANYDB_DSN !== undefined,
    mode = argv.mode ?? (dsn_li.length > 0 ? (has_single_dsn ? 'both' : 'multi') : 'single'),
    has_batch_flags = has_explicit_mode || dsn_li.length > 0

  if (!MODE_LI.includes(mode)) {
    throw new Error(`unknown S3 mode "${mode}"; expected ${MODE_LI.join(', ')}`)
  }
  if ((mode === 'multi' || mode === 'both') && dsn_li.length === 0) {
    throw new Error(`--mode ${mode} requires --dsn-li <uri1,uri2,...>`)
  }

  const base_opt = {
      ...argv,
      'dsn-li': undefined,
      mode: undefined,
      eco: undefined,
      'eco-clients': undefined,
      'eco-out': undefined
    },
    eco_enabled = Boolean(argv.eco) || env.ANYDB_S3_ECO === '1',
    eco_clients = parseClientList(argv['eco-clients']),
    eco_out = argv['eco-out'] ? resolve(String(argv['eco-out'])) : null,
    attachEco = (cfg) => ({
      ...cfg,
      eco_enabled,
      eco_clients,
      eco_out
    }),
    base_cfg = attachEco(configResolve(base_opt, env)),
    single_cfg = mode === 'single' || mode === 'both' ? base_cfg : null,
    multi_cfg_li =
      mode === 'multi' || mode === 'both'
        ? dsn_li.map((dsn) => attachEco(configResolve({ ...base_opt, dsn }, env)))
        : []

  return {
    mode,
    has_batch_flags,
    scope: base_cfg.scope,
    json: base_cfg.json,
    progress: base_cfg.progress,
    request_timeout_ms: base_cfg.request_timeout_ms,
    case_timeout_ms: base_cfg.case_timeout_ms,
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

// Resolves the expected case count for one scope from manifest totals.
export const expectedCountForScope = (totals, scope) => {
  if (scope === 'manifest' || scope === 'eco') return 0
  if (scope === 'all') return Number(totals?.implemented?.run ?? 0)
  return Number(totals?.implemented?.by_group?.[scope] ?? 0)
}

// Fails closed when one target summary cannot be reconciled case by case.
const reconcileRunSummary = (summary, expected_count, scope) => {
  const errors = [],
    results = Array.isArray(summary?.results) ? summary.results : [],
    passed = Number(summary?.passed ?? 0),
    failed = Number(summary?.failed ?? 0)

  if (!Number.isInteger(passed) || passed < 0)
    errors.push(`invalid passed count: ${summary?.passed}`)
  if (!Number.isInteger(failed) || failed < 0)
    errors.push(`invalid failed count: ${summary?.failed}`)
  if (results.length !== passed + failed)
    errors.push(`result count ${results.length} does not match passed+failed ${passed + failed}`)
  if (Number(summary?.skipped ?? 0) !== 0)
    errors.push(`skipped count is ${summary.skipped}, expected 0`)
  if (summary?.reconciled === false) errors.push('suite reported unreconciled execution')
  if (summary?.identity !== undefined && summary.identity?.anydb !== true)
    errors.push('target identity is not an AnyDB S3 gateway')
  if (summary?.expected !== undefined) {
    const expected = Number(summary.expected)
    if (!Number.isInteger(expected) || expected < 0)
      errors.push(`invalid expected count: ${summary.expected}`)
    else if (results.length !== expected)
      errors.push(`executed ${results.length} cases, expected ${expected} for scope ${scope}`)
    else if (expected_count !== undefined && expected_count !== expected)
      errors.push(
        `suite expected ${expected} cases, manifest discovered ${expected_count} for scope ${scope}`
      )
  }

  const seen = new Set()
  for (const item of results) {
    const name = item?.name
    if (typeof name !== 'string' || name.length === 0) {
      errors.push('result entry is missing a case name')
      continue
    }
    if (seen.has(name)) errors.push(`duplicate case result: ${name}`)
    seen.add(name)
    if (item.skipped === true || item.status === 'skipped') errors.push(`case ${name} was skipped`)
    if (item.ok !== true && item.ok !== false) errors.push(`case ${name} has a non-boolean result`)
  }
  return errors
}

const aggregateEnvSection = (runs) => {
  if (runs === null) return null
  let passed = 0,
    failed = 0
  const cases = [],
    daemon_errors = [],
    reconciliation_errors = [],
    target_li = []

  for (const run of runs) {
    const run_passed = Number(run.summary?.passed ?? 0),
      run_failed = Number(run.summary?.failed ?? 0),
      run_executed = run_passed + run_failed,
      run_errors = run.daemon_errors ?? [],
      run_reconcile_errors = (run.reconciliation_errors ?? []).map(
        (message) => `${run.endpoint}: ${message}`
      )

    passed += run_passed
    failed += run_failed
    daemon_errors.push(...run_errors)
    reconciliation_errors.push(...run_reconcile_errors)
    target_li.push({
      target: run.endpoint,
      ...(run.summary?.expected !== undefined ? { expected: run.summary.expected } : {}),
      executed: run_executed,
      passed: run_passed,
      failed: run_failed,
      skipped: 0,
      reconciled: run_reconcile_errors.length === 0,
      ...(run.process_identity ? { process_pid: run.process_identity.pid } : {}),
      daemon_errors: run_errors,
      ...(run_reconcile_errors.length > 0 ? { reconciliation_errors: run_reconcile_errors } : {})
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
    reconciled: reconciliation_errors.length === 0,
    reconciliation_errors,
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
    daemon_errors = [...(single?.daemon_errors ?? []), ...(multi?.daemon_errors ?? [])],
    reconciliation_errors = [
      ...(single?.reconciliation_errors ?? []),
      ...(multi?.reconciliation_errors ?? [])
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
    reconciled: reconciliation_errors.length === 0,
    reconciliation_errors,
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
  assertDaemonProcessIdentity,
  runSuite,
  runEcoClients,
  verifyS3Endpoint,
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

const runWithJsonSafeStdout = async (fn, { json, progress }) => {
  if (!json) return fn()
  const orig_log = console.log
  console.log = progress ? (...args) => process.stderr.write(`${args.join(' ')}\n`) : () => {}
  try {
    return await fn()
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

const executeSingleTarget = async (cfg, { quiet_suite = false, expected_count } = {}, deps) => {
  let daemon = null,
    process_identity = null
  const unbind = deps.daemonSignalBind(() => daemon)
  try {
    const ensured = await runWithJsonSafeStdout(
      () =>
        deps.daemonEnsure({
          engine: S3_ENGINE,
          config: cfg.config,
          host: cfg.host,
          port: cfg.port,
          bin: cfg.bin,
          build: cfg.build,
          start: cfg.start,
          password: cfg.password
        }),
      { json: cfg.json, progress: cfg.progress }
    )
    daemon = ensured.daemon
    process_identity = deps.assertDaemonProcessIdentity(daemon, cfg.bin)
    const log_offset = daemon ? deps.daemonLogOffset(daemon.log_path) : 0
    let access_key = cfg.access_key
    if (!access_key && daemon?.log_path) {
      const log_text = await deps.daemonLogText(daemon.log_path)
      access_key = extractS3AccessKeyFromLog(log_text) ?? encodeRootS3AccessKey(1n, 5)
    } else if (!access_key) {
      access_key = encodeRootS3AccessKey(1n, 5)
    }

    const ecoRun = async () =>
        deps.runEcoClients({
          endpoint: cfg.endpoint,
          access_key,
          secret_key: cfg.secret_key,
          region: cfg.region,
          out: cfg.eco_out ?? null,
          clients: cfg.eco_clients ?? [...CLIENT_LI],
          timeout_ms: Math.max(cfg.case_timeout_ms, DEFAULT_ECO_TIMEOUT_MS),
          json: quiet_suite ? true : cfg.json
        }),
      toEcoResults = (eco_report) =>
        eco_report.results.map((item) => ({
          group: 'eco',
          name: `eco_${item.client}`,
          ok: item.ok,
          ms: item.ms,
          ...(item.error ? { error: item.error } : {})
        }))

    let summary,
      effective_expected = expected_count

    if (cfg.scope === 'eco') {
      const identity = await deps.verifyS3Endpoint(
          cfg.endpoint,
          Math.min(cfg.request_timeout_ms, 5_000)
        ),
        eco_report = await ecoRun(),
        eco_results = toEcoResults(eco_report)
      summary = {
        scope: 'eco',
        endpoint: cfg.endpoint,
        identity,
        expected: eco_results.length,
        executed: eco_results.length,
        passed: eco_report.passed,
        failed: eco_report.failed,
        skipped: 0,
        reconciled: true,
        eco: eco_report,
        results: eco_results
      }
      effective_expected = eco_results.length
      if (!quiet_suite) {
        if (cfg.json) console.log(JSON.stringify(summary, null, 2))
        else console.log(`s3 eco summary: ${summary.passed} passed, ${summary.failed} failed`)
      }
    } else {
      const suite_opts = {
        endpoint: cfg.endpoint,
        access_key,
        secret_key: cfg.secret_key,
        region: cfg.region,
        scope: cfg.scope,
        json: quiet_suite ? true : cfg.json,
        progress: cfg.json ? cfg.progress : true,
        request_timeout_ms: cfg.request_timeout_ms,
        case_timeout_ms: cfg.case_timeout_ms
      }
      summary = quiet_suite
        ? await runSuiteQuietly(deps.runSuite, suite_opts)
        : await deps.runSuite(suite_opts)

      if (cfg.scope === 'all' && cfg.eco_enabled) {
        const eco_report = await ecoRun(),
          eco_results = toEcoResults(eco_report)
        summary = {
          ...summary,
          expected: Number(summary.expected ?? 0) + eco_results.length,
          executed: Number(summary.executed ?? 0) + eco_results.length,
          passed: Number(summary.passed ?? 0) + eco_report.passed,
          failed: Number(summary.failed ?? 0) + eco_report.failed,
          eco: eco_report,
          results: [...(summary.results ?? []), ...eco_results]
        }
        effective_expected =
          expected_count === undefined ? undefined : expected_count + eco_results.length
      }
    }

    const daemon_errors = await collectDaemonErrors(daemon, log_offset, deps)

    return {
      endpoint: cfg.endpoint,
      summary,
      daemon_errors,
      process_identity,
      reconciliation_errors: reconcileRunSummary(summary, effective_expected, cfg.scope)
    }
  } finally {
    unbind()
    await deps.daemonStop(daemon)
  }
}

const executeBatchTarget = async (cfg, label, deps, expected_count) => {
  if (!cfg.json) {
    console.log(`=== [${label}] ${cfg.endpoint} ===`)
  } else if (cfg.progress) {
    process.stderr.write(`=== [${label}] ${cfg.endpoint} ===\n`)
  }
  const started = Date.now()
  try {
    return await executeSingleTarget(cfg, { quiet_suite: cfg.json, expected_count }, deps)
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
      daemon_errors: [message],
      reconciliation_errors: []
    }
  }
}

// Executes single and/or multi-node S3 runs and produces the batch report.
export const runBatch = async (plan, custom_deps = {}) => {
  const deps = { ...defaultDeps(), ...custom_deps },
    totals = deps.manifestSummary(),
    expected_count = expectedCountForScope(totals, plan.scope)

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
      ? [await executeBatchTarget(plan.single_cfg, 'single', deps, expected_count)]
      : null,
    multi_runs = plan.multi_cfg_li.length > 0 ? [] : null

  if (multi_runs) {
    for (let idx = 0; idx < plan.multi_cfg_li.length; ++idx) {
      const cfg = plan.multi_cfg_li[idx]
      multi_runs.push(
        await executeBatchTarget(
          cfg,
          `multi ${idx + 1}/${plan.multi_cfg_li.length}`,
          deps,
          expected_count
        )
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
    console.error('anydbd errors logged during S3 run:\n' + report.daemon_errors.join('\n'))
  }
  if (report.reconciliation_errors.length > 0) {
    console.error('S3 result reconciliation failed:\n' + report.reconciliation_errors.join('\n'))
  }

  const exit_code =
    report.failed === 0 &&
    report.daemon_errors.length === 0 &&
    report.reconciliation_errors.length === 0
      ? 0
      : 1
  return { exit_code, report }
}

export const main = async (arg_li = Bun.argv.slice(2), env = process.env, custom_deps = {}) => {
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
    const expected_count = expectedCountForScope(deps.manifestSummary(), cfg.scope),
      { summary, daemon_errors, reconciliation_errors } = await executeSingleTarget(
        cfg,
        { expected_count },
        deps
      )
    if (daemon_errors.length > 0) {
      console.error('anydbd errors logged during S3 run:\n' + daemon_errors.join('\n'))
      return 1
    }
    if (reconciliation_errors.length > 0) {
      console.error('S3 result reconciliation failed:\n' + reconciliation_errors.join('\n'))
      return 1
    }
    return summary.failed === 0 ? 0 : 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }
}

if (import.meta.main) process.exit(await main())
