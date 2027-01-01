import { describe, expect, test } from 'bun:test'
import net from 'node:net'
import { MAX_TIMER_MS } from './config.js'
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
    expect(parseS3Error('<Error><Code>NoSuchKey</Code><Message>missing</Message></Error>')).toEqual(
      { code: 'NoSuchKey', message: 'missing' }
    )
    expect(xmlEscape(`a&b<c>"d"'e'`)).toBe('a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;')
    expect(xmlUnescape('&quot;a&amp;b&lt;c&gt;d&apos;e&apos;&quot;')).toBe(`"a&b<c>d'e'"`)
    expect(stripQuotes('"abc123"')).toBe('abc123')
  })

  test('unescapes XML entities in tag values without double escaping', () => {
    expect(xmlTag('<ETag>&quot;abc&quot;</ETag>', 'ETag')).toBe('"abc"')
    expect(xmlEscape(xmlTag('<ETag>&quot;abc&quot;</ETag>', 'ETag'))).toBe('&quot;abc&quot;')
    expect(xmlEscape(xmlTag('<ETag>&quot;abc&quot;</ETag>', 'ETag'))).not.toContain('&amp;quot;')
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
    expect(cp_hdr['x-amz-copy-source-server-side-encryption-customer-algorithm']).toBe('AES256')
  })
})

describe('S3 scenario registry and 1-to-1 manifest reconciliation', () => {
  test('implements every non-blocked manifest case with matching group and runnable function', () => {
    const manifest = reconcileManifest(),
      expected_li = manifest.implemented.entry_li.filter((e) => e.status === 'run'),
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
      expect(seen_body.indexOf('name="key"')).toBeLessThan(seen_body.indexOf('name="file"'))
      expect(seen_body).toContain('hello-post')
    } finally {
      server.stop(true)
    }
  })
})

