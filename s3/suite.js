// S3 compatibility suite orchestration and live protocol runner.

import { reconcileManifest } from './manifest.js'
import { authScenarioLi } from './suite/auth.js'
import { bucketScenarioLi } from './suite/bucket.js'
import { S3Client } from './suite/client.js'
import { multipartScenarioLi } from './suite/multipart.js'
import { objectScenarioLi } from './suite/object.js'
import { policyScenarioLi } from './suite/policy.js'
import {
  DEFAULT_CASE_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  assertTimeoutMs,
  verifyS3Endpoint
} from './config.js'

export const SCENARIO_GROUP_MAP = {
  bucket: bucketScenarioLi,
  object: objectScenarioLi,
  multipart: multipartScenarioLi,
  auth: authScenarioLi,
  policy: policyScenarioLi
}

export const suiteScenarios = (scope = 'all') => {
  if (scope === 'manifest') return []
  if (scope === 'all') {
    const out = []
    for (const [group, li] of Object.entries(SCENARIO_GROUP_MAP)) {
      for (const item of li) out.push({ group, ...item })
    }
    return out
  }
  const li = SCENARIO_GROUP_MAP[scope]
  if (!li) throw new Error(`unknown S3 suite scope "${scope}"`)
  return li.map((item) => ({ group: scope, ...item }))
}

const formatError = (error) =>
  error instanceof Error ? error.stack || error.message : String(error)

const runWithTimeout = async (promise, timeout_ms, label) => {
  assertTimeoutMs(timeout_ms, `${label} timeout_ms`)
  let timer = null
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeout_ms}ms`))
        }, timeout_ms)
      })
    ])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

export const runSuite = async ({
  endpoint,
  access_key,
  secret_key,
  region = 'us-east-1',
  scope = 'all',
  json = false,
  progress,
  request_timeout_ms = DEFAULT_REQUEST_TIMEOUT_MS,
  case_timeout_ms = DEFAULT_CASE_TIMEOUT_MS,
  progress_write,
  scenarios
}) => {
  assertTimeoutMs(request_timeout_ms, 'request_timeout_ms')
  assertTimeoutMs(case_timeout_ms, 'case_timeout_ms')
  const manifest = reconcileManifest()
  if (scope === 'manifest') {
    const summary = {
      scope,
      implemented: manifest.implemented.summary,
      e2e: manifest.e2e.summary,
      expected: 0,
      executed: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      reconciled: true,
      results: []
    }
    if (json) console.log(JSON.stringify(summary, null, 2))
    else {
      console.log(
        `manifest ok: implemented=${manifest.implemented.summary.total} ` +
          `(run=${manifest.implemented.summary.run}, blocked=${manifest.implemented.summary.blocked}), ` +
          `e2e=${manifest.e2e.summary.total} ` +
          `(run=${manifest.e2e.summary.run}, blocked=${manifest.e2e.summary.blocked})`
      )
    }
    return summary
  }

  if (!access_key) {
    throw new Error(
      'S3 access key is required for wire tests; pass --access-key, --dsn s3://AK:SK@host:port, or AWS_ACCESS_KEY_ID'
    )
  }

  const scenario_li = scenarios ?? suiteScenarios(scope),
    emit_progress = progress ?? !json,
    writeProgress = progress_write ?? ((line) => process.stderr.write(`${line}\n`)),
    identity = await verifyS3Endpoint(endpoint, Math.min(request_timeout_ms, 5_000)),
    client = new S3Client({
      endpoint,
      access_key,
      secret_key,
      region,
      request_timeout_ms
    }),
    results = []

  let passed = 0,
    failed = 0

  for (let idx = 0; idx < scenario_li.length; ++idx) {
    const scenario = scenario_li[idx],
      started = Date.now(),
      tag = `[${idx + 1}/${scenario_li.length}]`
    if (emit_progress) {
      writeProgress(`${tag} START [${scenario.group}] ${scenario.name}`)
    }

    let primary_error = null,
      cleanup_error = null

    try {
      await runWithTimeout(
        scenario.run(client),
        case_timeout_ms,
        `case [${scenario.group}] ${scenario.name}`
      )
    } catch (error) {
      primary_error = error
    }

    try {
      await runWithTimeout(
        client.cleanupAll(),
        case_timeout_ms,
        `cleanup [${scenario.group}] ${scenario.name}`
      )
    } catch (error) {
      cleanup_error = error
    }

    const elapsed_ms = Date.now() - started
    if (primary_error === null && cleanup_error === null) {
      passed += 1
      results.push({
        group: scenario.group,
        name: scenario.name,
        ok: true,
        ms: elapsed_ms
      })
      if (!json) {
        console.log(`PASS [${scenario.group}] ${scenario.name} (${elapsed_ms}ms)`)
      } else if (emit_progress) {
        writeProgress(`${tag} PASS [${scenario.group}] ${scenario.name} (${elapsed_ms}ms)`)
      }
    } else {
      failed += 1
      let message
      if (primary_error !== null && cleanup_error !== null) {
        message = `${formatError(primary_error)}\n[cleanup error] ${formatError(cleanup_error)}`
      } else if (primary_error !== null) {
        message = formatError(primary_error)
      } else {
        message = `cleanup failed: ${formatError(cleanup_error)}`
      }
      results.push({
        group: scenario.group,
        name: scenario.name,
        ok: false,
        ms: elapsed_ms,
        error: message
      })
      if (!json) {
        console.error(`FAIL [${scenario.group}] ${scenario.name}: ${message}`)
      } else if (emit_progress) {
        const first_line = message.split('\n', 1)[0]
        writeProgress(
          `${tag} FAIL [${scenario.group}] ${scenario.name} (${elapsed_ms}ms): ${first_line}`
        )
      }
    }
  }

  const summary = {
    scope,
    endpoint,
    identity,
    implemented: manifest.implemented.summary,
    e2e: manifest.e2e.summary,
    expected: scenario_li.length,
    executed: passed + failed,
    passed,
    failed,
    skipped: 0,
    reconciled:
      results.length === scenario_li.length &&
      passed + failed === scenario_li.length &&
      new Set(results.map((item) => item.name)).size === results.length &&
      scenario_li.every((scenario) => results.some((item) => item.name === scenario.name)),
    results
  }
  if (json) console.log(JSON.stringify(summary, null, 2))
  else console.log(`s3 suite summary: ${passed} passed, ${failed} failed`)
  return summary
}
