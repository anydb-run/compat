import { describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ANYDB_REQUEST_ID_RE,
  DEFAULT_PORT,
  DEFAULT_REGION,
  EMPTY_SHA256,
  SCOPE_LI,
  assertAnyDBProcessCmdline,
  assertDaemonProcessIdentity,
  awsUriEncode,
  configResolve,
  crc32c,
  deriveSigningKey,
  encodeRootS3AccessKey,
  extractS3AccessKeyFromLog,
  isAnyDbRequestId,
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
  test('accepts AnyDB request ids and rejects stray or RustFS reference servers', async () => {
    let mode = 's3'
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        if (mode === 's3') {
          return new Response('', {
            status: 403,
            headers: {
              'x-amz-request-id': 'req-0000-0000000000000001',
              'x-amz-err-code': 'AccessDenied'
            }
          })
        }
        if (mode === 'rustfs') {
          return new Response('', {
            status: 403,
            headers: {
              server: 'RustFS',
              'x-amz-request-id': '7c9e6679-7425-40de-944b-e07fc1f90ae7'
            }
          })
        }
        return new Response('stray', { status: 200 })
      }
    })
    try {
      const endpoint = `http://127.0.0.1:${server.port}`
      const ok = await verifyS3Endpoint(endpoint)
      expect(ok.status).toBe(403)
      expect(ok.request_id).toBe('req-0000-0000000000000001')
      expect(ok.err_code).toBe('AccessDenied')
      expect(ok.anydb).toBe(true)

      mode = 'stray'
      await expect(verifyS3Endpoint(endpoint)).rejects.toThrow(
        'is not an AnyDB S3 gateway'
      )

      mode = 'rustfs'
      await expect(verifyS3Endpoint(endpoint)).rejects.toThrow(
        'reference RustFS endpoint'
      )
    } finally {
      server.stop(true)
    }
  })
})

describe('AnyDB process identity assertions', () => {
  test('recognises AnyDB S3 request ids and rejects UUID reference ids', () => {
    expect(ANYDB_REQUEST_ID_RE.test('req-0001-000000000000000f')).toBe(true)
    expect(isAnyDbRequestId('req-0000-0000000000000001')).toBe(true)
    expect(isAnyDbRequestId('7c9e6679-7425-40de-944b-e07fc1f90ae7')).toBe(
      false
    )
    expect(isAnyDbRequestId('req-node-0')).toBe(false)
  })

  test('checks /proc cmdlines for anydbd and refuses RustFS or wrappers', () => {
    const identity = assertAnyDBProcessCmdline(
      [
        '/root/rs/any/anydb/target/debug/anydbd',
        '--s3-listen',
        '127.0.0.1:9000',
        ''
      ].join('\0')
    )
    expect(identity.exe).toBe('/root/rs/any/anydb/target/debug/anydbd')
    expect(() => assertAnyDBProcessCmdline('')).toThrow(
      'empty process cmdline'
    )
    expect(() =>
      assertAnyDBProcessCmdline(
        ['/opt/rustfs/rustfs', '--volumes', '/tmp'].join('\0')
      )
    ).toThrow('reference RustFS process target')
    expect(() =>
      assertAnyDBProcessCmdline(['/usr/bin/bash', '-c', 'sleep 1'].join('\0'))
    ).toThrow('is not anydbd')
  })

  test('assertDaemonProcessIdentity verifies owned child pid and expected bin', () => {
    expect(assertDaemonProcessIdentity(null, '/x/anydbd')).toBe(null)
    const root = mkdtempSync(join(tmpdir(), 's3-proc-identity-'))
    try {
      mkdirSync(join(root, '4242'))
      writeFileSync(
        join(root, '4242', 'cmdline'),
        [
          '/root/rs/any/anydb/target/debug/anydbd',
          '--s3-enabled',
          'true',
          ''
        ].join('\0')
      )
      const identity = assertDaemonProcessIdentity(
        { child: { pid: 4242 } },
        '/root/rs/any/anydb/target/debug/anydbd',
        root
      )
      expect(identity.pid).toBe(4242)
      expect(identity.exe).toBe('/root/rs/any/anydb/target/debug/anydbd')
      expect(() =>
        assertDaemonProcessIdentity(
          { child: { pid: 4242 } },
          '/opt/otherd',
          root
        )
      ).toThrow('expected /opt/otherd')
      expect(() =>
        assertDaemonProcessIdentity(
          { child: { pid: 9999 } },
          '/x/anydbd',
          root
        )
      ).toThrow('identity unavailable')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
