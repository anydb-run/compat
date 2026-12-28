import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_PORT,
  DEFAULT_REGION,
  EMPTY_SHA256,
  SCOPE_LI,
  awsUriEncode,
  configResolve,
  crc32c,
  deriveSigningKey,
  encodeRootS3AccessKey,
  extractS3AccessKeyFromLog,
  parse,
  presignSigV4Url,
  sha256Hex,
  signSigV4Headers,
  verifyS3Endpoint
} from './config.js'

describe('S3 config resolution', () => {
  test('defaults to loopback port 9000 and standard us-east-1 region', () => {
    const cfg = configResolve(parse([]), {})
    expect(cfg.engine).toBe('s3')
    expect(cfg.host).toBe('127.0.0.1')
    expect(cfg.port).toBe(DEFAULT_PORT)
    expect(cfg.endpoint).toBe('http://127.0.0.1:9000')
    expect(cfg.region).toBe(DEFAULT_REGION)
    expect(cfg.scope).toBe('all')
    expect(cfg.external).toBe(false)
  })

  test('resolves external s3:// and https:// DSNs with credentials', () => {
    const cfg = configResolve(
      parse(['--dsn', 's3://AK0102:my%20secret@s3.example.com:9443/']),
      {}
    )
    expect(cfg.external).toBe(true)
    expect(cfg.host).toBe('s3.example.com')
    expect(cfg.port).toBe('9443')
    expect(cfg.access_key).toBe('AK0102')
    expect(cfg.secret_key).toBe('my secret')
    expect(cfg.endpoint).toBe('http://s3.example.com:9443')

    const https_cfg = configResolve(
      parse(['--dsn', 'https://s3.example.com:9443']),
      { AWS_ACCESS_KEY_ID: 'AKENV', AWS_SECRET_ACCESS_KEY: 'sk-env' }
    )
    expect(https_cfg.endpoint).toBe('https://s3.example.com:9443')
    expect(https_cfg.access_key).toBe('AKENV')
    expect(https_cfg.secret_key).toBe('sk-env')
  })

  test('rejects unknown --scope values loudly', () => {
    expect(() => configResolve(parse(['--scope', 'bogus']), {})).toThrow(
      'unknown S3 scope'
    )
    expect(SCOPE_LI).toContain('manifest')
  })
})

describe('AnyDB S3 access-key helpers', () => {
  test('crc32c matches the standard Castagnoli check value', () => {
    expect(crc32c('123456789')).toBe(0xe3069283)
  })

  test('encodeRootS3AccessKey builds AK + 32 uppercase hex chars', () => {
    const ak = encodeRootS3AccessKey(1n, 5)
    expect(ak).toMatch(/^AK[0-9A-F]{32}$/)
    expect(ak.slice(2, 18)).toBe('0000000000000001')
    expect(ak.slice(18, 26)).toBe('00000005')
  })

  test('extractS3AccessKeyFromLog parses issued credential lines', () => {
    const ak = encodeRootS3AccessKey(1n, 5)
    const log = `INFO initialized root admin \`root\` with credentials pg=root, s3=${ak}\n`
    expect(extractS3AccessKeyFromLog(log)).toBe(ak)
    expect(extractS3AccessKeyFromLog('no credentials here')).toBeUndefined()
  })
})

describe('AWS SigV4 signing', () => {
  test('awsUriEncode preserves unreserved chars and respects encode_slash', () => {
    expect(awsUriEncode('a/b c~1_2-3.txt', true)).toBe('a%2Fb%20c~1_2-3.txt')
    expect(awsUriEncode('a/b c', false)).toBe('a/b%20c')
  })

  test('signs standard GET and PUT headers with deterministic AWS4-HMAC-SHA256 output', () => {
    const hdr = signSigV4Headers({
      method: 'GET',
      url: 'http://127.0.0.1:9000/test-bucket?list-type=2&prefix=a%2Fb',
      access_key: 'AKTESTKEY',
      secret_key: 'test-secret',
      region: 'us-east-1',
      amz_date: '20260102T030405Z'
    })
    expect(hdr['x-amz-date']).toBe('20260102T030405Z')
    expect(hdr['x-amz-content-sha256']).toBe(EMPTY_SHA256)
    expect(hdr.authorization).toStartWith(
      'AWS4-HMAC-SHA256 Credential=AKTESTKEY/20260102/us-east-1/s3/aws4_request, '
    )
    expect(hdr.authorization).toContain(
      'SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature='
    )

    const put_hdr = signSigV4Headers({
      method: 'PUT',
      url: 'http://127.0.0.1:9000/test-bucket/hello.txt',
      body: 'hello world',
      access_key: 'AKTESTKEY',
      secret_key: 'test-secret',
      amz_date: '20260102T030405Z'
    })
    expect(put_hdr['x-amz-content-sha256']).toBe(sha256Hex('hello world'))
    expect(deriveSigningKey('test-secret', '20260102', 'us-east-1').length).toBe(32)
  })

  test('presignSigV4Url emits canonical query auth parameters', () => {
    const signed = presignSigV4Url({
      method: 'GET',
      url: 'http://127.0.0.1:9000/bucket/key.txt?partNumber=1',
      expires_sec: 120,
      access_key: 'AKTESTKEY',
      secret_key: 'test-secret',
      amz_date: '20260102T030405Z'
    })
    const parsed = new URL(signed)
    expect(parsed.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256')
    expect(parsed.searchParams.get('X-Amz-Credential')).toBe(
      'AKTESTKEY/20260102/us-east-1/s3/aws4_request'
    )
    expect(parsed.searchParams.get('X-Amz-Date')).toBe('20260102T030405Z')
    expect(parsed.searchParams.get('X-Amz-Expires')).toBe('120')
    expect(parsed.searchParams.get('X-Amz-SignedHeaders')).toBe('host')
    expect(parsed.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/)
    expect(parsed.searchParams.get('partNumber')).toBe('1')
  })
})

describe('S3 endpoint probe', () => {
  test('accepts S3 responses with x-amz-request-id and rejects stray HTTP servers', async () => {
    let mode = 's3'
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        if (mode === 's3') {
          return new Response('', {
            status: 403,
            headers: { 'x-amz-request-id': 'req-123' }
          })
        }
        return new Response('stray', { status: 200 })
      }
    })
    try {
      const endpoint = `http://127.0.0.1:${server.port}`
      const ok = await verifyS3Endpoint(endpoint)
      expect(ok.status).toBe(403)
      expect(ok.request_id).toBe('req-123')

      mode = 'stray'
      await expect(verifyS3Endpoint(endpoint)).rejects.toThrow(
        'without S3 response headers'
      )
    } finally {
      server.stop(true)
    }
  })
})