describe('S3 client timeouts, cleanup pagination, and suite failure diagnostics', () => {
  test('fetchWithTimeout aborts stalled requests with method and path context', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        return new Promise(() => {})
      }
    })
    try {
      const client = new S3Client({
        endpoint: `http://127.0.0.1:${server.port}`,
        access_key: 'AKTEST',
        secret_key: 'SKTEST',
        request_timeout_ms: 40
      })
      await expect(client.request({ method: 'GET', path: '/bkt/stalled.txt' })).rejects.toThrow(
        'S3 request GET /bkt/stalled.txt timed out after 40ms'
      )

      const caller_ctrl = new AbortController()
      caller_ctrl.abort(new Error('caller cancelled'))
      await expect(
        client.fetchWithTimeout(`http://127.0.0.1:${server.port}/bkt/cancel.txt`, {
          signal: caller_ctrl.signal
        })
      ).rejects.toThrow('caller cancelled')

      for (const bad_timeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, MAX_TIMER_MS + 1]) {
        expect(
          () =>
            new S3Client({
              endpoint: `http://127.0.0.1:${server.port}`,
              access_key: 'AKTEST',
              secret_key: 'SKTEST',
              request_timeout_ms: bad_timeout
            })
        ).toThrow(`<= ${MAX_TIMER_MS}`)
        await expect(
          client.fetchWithTimeout(`http://127.0.0.1:${server.port}/`, {}, bad_timeout)
        ).rejects.toThrow(`<= ${MAX_TIMER_MS}`)
        await expect(
          client.rawHttp1('GET / HTTP/1.1\r\n\r\n', null, false, bad_timeout)
        ).rejects.toThrow(`<= ${MAX_TIMER_MS}`)
      }
    } finally {
      server.stop(true)
    }
  })

  test('rawHttp1 settles promptly on abrupt socket close without waiting for timeout', async () => {
    const tcp_server = net.createServer((sock) => {
      sock.on('data', () => {
        sock.resetAndDestroy()
      })
    })
    await new Promise((resolve) => tcp_server.listen(0, '127.0.0.1', resolve))
    const addr = tcp_server.address()
    try {
      const client = new S3Client({
        endpoint: `http://127.0.0.1:${addr.port}`,
        access_key: 'AKTEST',
        secret_key: 'SKTEST',
        request_timeout_ms: 5_000
      })
      const started = Date.now()
      await expect(
        client.rawHttp1('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n')
      ).rejects.toThrow()
      expect(Date.now() - started).toBeLessThan(1_000)
    } finally {
      await new Promise((resolve) => tcp_server.close(resolve))
    }
  })

  test('runSuite rejects non-positive or overflow timeout parameters fail-closed', async () => {
    for (const bad_timeout of [0, -10, Number.NaN, Number.POSITIVE_INFINITY, MAX_TIMER_MS + 1]) {
      await expect(
        runSuite({
          endpoint: 'http://127.0.0.1:1',
          access_key: 'AKTEST',
          secret_key: 'SKTEST',
          scope: 'manifest',
          request_timeout_ms: bad_timeout
        })
      ).rejects.toThrow(`<= ${MAX_TIMER_MS}`)
      await expect(
        runSuite({
          endpoint: 'http://127.0.0.1:1',
          access_key: 'AKTEST',
          secret_key: 'SKTEST',
          scope: 'manifest',
          case_timeout_ms: bad_timeout
        })
      ).rejects.toThrow(`<= ${MAX_TIMER_MS}`)
    }
  })

  test('cleanupAll paginates uploads/versions and fails loudly on leaked buckets', async () => {
    const aborted_uploads = [],
      deleted_versions = []
    let fail_final_delete = false

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const url = new URL(req.url),
          bucket = url.pathname.split('/')[1]
        if (req.method === 'DELETE' && url.pathname === `/${bucket}`) {
          if (url.searchParams.has('policy') || url.searchParams.has('publicAccessBlock')) {
            return new Response('', { status: 204 })
          }
          if (aborted_uploads.length < 2 || deleted_versions.length < 2) {
            return new Response('<Error><Code>BucketNotEmpty</Code></Error>', { status: 409 })
          }
          if (fail_final_delete) {
            return new Response('<Error><Code>BucketNotEmpty</Code></Error>', { status: 409 })
          }
          return new Response('', { status: 204 })
        }
        if (req.method === 'GET' && url.searchParams.has('uploads')) {
          const km = url.searchParams.get('key-marker')
          if (!km) {
            return new Response(
              '<ListMultipartUploadsResult><IsTruncated>true</IsTruncated><NextKeyMarker>u1</NextKeyMarker><NextUploadIdMarker>id1</NextUploadIdMarker><Upload><Key>u1</Key><UploadId>id1</UploadId></Upload></ListMultipartUploadsResult>',
              { status: 200 }
            )
          }
          return new Response(
            '<ListMultipartUploadsResult><IsTruncated>false</IsTruncated><Upload><Key>u2</Key><UploadId>id2</UploadId></Upload></ListMultipartUploadsResult>',
            { status: 200 }
          )
        }
        if (req.method === 'DELETE' && url.searchParams.has('uploadId')) {
          aborted_uploads.push(url.searchParams.get('uploadId'))
          return new Response('', { status: 204 })
        }
        if (req.method === 'GET' && url.searchParams.has('versions')) {
          const km = url.searchParams.get('key-marker')
          if (!km) {
            return new Response(
              '<ListVersionsResult><IsTruncated>true</IsTruncated><NextKeyMarker>k1</NextKeyMarker><NextVersionIdMarker>v1</NextVersionIdMarker><Version><Key>k1</Key><VersionId>v1</VersionId></Version></ListVersionsResult>',
              { status: 200 }
            )
          }
          return new Response(
            '<ListVersionsResult><IsTruncated>false</IsTruncated><DeleteMarker><Key>k2</Key><VersionId>v2</VersionId></DeleteMarker></ListVersionsResult>',
            { status: 200 }
          )
        }
        if (req.method === 'DELETE' && url.searchParams.has('versionId')) {
          deleted_versions.push(url.searchParams.get('versionId'))
          return new Response('', { status: 204 })
        }
        return new Response('', { status: 404 })
      }
    })
    try {
      const client = new S3Client({
        endpoint: `http://127.0.0.1:${server.port}`,
        access_key: 'AKTEST',
        secret_key: 'SKTEST'
      })
      client.trackBucket('bkt-ok')
      await client.cleanupAll()
      expect(aborted_uploads).toEqual(['id1', 'id2'])
      expect(deleted_versions).toEqual(['v1', 'v2'])

      fail_final_delete = true
      client.trackBucket('bkt-leak-1')
      client.trackBucket('bkt-leak-2')
      await expect(client.cleanupAll()).rejects.toThrow(
        'S3 cleanup failed for 2 bucket(s): bkt-leak-2:'
      )
    } finally {
      server.stop(true)
    }
  })

  test('purgeBucket skips ?policy and ?publicAccessBlock unless tracked, and clears tracking on 204/404 delete', async () => {
    const req_li = [],
      emptied = new Set()

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const url = new URL(req.url),
          bucket = url.pathname.split('/')[1]
        req_li.push(`${req.method} ${url.pathname}${url.search}`)

        if (req.method === 'PUT' && url.pathname === `/${bucket}`) {
          if (url.searchParams.has('policy')) return new Response('', { status: 204 })
          return new Response('', { status: 200 })
        }
        if (req.method === 'GET' && url.searchParams.has('uploads')) {
          return new Response(
            '<ListMultipartUploadsResult><IsTruncated>false</IsTruncated></ListMultipartUploadsResult>',
            { status: 200 }
          )
        }
        if (req.method === 'GET' && url.searchParams.has('versions')) {
          emptied.add(bucket)
          return new Response(
            '<ListVersionsResult><IsTruncated>false</IsTruncated></ListVersionsResult>',
            { status: 200 }
          )
        }
        if (req.method === 'DELETE' && url.pathname === `/${bucket}`) {
          if (url.searchParams.has('policy') || url.searchParams.has('publicAccessBlock')) {
            return new Response('', { status: 204 })
          }
          if (!emptied.has(bucket) && bucket !== 'bkt-404') {
            return new Response('<Error><Code>BucketNotEmpty</Code></Error>', { status: 409 })
          }
          return new Response('', { status: bucket === 'bkt-404' ? 404 : 204 })
        }
        return new Response('', { status: 200 })
      }
    })

    try {
      const client = new S3Client({
        endpoint: `http://127.0.0.1:${server.port}`,
        access_key: 'AKTEST',
        secret_key: 'SKTEST'
      })

      // Non-mutating reads, unrelated subresources, and object keys must not mark buckets.
      await client.request({ method: 'GET', path: encodeS3Path('bkt-plain', undefined, 'policy') })
      await client.request({
        method: 'GET',
        path: encodeS3Path('bkt-plain', undefined, 'publicAccessBlock')
      })
      await client.request({
        method: 'PUT',
        path: encodeS3Path('bkt-plain', undefined, 'policyStatus'),
        body: '{}'
      })
      await client.request({
        method: 'PUT',
        path: encodeS3Path('bkt-plain', 'obj.txt', 'policy'),
        body: '{}'
      })
      expect(client.policyBuckets.has('bkt-plain')).toBe(false)
      expect(client.pabBuckets.has('bkt-plain')).toBe(false)

      req_li.length = 0
      await client.purgeBucket('bkt-plain')
      expect(req_li).toEqual([
        'DELETE /bkt-plain',
        'GET /bkt-plain?uploads',
        'GET /bkt-plain?versions',
        'DELETE /bkt-plain'
      ])

      // Bucket with ?policy deletes only ?policy and clears tracking after final delete.
      await client.request({
        method: 'PUT',
        path: encodeS3Path('bkt-pol', undefined, 'policy'),
        body: '{}'
      })
      expect(client.policyBuckets.has('bkt-pol')).toBe(true)
      expect(client.pabBuckets.has('bkt-pol')).toBe(false)
      req_li.length = 0
      await client.purgeBucket('bkt-pol')
      expect(req_li).toEqual([
        'DELETE /bkt-pol',
        'DELETE /bkt-pol?policy',
        'GET /bkt-pol?uploads',
        'GET /bkt-pol?versions',
        'DELETE /bkt-pol'
      ])
      expect(client.policyBuckets.has('bkt-pol')).toBe(false)

      // Bucket with ?publicAccessBlock deletes only ?publicAccessBlock and clears tracking.
      await client.request({
        method: 'PUT',
        path: encodeS3Path('bkt-pab', undefined, 'publicAccessBlock'),
        body: '<PublicAccessBlockConfiguration/>'
      })
      expect(client.pabBuckets.has('bkt-pab')).toBe(true)
      req_li.length = 0
      await client.purgeBucket('bkt-pab')
      expect(req_li).toEqual([
        'DELETE /bkt-pab',
        'DELETE /bkt-pab?publicAccessBlock',
        'GET /bkt-pab?uploads',
        'GET /bkt-pab?versions',
        'DELETE /bkt-pab'
      ])
      expect(client.pabBuckets.has('bkt-pab')).toBe(false)

      // Fast 404 bucket delete also clears both tracking sets.
      await client.request({
        method: 'PUT',
        path: encodeS3Path('bkt-404', undefined, 'policy'),
        body: '{}'
      })
      await client.request({
        method: 'PUT',
        path: encodeS3Path('bkt-404', undefined, 'publicAccessBlock'),
        body: '<PublicAccessBlockConfiguration/>'
      })
      await client.purgeBucket('bkt-404')
      expect(client.policyBuckets.has('bkt-404')).toBe(false)
      expect(client.pabBuckets.has('bkt-404')).toBe(false)
    } finally {
      server.stop(true)
    }
  })

  test('purgeBucket falls back to deleting ?policy and ?publicAccessBlock once when final DELETE returns 403', async () => {
    const req_li = [],
      cleared_pol = new Set(),
      cleared_pab = new Set()

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const url = new URL(req.url),
          bucket = url.pathname.split('/')[1]
        req_li.push(`${req.method} ${url.pathname}${url.search}`)

        if (req.method === 'GET' && url.searchParams.has('uploads')) {
          return new Response(
            '<ListMultipartUploadsResult><IsTruncated>false</IsTruncated></ListMultipartUploadsResult>',
            { status: 200 }
          )
        }
        if (req.method === 'GET' && url.searchParams.has('versions')) {
          return new Response(
            '<ListVersionsResult><IsTruncated>false</IsTruncated></ListVersionsResult>',
            { status: 200 }
          )
        }
        if (req.method === 'DELETE' && url.pathname === `/${bucket}`) {
          if (url.searchParams.has('policy')) {
            cleared_pol.add(bucket)
            return new Response('', { status: 204 })
          }
          if (url.searchParams.has('publicAccessBlock')) {
            cleared_pab.add(bucket)
            return new Response('', { status: 204 })
          }
          if (bucket === 'bkt-403-recover' && cleared_pol.has(bucket) && cleared_pab.has(bucket)) {
            return new Response('', { status: 204 })
          }
          return new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 })
        }
        return new Response('', { status: 404 })
      }
    })

    try {
      const client = new S3Client({
        endpoint: `http://127.0.0.1:${server.port}`,
        access_key: 'AKTEST',
        secret_key: 'SKTEST'
      })

      await client.purgeBucket('bkt-403-recover')
      expect(req_li).toEqual([
        'DELETE /bkt-403-recover',
        'GET /bkt-403-recover?uploads',
        'GET /bkt-403-recover?versions',
        'DELETE /bkt-403-recover',
        'DELETE /bkt-403-recover?policy',
        'DELETE /bkt-403-recover?publicAccessBlock',
        'DELETE /bkt-403-recover'
      ])

      req_li.length = 0
      await expect(client.purgeBucket('bkt-403-stuck')).rejects.toThrow(
        'DELETE bkt-403-stuck failed during cleanup (403)'
      )
      expect(req_li).toEqual([
        'DELETE /bkt-403-stuck',
        'GET /bkt-403-stuck?uploads',
        'GET /bkt-403-stuck?versions',
        'DELETE /bkt-403-stuck',
        'DELETE /bkt-403-stuck?policy',
        'DELETE /bkt-403-stuck?publicAccessBlock',
        'DELETE /bkt-403-stuck'
      ])
    } finally {
      server.stop(true)
    }
  })

  test('runSuite isolates case timeouts/cleanup failures and writes stderr progress separately from --json stdout', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const url = new URL(req.url)
        if (req.method === 'HEAD' && url.pathname === '/') {
          return new Response('', {
            status: 403,
            headers: { 'x-amz-request-id': 'req-0001-0000000000000001' }
          })
        }
        if (req.method === 'PUT' && url.pathname.startsWith('/leak-')) {
          return new Response('', { status: 200 })
        }
        if (
          req.method === 'GET' &&
          url.pathname.startsWith('/leak-') &&
          url.searchParams.has('uploads')
        ) {
          return new Response(
            '<ListMultipartUploadsResult><IsTruncated>false</IsTruncated></ListMultipartUploadsResult>',
            { status: 200 }
          )
        }
        if (
          req.method === 'GET' &&
          url.pathname.startsWith('/leak-') &&
          url.searchParams.has('versions')
        ) {
          return new Response(
            '<ListVersionsResult><IsTruncated>false</IsTruncated></ListVersionsResult>',
            { status: 200 }
          )
        }
        if (req.method === 'DELETE' && url.pathname.startsWith('/leak-')) {
          if (url.searchParams.has('policy') || url.searchParams.has('publicAccessBlock')) {
            return new Response('', { status: 204 })
          }
          return new Response('<Error><Code>BucketNotEmpty</Code></Error>', { status: 409 })
        }
        return new Response('', { status: 204 })
      }
    })

    const orig_log = console.log,
      stdout_lines = [],
      progress_lines = []
    console.log = (...args) => stdout_lines.push(args.join(' '))
    try {
      const summary = await runSuite({
        endpoint: `http://127.0.0.1:${server.port}`,
        access_key: 'AKTEST',
        secret_key: 'SKTEST',
        scope: 'auth',
        json: true,
        progress: true,
        case_timeout_ms: 40,
        progress_write: (line) => progress_lines.push(line),
        scenarios: [
          {
            group: 'auth',
            name: 'pass_case',
            run: async () => {}
          },
          {
            group: 'auth',
            name: 'stalled_case',
            run: async () => new Promise(() => {})
          },
          {
            group: 'auth',
            name: 'cleanup_leak_case',
            run: async (client) => {
              await client.createBucket('leak-only')
            }
          },
          {
            group: 'auth',
            name: 'primary_and_cleanup_fail_case',
            run: async (client) => {
              await client.createBucket('leak-both')
              throw new Error('primary assertion boom')
            }
          }
        ]
      })

      expect(summary.expected).toBe(4)
      expect(summary.executed).toBe(4)
      expect(summary.passed).toBe(1)
      expect(summary.failed).toBe(3)
      expect(summary.reconciled).toBe(true)
      expect(summary.results[1].error).toContain('case [auth] stalled_case timed out after 40ms')
      expect(summary.results[2].error).toContain('cleanup failed:')
      expect(summary.results[2].error).toContain(
        'S3 cleanup failed for 1 bucket(s): leak-only: DELETE leak-only failed during cleanup (409)'
      )
      expect(summary.results[3].error).toContain('primary assertion boom')
      expect(summary.results[3].error).toContain('[cleanup error]')
      expect(summary.results[3].error).toContain(
        'S3 cleanup failed for 1 bucket(s): leak-both: DELETE leak-both failed during cleanup (409)'
      )

      // stdout must be a single valid JSON object with zero progress pollution.
      const parsed_stdout = JSON.parse(stdout_lines.join('\n'))
      expect(parsed_stdout.passed).toBe(1)
      expect(parsed_stdout.failed).toBe(3)
      expect(progress_lines[0]).toBe('[1/4] START [auth] pass_case')
      expect(progress_lines).toContain('[2/4] START [auth] stalled_case')
    } finally {
      console.log = orig_log
      server.stop(true)
    }
  })
})
