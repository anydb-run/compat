// Pure S3 protocol configuration, SigV4 signing, and endpoint helpers.
//
// Everything here is side-effect free so `config.test.js` can verify option
// resolution, SigV4 signatures, presigned URLs, and root access-key encoding
// without starting `anydbd` or opening a network socket.

import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  DEFAULT_HOST,
  DEFAULT_PASSWORD,
  configResolve as daemonConfigResolve,
  dsnBuild,
  dsnParse,
  engineMeta,
  optParse
} from '../lib/daemon.js'

const DEFAULT_SCOPE = 'all',
  UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD',
  ANYDBD_BIN = 'anydbd'

export const S3_ENGINE = 's3',
  DEFAULT_PORT = engineMeta(S3_ENGINE).port,
  DEFAULT_REGION = 'us-east-1',
  DEFAULT_REQUEST_TIMEOUT_MS = 30_000,
  DEFAULT_CASE_TIMEOUT_MS = 60_000,
  MAX_TIMER_MS = 2_147_483_647,
  SCOPE_LI = ['all', 'manifest', 'eco', 'bucket', 'object', 'multipart', 'auth', 'policy'],
  EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  S3_BASE_OPTION = {
    engine: { type: 'string', default: S3_ENGINE },
    'access-key': { type: 'string' },
    'secret-key': { type: 'string' },
    region: { type: 'string', default: DEFAULT_REGION },
    scope: { type: 'string', default: DEFAULT_SCOPE },
    json: { type: 'boolean', default: false },
    progress: { type: 'boolean', default: false },
    'request-timeout-ms': { type: 'string' },
    'case-timeout-ms': { type: 'string' }
  }
// AnyDB S3 mints `req-<4 hex core>-<16 hex sequence>` request ids.
// Reference servers such as RustFS emit UUIDs, so the pattern doubles as a
// target identity assertion against testing the wrong process.
export const ANYDB_REQUEST_ID_RE = /^req-[0-9a-f]{4}-[0-9a-f]{16}$/

export const isAnyDbRequestId = (value) => ANYDB_REQUEST_ID_RE.test(String(value ?? ''))

// Verifies one `/proc/<pid>/cmdline` payload belongs to anydbd, never RustFS.
export const assertAnyDBProcessCmdline = (cmdline) => {
  const argv_li = String(cmdline)
      .split('\0')
      .filter((part) => part.length > 0),
    exe = argv_li[0]
  if (!exe) throw new Error('empty process cmdline; cannot verify anydbd identity')
  if (/rustfs/i.test(exe)) throw new Error(`refusing reference RustFS process target: ${exe}`)
  if (basename(exe) !== ANYDBD_BIN) throw new Error(`process ${exe} is not ${ANYDBD_BIN}`)
  return { exe, argv0: exe, argv_li }
}

// Verifies an owned daemon child is the expected anydbd process. A daemon
// handle without a pid (external or test double) is left to HTTP probing.
export const assertDaemonProcessIdentity = (daemon, expected_bin, proc_root = '/proc') => {
  const pid = daemon?.child?.pid
  if (!Number.isInteger(pid) || pid <= 0) return null
  const cmdline_path = join(proc_root, String(pid), 'cmdline')
  if (!existsSync(cmdline_path))
    throw new Error(`process ${pid} identity unavailable at ${cmdline_path}`)
  const identity = assertAnyDBProcessCmdline(readFileSync(cmdline_path, 'utf8'))
  if (expected_bin && basename(expected_bin) !== basename(identity.exe))
    throw new Error(`process ${pid} runs ${identity.exe}, expected ${expected_bin}`)
  return { pid, ...identity }
}

// Standard RFC 3986 percent-encoding required by AWS Signature Version 4.
export const awsUriEncode = (value, encode_slash = true) => {
  let out = ''
  for (const byte of Buffer.from(String(value), 'utf8')) {
    const ch = String.fromCharCode(byte)
    const unreserved =
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      (byte >= 0x30 && byte <= 0x39) ||
      ch === '_' ||
      ch === '-' ||
      ch === '~' ||
      ch === '.'
    if (unreserved || (!encode_slash && ch === '/')) {
      out += ch
    } else {
      out += '%' + byte.toString(16).toUpperCase().padStart(2, '0')
    }
  }
  return out
}

export const sha256Hex = (data = '') => createHash('sha256').update(data).digest('hex')

export const sha256Base64 = (data = '') => createHash('sha256').update(data).digest('base64')

export const md5Base64 = (data = '') => createHash('md5').update(data).digest('base64')

const hmacSha256 = (key, data) => createHmac('sha256', key).update(data).digest()

const hmacSha256Hex = (key, data) => createHmac('sha256', key).update(data).digest('hex')

