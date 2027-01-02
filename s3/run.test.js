import { describe, expect, test } from 'bun:test'
import { encodeRootS3AccessKey } from './config.js'
import {
  MODE_LI,
  main,
  manifestSummary,
  parseDsnList,
  parseRunArgs,
  resolveRunPlan,
  runBatch,
  summarizeBatchResults
} from './run.js'

const SAMPLE_AK2 = encodeRootS3AccessKey(1n, 99n)

const captureStdout = async (fn) => {
  const orig = console.log,
    lines = []
  console.log = (...args) => lines.push(args.join(' '))
  try {
    const res = await fn()
    return { res, text: lines.join('\n') }
  } finally {
    console.log = orig
  }
}

const silenceErrors = async (fn) => {
  const orig = console.error,
    lines = []
  console.error = (...args) => lines.push(args.join(' '))
  try {
    const res = await fn()
    return { res, err_text: lines.join('\n') }
  } finally {
    console.error = orig
  }
}

describe('S3 runner argument parsing and mode planning', () => {
  test('preserves default single-node resolution when batch flags are omitted', () => {
    const argv = parseRunArgs([]),
      plan = resolveRunPlan(argv, {})

    expect(MODE_LI).toEqual(['single', 'multi', 'both'])
    expect(plan.mode).toBe('single')
    expect(plan.has_batch_flags).toBe(false)
    expect(plan.single_cfg).not.toBeNull()
    expect(plan.single_cfg.endpoint).toBe('http://127.0.0.1:9010')
    expect(plan.multi_cfg_li).toEqual([])
  })

  test('parses --dsn-li comma lists and rejects empty entries', () => {
    expect(parseDsnList(undefined)).toEqual([])
    expect(parseDsnList(' s3://AK1:SK1@127.0.0.1:9001 , http://127.0.0.1:9002 ')).toEqual([
      's3://AK1:SK1@127.0.0.1:9001',
      'http://127.0.0.1:9002'
    ])
    expect(() => parseDsnList('')).toThrow('--dsn-li must be a non-empty')
    expect(() => parseDsnList('http://127.0.0.1:9001,')).toThrow('empty DSN entry')
    expect(() => parseDsnList(',http://127.0.0.1:9001')).toThrow('empty DSN entry')
  })

  test('resolves --dsn-li default multi mode and explicit single|multi|both modes', () => {
    const multi_plan = resolveRunPlan(
      parseRunArgs(['--dsn-li', 's3://AK1:SK1@node1:9001,s3://AK2:SK2@node2:9002', '--json']),
      {}
    )
    expect(multi_plan.mode).toBe('multi')
    expect(multi_plan.has_batch_flags).toBe(true)
    expect(multi_plan.json).toBe(true)
    expect(multi_plan.single_cfg).toBeNull()
    expect(multi_plan.multi_cfg_li.map((c) => c.endpoint)).toEqual([
      'http://node1:9001',
      'http://node2:9002'
    ])
    expect(multi_plan.multi_cfg_li.map((c) => c.access_key)).toEqual(['AK1', 'AK2'])

    const both_auto_plan = resolveRunPlan(
      parseRunArgs(['--dsn', 's3://AK0:SK0@single:9000', '--dsn-li', 's3://AK1:SK1@node1:9001']),
      {}
    )
    expect(both_auto_plan.mode).toBe('both')
    expect(both_auto_plan.single_cfg.endpoint).toBe('http://single:9000')
    expect(both_auto_plan.multi_cfg_li.map((c) => c.endpoint)).toEqual(['http://node1:9001'])

    const explicit_both = resolveRunPlan(
      parseRunArgs(['--mode', 'both', '--dsn-li', 'http://node1:9001,http://node2:9002']),
      {}
    )
    expect(explicit_both.mode).toBe('both')
    expect(explicit_both.single_cfg.external).toBe(false)
    expect(explicit_both.multi_cfg_li.length).toBe(2)

    const explicit_single = resolveRunPlan(
      parseRunArgs(['--mode', 'single', '--dsn-li', 'http://node1:9001']),
      {}
    )
    expect(explicit_single.mode).toBe('single')
    expect(explicit_single.single_cfg).not.toBeNull()
    expect(explicit_single.multi_cfg_li).toEqual([])
  })

  test('fails closed on invalid --mode or missing --dsn-li for multi/both', () => {
    expect(() => resolveRunPlan(parseRunArgs(['--mode', 'cluster']), {})).toThrow('unknown S3 mode')
    expect(() => resolveRunPlan(parseRunArgs(['--mode', 'multi']), {})).toThrow(
      '--mode multi requires --dsn-li'
    )
    expect(() => resolveRunPlan(parseRunArgs(['--mode', 'both']), {})).toThrow(
      '--mode both requires --dsn-li'
    )
  })
})

