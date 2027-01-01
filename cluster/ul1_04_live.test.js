import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  UL104_PROTOCOLS,
  createDryRunTransport,
  createLiveTransport,
  decodeDnsTxtResponse,
  encodeDnsTxtQuery,
  findMissingLiveServices,
  parseCliArgs,
  runCli,
  runUl104ProtocolLoop
} from './ul1_04_live.js'

const buildMockTransportWithHooks = (overrides = {}) => {
  const base = createDryRunTransport(),
    calls = [],
    cleanups = []

  const wrap = (proto, fnName) => async (ctx) => {
    calls.push({ proto, reqId: ctx.reqId, prefix: ctx.prefix })
    if (overrides[proto]?.[fnName]) return overrides[proto][fnName](ctx, base[proto])
    return base[proto][fnName](ctx)
  }

  const wrapCleanup = (proto) => async (ctx) => {
    cleanups.push({ proto, reqId: ctx.reqId, prefix: ctx.prefix })
    if (overrides[proto]?.cleanup) return overrides[proto].cleanup(ctx, base[proto])
    return base[proto].cleanup(ctx)
  }

  return {
    calls,
    cleanups,
    transport: {
      isMock: true,
      provisionTenants: overrides.provisionTenants,
      cleanupTenants: overrides.cleanupTenants,
      pg:
        overrides.pg === null
          ? undefined
          : { writeAndRead: wrap('pg', 'writeAndRead'), cleanup: wrapCleanup('pg') },
      s3:
        overrides.s3 === null
          ? undefined
          : { putReadAndNotify: wrap('s3', 'putReadAndNotify'), cleanup: wrapCleanup('s3') },
      worker:
        overrides.worker === null
          ? undefined
          : {
              invokeAndCorrelate: wrap('worker', 'invokeAndCorrelate'),
              cleanup: wrapCleanup('worker')
            },
      cron:
        overrides.cron === null
          ? undefined
          : { scheduleAndVerify: wrap('cron', 'scheduleAndVerify'), cleanup: wrapCleanup('cron') },
      dns:
        overrides.dns === null
          ? undefined
          : { writeAndVerify: wrap('dns', 'writeAndVerify'), cleanup: wrapCleanup('dns') },
      mail:
        overrides.mail === null
          ? undefined
          : { deliverAndVerify: wrap('mail', 'deliverAndVerify'), cleanup: wrapCleanup('mail') }
    }
  }
}