const AK2_PREFIX = 'AK2',
  AK2_VERSION = 2,
  AK2_TAG_LEN = 7,
  AK2_RAW_LEN = 1 + 8 + 8 + AK2_TAG_LEN,
  AK2_DOMAIN = Buffer.from('anydb-s3-ak2-v1', 'utf8')

const ak2Tag = (payload) =>
  createHash('sha256').update(AK2_DOMAIN).update(payload).digest().subarray(0, AK2_TAG_LEN)

// Encodes AnyDB's self-routing `AK2` S3 access key (`AK2` + 48 uppercase hex chars).
export const encodeRootS3AccessKey = (tenant_id = 1n, cred_id = 5n) => {
  const tid = BigInt(tenant_id),
    cid = BigInt(cred_id)
  if (tid <= 0n || tid > 0xffff_ffff_ffff_ffffn) {
    throw new RangeError(`invalid tenant_id for AK2 access key: ${tenant_id}`)
  }
  if (cid < 0n || cid > 0xffff_ffff_ffff_ffffn) {
    throw new RangeError(`invalid cred_id for AK2 access key: ${cred_id}`)
  }
  const payload = Buffer.alloc(17)
  payload[0] = AK2_VERSION
  payload.writeBigUInt64BE(tid, 1)
  payload.writeBigUInt64BE(cid, 9)
  const tag = ak2Tag(payload)
  return AK2_PREFIX + Buffer.concat([payload, tag]).toString('hex').toUpperCase()
}

// Decodes and integrity-verifies a self-routing `AK2` S3 access key (`AK2<48hex>`).
export const decodeS3AccessKey = (raw) => {
  if (typeof raw !== 'string') return null
  if (!raw.startsWith('AK2') && !raw.startsWith('ak2')) return null
  const hex_part = raw.slice(3)
  if (hex_part.length !== AK2_RAW_LEN * 2 || !/^[0-9A-Fa-f]{48}$/.test(hex_part)) return null
  const bytes = Buffer.from(hex_part, 'hex')
  if (bytes[0] !== AK2_VERSION) return null
  const expected_tag = ak2Tag(bytes.subarray(0, 17))
  if (!timingSafeEqual(bytes.subarray(17), expected_tag)) return null
  const tenant_id = bytes.readBigUInt64BE(1)
  if (tenant_id === 0n) return null
  return {
    tenant_id,
    cred_id: bytes.readBigUInt64BE(9)
  }
}

// Extracts the issued `AK2` S3 access key (`s3=AK2...`) from an `anydbd` startup log.
export const extractS3AccessKeyFromLog = (text = '') => {
  const match = /\bs3=(AK2[0-9A-Fa-f]{48})\b/.exec(String(text))
  return match ? match[1] : undefined
}

export const formatAmzDate = (date = new Date()) => {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '')
  return {
    amz_date: iso,
    date_stamp: iso.slice(0, 8)
  }
}

export const deriveSigningKey = (
  secret_key,
  date_stamp,
  region = DEFAULT_REGION,
  service = 's3'
) => {
  const k_date = hmacSha256(`AWS4${secret_key}`, date_stamp),
    k_region = hmacSha256(k_date, region),
    k_service = hmacSha256(k_region, service)
  return hmacSha256(k_service, 'aws4_request')
}

const canonicalUri = (pathname) => {
  if (!pathname || pathname === '/') return '/'
  return pathname
    .split('/')
    .map((seg) => awsUriEncode(decodeURIComponentSafe(seg), true))
    .join('/')
}

