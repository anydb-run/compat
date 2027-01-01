#!/usr/bin/env bun
// 6-protocol (PG + S3 + Worker + Cron + DNS + Mail) live cluster closed-loop
// E2E verification harness and structured report generator for UL1_04.
//
// Strictly uses randomized `ul104_<rand>_` prefixes, never clears shared
// databases/tables, redacts all credentials from reports/errors, and fails
// closed if any of the 6 protocols is missing, skipped, or mocked in live mode.

import { randomBytes } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { dirname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { pgConnect } from '../pg/sqllogictest/wire.js'
import { isAnyDbRequestId, signSigV4Headers } from '../s3/config.js'
import { respConnect, respText } from '../valkey/repl_e2e/resp.js'

export const UL104_PROTOCOLS = ['pg', 's3', 'worker', 'cron', 'dns', 'mail']

const DEFAULT_TIMEOUT_MS = 10_000,
  DEFAULT_CRON_POLL_MS = 500,
  DEFAULT_CRON_TIMEOUT_MS = 15_000,
  DEFAULT_CRON_SETTLE_MS = 1_500,
  MAX_RESPONSE_BODY_BYTES = 64 * 1024,
  SAFE_IDENT_RE = /^[a-z][a-z0-9_]{0,62}$/,
  CONTROLLED_HOST_RE =
    /^(?:127\.\d+\.\d+\.\d+|::1|\[::1\]|localhost|.+\.(?:test|example|local|localhost|internal))$/i,
  PG_DENIED_STATES = new Set(['42501', '42P01']),
  PG_DUP_STATES = new Set(['23505'])

export const createRunId = (randBytesFn = randomBytes) => {
  const ts = Date.now().toString(36),
    rand = Buffer.from(randBytesFn(4)).toString('hex')
  return `ul104_${ts}_${rand}`
}

export const createReqId = (runId, protocol, randBytesFn = randomBytes) =>
  `${runId}-${protocol}-${Buffer.from(randBytesFn(4)).toString('hex')}`

const assertSafeSqlIdent = (ident, label = 'identifier') => {
  if (typeof ident !== 'string' || !SAFE_IDENT_RE.test(ident)) {
    throw new Error(`unsafe SQL ${label}: ${String(ident)}`)
  }
  return ident
}

const sqlLiteral = (value) => {
  const text = String(value)
  if (text.includes('\0')) throw new Error('SQL string literal contains NUL byte')
  return `'${text.replaceAll("'", "''")}'`
}

const sqlByteaHex = (buf) => `'\\x${Buffer.from(buf).toString('hex')}'::bytea`

const encodeTxtRdata = (text) => {
  const payload = Buffer.from(String(text), 'utf8')
  if (payload.length === 0 || payload.length > 255) {
    throw new Error(`DNS TXT chunk must be 1..=255 bytes, got ${payload.length}`)
  }
  return Buffer.concat([Buffer.from([payload.length]), payload])
}

export const encodeDnsTxtQuery = (qname, txId = randomBytes(2).readUInt16BE(0)) => {
  const clean = String(qname).replace(/\.+$/, ''),
    labels = clean.split('.').filter(Boolean)
  if (labels.length === 0) throw new Error(`invalid DNS query name: ${qname}`)
  const qnameParts = []
  for (const label of labels) {
    const raw = Buffer.from(label, 'utf8')
    if (raw.length === 0 || raw.length > 63) {
      throw new Error(`invalid DNS label length in ${qname}`)
    }
    qnameParts.push(Buffer.from([raw.length]), raw)
  }
  qnameParts.push(Buffer.from([0]))

  const header = Buffer.alloc(12)
  header.writeUInt16BE(txId & 0xffff, 0)
  header.writeUInt16BE(0x0100, 2) // standard query, RD=1
  header.writeUInt16BE(1, 4) // QDCOUNT=1

  const trailer = Buffer.alloc(4)
  trailer.writeUInt16BE(16, 0) // QTYPE = TXT
  trailer.writeUInt16BE(1, 2) // QCLASS = IN

  return { txId: txId & 0xffff, packet: Buffer.concat([header, ...qnameParts, trailer]) }
}

const skipDnsName = (buf, offset) => {
  let pos = offset,
    jumped = 0
  while (pos < buf.length) {
    const len = buf[pos]
    if (len === 0) return pos + 1
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) throw new Error('truncated DNS name pointer')
      return pos + 2
    }
    pos += 1 + len
    jumped += 1
    if (jumped > 128) throw new Error('DNS name loop')
  }
  throw new Error('truncated DNS name')
}

export const decodeDnsTxtResponse = (buf, expectedTxId) => {
  if (!Buffer.isBuffer(buf) || buf.length < 12) {
    throw new Error('DNS response shorter than 12 bytes')
  }
  const txId = buf.readUInt16BE(0)
  if (expectedTxId !== undefined && txId !== expectedTxId) {
    throw new Error(`DNS transaction ID mismatch: expected ${expectedTxId}, got ${txId}`)
  }
  const flags = buf.readUInt16BE(2)
  if ((flags & 0x8000) === 0) throw new Error('DNS response missing QR bit')
  const rcode = flags & 0x0f,
    qdCount = buf.readUInt16BE(4),
    anCount = buf.readUInt16BE(6)
  let offset = 12
  for (let i = 0; i < qdCount; i += 1) {
    offset = skipDnsName(buf, offset)
    offset += 4
  }
  const txtRecords = []
  for (let i = 0; i < anCount; i += 1) {
    offset = skipDnsName(buf, offset)
    if (offset + 10 > buf.length) throw new Error('truncated DNS RR header')
    const rtype = buf.readUInt16BE(offset),
      rdLength = buf.readUInt16BE(offset + 8)
    offset += 10
    if (offset + rdLength > buf.length) throw new Error('truncated DNS RR rdata')
    if (rtype === 16) {
      let cur = offset
      const end = offset + rdLength,
        chunks = []
      while (cur < end) {
        const slen = buf[cur]
        cur += 1
        if (cur + slen > end) throw new Error('truncated DNS TXT string')
        chunks.push(buf.subarray(cur, cur + slen).toString('utf8'))
        cur += slen
      }
      txtRecords.push(chunks.join(''))
    }
    offset += rdLength
  }
  return { txId, rcode, anCount, txtRecords }
}

const queryDnsTxtUdp = (host, port, qname, timeoutMs = DEFAULT_TIMEOUT_MS) =>
  new Promise((resolvePromise, rejectPromise) => {
    const { txId, packet } = encodeDnsTxtQuery(qname),
      family = host.includes(':') ? 'udp6' : 'udp4',
      sock = createSocket(family)
    let done = false
    const finish = (err, val) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        sock.close()
      } catch {
        // ignore socket close errors
      }
      if (err) rejectPromise(err)
      else resolvePromise(val)
    }
    const timer = setTimeout(() => {
      finish(new Error(`DNS UDP query timeout after ${timeoutMs}ms`))
    }, timeoutMs)
    sock.on('error', (err) => finish(err))
    sock.on('message', (msg) => {
      try {
        finish(null, decodeDnsTxtResponse(msg, txId))
      } catch (err) {
        finish(err)
      }
    })
    sock.send(packet, Number(port), host, (err) => {
      if (err) finish(err)
    })
  })

