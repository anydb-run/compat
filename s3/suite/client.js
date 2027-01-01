// Lightweight Bun S3 HTTP client, XML helpers, and assertion primitives.

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import net from 'node:net'
import tls from 'node:tls'
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  assertTimeoutMs,
  md5Base64,
  presignSigV4Url,
  signSigV4Headers
} from '../config.js'

export const encodeS3Path = (bucket, key, query) => {
  const b = bucket ? `/${encodeURIComponent(bucket)}` : '/',
    k =
      key !== undefined && key !== null
        ? '/' +
          String(key)
            .split('/')
            .map((seg) => encodeURIComponent(seg))
            .join('/')
        : ''
  let path = bucket ? `${b}${k}` : '/'
  if (query && query.length > 0) path += `?${query}`
  return path
}

export const xmlEscape = (text) =>
  String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')

// Decodes the XML entities commonly emitted by S3 responses.
export const xmlUnescape = (text) =>
  String(text)
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')

// Extracts the first inner text of `<tag>...</tag>` from an S3 XML payload.
export const xmlTag = (xml, tag) => {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(String(xml))
  return match ? xmlUnescape(match[1]) : undefined
}

// Extracts every inner text occurrence of `<tag>...</tag>` in document order.
export const xmlTagAll = (xml, tag) => {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g'),
    out = []
  let match
  while ((match = re.exec(String(xml))) !== null) out.push(xmlUnescape(match[1]))
  return out
}

// Parses standard S3 XML error payloads (`<Error><Code>...</Code>`).
export const parseS3Error = (text) => ({
  code: xmlTag(text, 'Code') ?? '',
  message: xmlTag(text, 'Message') ?? ''
})

export const stripQuotes = (etag = '') => String(etag).replace(/^"+|"+$/g, '')