const decodeURIComponentSafe = (text) => {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

const canonicalQuery = (raw_search = '') => {
  const query = raw_search.startsWith('?') ? raw_search.slice(1) : raw_search
  if (!query) return ''
  const pair_li = query
    .split('&')
    .filter(Boolean)
    .map((part) => {
      const eq = part.indexOf('='),
        k = eq < 0 ? part : part.slice(0, eq),
        v = eq < 0 ? '' : part.slice(eq + 1)
      return [
        awsUriEncode(decodeURIComponentSafe(k), true),
        awsUriEncode(decodeURIComponentSafe(v), true)
      ]
    })
  pair_li.sort((a, b) =>
    a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1
  )
  return pair_li.map(([k, v]) => `${k}=${v}`).join('&')
}

const normalizeHeaderValue = (value) => String(value).trim().replace(/\s+/g, ' ')

// Signs an S3 HTTP request using AWS Signature Version 4 Authorization header.
export const signSigV4Headers = ({
  method = 'GET',
  url,
  headers = {},
  body = '',
  access_key,
  secret_key,
  region = DEFAULT_REGION,
  service = 's3',
  amz_date,
  session_token,
  unsigned_payload = false
}) => {
  if (!access_key) throw new Error('SigV4 signing requires access_key')
  if (secret_key === undefined || secret_key === null)
    throw new Error('SigV4 signing requires secret_key')
  const target = new URL(url),
    stamp = amz_date ? { amz_date, date_stamp: amz_date.slice(0, 8) } : formatAmzDate(),
    payload_hash = unsigned_payload
      ? UNSIGNED_PAYLOAD
      : body === undefined || body === null || body.length === 0
        ? EMPTY_SHA256
        : sha256Hex(body),
    lower_hdr = new Map()

  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined && v !== null) lower_hdr.set(k.toLowerCase(), normalizeHeaderValue(v))
  }
  if (!lower_hdr.has('host')) lower_hdr.set('host', target.host)
  lower_hdr.set('x-amz-date', stamp.amz_date)
  if (!lower_hdr.has('x-amz-content-sha256')) lower_hdr.set('x-amz-content-sha256', payload_hash)
  if (session_token) lower_hdr.set('x-amz-security-token', session_token)

  const signed_name_li = [...lower_hdr.keys()].sort(),
    canonical_headers = signed_name_li.map((k) => `${k}:${lower_hdr.get(k)}\n`).join(''),
    signed_headers = signed_name_li.join(';'),
    canonical_request = [
      method.toUpperCase(),
      canonicalUri(target.pathname),
      canonicalQuery(target.search),
      canonical_headers,
      signed_headers,
      lower_hdr.get('x-amz-content-sha256')
    ].join('\n'),
    scope = `${stamp.date_stamp}/${region}/${service}/aws4_request`,
    string_to_sign = ['AWS4-HMAC-SHA256', stamp.amz_date, scope, sha256Hex(canonical_request)].join(
      '\n'
    ),
    signing_key = deriveSigningKey(secret_key, stamp.date_stamp, region, service),
    signature = hmacSha256Hex(signing_key, string_to_sign),
    out = {}

  for (const [k, v] of lower_hdr.entries()) out[k] = v
  out.authorization =
    `AWS4-HMAC-SHA256 Credential=${access_key}/${scope}, ` +
    `SignedHeaders=${signed_headers}, Signature=${signature}`
  return out
}

// Builds a query-presigned S3 URL using AWS Signature Version 4.
export const presignSigV4Url = ({
  method = 'GET',
  url,
  expires_sec = 300,
  headers = {},
  access_key,
  secret_key,
  region = DEFAULT_REGION,
  service = 's3',
  amz_date,
  session_token
}) => {
  if (!access_key) throw new Error('SigV4 presigning requires access_key')
  if (secret_key === undefined || secret_key === null)
    throw new Error('SigV4 presigning requires secret_key')
  const target = new URL(url),
    stamp = amz_date ? { amz_date, date_stamp: amz_date.slice(0, 8) } : formatAmzDate(),
    scope = `${stamp.date_stamp}/${region}/${service}/aws4_request`,
    lower_hdr = new Map()

  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined && v !== null) lower_hdr.set(k.toLowerCase(), normalizeHeaderValue(v))
  }
  if (!lower_hdr.has('host')) lower_hdr.set('host', target.host)

  const signed_name_li = [...lower_hdr.keys()].sort(),
    canonical_headers = signed_name_li.map((k) => `${k}:${lower_hdr.get(k)}\n`).join(''),
    signed_headers = signed_name_li.join(';'),
    params = new URLSearchParams(target.search)

  params.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256')
  params.set('X-Amz-Credential', `${access_key}/${scope}`)
  params.set('X-Amz-Date', stamp.amz_date)
  params.set('X-Amz-Expires', String(expires_sec))
  params.set('X-Amz-SignedHeaders', signed_headers)
  if (session_token) params.set('X-Amz-Security-Token', session_token)

  const canon_q = canonicalQuery(params.toString()),
    canonical_request = [
      method.toUpperCase(),
      canonicalUri(target.pathname),
      canon_q,
      canonical_headers,
      signed_headers,
      UNSIGNED_PAYLOAD
    ].join('\n'),
    string_to_sign = ['AWS4-HMAC-SHA256', stamp.amz_date, scope, sha256Hex(canonical_request)].join(
      '\n'
    ),
    signing_key = deriveSigningKey(secret_key, stamp.date_stamp, region, service),
    signature = hmacSha256Hex(signing_key, string_to_sign)

  target.search = `${canon_q}&X-Amz-Signature=${signature}`
  return target.toString()
}

export const assertTimeoutMs = (value, label = 'timeout_ms') => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || value > MAX_TIMER_MS) {
    throw new Error(
      `${label} must be a positive integer <= ${MAX_TIMER_MS} (got ${typeof value === 'number' ? String(value) : JSON.stringify(value)})`
    )
  }
  return value
}