describe('UL1_04 protocol loop dry-run and CLI contract', () => {
  test('dry-run validates all 6 protocols with unique correlation IDs and randomized tenants', async () => {
    const report = await runUl104ProtocolLoop({ dryRun: true })

    expect(report.mode).toBe('dry-run')
    expect(report.runId).toMatch(/^ul104_[a-z0-9]+_[0-9a-f]{8}$/)
    expect(report.allPassed).toBe(true)
    expect(report.cleanupVerified).toBe(true)
    expect(report.missingServices).toEqual([])
    expect(report.tenantA.org).toBe(`${report.runId}_ta`)
    expect(report.tenantB.org).toBe(`${report.runId}_tb`)
    expect(report.tenantA.org).not.toBe(report.tenantB.org)
    expect(report.protocols.map((p) => p.protocol)).toEqual(UL104_PROTOCOLS)

    const seenReqIds = new Set()
    for (const item of report.protocols) {
      expect(item.reqId.startsWith(`${report.runId}-${item.protocol}-`)).toBe(true)
      expect(seenReqIds.has(item.reqId)).toBe(false)
      seenReqIds.add(item.reqId)
      expect(item.positiveReadbackOk).toBe(true)
      expect(item.crossTenantRejectedOk).toBe(true)
      expect(item.idempotentOk).toBe(true)
      expect(item.cleanupOk).toBe(true)
      expect(item.passed).toBe(true)
      expect(item.expected).toBeDefined()
      expect(item.actual).toBeDefined()
    }
  })

  test('CLI writes structured JSON report in --dry-run and fails closed without live endpoints', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ul104-cli-'))
    try {
      const okOut = join(dir, 'dry-run.json'),
        okCode = await runCli(['--dry-run', '--out', okOut], { env: {} })
      expect(okCode).toBe(0)
      const okReport = JSON.parse(readFileSync(okOut, 'utf8'))
      expect(okReport.allPassed).toBe(true)
      expect(okReport.protocols.length).toBe(6)

      const failOut = join(dir, 'missing-live.json'),
        failCode = await runCli(['--out', failOut], { env: {} })
      expect(failCode).toBe(1)
      const failReport = JSON.parse(readFileSync(failOut, 'utf8'))
      expect(failReport.allPassed).toBe(false)
      expect(failReport.cleanupVerified).toBe(false)
      expect(failReport.missingServices).toEqual(UL104_PROTOCOLS)
      expect(failReport.protocols.every((p) => p.passed === false)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('UL1_04 fail-closed service validation and cross-protocol correlation', () => {
  test('rejects mock transport when invoked in live mode without allowMockTransport', async () => {
    const { transport } = buildMockTransportWithHooks()
    const report = await runUl104ProtocolLoop({ transport })

    expect(report.allPassed).toBe(false)
    expect(report.missingServices).toEqual(UL104_PROTOCOLS)
    expect(report.cleanupVerified).toBe(false)
    for (const item of report.protocols) {
      expect(item.passed).toBe(false)
      expect(item.actual.error).toBe('MOCK_TRANSPORT_FORBIDDEN_IN_LIVE')
    }
  })

  test('fails closed if any single protocol handler is missing or returns skipped', async () => {
    const { transport: missingDnsTransport } = buildMockTransportWithHooks({ dns: null }),
      r1 = await runUl104ProtocolLoop({ transport: missingDnsTransport, allowMockTransport: true })
    expect(r1.allPassed).toBe(false)
    expect(r1.missingServices).toEqual(['dns'])
    expect(r1.protocols.find((p) => p.protocol === 'dns')?.passed).toBe(false)
    expect(r1.protocols.find((p) => p.protocol === 'pg')?.passed).toBe(true)

    const { transport: skippedMailTransport } = buildMockTransportWithHooks({
        mail: {
          deliverAndVerify: async () => ({
            skipped: true,
            positiveReadbackOk: true,
            crossTenantRejectedOk: true,
            idempotentOk: true
          })
        }
      }),
      r2 = await runUl104ProtocolLoop({ transport: skippedMailTransport, allowMockTransport: true })
    expect(r2.allPassed).toBe(false)
    expect(r2.missingServices).toContain('mail')
    expect(r2.protocols.find((p) => p.protocol === 'mail')?.passed).toBe(false)
  })

  test('detects worker cross-protocol correlation mismatch across PG/S3/Valkey', async () => {
    const { transport } = buildMockTransportWithHooks({
      worker: {
        invokeAndCorrelate: async ({ reqId }) => ({
          positiveReadbackOk: false,
          crossTenantRejectedOk: true,
          idempotentOk: true,
          expected: { reqId, correlated: ['pg', 's3', 'valkey'] },
          actual: { reqId, pgReqId: reqId, s3ReqId: reqId, valkeyReqId: `${reqId}-stale` }
        })
      }
    })

    const report = await runUl104ProtocolLoop({ transport, allowMockTransport: true })
    expect(report.allPassed).toBe(false)
    const workerItem = report.protocols.find((p) => p.protocol === 'worker')
    expect(workerItem.positiveReadbackOk).toBe(false)
    expect(workerItem.passed).toBe(false)
  })

  test('detects cross-tenant isolation failure across protocols', async () => {
    const { transport } = buildMockTransportWithHooks({
      pg: {
        writeAndRead: async () => ({
          positiveReadbackOk: true,
          crossTenantRejectedOk: false,
          idempotentOk: true,
          expected: { crossStates: ['42501', '42P01'] },
          actual: { crossReadState: 'OK' }
        })
      }
    })

    const report = await runUl104ProtocolLoop({ transport, allowMockTransport: true })
    expect(report.allPassed).toBe(false)
    const pgItem = report.protocols.find((p) => p.protocol === 'pg')
    expect(pgItem.crossTenantRejectedOk).toBe(false)
    expect(pgItem.passed).toBe(false)
  })

  test('detects idempotency failure on duplicate cron fire or duplicate mail delivery', async () => {
    const { transport } = buildMockTransportWithHooks({
      cron: {
        scheduleAndVerify: async () => ({
          positiveReadbackOk: true,
          crossTenantRejectedOk: true,
          idempotentOk: false,
          expected: { fireCount: 1 },
          actual: { fireCount: 2 }
        })
      },
      mail: {
        deliverAndVerify: async () => ({
          positiveReadbackOk: true,
          crossTenantRejectedOk: true,
          idempotentOk: false,
          expected: { deliveries: 1 },
          actual: { deliveries: 2 }
        })
      }
    })

    const report = await runUl104ProtocolLoop({ transport, allowMockTransport: true })
    expect(report.allPassed).toBe(false)
    expect(report.protocols.find((p) => p.protocol === 'cron')?.idempotentOk).toBe(false)
    expect(report.protocols.find((p) => p.protocol === 'cron')?.passed).toBe(false)
    expect(report.protocols.find((p) => p.protocol === 'mail')?.idempotentOk).toBe(false)
    expect(report.protocols.find((p) => p.protocol === 'mail')?.passed).toBe(false)
  })
})

describe('UL1_04 cleanup-on-error guarantees, redaction, and wire helpers', () => {
  test('always runs protocol cleanup and tenant teardown on error, and redacts secrets', async () => {
    const tenantEvents = []
    const secretSk = 'fixture-secret-key-alpha-999'
    const { transport, cleanups } = buildMockTransportWithHooks({
      provisionTenants: async ({ runId }) => {
        tenantEvents.push(`provision:${runId}`)
      },
      cleanupTenants: async ({ runId }) => {
        tenantEvents.push(`teardown:${runId}`)
      },
      s3: {
        putReadAndNotify: async () => {
          throw new Error(`S3 failure with leaked credential ${secretSk}`)
        }
      }
    })

    const report = await runUl104ProtocolLoop({
      transport,
      allowMockTransport: true,
      tenantA: {
        id: '101',
        org: 'ul104_test_a',
        s3SecretKey: secretSk
      },
      tenantB: {
        id: '102',
        org: 'ul104_test_b',
        s3SecretKey: 'fixture-secret-key-beta-888'
      }
    })

    expect(report.allPassed).toBe(false)
    expect(report.cleanupVerified).toBe(true)
    expect(cleanups.some((c) => c.proto === 's3')).toBe(true)
    expect(tenantEvents).toEqual([`provision:${report.runId}`, `teardown:${report.runId}`])

    const s3Item = report.protocols.find((p) => p.protocol === 's3')
    expect(s3Item.passed).toBe(false)
    expect(s3Item.cleanupOk).toBe(true)
    expect(s3Item.actual.error).not.toContain(secretSk)
    expect(s3Item.actual.error).toContain('[REDACTED]')
  })

  test('marks cleanupVerified false if protocol cleanup fails or throws', async () => {
    const { transport } = buildMockTransportWithHooks({
      dns: {
        cleanup: async () => {
          throw new Error('dns record delete failed')
        }
      }
    })

    const report = await runUl104ProtocolLoop({ transport, allowMockTransport: true })
    expect(report.allPassed).toBe(false)
    expect(report.cleanupVerified).toBe(false)
    const dnsItem = report.protocols.find((p) => p.protocol === 'dns')
    expect(dnsItem.cleanupOk).toBe(false)
    expect(dnsItem.passed).toBe(false)
    expect(dnsItem.actual.cleanupError).toContain('dns record delete failed')
  })

  test('findMissingLiveServices detects incomplete live endpoint configurations', () => {
    const fullCfg = parseCliArgs(
      [
        '--pg-url',
        'postgres://127.0.0.1:5432/postgres',
        '--s3-url',
        'http://127.0.0.1:9010',
        '--worker-url',
        'http://127.0.0.1:8787',
        '--valkey-url',
        'valkey://127.0.0.1:6379',
        '--dns-host',
        '127.0.0.1',
        '--dns-port',
        '5353',
        '--dns-zone',
        'ul104.test',
        '--mail-sink-url',
        'http://127.0.0.1:18025'
      ],
      {
        ANYDB_UL104_A_TENANT_ID: '101',
        ANYDB_UL104_A_PG_USER: 'u1@org1',
        ANYDB_UL104_A_PG_PASSWORD: 'fixture-pg-pass-a',
        ANYDB_UL104_A_S3_ACCESS_KEY: 'AK_FIXTURE_A',
        ANYDB_UL104_A_S3_SECRET_KEY: 'fixture-s3-sec-a',
        ANYDB_UL104_A_MAIL_FROM: 'a@ul104.test',
        ANYDB_UL104_B_TENANT_ID: '102',
        ANYDB_UL104_B_PG_USER: 'u2@org2',
        ANYDB_UL104_B_PG_PASSWORD: 'fixture-pg-pass-b',
        ANYDB_UL104_B_S3_ACCESS_KEY: 'AK_FIXTURE_B',
        ANYDB_UL104_B_S3_SECRET_KEY: 'fixture-s3-sec-b',
        ANYDB_UL104_B_MAIL_FROM: 'b@ul104.test'
      }
    )
    expect(findMissingLiveServices(fullCfg)).toEqual([])

    const withoutWorker = { ...fullCfg, worker: null }
    expect(findMissingLiveServices(withoutWorker)).toEqual(['worker'])
  })

  test('DNS TXT wire query encoder and response decoder round-trip cleanly', () => {
    const qname = '_ul104.zone.test',
      { txId, packet } = encodeDnsTxtQuery(qname, 0x1234)
    expect(txId).toBe(0x1234)
    expect(packet.readUInt16BE(0)).toBe(0x1234)

    // Build a synthetic DNS TXT response mirroring the question section + TXT answer.
    const txtBytes = Buffer.from('v=ul104 req=test-1', 'utf8'),
      rdata = Buffer.concat([Buffer.from([txtBytes.length]), txtBytes]),
      answer = Buffer.alloc(12 + rdata.length)
    answer.writeUInt16BE(0xc00c, 0) // pointer to question QNAME
    answer.writeUInt16BE(16, 2) // TXT
    answer.writeUInt16BE(1, 4) // IN
    answer.writeUInt32BE(60, 6) // TTL
    answer.writeUInt16BE(rdata.length, 10)
    rdata.copy(answer, 12)

    const resp = Buffer.concat([packet, answer])
    resp.writeUInt16BE(0x8180, 2) // QR=1, RD=1, RA=1, RCODE=0
    resp.writeUInt16BE(1, 6) // ANCOUNT=1

    const decoded = decodeDnsTxtResponse(resp, 0x1234)
    expect(decoded.rcode).toBe(0)
    expect(decoded.txtRecords).toEqual(['v=ul104 req=test-1'])
  })

  test('live mail transport refuses uncontrolled external sink URLs', async () => {
    const transport = createLiveTransport({
      mail: {
        sinkUrl: 'https://public-uncontrolled.invalid',
        domain: 'ul104.test'
      }
    })
    await expect(
      transport.mail.deliverAndVerify({
        tenantA: { org: 'ta', mailFrom: 'a@ul104.test' },
        tenantB: { org: 'tb', mailFrom: 'b@ul104.test' },
        prefix: 'ul104_test',
        reqId: 'ul104_test-mail-0001'
      })
    ).rejects.toThrow('refusing uncontrolled mail sink URL')
  })
})