const parseBucketTarget = (path) => {
  const normalized = path.startsWith('/') ? path : `/${path}`
  try {
    const parsed = new URL(normalized, 'http://localhost'),
      trimmed = parsed.pathname.slice(1)
    if (!trimmed || trimmed.includes('/')) return null
    return {
      bucket: decodeURIComponent(trimmed),
      params: parsed.searchParams,
      has_query: parsed.search.length > 0
    }
  } catch {
    return null
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export const makeSsecKey = (fill_byte = null) => {
  const raw = fill_byte === null ? randomBytes(32) : Buffer.alloc(32, fill_byte)
  return {
    raw,
    key_b64: raw.toString('base64'),
    key_md5: md5Base64(raw)
  }
}

export const ssecHeaders = (key_spec, copy_source = false) => {
  const prefix = copy_source
    ? 'x-amz-copy-source-server-side-encryption-customer'
    : 'x-amz-server-side-encryption-customer'
  return {
    [`${prefix}-algorithm`]: 'AES256',
    [`${prefix}-key`]: key_spec.key_b64,
    [`${prefix}-key-md5`]: key_spec.key_md5
  }
}

export class S3Client {
  constructor({
    endpoint,
    access_key,
    secret_key,
    region = 'us-east-1',
    request_timeout_ms = DEFAULT_REQUEST_TIMEOUT_MS
  }) {
    this.endpoint = endpoint.replace(/\/+$/, '')
    this.access_key = access_key
    this.secret_key = secret_key
    this.region = region
    this.request_timeout_ms = assertTimeoutMs(request_timeout_ms, 'request_timeout_ms')
    this.bucket_li = []
    this.policyBuckets = new Set()
    this.pabBuckets = new Set()
    this.seq = 0
  }

  uniqueBucket(prefix = 'compat-s3') {
    this.seq += 1
    const stamp = Date.now().toString(36),
      rand = Math.random().toString(36).slice(2, 7),
      name = `${prefix}-${stamp}-${this.seq}-${rand}`.toLowerCase().slice(0, 63)
    return name.replace(/-+$/, '0')
  }

  trackBucket(bucket) {
    if (!this.bucket_li.includes(bucket)) this.bucket_li.push(bucket)
    return bucket
  }

  async fetchWithTimeout(url, init = {}, timeout_ms = this.request_timeout_ms) {
    assertTimeoutMs(timeout_ms, 'timeout_ms')
    const controller = new AbortController(),
      signal = init?.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal,
      method = String(init.method ?? 'GET').toUpperCase(),
      target = new URL(url),
      label = `${method} ${target.pathname}${target.search}`
    let timed_out = false
    const timer = setTimeout(() => {
      timed_out = true
      controller.abort()
    }, timeout_ms)

    try {
      const res = await fetch(url, {
        ...init,
        signal
      })
      const buf = Buffer.from(await res.arrayBuffer()),
        text = buf.toString('utf8')
      return {
        status: res.status,
        headers: res.headers,
        body: buf,
        text,
        error: res.status >= 400 ? parseS3Error(text) : null
      }
    } catch (error) {
      if (timed_out) {
        throw new Error(`S3 request ${label} timed out after ${timeout_ms}ms`, { cause: error })
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  async request({
    method = 'GET',
    path = '/',
    headers = {},
    body,
    signed = true,
    unsigned_payload = false,
    amz_date,
    access_key = this.access_key,
    secret_key = this.secret_key,
    region = this.region,
    timeout_ms = this.request_timeout_ms
  }) {
    const upper_method = String(method).toUpperCase(),
      target = parseBucketTarget(path)
    if (target && (upper_method === 'PUT' || upper_method === 'POST')) {
      if (target.params.has('policy')) this.policyBuckets.add(target.bucket)
      if (target.params.has('publicAccessBlock')) this.pabBuckets.add(target.bucket)
    }

    const url = `${this.endpoint}${path.startsWith('/') ? path : `/${path}`}`,
      raw_body = body === undefined ? undefined : body,
      hdr = signed
        ? signSigV4Headers({
            method,
            url,
            headers,
            body: raw_body ?? '',
            access_key,
            secret_key,
            region,
            amz_date,
            unsigned_payload
          })
        : { ...headers }

    const res = await this.fetchWithTimeout(
      url,
      {
        method,
        headers: hdr,
        body: upper_method === 'GET' || upper_method === 'HEAD' ? undefined : raw_body
      },
      timeout_ms
    )

    if (target && upper_method === 'DELETE' && (res.status === 204 || res.status === 404)) {
      if (!target.has_query || (res.status === 404 && res.error?.code === 'NoSuchBucket')) {
        this.policyBuckets.delete(target.bucket)
        this.pabBuckets.delete(target.bucket)
      } else {
        if (target.params.has('policy')) this.policyBuckets.delete(target.bucket)
        if (target.params.has('publicAccessBlock')) this.pabBuckets.delete(target.bucket)
      }
    }

    return res
  }

  async postForm(
    bucket,
    fields = [],
    file = { name: 'file.txt', content: 'hello', type: 'text/plain' },
    headers = {},
    timeout_ms = this.request_timeout_ms
  ) {
    const form = new FormData()
    for (const [k, v] of fields) form.append(k, v)
    if (file) {
      const blob =
        file.type === null
          ? new Blob([file.content])
          : new Blob([file.content], { type: file.type ?? 'text/plain' })
      form.append(file.field ?? 'file', blob, file.name ?? 'file.txt')
    }
    return this.fetchWithTimeout(
      `${this.endpoint}${encodeS3Path(bucket)}`,
      {
        method: 'POST',
        headers,
        body: form,
        redirect: 'manual'
      },
      timeout_ms
    )
  }

  // Opens a raw TCP/TLS HTTP/1.1 connection for Expect: 100-continue and chunked framing tests.
  async rawHttp1(
    head_str,
    body_buf = null,
    wait_continue = false,
    timeout_ms = Math.min(this.request_timeout_ms, 5_000)
  ) {
    assertTimeoutMs(timeout_ms, 'timeout_ms')
    const target = new URL(this.endpoint),
      is_tls = target.protocol === 'https:',
      port = Number(target.port || (is_tls ? 443 : 80))

    return new Promise((resolve, reject) => {
      const socket = is_tls
        ? tls.connect({ host: target.hostname, port })
        : net.connect({ host: target.hostname, port })
      const chunks = []
      let body_sent = !wait_continue || !body_buf,
        settled = false,
        deadline = null

      const finish = (err, resp_buf) => {
        if (settled) return
        settled = true
        if (deadline) clearTimeout(deadline)
        socket.setTimeout(0)
        socket.removeAllListeners()
        socket.destroy()
        if (err) {
          reject(err)
          return
        }
        const raw = resp_buf.toString('latin1'),
          sep = raw.indexOf('\r\n\r\n'),
          head_part = sep < 0 ? raw : raw.slice(0, sep),
          body_part = sep < 0 ? '' : raw.slice(sep + 4),
          lines = head_part.split('\r\n'),
          status_line = lines[0] ?? '',
          status_match = /^HTTP\/1\.[01]\s+(\d{3})/.exec(status_line),
          status = status_match ? Number(status_match[1]) : 0
        resolve({
          status,
          status_line,
          head: head_part,
          text: body_part,
          error: status >= 400 ? parseS3Error(body_part) : null
        })
      }

      deadline = setTimeout(() => finish(new Error('rawHttp1 request timed out')), timeout_ms)
      socket.setTimeout(timeout_ms, () => finish(new Error('rawHttp1 request timed out')))
      socket.on('error', (err) => finish(err))
      socket.on('close', (had_error) => {
        if (had_error) {
          finish(new Error('rawHttp1 socket closed with error'))
        } else if (chunks.length > 0) {
          finish(null, Buffer.concat(chunks))
        } else {
          finish(new Error('rawHttp1 socket closed before response'))
        }
      })
      socket.on('connect', () => {
        socket.write(head_str)
        if (!wait_continue && body_buf && body_buf.length > 0) {
          socket.write(body_buf)
        }
      })
      socket.on('data', (chunk) => {
        chunks.push(chunk)
        const combined = Buffer.concat(chunks).toString('latin1')
        if (!body_sent && combined.startsWith('HTTP/1.1 100')) {
          body_sent = true
          const first_end = combined.indexOf('\r\n\r\n')
          chunks.length = 0
          if (first_end >= 0 && first_end + 4 < combined.length) {
            chunks.push(Buffer.from(combined.slice(first_end + 4), 'latin1'))
          }
          if (body_buf && body_buf.length > 0) socket.write(body_buf)
        }
      })
      socket.on('end', () => finish(null, Buffer.concat(chunks)))
    })
  }

  presign({
    method = 'GET',
    path = '/',
    expires_sec = 300,
    headers = {},
    amz_date,
    access_key = this.access_key,
    secret_key = this.secret_key,
    region = this.region
  }) {
    const url = `${this.endpoint}${path.startsWith('/') ? path : `/${path}`}`
    return presignSigV4Url({
      method,
      url,
      expires_sec,
      headers,
      access_key,
      secret_key,
      region,
      amz_date
    })
  }

  async createBucket(bucket = this.uniqueBucket(), headers = {}) {
    this.trackBucket(bucket)
    const res = await this.request({
      method: 'PUT',
      path: encodeS3Path(bucket),
      headers
    })
    assert.equal(res.status, 200, `CreateBucket ${bucket} failed (${res.status}): ${res.text}`)
    return bucket
  }

  async enableVersioning(bucket) {
    const res = await this.request({
      method: 'PUT',
      path: encodeS3Path(bucket, undefined, 'versioning'),
      body: '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Enabled</Status></VersioningConfiguration>'
    })
    assert.equal(res.status, 200)
    return res
  }

  async suspendVersioning(bucket) {
    const res = await this.request({
      method: 'PUT',
      path: encodeS3Path(bucket, undefined, 'versioning'),
      body: '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Suspended</Status></VersioningConfiguration>'
    })
    assert.equal(res.status, 200)
    return res
  }

  async putObject(bucket, key, body, headers = {}) {
    const res = await this.request({
      method: 'PUT',
      path: encodeS3Path(bucket, key),
      headers,
      body
    })
    assert.equal(res.status, 200, `PutObject ${bucket}/${key} failed (${res.status}): ${res.text}`)
    return res
  }

  async getObject(bucket, key, headers = {}, query = '') {
    return this.request({
      method: 'GET',
      path: encodeS3Path(bucket, key, query),
      headers
    })
  }

  async headObject(bucket, key, headers = {}, query = '') {
    return this.request({
      method: 'HEAD',
      path: encodeS3Path(bucket, key, query),
      headers
    })
  }

  async deleteObject(bucket, key, headers = {}, query = '') {
    return this.request({
      method: 'DELETE',
      path: encodeS3Path(bucket, key, query),
      headers
    })
  }

  async createMultipartUpload(bucket, key, headers = {}) {
    const res = await this.request({
      method: 'POST',
      path: encodeS3Path(bucket, key, 'uploads'),
      headers
    })
    assert.equal(
      res.status,
      200,
      `CreateMultipartUpload ${bucket}/${key} failed (${res.status}): ${res.text}`
    )
    const upload_id = xmlTag(res.text, 'UploadId')
    assert.ok(upload_id)
    return { res, upload_id }
  }

  async uploadPart(bucket, key, upload_id, part_number, body, headers = {}) {
    const res = await this.request({
      method: 'PUT',
      path: encodeS3Path(
        bucket,
        key,
        `partNumber=${part_number}&uploadId=${encodeURIComponent(upload_id)}`
      ),
      headers,
      body
    })
    assert.equal(
      res.status,
      200,
      `UploadPart ${bucket}/${key} #${part_number} failed (${res.status}): ${res.text}`
    )
    return res
  }

  async completeMultipartUpload(bucket, key, upload_id, parts, headers = {}) {
    const part_xml = parts
      .map(
        (p) =>
          `<Part><PartNumber>${p.part_number}</PartNumber><ETag>${xmlEscape(p.etag)}</ETag></Part>`
      )
      .join('')
    const res = await this.request({
      method: 'POST',
      path: encodeS3Path(bucket, key, `uploadId=${encodeURIComponent(upload_id)}`),
      headers,
      body: `<CompleteMultipartUpload>${part_xml}</CompleteMultipartUpload>`
    })
    return res
  }

  // Force-cleans all tracked buckets, aborting open uploads and purging
  // versioned objects or governance locks where possible. Fails loudly on
  // unexpected teardown errors so leaked buckets never go unreported.
  async cleanupAll() {
    const bucket_li = [...this.bucket_li].reverse()
    this.bucket_li.length = 0
    const error_li = []
    for (const bucket of bucket_li) {
      try {
        await this.purgeBucket(bucket)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        error_li.push(`${bucket}: ${message}`)
      }
    }
    if (error_li.length > 0) {
      throw new Error(`S3 cleanup failed for ${error_li.length} bucket(s): ${error_li.join('; ')}`)
    }
  }

  async #deleteBucketSubresource(bucket, subresource) {
    const res = await this.request({
      method: 'DELETE',
      path: encodeS3Path(bucket, undefined, subresource)
    })
    if (res.status === 404 && res.error?.code === 'NoSuchBucket') return false
    if (res.status !== 204 && res.status !== 404) {
      throw new Error(
        `DELETE ${bucket}?${subresource} failed during cleanup (${res.status}): ${res.text}`
      )
    }
    return true
  }

  async purgeBucket(bucket) {
    const fast_del = await this.request({
      method: 'DELETE',
      path: encodeS3Path(bucket)
    })
    if (fast_del.status === 204 || fast_del.status === 404) return

    if (this.policyBuckets.has(bucket)) {
      if (!(await this.#deleteBucketSubresource(bucket, 'policy'))) return
    }

    if (this.pabBuckets.has(bucket)) {
      if (!(await this.#deleteBucketSubresource(bucket, 'publicAccessBlock'))) return
    }

    let upload_key_marker, upload_id_marker
    for (let page = 0; page < 100; ++page) {
      const qs = ['uploads']
      if (upload_key_marker) qs.push(`key-marker=${encodeURIComponent(upload_key_marker)}`)
      if (upload_id_marker) qs.push(`upload-id-marker=${encodeURIComponent(upload_id_marker)}`)
      const uploads = await this.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, qs.join('&'))
      })
      if (uploads.status === 404) return
      if (uploads.status !== 200) {
        throw new Error(
          `GET ${bucket}?uploads failed during cleanup (${uploads.status}): ${uploads.text}`
        )
      }
      const block_li = xmlTagAll(uploads.text, 'Upload')
      for (const block of block_li) {
        const key = xmlTag(block, 'Key'),
          upload_id = xmlTag(block, 'UploadId')
        if (key && upload_id) {
          const abort = await this.request({
            method: 'DELETE',
            path: encodeS3Path(bucket, key, `uploadId=${encodeURIComponent(upload_id)}`)
          })
          if (abort.status !== 204 && abort.status !== 404) {
            throw new Error(
              `AbortMultipartUpload ${bucket}/${key} failed during cleanup (${abort.status}): ${abort.text}`
            )
          }
        }
      }
      if (xmlTag(uploads.text, 'IsTruncated') !== 'true') break
      const next_km = xmlTag(uploads.text, 'NextKeyMarker') || xmlTag(block_li.at(-1) ?? '', 'Key'),
        next_uim =
          xmlTag(uploads.text, 'NextUploadIdMarker') || xmlTag(block_li.at(-1) ?? '', 'UploadId')
      if (!next_km || (next_km === upload_key_marker && next_uim === upload_id_marker)) {
        throw new Error(`GET ${bucket}?uploads pagination stalled during cleanup`)
      }
      upload_key_marker = next_km
      upload_id_marker = next_uim
    }

    let ver_key_marker, ver_id_marker
    for (let page = 0; page < 100; ++page) {
      const qs = ['versions']
      if (ver_key_marker) qs.push(`key-marker=${encodeURIComponent(ver_key_marker)}`)
      if (ver_id_marker) qs.push(`version-id-marker=${encodeURIComponent(ver_id_marker)}`)
      const versions = await this.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, qs.join('&'))
      })
      if (versions.status === 404) return
      if (versions.status !== 200) {
        throw new Error(
          `GET ${bucket}?versions failed during cleanup (${versions.status}): ${versions.text}`
        )
      }
      const ver_blocks = xmlTagAll(versions.text, 'Version'),
        dm_blocks = xmlTagAll(versions.text, 'DeleteMarker')
      for (const [tag, blocks] of [
        ['Version', ver_blocks],
        ['DeleteMarker', dm_blocks]
      ]) {
        for (const block of blocks) {
          const key = xmlTag(block, 'Key'),
            ver = xmlTag(block, 'VersionId')
          if (key) {
            const query = ver ? `versionId=${encodeURIComponent(ver)}` : ''
            let del = await this.request({
              method: 'DELETE',
              path: encodeS3Path(bucket, key, query),
              headers: { 'x-amz-bypass-governance-retention': 'true' }
            })
            if (del.status === 403 && tag === 'Version') {
              const lh = await this.request({
                method: 'PUT',
                path: encodeS3Path(bucket, key, query ? `${query}&legal-hold` : 'legal-hold'),
                body: '<LegalHold><Status>OFF</Status></LegalHold>'
              })
              if (lh.status === 200 || lh.status === 404) {
                del = await this.request({
                  method: 'DELETE',
                  path: encodeS3Path(bucket, key, query),
                  headers: { 'x-amz-bypass-governance-retention': 'true' }
                })
              }
            }
            if (del.status !== 204 && del.status !== 404) {
              throw new Error(
                `DELETE ${bucket}/${key} (${tag}) failed during cleanup (${del.status}): ${del.text}`
              )
            }
          }
        }
      }
      if (xmlTag(versions.text, 'IsTruncated') !== 'true') break
      const next_km = xmlTag(versions.text, 'NextKeyMarker'),
        next_vm = xmlTag(versions.text, 'NextVersionIdMarker')
      if (!next_km || (next_km === ver_key_marker && next_vm === ver_id_marker)) {
        throw new Error(`GET ${bucket}?versions pagination stalled during cleanup`)
      }
      ver_key_marker = next_km
      ver_id_marker = next_vm
    }

    let final_del = await this.request({
      method: 'DELETE',
      path: encodeS3Path(bucket)
    })
    // Safety fallback for buckets with untracked policy/PublicAccessBlock blocking delete.
    if (final_del.status === 403 || final_del.error?.code === 'AccessDenied') {
      if (!(await this.#deleteBucketSubresource(bucket, 'policy'))) return
      if (!(await this.#deleteBucketSubresource(bucket, 'publicAccessBlock'))) return
      final_del = await this.request({
        method: 'DELETE',
        path: encodeS3Path(bucket)
      })
    }
    if (final_del.status !== 204 && final_del.status !== 404) {
      throw new Error(
        `DELETE ${bucket} failed during cleanup (${final_del.status}): ${final_del.text}`
      )
    }
  }
}

export const assertS3Error = (res, expected_status, expected_code) => {
  assert.equal(
    res.status,
    expected_status,
    `expected HTTP ${expected_status} (${expected_code}), got ${res.status}: ${res.text}`
  )
  if (expected_code) {
    const code = res.error?.code || parseS3Error(res.text).code
    assert.equal(
      code,
      expected_code,
      `expected S3 error ${expected_code}, got "${code}": ${res.text}`
    )
  }
}
