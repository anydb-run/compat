import { describe, expect, test } from 'bun:test'
import { reconcileManifest } from './manifest.js'
import { SCENARIO_GROUP_MAP, runSuite, suiteScenarios } from './suite.js'
import {
  S3Client,
  encodeS3Path,
  makeSsecKey,
  parseS3Error,
  ssecHeaders,
  stripQuotes,
  xmlEscape,
  xmlTag,
  xmlTagAll,
  xmlUnescape
} from './suite/client.js'

describe('S3 XML and path helpers', () => {
  test('encodes bucket, nested object key, and query cleanly', () => {
    expect(encodeS3Path()).toBe('/')
    expect(encodeS3Path('my-bucket')).toBe('/my-bucket')
    expect(encodeS3Path('my-bucket', 'a/b c+d.txt', 'list-type=2')).toBe(
      '/my-bucket/a/b%20c%2Bd.txt?list-type=2'
    )
  })

  test('parses single and repeated XML tags and S3 error blocks', () => {
    const xml =
      '<ListBucketResult><Name>b1</Name><Contents><Key>k1</Key></Contents><Contents><Key>k2</Key></Contents></ListBucketResult>'
    expect(xmlTag(xml, 'Name')).toBe('b1')
    expect(xmlTagAll(xml, 'Key')).toEqual(['k1', 'k2'])
    expect(
      parseS3Error('<Error><Code>NoSuchKey</Code><Message>missing</Message></Error>')
    ).toEqual({ code: 'NoSuchKey', message: 'missing' })
    expect(xmlEscape(`a&b<c>"d"'e'`)).toBe('a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;')
    expect(xmlUnescape('&quot;a&amp;b&lt;c&gt;d&apos;e&apos;&quot;')).toBe(
      `"a&b<c>d'e'"`
    )
    expect(stripQuotes('"abc123"')).toBe('abc123')
  })

  test('unescapes XML entities in tag values without double escaping', () => {
    expect(xmlTag('<ETag>&quot;abc&quot;</ETag>', 'ETag')).toBe('"abc"')
    expect(xmlEscape(xmlTag('<ETag>&quot;abc&quot;</ETag>', 'ETag'))).toBe(
      '&quot;abc&quot;'
    )
    expect(xmlEscape(xmlTag('<ETag>&quot;abc&quot;</ETag>', 'ETag'))).not.toContain(
      '&amp;quot;'
    )
    expect(xmlTagAll('<E>&lt;a&gt;</E><E>&amp;b</E>', 'E')).toEqual(['<a>', '&b'])
  })

  test('builds SSE-C key and copy-source headers cleanly', () => {
    const key = makeSsecKey(7),
      obj_hdr = ssecHeaders(key),
      cp_hdr = ssecHeaders(key, true)
    expect(key.raw.length).toBe(32)
    expect(obj_hdr['x-amz-server-side-encryption-customer-algorithm']).toBe('AES256')
    expect(obj_hdr['x-amz-server-side-encryption-customer-key']).toBe(key.key_b64)
    expect(obj_hdr['x-amz-server-side-encryption-customer-key-md5']).toBe(key.key_md5)
    expect(cp_hdr['x-amz-copy-source-server-side-encryption-customer-algorithm']).toBe(
      'AES256'
    )
  })
})

describe('S3 scenario registry and 1-to-1 manifest reconciliation', () => {
  test('implements every non-blocked manifest case with matching group and runnable function', () => {
    const manifest = reconcileManifest(),
      expected_li = manifest.implemented.entry_li.filter(
        (e) => e.status === 'run'
      ),
      all_li = suiteScenarios('all'),
      name_set = new Set(all_li.map((s) => s.name))

    expect(expected_li.length).toBe(381)
    expect(all_li.length).toBe(381)
    expect(name_set.size).toBe(381)

    const expected_map = new Map(expected_li.map((e) => [e.name, e.group])),
      actual_map = new Map(all_li.map((s) => [s.name, s.group]))

    for (const [name, group] of expected_map.entries()) {
      expect(actual_map.get(name)).toBe(group)
    }
    for (const scenario of all_li) {
      expect(typeof scenario.run).toBe('function')
    }

    for (const [group, li] of Object.entries(SCENARIO_GROUP_MAP)) {
      expect(li.length).toBe(manifest.implemented.summary.by_group[group])
      expect(suiteScenarios(group).every((s) => s.group === group)).toBe(true)
    }
    expect(suiteScenarios('manifest')).toEqual([])
    expect(() => suiteScenarios('unknown')).toThrow('unknown S3 suite scope')
  })

  test('executes manifest scope without starting a server and probes live HTTP endpoints', async () => {
    const orig_log = console.log
    console.log = () => {}
    try {
      const summary = await runSuite({
        endpoint: 'http://127.0.0.1:1',
        access_key: 'AKTEST',
        secret_key: 'SKTEST',
        scope: 'manifest',
        json: true
      })
      expect(summary.implemented.total).toBe(458)
      expect(summary.implemented.run).toBe(381)
      expect(summary.implemented.blocked).toBe(77)
      expect(summary.passed).toBe(0)
      expect(summary.failed).toBe(0)
    } finally {
      console.log = orig_log
    }
  })

  test('postForm sends multipart form fields before file part', async () => {
    let seen_body = ''
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        seen_body = await req.text()
        return new Response('', {
          status: 204,
          headers: { 'x-amz-request-id': 'req-post' }
        })
      }
    })
    try {
      const client = new S3Client({
        endpoint: `http://127.0.0.1:${server.port}`,
        access_key: 'AKTEST',
        secret_key: 'SKTEST'
      })
      const res = await client.postForm(
        'test-bkt',
        [
          ['key', 'uploads/a.txt'],
          ['policy', 'abc']
        ],
        { name: 'a.txt', content: 'hello-post' }
      )
      expect(res.status).toBe(204)
      expect(seen_body.indexOf('name="key"')).toBeLessThan(
        seen_body.indexOf('name="file"')
      )
      expect(seen_body).toContain('hello-post')
    } finally {
      server.stop(true)
    }
  })
})
