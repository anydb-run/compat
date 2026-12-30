// S3 compatibility suite orchestration and live protocol runner.

import { reconcileManifest } from './manifest.js'
import { authScenarioLi } from './suite/auth.js'
import { bucketScenarioLi } from './suite/bucket.js'
import { S3Client } from './suite/client.js'
import { multipartScenarioLi } from './suite/multipart.js'
import { objectScenarioLi } from './suite/object.js'
import { policyScenarioLi } from './suite/policy.js'
import { verifyS3Endpoint } from './config.js'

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

export const runSuite = async ({
  endpoint,
  access_key,
  secret_key,
  region = 'us-east-1',
  scope = 'all',
  json = false
}) => {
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

  const scenario_li = suiteScenarios(scope),
    identity = await verifyS3Endpoint(endpoint),
    client = new S3Client({ endpoint, access_key, secret_key, region }),
    results = []

  let passed = 0,
    failed = 0

  for (const scenario of scenario_li) {
    const started = Date.now()
    try {
      await scenario.run(client)
      passed += 1
      results.push({
        group: scenario.group,
        name: scenario.name,
        ok: true,
        ms: Date.now() - started
      })
      if (!json) {
        console.log(`PASS [${scenario.group}] ${scenario.name} (${Date.now() - started}ms)`)
      }
    } catch (error) {
      failed += 1
      const message = error instanceof Error ? error.stack || error.message : String(error)
      results.push({
        group: scenario.group,
        name: scenario.name,
        ok: false,
        ms: Date.now() - started,
        error: message
      })
      if (!json) {
        console.error(`FAIL [${scenario.group}] ${scenario.name}: ${message}`)
      }
    } finally {
      await client.cleanupAll()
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
      scenario_li.every((scenario) =>
        results.some((item) => item.name === scenario.name)
      ),
    results
  }
  if (json) console.log(JSON.stringify(summary, null, 2))
  else console.log(`s3 suite summary: ${passed} passed, ${failed} failed`)
  return summary
}