describe('S3 batch report aggregation and fail-closed execution', () => {
  test('aggregates single + multi environment sections and implemented totals', () => {
    const totals = manifestSummary(),
      report = summarizeBatchResults({
        mode: 'both',
        scope: 'all',
        implemented: totals.implemented,
        e2e: totals.e2e,
        single_runs: [
          {
            endpoint: 'http://127.0.0.1:9000',
            daemon_errors: [],
            summary: {
              passed: 2,
              failed: 0,
              results: [
                { group: 'bucket', name: 'create_bucket', ok: true, ms: 4 },
                { group: 'object', name: 'put_get', ok: true, ms: 7 }
              ]
            }
          }
        ],
        multi_runs: [
          {
            endpoint: 'http://node1:9001',
            daemon_errors: [],
            summary: {
              passed: 1,
              failed: 1,
              results: [
                { group: 'bucket', name: 'create_bucket', ok: true, ms: 5 },
                {
                  group: 'object',
                  name: 'put_get',
                  ok: false,
                  ms: 9,
                  error: 'etag mismatch'
                }
              ]
            }
          },
          {
            endpoint: 'http://node2:9002',
            daemon_errors: [],
            summary: {
              passed: 2,
              failed: 0,
              results: [
                { group: 'bucket', name: 'create_bucket', ok: true, ms: 6 },
                { group: 'object', name: 'put_get', ok: true, ms: 8 }
              ]
            }
          }
        ]
      })

    expect(report.implemented.total).toBe(458)
    expect(report.implemented.run + report.implemented.blocked).toBe(458)
    expect(report.executed).toBe(6)
    expect(report.passed).toBe(5)
    expect(report.failed).toBe(1)
    expect(report.skipped).toBe(0)
    expect(report.single.executed).toBe(2)
    expect(report.single.passed).toBe(2)
    expect(report.single.failed).toBe(0)
    expect(report.single.skipped).toBe(0)
    expect(report.multi.executed).toBe(4)
    expect(report.multi.passed).toBe(3)
    expect(report.multi.failed).toBe(1)
    expect(report.multi.skipped).toBe(0)
    expect(report.multi.target_li.map((t) => t.target)).toEqual([
      'http://node1:9001',
      'http://node2:9002'
    ])
    expect(report.cases).toEqual([
      {
        name: 'create_bucket',
        group: 'bucket',
        status: 'passed',
        ms: 4,
        target: 'http://127.0.0.1:9000'
      },
      {
        name: 'put_get',
        group: 'object',
        status: 'passed',
        ms: 7,
        target: 'http://127.0.0.1:9000'
      },
      {
        name: 'create_bucket',
        group: 'bucket',
        status: 'passed',
        ms: 5,
        target: 'http://node1:9001'
      },
      {
        name: 'put_get',
        group: 'object',
        status: 'failed',
        ms: 9,
        target: 'http://node1:9001',
        error: 'etag mismatch'
      },
      {
        name: 'create_bucket',
        group: 'bucket',
        status: 'passed',
        ms: 6,
        target: 'http://node2:9002'
      },
      {
        name: 'put_get',
        group: 'object',
        status: 'passed',
        ms: 8,
        target: 'http://node2:9002'
      }
    ])
  })

  test('emits single structured JSON batch report for --mode both --json', async () => {
    const seen_endpoints = []
    let stopped = 0

    const fakeDeps = {
      daemonEnsure: async ({ port }) => ({
        daemon: port === '9010' ? { log_path: '/tmp/fake-s3.log', child: { exitCode: 0 } } : null,
        log_path: '/tmp/fake-s3.log'
      }),
      daemonStop: async (daemon) => {
        if (daemon) stopped += 1
      },
      daemonLogOffset: () => 0,
      daemonLogText: async () => `INFO s3=${SAMPLE_AK2}\n`,
      daemonCrashIn: () => '',
      daemonLogErrorLi: async () => [],
      daemonSignalBind: () => () => {},
      manifestSummary: () => ({
        implemented: { total: 458, run: 381, blocked: 77, by_group: {} }
      }),
      runSuite: async ({ endpoint }) => {
        seen_endpoints.push(endpoint)
        return {
          scope: 'all',
          endpoint,
          passed: 1,
          failed: 0,
          results: [{ group: 'bucket', name: 'list_buckets', ok: true, ms: 3 }]
        }
      }
    }

    const { res: code, text } = await captureStdout(() =>
      main(
        ['--mode', 'both', '--dsn-li', 's3://AK1:SK1@n1:9001,s3://AK2:SK2@n2:9002', '--json'],
        {},
        fakeDeps
      )
    )

    expect(code).toBe(0)
    expect(stopped).toBe(1)
    expect(seen_endpoints).toEqual(['http://127.0.0.1:9010', 'http://n1:9001', 'http://n2:9002'])
    const parsed = JSON.parse(text)
    expect(parsed.mode).toBe('both')
    expect(parsed.implemented.total).toBe(458)
    expect(parsed.executed).toBe(3)
    expect(parsed.passed).toBe(3)
    expect(parsed.failed).toBe(0)
    expect(parsed.skipped).toBe(0)
    expect(parsed.single.executed).toBe(1)
    expect(parsed.multi.executed).toBe(2)
    expect(parsed.cases.map((c) => c.target)).toEqual([
      'http://127.0.0.1:9010',
      'http://n1:9001',
      'http://n2:9002'
    ])
  })

  test('fails closed with exit code 1 on daemon crash/error logs even when suite passes', async () => {
    const plan = resolveRunPlan(parseRunArgs(['--mode', 'single', '--json']), {}),
      { res, err_text } = await silenceErrors(() =>
        captureStdout(() =>
          runBatch(plan, {
            daemonEnsure: async () => ({
              daemon: { log_path: '/tmp/fake-crash.log' }
            }),
            daemonStop: async () => {},
            daemonLogOffset: () => 0,
            daemonLogText: async () => 'panicked at proto/s3/gateway/src/lib.rs:1\n',
            daemonCrashIn: () => 'panicked at',
            daemonLogErrorLi: async () => ['ERROR: unexpected state'],
            daemonSignalBind: () => () => {},
            manifestSummary: () => ({
              implemented: { total: 458, run: 381, blocked: 77, by_group: {} }
            }),
            runSuite: async ({ endpoint }) => ({
              scope: 'all',
              endpoint,
              passed: 1,
              failed: 0,
              results: [{ group: 'object', name: 'put_object', ok: true, ms: 2 }]
            })
          })
        )
      )

    expect(res.res.exit_code).toBe(1)
    expect(res.res.report.daemon_errors).toEqual([
      'panic/crash signature: panicked at',
      'ERROR: unexpected state'
    ])
    expect(JSON.parse(res.text).daemon_errors.length).toBe(2)
    expect(err_text).toContain('panicked at')
  })

  test('records connectivity failures fail-closed with exit code 1 in batch mode', async () => {
    const plan = resolveRunPlan(
        parseRunArgs(['--mode', 'multi', '--dsn-li', 'http://node1:9001', '--json']),
        {}
      ),
      { res, err_text } = await silenceErrors(() =>
        captureStdout(() =>
          runBatch(plan, {
            daemonEnsure: async () => {
              throw new Error('no anydbd listening on node1:9001')
            },
            daemonStop: async () => {},
            daemonSignalBind: () => () => {},
            manifestSummary: () => ({
              implemented: { total: 458, run: 381, blocked: 77, by_group: {} }
            })
          })
        )
      )

    expect(res.res.exit_code).toBe(1)
    expect(res.res.report.failed).toBe(1)
    expect(res.res.report.skipped).toBe(0)
    expect(res.res.report.multi.cases).toEqual([
      {
        name: 'target_init',
        group: 'connectivity',
        status: 'failed',
        ms: expect.any(Number),
        target: 'http://node1:9001',
        error: 'no anydbd listening on node1:9001'
      }
    ])
    expect(err_text).toContain('no anydbd listening on node1:9001')
  })

  test('keeps legacy single-node main() flow intact when batch flags are absent', async () => {
    let suite_calls = 0
    const code = await main(
      [],
      {},
      {
        daemonEnsure: async () => ({
          daemon: { log_path: '/tmp/legacy.log' }
        }),
        daemonStop: async () => {},
        daemonLogOffset: () => 0,
        daemonLogText: async () => `INFO s3=${SAMPLE_AK2}\n`,
        daemonCrashIn: () => '',
        daemonLogErrorLi: async () => [],
        daemonSignalBind: () => () => {},
        runSuite: async ({ endpoint, access_key }) => {
          suite_calls += 1
          expect(endpoint).toBe('http://127.0.0.1:9010')
          expect(access_key).toBe(SAMPLE_AK2)
          return {
            passed: 1,
            failed: 0,
            results: [{ group: 'bucket', name: 'list_buckets', ok: true, ms: 1 }]
          }
        }
      }
    )
    expect(code).toBe(0)
    expect(suite_calls).toBe(1)

    // Legacy AK1 lines in daemon logs are ignored and fall back to AK2 root encoding.
    let seen_ak = ''
    const ak1_code = await main(
      [],
      {},
      {
        daemonEnsure: async () => ({
          daemon: { log_path: '/tmp/legacy-ak1.log' }
        }),
        daemonStop: async () => {},
        daemonLogOffset: () => 0,
        daemonLogText: async () => 'INFO s3=AK000000000000000100000005AABBCCDD\n',
        daemonCrashIn: () => '',
        daemonLogErrorLi: async () => [],
        daemonSignalBind: () => () => {},
        runSuite: async ({ access_key }) => {
          seen_ak = access_key
          return {
            passed: 1,
            failed: 0,
            results: [{ group: 'bucket', name: 'list_buckets', ok: true, ms: 1 }]
          }
        }
      }
    )
    expect(ak1_code).toBe(0)
    expect(seen_ak).toBe(encodeRootS3AccessKey(1n, 5))
  })

  test('executes external 4-node --dsn-li wiring over real TCP without spawning anydbd', async () => {
    const server_li = [],
      seen_requests = []

    for (let i = 0; i < 4; ++i) {
      const idx = i
      server_li.push(
        Bun.serve({
          hostname: '127.0.0.1',
          port: 0,
          fetch(req) {
            seen_requests.push({ idx, method: req.method, path: new URL(req.url).pathname })
            return new Response('', {
              status: 200,
              headers: {
                'x-amz-request-id': `req-${idx.toString(16).padStart(4, '0')}-0000000000000001`
              }
            })
          }
        })
      )
    }

    try {
      const dsn_li = server_li
        .map((s, idx) => `s3://${SAMPLE_AK2}:secret${idx}@127.0.0.1:${s.port}`)
        .join(',')
      const seen_targets = []
      const { res: code, text } = await captureStdout(() =>
        main(
          ['--dsn-li', dsn_li, '--mode', 'multi', '--json'],
          {},
          {
            runSuite: async ({ endpoint, access_key, secret_key, scope }) => {
              const { verifyS3Endpoint } = await import('./config.js')
              const probe = await verifyS3Endpoint(endpoint)
              seen_targets.push({
                endpoint,
                access_key,
                secret_key,
                scope,
                req_id: probe.request_id
              })
              return {
                scope,
                endpoint,
                passed: 381,
                failed: 0,
                expected: 381,
                executed: 381,
                skipped: 0,
                reconciled: true,
                identity: { anydb: true, request_id: 'req-0000-0000000000000001' },
                results: Array.from({ length: 381 }, (_, i) => ({
                  group: 'bucket',
                  name: `test_case_${i}`,
                  ok: true,
                  ms: 1
                }))
              }
            }
          }
        )
      )

      expect(code).toBe(0)
      const report = JSON.parse(text)
      expect(report.mode).toBe('multi')
      expect(report.implemented.total).toBe(458)
      expect(report.implemented.run).toBe(381)
      expect(report.implemented.blocked).toBe(77)
      expect(report.executed).toBe(381 * 4)
      expect(report.passed).toBe(381 * 4)
      expect(report.failed).toBe(0)
      expect(report.skipped).toBe(0)
      expect(report.multi.target_li.length).toBe(4)
      expect(seen_targets.map((t) => t.secret_key)).toEqual([
        'secret0',
        'secret1',
        'secret2',
        'secret3'
      ])
      expect(seen_requests.length).toBe(4)
    } finally {
      for (const s of server_li) s.stop(true)
    }
  })

  test('fails closed when discovered cases and executed results do not reconcile', async () => {
    const plan = resolveRunPlan(parseRunArgs(['--mode', 'single', '--json']), {}),
      { res, err_text } = await silenceErrors(() =>
        captureStdout(() =>
          runBatch(plan, {
            daemonEnsure: async () => ({
              daemon: { log_path: '/tmp/fake-reconcile.log' }
            }),
            daemonStop: async () => {},
            daemonLogOffset: () => 0,
            daemonLogText: async () => '',
            daemonCrashIn: () => '',
            daemonLogErrorLi: async () => [],
            daemonSignalBind: () => () => {},
            manifestSummary: () => ({
              implemented: { total: 458, run: 381, blocked: 77, by_group: {} }
            }),
            runSuite: async ({ endpoint }) => ({
              scope: 'all',
              endpoint,
              expected: 381,
              executed: 1,
              passed: 1,
              failed: 0,
              skipped: 0,
              reconciled: false,
              results: [{ group: 'bucket', name: 'list_buckets', ok: true, ms: 2 }]
            })
          })
        )
      )

    expect(res.res.exit_code).toBe(1)
    expect(res.res.report.reconciled).toBe(false)
    expect(res.res.report.reconciliation_errors.length).toBeGreaterThan(0)
    expect(res.res.report.reconciliation_errors.join('\n')).toContain(
      'suite reported unreconciled execution'
    )
    expect(err_text).toContain('S3 result reconciliation failed')
  })

  test('fails closed when the started daemon is not anydbd', async () => {
    const plan = resolveRunPlan(parseRunArgs(['--mode', 'single', '--json']), {}),
      { res, err_text } = await silenceErrors(() =>
        captureStdout(() =>
          runBatch(plan, {
            daemonEnsure: async () => ({
              daemon: { log_path: '/tmp/fake-identity.log' }
            }),
            daemonStop: async () => {},
            assertDaemonProcessIdentity: () => {
              throw new Error('refusing reference RustFS process target')
            },
            manifestSummary: () => ({
              implemented: { total: 458, run: 381, blocked: 77, by_group: {} }
            })
          })
        )
      )

    expect(res.res.exit_code).toBe(1)
    expect(res.res.report.failed).toBe(1)
    expect(res.res.report.daemon_errors.join('\n')).toContain(
      'refusing reference RustFS process target'
    )
    expect(err_text).toContain('refusing reference RustFS process target')
  })

  test('keeps --dsn http://127.0.0.1:9010 --no-build --no-start runnable with default root access key', async () => {
    const { encodeRootS3AccessKey } = await import('./config.js')
    let seen_opts = null
    const code = await main(
      [
        '--dsn',
        'http://127.0.0.1:9010',
        '--no-build',
        '--no-start',
        '--scope',
        'auth',
        '--request-timeout-ms',
        '15000',
        '--case-timeout-ms',
        '45000'
      ],
      {},
      {
        daemonEnsure: async (opts) => {
          expect(opts.build).toBe(false)
          expect(opts.start).toBe(false)
          return { daemon: null }
        },
        daemonStop: async () => {},
        daemonSignalBind: () => () => {},
        runSuite: async (opts) => {
          seen_opts = opts
          return {
            scope: opts.scope,
            endpoint: opts.endpoint,
            passed: 38,
            failed: 0,
            expected: 38,
            executed: 38,
            skipped: 0,
            reconciled: true,
            identity: { anydb: true, request_id: 'req-0000-0000000000000001' },
            results: Array.from({ length: 38 }, (_, i) => ({
              group: 'auth',
              name: `auth_case_${i}`,
              ok: true,
              ms: 1
            }))
          }
        }
      }
    )

    expect(code).toBe(0)
    expect(seen_opts.endpoint).toBe('http://127.0.0.1:9010')
    expect(seen_opts.access_key).toBe(encodeRootS3AccessKey(1n, 5))
    expect(seen_opts.secret_key).toBe('secret')
    expect(seen_opts.progress).toBe(true)
    expect(seen_opts.request_timeout_ms).toBe(15000)
    expect(seen_opts.case_timeout_ms).toBe(45000)
  })

  test('keeps --json stdout valid single JSON even when daemonEnsure logs and --progress writes stderr', async () => {
    const stderr_lines = [],
      orig_stderr_write = process.stderr.write.bind(process.stderr)
    process.stderr.write = (chunk) => {
      stderr_lines.push(String(chunk))
      return true
    }
    try {
      const { res: code, text } = await captureStdout(() =>
        main(
          ['--mode', 'single', '--json', '--progress'],
          {},
          {
            daemonEnsure: async () => {
              console.log('building anydbd')
              console.log('starting anydbd on 127.0.0.1:9010')
              return { daemon: { log_path: '/tmp/fake-s3-json.log' } }
            },
            daemonStop: async () => {},
            daemonLogOffset: () => 0,
            daemonLogText: async () => `INFO s3=${SAMPLE_AK2}\n`,
            daemonCrashIn: () => '',
            daemonLogErrorLi: async () => [],
            daemonSignalBind: () => () => {},
            manifestSummary: () => ({
              implemented: { total: 458, run: 381, blocked: 77, by_group: {} }
            }),
            runSuite: async ({ endpoint, progress }) => {
              expect(progress).toBe(true)
              return {
                scope: 'all',
                endpoint,
                passed: 1,
                failed: 0,
                results: [{ group: 'bucket', name: 'list_buckets', ok: true, ms: 2 }]
              }
            }
          }
        )
      )

      expect(code).toBe(0)
      const parsed = JSON.parse(text)
      expect(parsed.mode).toBe('single')
      expect(parsed.passed).toBe(1)
      const err_joined = stderr_lines.join('')
      expect(err_joined).toContain('=== [single] http://127.0.0.1:9010 ===')
      expect(err_joined).toContain('building anydbd')
    } finally {
      process.stderr.write = orig_stderr_write
    }
  })

  test('executes --scope eco standalone and --scope all --eco via eco_clients runner', async () => {
    let seen_eco_cfg = null,
      suite_called = 0
    const { res: eco_code, text: eco_text } = await captureStdout(() =>
      main(
        [
          '--dsn',
          's3://AKMOCK:SKMOCK@127.0.0.1:9010',
          '--scope',
          'eco',
          '--eco-clients',
          'rclone,aws',
          '--json'
        ],
        {},
        {
          daemonEnsure: async () => ({ daemon: null }),
          daemonStop: async () => {},
          daemonSignalBind: () => () => {},
          verifyS3Endpoint: async () => ({
            status: 403,
            request_id: 'req-0000-0000000000000001',
            anydb: true
          }),
          runEcoClients: async (cfg) => {
            seen_eco_cfg = cfg
            return {
              ok: true,
              endpoint: cfg.endpoint,
              clients: cfg.clients,
              passed: 2,
              failed: 0,
              results: [
                { client: 'rclone', ok: true, ms: 5, steps: ['mkdir', 'purge'] },
                { client: 'aws', ok: true, ms: 6, steps: ['mb', 'rb'] }
              ]
            }
          },
          runSuite: async () => {
            suite_called += 1
            return {}
          }
        }
      )
    )
    expect(eco_code).toBe(0)
    expect(suite_called).toBe(0)
    expect(seen_eco_cfg.clients).toEqual(['rclone', 'aws'])
    const eco_summary = JSON.parse(eco_text)
    expect(eco_summary.scope).toBe('eco')
    expect(eco_summary.passed).toBe(2)
    expect(eco_summary.failed).toBe(0)

    const all_code = await main(
      ['--dsn', 's3://AKMOCK:SKMOCK@127.0.0.1:9010', '--scope', 'all', '--eco', '--json'],
      {},
      {
        daemonEnsure: async () => ({ daemon: null }),
        daemonStop: async () => {},
        daemonSignalBind: () => () => {},
        manifestSummary: () => ({
          implemented: { total: 458, run: 1, blocked: 0, by_group: {} }
        }),
        runSuite: async ({ endpoint }) => ({
          scope: 'all',
          endpoint,
          expected: 1,
          executed: 1,
          passed: 1,
          failed: 0,
          skipped: 0,
          reconciled: true,
          identity: { anydb: true },
          results: [{ group: 'bucket', name: 'list_buckets', ok: true, ms: 1 }]
        }),
        runEcoClients: async () => ({
          ok: true,
          passed: 1,
          failed: 0,
          results: [{ client: 'rclone', ok: true, ms: 2, steps: ['mkdir'] }]
        })
      }
    )
    expect(all_code).toBe(0)
  })
})