const parseTimeoutMs = (raw, fallback, flag_name) => {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
  const num = Number(raw)
  return assertTimeoutMs(num, flag_name)
}

const parseEnvFlag = (raw) => {
  if (raw === undefined) return false
  const text = String(raw).trim().toLowerCase()
  return text === '1' || text === 'true' || text === 'yes'
}

export const parse = (arg_li = Bun.argv.slice(2)) => optParse(S3_BASE_OPTION, arg_li)

// Resolves S3 endpoint, credentials, region, and execution scope.
export const configResolve = (opt = {}, env = process.env) => {
  const cfg = daemonConfigResolve({ ...opt, engine: S3_ENGINE }, env),
    parsed = cfg.external
      ? dsnParse(
          cfg.dsn,
          {
            user: opt['access-key'] ?? env.AWS_ACCESS_KEY_ID ?? env.ANYDB_S3_ACCESS_KEY ?? '',
            password:
              opt['secret-key'] ??
              env.AWS_SECRET_ACCESS_KEY ??
              env.ANYDB_S3_SECRET_KEY ??
              cfg.password
          },
          S3_ENGINE
        )
      : null,
    scheme =
      cfg.external && String(cfg.dsn).toLowerCase().startsWith('https://') ? 'https' : 'http',
    host = parsed?.host ?? cfg.host ?? DEFAULT_HOST,
    port = parsed?.port ?? cfg.port ?? DEFAULT_PORT,
    access_key =
      opt['access-key'] ??
      (parsed?.user || undefined) ??
      env.AWS_ACCESS_KEY_ID ??
      env.ANYDB_S3_ACCESS_KEY ??
      '',
    secret_key =
      opt['secret-key'] ??
      parsed?.password ??
      env.AWS_SECRET_ACCESS_KEY ??
      env.ANYDB_S3_SECRET_KEY ??
      cfg.password ??
      DEFAULT_PASSWORD,
    region = opt.region ?? env.AWS_DEFAULT_REGION ?? env.AWS_REGION ?? DEFAULT_REGION,
    scope = opt.scope ?? DEFAULT_SCOPE,
    json = Boolean(opt.json),
    progress = Boolean(opt.progress) || parseEnvFlag(env.ANYDB_S3_PROGRESS),
    request_timeout_ms = parseTimeoutMs(
      opt['request-timeout-ms'] ?? env.ANYDB_S3_REQUEST_TIMEOUT_MS,
      DEFAULT_REQUEST_TIMEOUT_MS,
      '--request-timeout-ms'
    ),
    case_timeout_ms = parseTimeoutMs(
      opt['case-timeout-ms'] ?? env.ANYDB_S3_CASE_TIMEOUT_MS,
      DEFAULT_CASE_TIMEOUT_MS,
      '--case-timeout-ms'
    ),
    endpoint = `${scheme}://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`

  if (!SCOPE_LI.includes(scope))
    throw new Error(`unknown S3 scope "${scope}"; expected ${SCOPE_LI.join(', ')}`)

  return {
    ...cfg,
    engine: S3_ENGINE,
    host,
    port,
    endpoint,
    access_key,
    secret_key,
    region,
    scope,
    json,
    progress,
    request_timeout_ms,
    case_timeout_ms,
    dsn: cfg.dsn ?? dsnBuild(host, port, access_key, secret_key, '', S3_ENGINE)
  }
}

// Verifies that the target HTTP endpoint is an AnyDB S3 gateway (not a stray
// service or the read-only RustFS reference server) before any wire test runs.
export const verifyS3Endpoint = async (endpoint, timeout_ms = 3_000) => {
  assertTimeoutMs(timeout_ms, 'timeout_ms')
  const controller = new AbortController(),
    timer = setTimeout(() => controller.abort(), timeout_ms)
  try {
    const res = await fetch(`${endpoint}/`, {
      method: 'HEAD',
      signal: controller.signal
    })
    const req_id = res.headers.get('x-amz-request-id') ?? '',
      server = res.headers.get('server') ?? '',
      err_code = res.headers.get('x-amz-err-code') ?? ''
    if (/rustfs/i.test(server)) {
      throw new Error(`refusing reference RustFS endpoint ${endpoint} (server: ${server})`)
    }
    if (!isAnyDbRequestId(req_id)) {
      throw new Error(
        `endpoint ${endpoint} is not an AnyDB S3 gateway ` +
          `(status ${res.status}, x-amz-request-id ${JSON.stringify(req_id)})`
      )
    }
    return {
      status: res.status,
      request_id: req_id,
      server,
      err_code,
      anydb: true
    }
  } finally {
    clearTimeout(timer)
  }
}