const readLimitedText = async (res, limit = MAX_RESPONSE_BODY_BYTES) => {
  const reader = res.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let total = 0,
    out = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return out + decoder.decode()
      total += value.byteLength
      if (total > limit) {
        out += decoder.decode(value.subarray(0, Math.max(0, limit - (total - value.byteLength))))
        return out
      }
      out += decoder.decode(value, { stream: true })
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

const parseS3XmlErrorCode = (xml) => {
  const match = /<Code>([A-Za-z0-9_.-]+)<\/Code>/.exec(String(xml ?? ''))
  return match ? match[1] : null
}

const collectSecrets = (config) => {
  const out = []
  for (const tenant of [config?.tenantA, config?.tenantB]) {
    if (!tenant || typeof tenant !== 'object') continue
    for (const key of ['pgPassword', 's3SecretKey', 'bearerToken', 'mailPassword']) {
      const val = tenant[key]
      if (typeof val === 'string' && val.length >= 4) out.push(val)
    }
  }
  if (typeof config?.valkey?.password === 'string' && config.valkey.password.length >= 4) {
    out.push(config.valkey.password)
  }
  return [...new Set(out)].sort((a, b) => b.length - a.length)
}

export const redactSecretText = (text, secrets = []) => {
  let out = String(text ?? '')
  for (const secret of secrets) {
    if (secret) out = out.replaceAll(secret, '[REDACTED]')
  }
  return out
}

const isControlledMailTarget = (value) => {
  if (!value) return false
  try {
    if (String(value).includes('://')) {
      const u = new URL(String(value))
      return CONTROLLED_HOST_RE.test(u.hostname)
    }
  } catch {
    return false
  }
  const host = String(value).includes('@') ? String(value).split('@').pop() : String(value)
  return CONTROLLED_HOST_RE.test(host)
}

const smtpSendMessage = ({ host, port, ehloDomain, mailFrom, rcptTo, rawMime, timeoutMs }) =>
  new Promise((resolvePromise, rejectPromise) => {
    let buffer = '',
      settled = false,
      socket = null
    const finish = (err, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket?.destroy()
      } catch {
        // ignore close error
      }
      if (err) rejectPromise(err)
      else resolvePromise(val)
    }
    const timer = setTimeout(() => {
      finish(new Error(`SMTP session timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    socket = createConnection({ host, port: Number(port) })
    const waiters = []
    const nextReply = () =>
      new Promise((res, rej) => {
        const tryParse = () => {
          const lines = buffer.split('\r\n')
          for (let i = 0; i < lines.length - 1; i += 1) {
            const line = lines[i]
            if (line.length >= 4 && line[3] === ' ') {
              const consumed = lines.slice(0, i + 1).join('\r\n') + '\r\n'
              buffer = buffer.slice(consumed.length)
              return { code: Number(line.slice(0, 3)), text: consumed.trim() }
            }
            if (line.length === 3 && /^\d{3}$/.test(line)) {
              const consumed = lines.slice(0, i + 1).join('\r\n') + '\r\n'
              buffer = buffer.slice(consumed.length)
              return { code: Number(line), text: consumed.trim() }
            }
          }
          return null
        }
        const immediate = tryParse()
        if (immediate) res(immediate)
        else waiters.push({ tryParse, res, rej })
      })

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      while (waiters.length > 0) {
        const head = waiters[0],
          parsed = head.tryParse()
        if (!parsed) break
        waiters.shift()
        head.res(parsed)
      }
    })
    socket.on('error', (err) => finish(err))
    socket.on('close', () => {
      while (waiters.length > 0) {
        waiters.shift().rej(new Error('SMTP connection closed unexpectedly'))
      }
    })

    const sendCmd = async (line) => {
      socket.write(`${line}\r\n`)
      return nextReply()
    }

    ;(async () => {
      const greet = await nextReply()
      if (greet.code !== 220) {
        finish(null, { accepted: false, code: greet.code, stage: 'GREET', reply: greet.text })
        return
      }
      const ehlo = await sendCmd(`EHLO ${ehloDomain}`)
      if (ehlo.code !== 250) {
        finish(null, { accepted: false, code: ehlo.code, stage: 'EHLO', reply: ehlo.text })
        return
      }
      const fromRes = await sendCmd(`MAIL FROM:<${mailFrom}>`)
      if (fromRes.code !== 250) {
        finish(null, {
          accepted: false,
          code: fromRes.code,
          stage: 'MAIL_FROM',
          reply: fromRes.text
        })
        return
      }
      const rcptRes = await sendCmd(`RCPT TO:<${rcptTo}>`)
      if (rcptRes.code !== 250 && rcptRes.code !== 251) {
        finish(null, { accepted: false, code: rcptRes.code, stage: 'RCPT_TO', reply: rcptRes.text })
        return
      }
      const dataRes = await sendCmd('DATA')
      if (dataRes.code !== 354) {
        finish(null, { accepted: false, code: dataRes.code, stage: 'DATA', reply: dataRes.text })
        return
      }
      const stuffed = rawMime.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..')
      socket.write(`${stuffed}\r\n.\r\n`)
      const bodyRes = await nextReply()
      await sendCmd('QUIT').catch(() => {})
      finish(null, {
        accepted: bodyRes.code === 250,
        code: bodyRes.code,
        stage: 'END_DATA',
        reply: bodyRes.text
      })
    })().catch((err) => finish(err))
  })

const parseEndpointHostPort = (raw, defaultPort = null) => {
  if (!raw) return null
  const text = String(raw).trim()
  if (!text) return null
  if (text.includes('://')) {
    const u = new URL(text)
    return {
      scheme: u.protocol.replace(/:$/, ''),
      host: u.hostname,
      port: u.port ? Number(u.port) : defaultPort,
      user: u.username ? decodeURIComponent(u.username) : null,
      password: u.password ? decodeURIComponent(u.password) : null,
      database: u.pathname && u.pathname !== '/' ? u.pathname.slice(1) : null,
      url: u.origin
    }
  }
  const idx = text.lastIndexOf(':')
  if (idx > 0 && !text.endsWith(']')) {
    const host = text.slice(0, idx).replace(/^\[|\]$/g, ''),
      port = Number(text.slice(idx + 1))
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      return { host, port }
    }
  }
  return { host: text.replace(/^\[|\]$/g, ''), port: defaultPort }
}

const parseTenantConfig = (rawJson, env, prefix) => {
  let parsed = {}
  if (rawJson) {
    parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson
  }
  const get = (suffix) => env[`ANYDB_UL104_${prefix}_${suffix}`]
  return {
    id: parsed.id ?? get('TENANT_ID') ?? null,
    org: parsed.org ?? get('ORG') ?? null,
    pgUser: parsed.pgUser ?? get('PG_USER') ?? null,
    pgPassword: parsed.pgPassword ?? get('PG_PASSWORD') ?? null,
    s3AccessKey: parsed.s3AccessKey ?? get('S3_ACCESS_KEY') ?? null,
    s3SecretKey: parsed.s3SecretKey ?? get('S3_SECRET_KEY') ?? null,
    bearerToken: parsed.bearerToken ?? get('BEARER_TOKEN') ?? null,
    mailFrom: parsed.mailFrom ?? get('MAIL_FROM') ?? null,
    mailPassword: parsed.mailPassword ?? get('MAIL_PASSWORD') ?? null
  }
}

export const parseCliArgs = (argv = Bun.argv.slice(2), env = process.env) => {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      out: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      nodes: { type: 'string' },
      'pg-url': { type: 'string' },
      's3-url': { type: 'string' },
      's3-region': { type: 'string' },
      's3-bucket-a': { type: 'string' },
      'worker-url': { type: 'string' },
      'worker-module': { type: 'string' },
      'valkey-url': { type: 'string' },
      'cron-schedule': { type: 'string' },
      'dns-host': { type: 'string' },
      'dns-port': { type: 'string' },
      'dns-zone': { type: 'string' },
      'mail-smtp': { type: 'string' },
      'mail-sink-url': { type: 'string' },
      'mail-domain': { type: 'string' },
      'mail-to': { type: 'string' },
      'tenant-a': { type: 'string' },
      'tenant-b': { type: 'string' },
      'timeout-ms': { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false }
    }
  })

  const nodesRaw = values.nodes ?? env.ANYDB_UL104_NODES ?? '',
    nodes = nodesRaw
      ? nodesRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : []

  const pgParsed = parseEndpointHostPort(values['pg-url'] ?? env.ANYDB_UL104_PG_URL, 5432),
    s3Raw = values['s3-url'] ?? env.ANYDB_UL104_S3_URL ?? null,
    workerRaw = values['worker-url'] ?? env.ANYDB_UL104_WORKER_URL ?? null,
    valkeyParsed = parseEndpointHostPort(values['valkey-url'] ?? env.ANYDB_UL104_VALKEY_URL, 6379),
    mailSmtpParsed = parseEndpointHostPort(values['mail-smtp'] ?? env.ANYDB_UL104_MAIL_SMTP, 2525),
    timeoutMs = values['timeout-ms']
      ? Number(values['timeout-ms'])
      : Number(env.ANYDB_UL104_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS)

  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`--timeout-ms must be a positive integer, got ${timeoutMs}`)
  }

  return {
    out: values.out ?? null,
    dryRun: Boolean(values['dry-run']),
    json: Boolean(values.json),
    help: Boolean(values.help),
    nodes,
    timeoutMs,
    pg: pgParsed
      ? {
          host: pgParsed.host,
          port: pgParsed.port,
          database: pgParsed.database ?? env.ANYDB_UL104_PG_DB ?? 'postgres'
        }
      : env.ANYDB_UL104_PG_HOST
        ? {
            host: env.ANYDB_UL104_PG_HOST,
            port: Number(env.ANYDB_UL104_PG_PORT ?? 5432),
            database: env.ANYDB_UL104_PG_DB ?? 'postgres'
          }
        : null,
    s3: s3Raw
      ? {
          endpoint: s3Raw.replace(/\/+$/, ''),
          region: values['s3-region'] ?? env.ANYDB_UL104_S3_REGION ?? 'us-east-1',
          bucketA: values['s3-bucket-a'] ?? env.ANYDB_UL104_S3_BUCKET_A ?? null
        }
      : null,
    worker: workerRaw
      ? {
          endpoint: workerRaw.replace(/\/+$/, ''),
          module: values['worker-module'] ?? env.ANYDB_UL104_WORKER_MODULE ?? 'ul104'
        }
      : null,
    valkey: valkeyParsed
      ? {
          host: valkeyParsed.host,
          port: valkeyParsed.port,
          password: valkeyParsed.password ?? env.ANYDB_UL104_VALKEY_PASSWORD ?? ''
        }
      : null,
    cron:
      values['cron-schedule'] || env.ANYDB_UL104_CRON_SCHEDULE
        ? {
            schedule: values['cron-schedule'] ?? env.ANYDB_UL104_CRON_SCHEDULE,
            pollMs: DEFAULT_CRON_POLL_MS,
            timeoutMs: DEFAULT_CRON_TIMEOUT_MS,
            settleMs: DEFAULT_CRON_SETTLE_MS
          }
        : pgParsed || env.ANYDB_UL104_PG_HOST
          ? {
              schedule: null,
              pollMs: DEFAULT_CRON_POLL_MS,
              timeoutMs: DEFAULT_CRON_TIMEOUT_MS,
              settleMs: DEFAULT_CRON_SETTLE_MS
            }
          : null,
    dns:
      (values['dns-host'] ?? env.ANYDB_UL104_DNS_HOST)
        ? {
            host: values['dns-host'] ?? env.ANYDB_UL104_DNS_HOST,
            port: Number(values['dns-port'] ?? env.ANYDB_UL104_DNS_PORT ?? 5353),
            zone: values['dns-zone'] ?? env.ANYDB_UL104_DNS_ZONE ?? null
          }
        : null,
    mail:
      mailSmtpParsed || values['mail-sink-url'] || env.ANYDB_UL104_MAIL_SINK_URL
        ? {
            smtpHost: mailSmtpParsed?.host ?? null,
            smtpPort: mailSmtpParsed?.port ?? null,
            sinkUrl: (values['mail-sink-url'] ?? env.ANYDB_UL104_MAIL_SINK_URL ?? '').replace(
              /\/+$/,
              ''
            ),
            domain: values['mail-domain'] ?? env.ANYDB_UL104_MAIL_DOMAIN ?? 'ul104.test',
            to: values['mail-to'] ?? env.ANYDB_UL104_MAIL_TO ?? null
          }
        : null,
    tenantA: parseTenantConfig(values['tenant-a'], env, 'A'),
    tenantB: parseTenantConfig(values['tenant-b'], env, 'B')
  }
}

const stripNullish = (obj = {}) => {
  const out = {}
  for (const [key, val] of Object.entries(obj)) {
    if (val !== undefined && val !== null) out[key] = val
  }
  return out
}

const normalizeTenants = (opts, runId, allowSynthetic) => {
  const mkSynthetic = (tag, idNum) => ({
    id: String(idNum),
    org: `${runId}_${tag}`,
    pgUser: `${runId}_${tag}@${runId}_${tag}`,
    pgPassword: `${runId}_pw_${tag}`,
    s3AccessKey: `AK${randomBytes(8).toString('hex').toUpperCase()}`,
    s3SecretKey: `${runId}_sk_${tag}`,
    bearerToken: `${runId}_tok_${tag}`,
    mailFrom: `${tag}@${runId}.test`,
    mailPassword: `${runId}_mpw_${tag}`
  })

  const rawA = stripNullish(opts.tenantA ?? {}),
    rawB = stripNullish(opts.tenantB ?? {}),
    tenantA = allowSynthetic ? { ...mkSynthetic('ta', 1001), ...rawA } : { ...rawA },
    tenantB = allowSynthetic ? { ...mkSynthetic('tb', 1002), ...rawB } : { ...rawB }

  if (!tenantA.org) tenantA.org = `${runId}_ta`
  if (!tenantB.org) tenantB.org = `${runId}_tb`
  if (tenantA.org === tenantB.org) {
    throw new Error('tenantA and tenantB must have distinct org identifiers')
  }
  if (tenantA.id !== null && tenantA.id !== undefined && tenantA.id === tenantB.id) {
    throw new Error('tenantA and tenantB must have distinct tenant IDs')
  }
  return { tenantA, tenantB }
}

const sanitizeTenantSummary = (tenant, label) => ({
  label,
  id: tenant?.id ?? null,
  org: tenant?.org ?? null
})

// Builds an in-memory self-check transport used ONLY when `--dry-run` is set.
export const createDryRunTransport = () => {
  const pgTables = new Map(),
    s3Objects = new Map(),
    s3Notifications = new Map(),
    valkeyKv = new Map(),
    workerCorrelations = new Map(),
    cronJobs = new Map(),
    cronRuns = new Map(),
    dnsZones = new Map(),
    dnsRecords = new Map(),
    mailSink = new Map()
  let nextZoneId = 100,
    nextRecordId = 200,
    nextJobId = 300

  return {
    isMock: true,
    dryRunSelfCheck: true,
    pg: {
      async writeAndRead({ tenantA, tenantB, prefix, reqId }) {
        const table = `${prefix}_pg`
        pgTables.set(table, { owner: tenantA.org, rows: [{ reqId }] })
        const readRows = pgTables.get(table)?.rows ?? [],
          positiveReadbackOk = readRows.length === 1 && readRows[0].reqId === reqId

        // Duplicate write with same reqId must not create a second row.
        const existing = pgTables.get(table).rows.some((r) => r.reqId === reqId)
        let dupRejected = false
        if (existing) dupRejected = true
        const idempotentOk = dupRejected && pgTables.get(table).rows.length === 1

        // Cross-tenant access must be rejected with 42501/42P01.
        const crossCode = pgTables.get(table).owner !== tenantB.org ? '42501' : 'OK',
          crossTenantRejectedOk = PG_DENIED_STATES.has(crossCode)

        return {
          positiveReadbackOk,
          crossTenantRejectedOk,
          idempotentOk,
          expected: { positiveRows: 1, dupState: '23505', crossState: '42501' },
          actual: { positiveRows: readRows.length, dupRejected, crossState: crossCode }
        }
      },
      async cleanup({ prefix }) {
        const table = `${prefix}_pg`
        pgTables.delete(table)
        return { cleanupOk: !pgTables.has(table), droppedTable: table }
      }
    },
    s3: {
      async putReadAndNotify({ tenantA, tenantB, prefix, reqId }) {
        const bucket = `${prefix}_bkt`,
          key = `${prefix}_obj`,
          fullKey = `${bucket}/${key}`,
          body = JSON.stringify({ reqId, tenant: tenantA.org })
        s3Objects.set(fullKey, { owner: tenantA.org, body })
        const readBack = s3Objects.get(fullKey),
          positiveReadbackOk = readBack?.body === body

        // Conditional If-None-Match: * duplicate put must fail with 412.
        const dupStatus = s3Objects.has(fullKey) ? 412 : 200,
          idempotentOk = dupStatus === 412 && s3Objects.get(fullKey)?.body === body

        // Cross-tenant access must fail with 403 AccessDenied.
        const crossDenied = s3Objects.get(fullKey)?.owner !== tenantB.org,
          crossStatus = crossDenied ? 403 : 200,
          crossCode = crossDenied ? 'AccessDenied' : null,
          crossTenantRejectedOk = crossStatus === 403 && crossCode === 'AccessDenied'

        // PutBucketNotification setup.
        s3Notifications.set(bucket, {
          owner: tenantA.org,
          id: `ul104-${reqId}`,
          event: 's3:ObjectCreated:*',
          target: '/ops/ul104-hook'
        })

        return {
          positiveReadbackOk,
          crossTenantRejectedOk,
          idempotentOk,
          notificationSupported: true,
          expected: { putStatus: 200, dupStatus: 412, crossStatus: 403, crossCode: 'AccessDenied' },
          actual: {
            readMatch: positiveReadbackOk,
            dupStatus,
            crossStatus,
            crossCode,
            notificationSet: s3Notifications.has(bucket)
          }
        }
      },
      async cleanup({ prefix }) {
        const bucket = `${prefix}_bkt`,
          key = `${prefix}_obj`,
          fullKey = `${bucket}/${key}`
        s3Objects.delete(fullKey)
        s3Notifications.delete(bucket)
        return { cleanupOk: !s3Objects.has(fullKey) && !s3Notifications.has(bucket) }
      }
    },
    worker: {
      async invokeAndCorrelate({ tenantA, tenantB, prefix, reqId }) {
        const wKey = `${prefix}:worker:${reqId}`
        workerCorrelations.set(wKey, {
          owner: tenantA.id,
          reqId,
          pgReqId: reqId,
          s3ReqId: reqId,
          valkeyReqId: reqId,
          executions: 1
        })
        valkeyKv.set(wKey, reqId)

        // Idempotent replay with same Idempotency-Key must keep executions === 1.
        const entry = workerCorrelations.get(wKey),
          idempotentOk = entry.executions === 1 && valkeyKv.get(wKey) === reqId

        // Cross-tenant worker invocation targeting tenantA's tenantId with tenantB token must fail 403.
        const crossStatus = tenantB.id !== tenantA.id ? 403 : 200,
          crossTenantRejectedOk = crossStatus === 403 || crossStatus === 401 || crossStatus === 404

        const positiveReadbackOk =
          entry.reqId === reqId &&
          entry.pgReqId === reqId &&
          entry.s3ReqId === reqId &&
          entry.valkeyReqId === reqId

        return {
          positiveReadbackOk,
          crossTenantRejectedOk,
          idempotentOk,
          expected: { reqId, correlated: ['pg', 's3', 'valkey'], crossStatus: 403 },
          actual: {
            reqId: entry.reqId,
            pgReqId: entry.pgReqId,
            s3ReqId: entry.s3ReqId,
            valkeyReqId: entry.valkeyReqId,
            executions: entry.executions,
            crossStatus
          }
        }
      },
      async cleanup({ prefix, reqId }) {
        const wKey = `${prefix}:worker:${reqId}`
        workerCorrelations.delete(wKey)
        valkeyKv.delete(wKey)
        return { cleanupOk: !workerCorrelations.has(wKey) && !valkeyKv.has(wKey) }
      }
    },
    cron: {
      async scheduleAndVerify({ tenantA, tenantB, prefix, reqId }) {
        const jobName = `${prefix}_cron_job`,
          jobId = ++nextJobId
        cronJobs.set(jobName, { jobId, owner: tenantA.org, reqId })
        cronRuns.set(jobId, [{ reqId, status: 'succeeded', count: 1 }])

        // Re-scheduling same jobName updates idempotently without duplicate runs.
        const runs = cronRuns.get(jobId) ?? [],
          positiveReadbackOk =
            runs.length === 1 && runs[0].status === 'succeeded' && runs[0].reqId === reqId,
          idempotentOk = runs.length === 1 && runs[0].count === 1

        // Cross-tenant unschedule must be rejected.
        const crossDenied = cronJobs.get(jobName)?.owner !== tenantB.org,
          crossTenantRejectedOk = crossDenied && cronJobs.has(jobName)

        return {
          positiveReadbackOk,
          crossTenantRejectedOk,
          idempotentOk,
          expected: { status: 'succeeded', fireCount: 1, crossRejected: true },
          actual: { jobId, runCount: runs.length, fireCount: runs[0]?.count ?? 0, crossDenied }
        }
      },
      async cleanup({ prefix }) {
        const jobName = `${prefix}_cron_job`,
          job = cronJobs.get(jobName)
        if (job) cronRuns.delete(job.jobId)
        cronJobs.delete(jobName)
        return { cleanupOk: !cronJobs.has(jobName) }
      }
    },
    dns: {
      async writeAndVerify({ tenantA, tenantB, prefix, reqId }) {
        const zoneName = `${prefix}.ul104.test`,
          zoneId = ++nextZoneId,
          recordId = ++nextRecordId,
          ownerName = `_ul104.${zoneName}`
        dnsZones.set(zoneId, { zoneId, zoneName, owner: tenantA.org })
        dnsRecords.set(recordId, {
          recordId,
          zoneId,
          ownerName,
          rtype: 'TXT',
          value: reqId,
          owner: tenantA.org
        })

        const rec = dnsRecords.get(recordId),
          positiveReadbackOk = rec?.value === reqId && rec?.ownerName === ownerName,
          matchingCount = [...dnsRecords.values()].filter((r) => r.ownerName === ownerName).length,
          idempotentOk = matchingCount === 1

        const crossDenied = dnsZones.get(zoneId)?.owner !== tenantB.org,
          crossTenantRejectedOk = crossDenied

        return {
          positiveReadbackOk,
          crossTenantRejectedOk,
          idempotentOk,
          expected: { ownerName, rtype: 'TXT', value: reqId, count: 1, crossDenied: true },
          actual: { ownerName, value: rec?.value ?? null, matchingCount, crossDenied }
        }
      },
      async cleanup({ prefix }) {
        const zoneName = `${prefix}.ul104.test`
        for (const [rid, rec] of dnsRecords.entries()) {
          if (rec.ownerName.endsWith(zoneName)) dnsRecords.delete(rid)
        }
        for (const [zid, z] of dnsZones.entries()) {
          if (z.zoneName === zoneName) dnsZones.delete(zid)
        }
        const remaining = [...dnsRecords.values()].filter((r) =>
          r.ownerName.endsWith(zoneName)
        ).length
        return { cleanupOk: remaining === 0 }
      }
    },
    mail: {
      async deliverAndVerify({ tenantA, tenantB, prefix, reqId }) {
        const msgId = `<${reqId}@${prefix}.test>`
        mailSink.set(msgId, { owner: tenantA.org, reqId, deliveries: 1 })

        // Duplicate delivery with same Message-ID / Idempotency-Key must not increment delivery count.
        const entry = mailSink.get(msgId),
          positiveReadbackOk = entry?.reqId === reqId && entry?.deliveries === 1,
          idempotentOk = entry?.deliveries === 1

        // Cross-tenant spoofing/read from tenantB must be rejected.
        const crossRejected = entry?.owner !== tenantB.org,
          crossTenantRejectedOk = crossRejected

        return {
          positiveReadbackOk,
          crossTenantRejectedOk,
          idempotentOk,
          expected: { msgId, deliveries: 1, crossRejected: true },
          actual: { msgId, deliveries: entry?.deliveries ?? 0, crossRejected }
        }
      },
      async cleanup({ prefix, reqId }) {
        const msgId = `<${reqId}@${prefix}.test>`
        mailSink.delete(msgId)
        return { cleanupOk: !mailSink.has(msgId) }
      }
    }
  }
}

const openPgConn = async (pgCfg, user, password, timeoutMs) =>
  pgConnect({
    host: pgCfg.host,
    port: pgCfg.port,
    user,
    password,
    database: pgCfg.database,
    timeout_ms: timeoutMs
  })

const execPgChecked = async (conn, sql) => {
  const res = await conn.query(sql)
  if (res.error) {
    const err = new Error(res.error.message || 'PostgreSQL query error')
    err.sqlState = res.error.code || res.error.sqlState || res.error.sqlstate
    throw err
  }
  return res
}

const capturePgSqlState = async (conn, sql) => {
  const res = await conn.query(sql)
  if (res.error) return res.error.code || res.error.sqlState || res.error.sqlstate || 'PG_ERROR'
  return 'OK'
}

const signAndFetchS3 = async ({
  endpoint,
  region,
  path,
  method,
  body,
  accessKey,
  secretKey,
  headers = {},
  timeoutMs
}) => {
  const url = `${endpoint}${path}`,
    signed = signSigV4Headers({
      method,
      url,
      headers,
      body: body ?? '',
      access_key: accessKey,
      secret_key: secretKey,
      region
    })
  return fetch(url, {
    method,
    headers: signed,
    body: method === 'PUT' || method === 'POST' ? (body ?? '') : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs)
  })
}

// Validates live configuration completeness for each of the 6 protocols.
export const findMissingLiveServices = (cfg) => {
  const missing = []
  if (
    !cfg.pg?.host ||
    !cfg.pg?.port ||
    !cfg.tenantA?.pgUser ||
    !cfg.tenantA?.pgPassword ||
    !cfg.tenantB?.pgUser ||
    !cfg.tenantB?.pgPassword
  ) {
    missing.push('pg')
  }
  if (
    !cfg.s3?.endpoint ||
    !cfg.tenantA?.s3AccessKey ||
    !cfg.tenantA?.s3SecretKey ||
    !cfg.tenantB?.s3AccessKey ||
    !cfg.tenantB?.s3SecretKey
  ) {
    missing.push('s3')
  }
  if (
    !cfg.worker?.endpoint ||
    !cfg.valkey?.host ||
    !cfg.valkey?.port ||
    !cfg.pg?.host ||
    !cfg.s3?.endpoint ||
    !cfg.tenantA?.id ||
    !cfg.tenantB?.id
  ) {
    missing.push('worker')
  }
  if (!cfg.pg?.host || !cfg.pg?.port || !cfg.cron) {
    missing.push('cron')
  }
  if (!cfg.dns?.host || !cfg.dns?.port || !cfg.dns?.zone || !cfg.pg?.host) {
    missing.push('dns')
  }
  if (
    !cfg.mail?.sinkUrl ||
    (!cfg.mail?.smtpHost && !cfg.mail?.sinkUrl) ||
    !cfg.tenantA?.mailFrom ||
    !cfg.tenantB?.mailFrom
  ) {
    missing.push('mail')
  }
  return missing
}

// Builds the genuine live 6-protocol transport for cluster E2E execution.
export const createLiveTransport = (cfg) => {
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS

  return {
    isMock: false,
    pg: {
      async writeAndRead({ tenantA, tenantB, prefix, reqId }) {
        const table = assertSafeSqlIdent(`${prefix}_pg`, 'table'),
          connA = await openPgConn(cfg.pg, tenantA.pgUser, tenantA.pgPassword, timeoutMs),
          connB = await openPgConn(cfg.pg, tenantB.pgUser, tenantB.pgPassword, timeoutMs)
        try {
          await execPgChecked(
            connA,
            `CREATE TABLE ${table} (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, req_id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL)`
          )
          await execPgChecked(
            connA,
            `INSERT INTO ${table} (req_id, payload) VALUES (${sqlLiteral(reqId)}, ${sqlLiteral(tenantA.org)})`
          )
          const readRes = await execPgChecked(
              connA,
              `SELECT req_id, payload FROM ${table} WHERE req_id = ${sqlLiteral(reqId)}`
            ),
            positiveReadbackOk =
              readRes.row_li.length === 1 &&
              readRes.row_li[0][0] === reqId &&
              readRes.row_li[0][1] === tenantA.org

          const dupState = await capturePgSqlState(
              connA,
              `INSERT INTO ${table} (req_id, payload) VALUES (${sqlLiteral(reqId)}, ${sqlLiteral(tenantA.org)})`
            ),
            idempotentOk = PG_DUP_STATES.has(dupState)

          const crossReadState = await capturePgSqlState(
              connB,
              `SELECT req_id FROM ${table} LIMIT 1`
            ),
            crossWriteState = await capturePgSqlState(
              connB,
              `INSERT INTO ${table} (req_id, payload) VALUES (${sqlLiteral(reqId + '-b')}, ${sqlLiteral(tenantB.org)})`
            ),
            crossTenantRejectedOk =
              PG_DENIED_STATES.has(crossReadState) && PG_DENIED_STATES.has(crossWriteState)

          return {
            positiveReadbackOk,
            crossTenantRejectedOk,
            idempotentOk,
            expected: { rows: 1, dupState: '23505', crossStates: ['42501', '42P01'] },
            actual: { rows: readRes.row_li.length, dupState, crossReadState, crossWriteState }
          }
        } finally {
          connA.close()
          connB.close()
        }
      },
      async cleanup({ tenantA, prefix }) {
        const table = assertSafeSqlIdent(`${prefix}_pg`, 'table'),
          connA = await openPgConn(cfg.pg, tenantA.pgUser, tenantA.pgPassword, timeoutMs)
        try {
          await execPgChecked(connA, `DROP TABLE IF EXISTS ${table}`)
          const afterState = await capturePgSqlState(connA, `SELECT 1 FROM ${table} LIMIT 1`)
          return { cleanupOk: afterState === '42P01', afterState }
        } finally {
          connA.close()
        }
      }
    },
    s3: {
      async putReadAndNotify({ tenantA, tenantB, prefix, reqId }) {
        const bucket = cfg.s3.bucketA ?? `${prefix.replaceAll('_', '-')}-bkt`,
          key = `${prefix}_obj`,
          objectPath = `/${bucket}/${key}`,
          payload = JSON.stringify({ reqId, tenant: tenantA.org }),
          createdBucket = !cfg.s3.bucketA

        if (createdBucket) {
          const mkRes = await signAndFetchS3({
            endpoint: cfg.s3.endpoint,
            region: cfg.s3.region,
            path: `/${bucket}`,
            method: 'PUT',
            body: '',
            accessKey: tenantA.s3AccessKey,
            secretKey: tenantA.s3SecretKey,
            timeoutMs
          })
          await mkRes.body?.cancel().catch(() => {})
          if (mkRes.status !== 200 && mkRes.status !== 204 && mkRes.status !== 409) {
            throw new Error(`S3 create bucket failed with HTTP ${mkRes.status}`)
          }
        }

        const putRes = await signAndFetchS3({
          endpoint: cfg.s3.endpoint,
          region: cfg.s3.region,
          path: objectPath,
          method: 'PUT',
          body: payload,
          headers: { 'if-none-match': '*', 'x-ul104-req-id': reqId },
          accessKey: tenantA.s3AccessKey,
          secretKey: tenantA.s3SecretKey,
          timeoutMs
        })
        const putReqId = putRes.headers.get('x-amz-request-id') ?? ''
        await putRes.body?.cancel().catch(() => {})

        const getRes = await signAndFetchS3({
          endpoint: cfg.s3.endpoint,
          region: cfg.s3.region,
          path: objectPath,
          method: 'GET',
          accessKey: tenantA.s3AccessKey,
          secretKey: tenantA.s3SecretKey,
          timeoutMs
        })
        const getBody = await readLimitedText(getRes),
          positiveReadbackOk = putRes.status === 200 && getRes.status === 200 && getBody === payload

        const dupRes = await signAndFetchS3({
          endpoint: cfg.s3.endpoint,
          region: cfg.s3.region,
          path: objectPath,
          method: 'PUT',
          body: payload,
          headers: { 'if-none-match': '*' },
          accessKey: tenantA.s3AccessKey,
          secretKey: tenantA.s3SecretKey,
          timeoutMs
        })
        const dupXml = await readLimitedText(dupRes),
          dupCode = parseS3XmlErrorCode(dupXml),
          idempotentOk = dupRes.status === 412 && dupCode === 'PreconditionFailed'

        const crossGet = await signAndFetchS3({
          endpoint: cfg.s3.endpoint,
          region: cfg.s3.region,
          path: objectPath,
          method: 'GET',
          accessKey: tenantB.s3AccessKey,
          secretKey: tenantB.s3SecretKey,
          timeoutMs
        })
        const crossXml = await readLimitedText(crossGet),
          crossCode = parseS3XmlErrorCode(crossXml),
          crossTenantRejectedOk = crossGet.status === 403 && crossCode === 'AccessDenied'

        // PutBucketNotification trigger setup (if supported by node role configuration).
        const notifyXml =
            `<NotificationConfiguration><CloudFunctionConfiguration>` +
            `<Id>ul104-${reqId}</Id><Event>s3:ObjectCreated:*</Event>` +
            `<CloudFunction>/ops/ul104-hook</CloudFunction>` +
            `</CloudFunctionConfiguration></NotificationConfiguration>`,
          notifRes = await signAndFetchS3({
            endpoint: cfg.s3.endpoint,
            region: cfg.s3.region,
            path: `/${bucket}?notification`,
            method: 'PUT',
            body: notifyXml,
            accessKey: tenantA.s3AccessKey,
            secretKey: tenantA.s3SecretKey,
            timeoutMs
          })
        await notifRes.body?.cancel().catch(() => {})
        const notificationSupported = notifRes.status === 200 || notifRes.status === 204
        if (!notificationSupported && notifRes.status !== 501 && notifRes.status !== 405) {
          throw new Error(`S3 PutBucketNotification unexpected HTTP ${notifRes.status}`)
        }

        return {
          positiveReadbackOk,
          crossTenantRejectedOk,
          idempotentOk,
          notificationSupported,
          expected: {
            putStatus: 200,
            dupStatus: 412,
            crossStatus: 403,
            crossCode: 'AccessDenied'
          },
          actual: {
            putStatus: putRes.status,
            anydbReqIdValid: isAnyDbRequestId(putReqId),
            getStatus: getRes.status,
            dupStatus: dupRes.status,
            dupCode,
            crossStatus: crossGet.status,
            crossCode,
            notificationStatus: notifRes.status
          }
        }
      },
      async cleanup({ tenantA, prefix }) {
        const bucket = cfg.s3.bucketA ?? `${prefix.replaceAll('_', '-')}-bkt`,
          key = `${prefix}_obj`,
          objectPath = `/${bucket}/${key}`

        const delObj = await signAndFetchS3({
          endpoint: cfg.s3.endpoint,
          region: cfg.s3.region,
          path: objectPath,
          method: 'DELETE',
          accessKey: tenantA.s3AccessKey,
          secretKey: tenantA.s3SecretKey,
          timeoutMs
        })
        await delObj.body?.cancel().catch(() => {})

        const verifyGone = await signAndFetchS3({
          endpoint: cfg.s3.endpoint,
          region: cfg.s3.region,
          path: objectPath,
          method: 'GET',
          accessKey: tenantA.s3AccessKey,
          secretKey: tenantA.s3SecretKey,
          timeoutMs
        })
        const verifyXml = await readLimitedText(verifyGone)
        if (!cfg.s3.bucketA) {
          const delBkt = await signAndFetchS3({
            endpoint: cfg.s3.endpoint,
            region: cfg.s3.region,
            path: `/${bucket}`,
            method: 'DELETE',
            accessKey: tenantA.s3AccessKey,
            secretKey: tenantA.s3SecretKey,
            timeoutMs
          })
          await delBkt.body?.cancel().catch(() => {})
        }
        return {
          cleanupOk:
            (delObj.status === 204 || delObj.status === 200) &&
            verifyGone.status === 404 &&
            parseS3XmlErrorCode(verifyXml) === 'NoSuchKey'
        }
      }
    },
    worker: {
      async invokeAndCorrelate({ tenantA, tenantB, prefix, reqId }) {
        const pgTable = assertSafeSqlIdent(`${prefix}_w_corr`, 'worker_table'),
          s3Bucket = cfg.s3.bucketA ?? `${prefix.replaceAll('_', '-')}-w-bkt`,
          s3Key = `${prefix}_w_obj`,
          valkeyKey = `${prefix}:valkey:${reqId}`,
          workerUrl = `${cfg.worker.endpoint}/w/${tenantA.id}/${cfg.worker.module}/ul104/${reqId}`

        const connA = await openPgConn(cfg.pg, tenantA.pgUser, tenantA.pgPassword, timeoutMs),
          [vkCmd, vkClose] = await respConnect(
            cfg.valkey.host,
            cfg.valkey.port,
            cfg.valkey.password
          )
        try {
          // Seed correlated PG + Valkey + S3 state under reqId and send HTTP fetch to :8787.
          await execPgChecked(
            connA,
            `CREATE TABLE ${pgTable} (req_id TEXT PRIMARY KEY, source TEXT NOT NULL)`
          )
          await execPgChecked(
            connA,
            `INSERT INTO ${pgTable} (req_id, source) VALUES (${sqlLiteral(reqId)}, 'worker') ON CONFLICT (req_id) DO NOTHING`
          )
          if (!cfg.s3.bucketA) {
            const mkRes = await signAndFetchS3({
              endpoint: cfg.s3.endpoint,
              region: cfg.s3.region,
              path: `/${s3Bucket}`,
              method: 'PUT',
              body: '',
              accessKey: tenantA.s3AccessKey,
              secretKey: tenantA.s3SecretKey,
              timeoutMs
            })
            await mkRes.body?.cancel().catch(() => {})
          }
          const s3Body = JSON.stringify({ reqId, source: 'worker' })
          await signAndFetchS3({
            endpoint: cfg.s3.endpoint,
            region: cfg.s3.region,
            path: `/${s3Bucket}/${s3Key}`,
            method: 'PUT',
            body: s3Body,
            accessKey: tenantA.s3AccessKey,
            secretKey: tenantA.s3SecretKey,
            timeoutMs
          }).then((r) => r.body?.cancel().catch(() => {}))

          await vkCmd(['SET', valkeyKey, reqId, 'EX', '300'])

          const reqHeaders = {
            'content-type': 'application/json',
            'x-request-id': reqId,
            'x-anydb-request-id': reqId,
            'idempotency-key': reqId
          }
          if (tenantA.bearerToken) reqHeaders.authorization = `Bearer ${tenantA.bearerToken}`

          const wBody = JSON.stringify({
              reqId,
              pgTable,
              s3Object: `/${s3Bucket}/${s3Key}`,
              valkeyKey
            }),
            wRes = await fetch(workerUrl, {
              method: 'POST',
              headers: reqHeaders,
              body: wBody,
              redirect: 'error',
              signal: AbortSignal.timeout(timeoutMs)
            }),
            wText = await readLimitedText(wRes)

          let wJson = null
          try {
            wJson = JSON.parse(wText)
          } catch {
            wJson = null
          }

          // Replay same request with Idempotency-Key: reqId.
          const wDupRes = await fetch(workerUrl, {
            method: 'POST',
            headers: reqHeaders,
            body: wBody,
            redirect: 'error',
            signal: AbortSignal.timeout(timeoutMs)
          })
          await wDupRes.body?.cancel().catch(() => {})

          // Read back PG + S3 + Valkey correlated records.
          const pgRows = await execPgChecked(
              connA,
              `SELECT count(*)::int, max(req_id) FROM ${pgTable} WHERE req_id = ${sqlLiteral(reqId)}`
            ),
            vkVal = respText(await vkCmd(['GET', valkeyKey])),
            s3Get = await signAndFetchS3({
              endpoint: cfg.s3.endpoint,
              region: cfg.s3.region,
              path: `/${s3Bucket}/${s3Key}`,
              method: 'GET',
              accessKey: tenantA.s3AccessKey,
              secretKey: tenantA.s3SecretKey,
              timeoutMs
            }),
            s3Got = await readLimitedText(s3Get)

          const pgOk = Number(pgRows.row_li[0]?.[0] ?? 0) === 1 && pgRows.row_li[0]?.[1] === reqId,
            vkOk = vkVal === reqId,
            s3Ok = s3Get.status === 200 && s3Got === s3Body,
            workerHttpOk =
              wRes.status >= 200 &&
              wRes.status < 300 &&
              (wJson?.reqId
                ? wJson.reqId === reqId
                : wText.includes(reqId) || (wRes.headers.get('x-request-id') ?? '') === reqId)

          // Cross-tenant isolation: tenantB calls tenantA's worker route or attempts cross-tenant access.
          const crossHeaders = {
            'content-type': 'application/json',
            'x-request-id': `${reqId}-cross`,
            'x-anydb-tenant': tenantB.org
          }
          if (tenantB.bearerToken) crossHeaders.authorization = `Bearer ${tenantB.bearerToken}`
          const crossRes = await fetch(workerUrl, {
            method: 'POST',
            headers: crossHeaders,
            body: wBody,
            redirect: 'error',
            signal: AbortSignal.timeout(timeoutMs)
          })
          await crossRes.body?.cancel().catch(() => {})

          return {
            positiveReadbackOk: workerHttpOk && pgOk && s3Ok && vkOk,
            crossTenantRejectedOk: [401, 403, 404].includes(crossRes.status),
            idempotentOk: wDupRes.status >= 200 && wDupRes.status < 300 && pgOk && vkOk,
            expected: {
              workerStatus: '2xx',
              pgOk: true,
              s3Ok: true,
              valkeyOk: true,
              crossDenied: true
            },
            actual: {
              workerStatus: wRes.status,
              dupStatus: wDupRes.status,
              pgOk,
              s3Ok,
              vkOk,
              crossStatus: crossRes.status
            }
          }
        } finally {
          connA.close()
          vkClose()
        }
      },
      async cleanup({ tenantA, prefix, reqId }) {
        const pgTable = assertSafeSqlIdent(`${prefix}_w_corr`, 'worker_table'),
          s3Bucket = cfg.s3.bucketA ?? `${prefix.replaceAll('_', '-')}-w-bkt`,
          s3Key = `${prefix}_w_obj`,
          valkeyKey = `${prefix}:valkey:${reqId}`

        const connA = await openPgConn(cfg.pg, tenantA.pgUser, tenantA.pgPassword, timeoutMs),
          [vkCmd, vkClose] = await respConnect(
            cfg.valkey.host,
            cfg.valkey.port,
            cfg.valkey.password
          )
        try {
          await execPgChecked(connA, `DROP TABLE IF EXISTS ${pgTable}`)
          const pgAfterState = await capturePgSqlState(connA, `SELECT 1 FROM ${pgTable} LIMIT 1`)
          await vkCmd(['DEL', valkeyKey])
          const vkAfter = await vkCmd(['GET', valkeyKey])
          const delObj = await signAndFetchS3({
            endpoint: cfg.s3.endpoint,
            region: cfg.s3.region,
            path: `/${s3Bucket}/${s3Key}`,
            method: 'DELETE',
            accessKey: tenantA.s3AccessKey,
            secretKey: tenantA.s3SecretKey,
            timeoutMs
          })
          await delObj.body?.cancel().catch(() => {})
          if (!cfg.s3.bucketA) {
            const delBkt = await signAndFetchS3({
              endpoint: cfg.s3.endpoint,
              region: cfg.s3.region,
              path: `/${s3Bucket}`,
              method: 'DELETE',
              accessKey: tenantA.s3AccessKey,
              secretKey: tenantA.s3SecretKey,
              timeoutMs
            })
            await delBkt.body?.cancel().catch(() => {})
          }
          return {
            cleanupOk:
              pgAfterState === '42P01' &&
              vkAfter === null &&
              (delObj.status === 204 || delObj.status === 200)
          }
        } finally {
          connA.close()
          vkClose()
        }
      }
    },
    cron: {
      async scheduleAndVerify({ tenantA, tenantB, prefix, reqId }) {
        const cronTable = assertSafeSqlIdent(`${prefix}_cron_log`, 'cron_table'),
          jobName = assertSafeSqlIdent(`${prefix}_cron_job`, 'cron_job'),
          connA = await openPgConn(cfg.pg, tenantA.pgUser, tenantA.pgPassword, timeoutMs),
          connB = await openPgConn(cfg.pg, tenantB.pgUser, tenantB.pgPassword, timeoutMs)
        try {
          await execPgChecked(
            connA,
            `CREATE TABLE ${cronTable} (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, req_id TEXT NOT NULL UNIQUE, note TEXT NOT NULL)`
          )
          const dueSec = Math.floor(Date.now() / 1000) + 1,
            scheduleExpr = cfg.cron.schedule ?? `at ${dueSec}`,
            cmdSql = `INSERT INTO ${cronTable} (req_id, note) VALUES (${sqlLiteral(reqId)}, 'fired') ON CONFLICT (req_id) DO NOTHING`

          const sched1 = await execPgChecked(
              connA,
              `SELECT cron.schedule(${sqlLiteral(jobName)}, ${sqlLiteral(scheduleExpr)}, ${sqlLiteral(cmdSql)})`
            ),
            jobId = String(sched1.row_li[0]?.[0] ?? '')
          if (!/^\d+$/.test(jobId)) {
            throw new Error(`cron.schedule returned invalid jobId: ${jobId}`)
          }

          // Re-scheduling same named job must be idempotent (same job row, no duplicate execution).
          await execPgChecked(
            connA,
            `SELECT cron.schedule(${sqlLiteral(jobName)}, ${sqlLiteral(scheduleExpr)}, ${sqlLiteral(cmdSql)})`
          )
          const jobCountRes = await execPgChecked(
            connA,
            `SELECT count(*)::int FROM cron.job WHERE jobname = ${sqlLiteral(jobName)}`
          )

          const deadline = Date.now() + (cfg.cron.timeoutMs ?? DEFAULT_CRON_TIMEOUT_MS)
          let runDetails = [],
            logRows = []
          while (Date.now() < deadline) {
            const det = await execPgChecked(
              connA,
              `SELECT status FROM cron.job_run_details WHERE jobid = ${Number(jobId)} ORDER BY runid`
            )
            runDetails = det.row_li.map((r) => r[0])
            const logs = await execPgChecked(
              connA,
              `SELECT req_id FROM ${cronTable} WHERE req_id = ${sqlLiteral(reqId)}`
            )
            logRows = logs.row_li.map((r) => r[0])
            if (runDetails.includes('succeeded') && logRows.length === 1) break
            await Bun.sleep(cfg.cron.pollMs ?? DEFAULT_CRON_POLL_MS)
          }

          // Wait settle window to prove no duplicate execution occurred.
          await Bun.sleep(cfg.cron.settleMs ?? DEFAULT_CRON_SETTLE_MS)
          const settledLogs = await execPgChecked(connA, `SELECT count(*)::int FROM ${cronTable}`)
          const totalLogRows = Number(settledLogs.row_li[0]?.[0] ?? 0)

          const crossReadState = await capturePgSqlState(
              connB,
              `SELECT count(*) FROM ${cronTable}`
            ),
            crossUnschedState = await capturePgSqlState(
              connB,
              `SELECT cron.unschedule(${sqlLiteral(jobName)})`
            )

          return {
            positiveReadbackOk:
              runDetails.includes('succeeded') && logRows.length === 1 && logRows[0] === reqId,
            crossTenantRejectedOk:
              PG_DENIED_STATES.has(crossReadState) && crossUnschedState !== 'OK',
            idempotentOk: Number(jobCountRes.row_li[0]?.[0] ?? 0) === 1 && totalLogRows === 1,
            expected: { jobRows: 1, logRows: 1, status: 'succeeded', crossDenied: true },
            actual: {
              jobId,
              jobRows: Number(jobCountRes.row_li[0]?.[0] ?? 0),
              runDetails,
              totalLogRows,
              crossReadState,
              crossUnschedState
            }
          }
        } finally {
          connA.close()
          connB.close()
        }
      },
      async cleanup({ tenantA, prefix }) {
        const cronTable = assertSafeSqlIdent(`${prefix}_cron_log`, 'cron_table'),
          jobName = assertSafeSqlIdent(`${prefix}_cron_job`, 'cron_job'),
          connA = await openPgConn(cfg.pg, tenantA.pgUser, tenantA.pgPassword, timeoutMs)
        try {
          await connA.query(`SELECT cron.unschedule(${sqlLiteral(jobName)})`)
          await execPgChecked(connA, `DROP TABLE IF EXISTS ${cronTable}`)
          const remaining = await execPgChecked(
            connA,
            `SELECT count(*)::int FROM cron.job WHERE jobname = ${sqlLiteral(jobName)}`
          )
          return { cleanupOk: Number(remaining.row_li[0]?.[0] ?? 0) === 0 }
        } finally {
          connA.close()
        }
      }
    },
    dns: {
      async writeAndVerify({ tenantA, tenantB, prefix, reqId }) {
        const zoneName = cfg.dns.zone,
          ownerName = `_ul104_${prefix}.${zoneName}`,
          txtValue = `v=ul104 req=${reqId}`,
          rdataHex = sqlByteaHex(encodeTxtRdata(txtValue)),
          connA = await openPgConn(cfg.pg, tenantA.pgUser, tenantA.pgPassword, timeoutMs),
          connB = await openPgConn(cfg.pg, tenantB.pgUser, tenantB.pgPassword, timeoutMs)
        try {
          const zRes = await execPgChecked(
              connA,
              `SELECT (anydb.dns_zone_set(${sqlLiteral(zoneName)}))::text`
            ),
            zJson = JSON.parse(zRes.row_li[0][0]),
            zoneId = Number(zJson.zone_id ?? zJson.id)

          const rRes = await execPgChecked(
              connA,
              `SELECT (anydb.dns_record_set(${zoneId}, ${sqlLiteral(ownerName)}, 16, 60, ${rdataHex}))::text`
            ),
            rJson = JSON.parse(rRes.row_li[0][0]),
            recordId = Number(rJson.record_id ?? rJson.id)

          // Idempotent update with same recordId.
          await execPgChecked(
            connA,
            `SELECT (anydb.dns_record_set(${recordId}, ${zoneId}, ${sqlLiteral(ownerName)}, 16, 60, ${rdataHex}))::text`
          )

          const wireResp = await queryDnsTxtUdp(cfg.dns.host, cfg.dns.port, ownerName, timeoutMs),
            sqlRows = await execPgChecked(
              connA,
              `SELECT count(*)::int FROM anydb.dns_record WHERE owner_norm = ${sqlLiteral(ownerName)}`
            )

          const crossRmState = await capturePgSqlState(
              connB,
              `SELECT anydb.dns_record_rm(${recordId})`
            ),
            crossSetState = await capturePgSqlState(
              connB,
              `SELECT anydb.dns_record_set(${zoneId}, ${sqlLiteral(ownerName)}, 16, 60, ${rdataHex})`
            )

          return {
            positiveReadbackOk: wireResp.rcode === 0 && wireResp.txtRecords.includes(txtValue),
            crossTenantRejectedOk: crossRmState !== 'OK' && crossSetState !== 'OK',
            idempotentOk:
              Number(sqlRows.row_li[0]?.[0] ?? 0) === 1 && wireResp.txtRecords.length === 1,
            expected: { ownerName, rtype: 'TXT', txtValue, count: 1, crossDenied: true },
            actual: {
              zoneId,
              recordId,
              wireRcode: wireResp.rcode,
              wireTxt: wireResp.txtRecords,
              sqlCount: Number(sqlRows.row_li[0]?.[0] ?? 0),
              crossRmState,
              crossSetState
            }
          }
        } finally {
          connA.close()
          connB.close()
        }
      },
      async cleanup({ tenantA, prefix }) {
        const zoneName = cfg.dns.zone,
          ownerName = `_ul104_${prefix}.${zoneName}`,
          connA = await openPgConn(cfg.pg, tenantA.pgUser, tenantA.pgPassword, timeoutMs)
        try {
          const rows = await execPgChecked(
            connA,
            `SELECT record_id FROM anydb.dns_record WHERE owner_norm = ${sqlLiteral(ownerName)}`
          )
          for (const row of rows.row_li) {
            await execPgChecked(connA, `SELECT anydb.dns_record_rm(${Number(row[0])})`)
          }
          const wireAfter = await queryDnsTxtUdp(cfg.dns.host, cfg.dns.port, ownerName, timeoutMs)
          return { cleanupOk: wireAfter.txtRecords.length === 0 }
        } finally {
          connA.close()
        }
      }
    },
    mail: {
      async deliverAndVerify({ tenantA, tenantB, prefix, reqId }) {
        if (!isControlledMailTarget(cfg.mail.sinkUrl)) {
          throw new Error(`refusing uncontrolled mail sink URL: ${cfg.mail.sinkUrl}`)
        }
        if (cfg.mail.smtpHost && !isControlledMailTarget(cfg.mail.smtpHost)) {
          throw new Error(`refusing uncontrolled mail SMTP host: ${cfg.mail.smtpHost}`)
        }
        const msgId = `<${reqId}@${cfg.mail.domain}>`,
          rcptTo = cfg.mail.to ?? `sink+${prefix}@${cfg.mail.domain}`,
          rawMime =
            `From: ${tenantA.mailFrom}\r\n` +
            `To: ${rcptTo}\r\n` +
            `Subject: UL1_04 ${prefix}\r\n` +
            `Message-ID: ${msgId}\r\n` +
            `X-AnyDB-Req-Id: ${reqId}\r\n` +
            `MIME-Version: 1.0\r\nContent-Type: text/plain\r\n\r\n` +
            `ul104 correlation=${reqId}\r\n`

        let sendRes, dupRes, crossRes
        if (cfg.mail.smtpHost && cfg.mail.smtpPort) {
          sendRes = await smtpSendMessage({
            host: cfg.mail.smtpHost,
            port: cfg.mail.smtpPort,
            ehloDomain: cfg.mail.domain,
            mailFrom: tenantA.mailFrom,
            rcptTo,
            rawMime,
            timeoutMs
          })
          dupRes = await smtpSendMessage({
            host: cfg.mail.smtpHost,
            port: cfg.mail.smtpPort,
            ehloDomain: cfg.mail.domain,
            mailFrom: tenantA.mailFrom,
            rcptTo,
            rawMime,
            timeoutMs
          })
          crossRes = await smtpSendMessage({
            host: cfg.mail.smtpHost,
            port: cfg.mail.smtpPort,
            ehloDomain: cfg.mail.domain,
            mailFrom: tenantA.mailFrom,
            rcptTo,
            rawMime: `X-AnyDB-Tenant: ${tenantB.org}\r\n${rawMime}`,
            timeoutMs
          })
        } else {
          const postSink = (headers, body) =>
            fetch(`${cfg.mail.sinkUrl}/deliver`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', ...headers },
              body: JSON.stringify(body),
              redirect: 'error',
              signal: AbortSignal.timeout(timeoutMs)
            })
          const r1 = await postSink(
              { 'x-request-id': reqId, 'idempotency-key': reqId },
              { tenant: tenantA.org, from: tenantA.mailFrom, to: rcptTo, msgId, reqId, rawMime }
            ),
            r2 = await postSink(
              { 'x-request-id': reqId, 'idempotency-key': reqId },
              { tenant: tenantA.org, from: tenantA.mailFrom, to: rcptTo, msgId, reqId, rawMime }
            ),
            r3 = await postSink(
              { 'x-request-id': `${reqId}-cross` },
              { tenant: tenantB.org, from: tenantA.mailFrom, to: rcptTo, msgId, reqId }
            )
          await r1.body?.cancel().catch(() => {})
          await r2.body?.cancel().catch(() => {})
          await r3.body?.cancel().catch(() => {})
          sendRes = { accepted: r1.status >= 200 && r1.status < 300, code: r1.status }
          dupRes = { accepted: r2.status >= 200 && r2.status < 300, code: r2.status }
          crossRes = { accepted: r3.status >= 200 && r3.status < 300, code: r3.status }
        }

        const sinkLookup = await fetch(
            `${cfg.mail.sinkUrl}/messages?reqId=${encodeURIComponent(reqId)}`,
            {
              redirect: 'error',
              signal: AbortSignal.timeout(timeoutMs)
            }
          ),
          sinkJson = JSON.parse(await readLimitedText(sinkLookup)),
          deliveries = Array.isArray(sinkJson?.messages)
            ? sinkJson.messages.filter((m) => m.reqId === reqId).length
            : Number(sinkJson?.count ?? 0)

        return {
          positiveReadbackOk: Boolean(sendRes.accepted) && deliveries === 1,
          crossTenantRejectedOk: !crossRes.accepted,
          idempotentOk:
            deliveries === 1 && (dupRes.code === 200 || dupRes.code === 250 || dupRes.code === 409),
          expected: { accepted: true, deliveries: 1, crossRejected: true },
          actual: { sendRes, dupRes, crossRes, deliveries }
        }
      },
      async cleanup({ reqId }) {
        if (!isControlledMailTarget(cfg.mail.sinkUrl)) {
          return { cleanupOk: false, error: 'uncontrolled mail sink URL' }
        }
        const delRes = await fetch(
          `${cfg.mail.sinkUrl}/messages?reqId=${encodeURIComponent(reqId)}`,
          {
            method: 'DELETE',
            redirect: 'error',
            signal: AbortSignal.timeout(timeoutMs)
          }
        )
        await delRes.body?.cancel().catch(() => {})
        return {
          cleanupOk: delRes.status === 200 || delRes.status === 204 || delRes.status === 404
        }
      }
    }
  }
}

const PROTOCOL_DISPATCH = {
  pg: (handler, ctx) => handler.writeAndRead(ctx),
  s3: (handler, ctx) => handler.putReadAndNotify(ctx),
  worker: (handler, ctx) => handler.invokeAndCorrelate(ctx),
  cron: (handler, ctx) => handler.scheduleAndVerify(ctx),
  dns: (handler, ctx) => handler.writeAndVerify(ctx),
  mail: (handler, ctx) => handler.deliverAndVerify(ctx)
}

// Executes the full 6-protocol closed-loop verification and guarantees teardown
// in `finally`, failing closed whenever any protocol is missing, skipped, or mocked live.
export const runUl104ProtocolLoop = async (opts = {}) => {
  const startedAt = new Date().toISOString(),
    startMs = Date.now(),
    runId = opts.runId ?? createRunId(),
    prefix = runId,
    dryRun = Boolean(opts.dryRun),
    allowMock = dryRun || Boolean(opts.allowMockTransport),
    mode = dryRun ? 'dry-run' : opts.transport?.isMock ? 'mock-test' : 'live',
    secrets = collectSecrets(opts)

  const { tenantA, tenantB } = normalizeTenants(opts, runId, allowMock)
  let transport = opts.transport ?? null,
    missingServices = []

  if (dryRun) {
    transport = createDryRunTransport()
  } else if (!transport) {
    missingServices = findMissingLiveServices(opts)
    transport = missingServices.length === 0 ? createLiveTransport(opts) : {}
  }

  // Fail closed if live mode receives a mock transport without explicit test opt-in.
  const mockRejectedInLive = !dryRun && transport?.isMock === true && !allowMock
  if (mockRejectedInLive) {
    missingServices = [...UL104_PROTOCOLS]
  }

  const missingSet = new Set(missingServices),
    protocolResults = []

  try {
    if (
      typeof transport.provisionTenants === 'function' &&
      missingServices.length === 0 &&
      !mockRejectedInLive
    ) {
      await transport.provisionTenants({ runId, prefix, tenantA, tenantB })
    }

    for (const protocol of UL104_PROTOCOLS) {
      const reqId = createReqId(runId, protocol),
        handler = transport?.[protocol]
      let positiveReadbackOk = false,
        crossTenantRejectedOk = false,
        idempotentOk = false,
        cleanupOk = false,
        expected = {
          positiveReadbackOk: true,
          crossTenantRejectedOk: true,
          idempotentOk: true,
          cleanupOk: true
        },
        actual = {},
        skippedOrMocked = false

      if (mockRejectedInLive) {
        skippedOrMocked = true
        actual = { error: 'MOCK_TRANSPORT_FORBIDDEN_IN_LIVE' }
      } else if (
        missingSet.has(protocol) ||
        !handler ||
        typeof PROTOCOL_DISPATCH[protocol] !== 'function'
      ) {
        skippedOrMocked = true
        missingSet.add(protocol)
        actual = { error: 'MISSING_SERVICE' }
      } else {
        let created = false
        try {
          const outcome = await PROTOCOL_DISPATCH[protocol](handler, {
            runId,
            prefix,
            reqId,
            tenantA,
            tenantB,
            nodes: opts.nodes ?? []
          })
          created = true
          if (outcome?.skipped || outcome?.mocked) {
            skippedOrMocked = true
            missingSet.add(protocol)
          }
          positiveReadbackOk = Boolean(outcome?.positiveReadbackOk)
          crossTenantRejectedOk = Boolean(outcome?.crossTenantRejectedOk)
          idempotentOk = Boolean(outcome?.idempotentOk)
          expected = outcome?.expected ?? expected
          actual = outcome?.actual ?? outcome ?? {}
        } catch (err) {
          created = true
          actual = { error: redactSecretText(err?.message ?? err, secrets) }
        } finally {
          if (created && typeof handler.cleanup === 'function') {
            try {
              const cleanRes = await handler.cleanup({ runId, prefix, reqId, tenantA, tenantB })
              cleanupOk = Boolean(cleanRes?.cleanupOk)
              actual = { ...actual, cleanup: cleanRes }
            } catch (cleanErr) {
              cleanupOk = false
              actual = {
                ...actual,
                cleanupError: redactSecretText(cleanErr?.message ?? cleanErr, secrets)
              }
            }
          } else {
            cleanupOk = false
          }
        }
      }

      const liveMockViolation = !allowMock && Boolean(actual?.mocked),
        passed =
          !skippedOrMocked &&
          !liveMockViolation &&
          positiveReadbackOk &&
          crossTenantRejectedOk &&
          idempotentOk &&
          cleanupOk

      protocolResults.push({
        protocol,
        reqId,
        expected,
        actual,
        positiveReadbackOk,
        crossTenantRejectedOk,
        idempotentOk,
        cleanupOk,
        passed
      })
    }
  } finally {
    if (typeof transport?.cleanupTenants === 'function') {
      try {
        await transport.cleanupTenants({ runId, prefix, tenantA, tenantB })
      } catch {
        for (const item of protocolResults) {
          item.cleanupOk = false
          item.passed = false
        }
      }
    }
  }

  const finalMissing = [...missingSet],
    cleanupVerified =
      protocolResults.length === UL104_PROTOCOLS.length &&
      protocolResults.every((r) => r.cleanupOk),
    allPassed =
      !mockRejectedInLive &&
      finalMissing.length === 0 &&
      cleanupVerified &&
      protocolResults.length === UL104_PROTOCOLS.length &&
      protocolResults.every((r) => r.passed)

  return {
    runId,
    mode,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startMs,
    nodes: opts.nodes ?? [],
    tenantA: sanitizeTenantSummary(tenantA, 'tenantA'),
    tenantB: sanitizeTenantSummary(tenantB, 'tenantB'),
    allPassed,
    missingServices: finalMissing,
    cleanupVerified,
    protocols: protocolResults
  }
}

const printHelp = () => {
  console.log(`AnyDB UL1_04 6-protocol closed-loop live verification harness

Options:
  --out <json>              Write structured JSON report to file
  --dry-run                 Execute deterministic in-memory self-check
  --nodes <csv>             Comma-separated cluster node endpoints
  --pg-url <url>            PostgreSQL endpoint (postgres://host:port/db)
  --s3-url <url>            S3 gateway endpoint (http(s)://host:port)
  --s3-region <region>      S3 region (default: us-east-1)
  --s3-bucket-a <bucket>    Optional pre-created bucket for tenantA
  --worker-url <url>        Worker HTTP :8787 endpoint
  --worker-module <name>    Worker module path (default: ul104)
  --valkey-url <url>        Valkey RESP endpoint (valkey://host:port)
  --cron-schedule <expr>    Cron schedule override
  --dns-host <host>         Authoritative DNS host
  --dns-port <port>         Authoritative DNS port (default: 5353)
  --dns-zone <zone>         Authoritative DNS test zone
  --mail-smtp <host:port>   Controlled loopback/test SMTP submission endpoint
  --mail-sink-url <url>     Controlled loopback/test mail sink HTTP URL
  --mail-domain <domain>    Mail test domain (default: ul104.test)
  --mail-to <addr>          Controlled sink recipient address
  --tenant-a <json>         Tenant A JSON config (or ANYDB_UL104_A_* env)
  --tenant-b <json>         Tenant B JSON config (or ANYDB_UL104_B_* env)
  --timeout-ms <ms>         Per-request timeout in ms (default: 10000)
  --json                    Print full JSON report to stdout
  --help                    Show this help`)
}

export const runCli = async (argv = Bun.argv.slice(2), deps = {}) => {
  const cfg = parseCliArgs(argv, deps.env ?? process.env)
  if (cfg.help) {
    printHelp()
    return 0
  }

  const report = await (deps.runLoop ?? runUl104ProtocolLoop)(cfg)
  if (cfg.out) {
    const absOut = resolve(cfg.out)
    mkdirSync(dirname(absOut), { recursive: true })
    writeFileSync(absOut, JSON.stringify(report, null, 2) + '\n', 'utf8')
  }

  if (cfg.json || !cfg.out) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(
      `UL1_04 ${report.mode}: runId=${report.runId} allPassed=${report.allPassed} ` +
        `cleanupVerified=${report.cleanupVerified} missing=${report.missingServices.join(',') || 'none'}`
    )
  }

  return report.allPassed ? 0 : 1
}

if (import.meta.main) {
  try {
    process.exitCode = await runCli()
  } catch (err) {
    console.error(err?.message ?? err)
    process.exitCode = 1
  }
}
