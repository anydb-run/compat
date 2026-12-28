// Lightweight Bun S3 HTTP client, XML helpers, and assertion primitives.

import assert from 'node:assert/strict'
import { presignSigV4Url, signSigV4Headers } from '../config.js'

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

// Extracts the first inner text of `<tag>...</tag>` from an S3 XML payload.
export const xmlTag = (xml, tag) => {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(
    String(xml)
  )
  return match ? match[1] : undefined
}

// Extracts every inner text occurrence of `<tag>...</tag>` in document order.
export const xmlTagAll = (xml, tag) => {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g'),
    out = []
  let match
  while ((match = re.exec(String(xml))) !== null) out.push(match[1])
  return out
}

// Parses standard S3 XML error payloads (`<Error><Code>...</Code>`).
export const parseS3Error = (text) => ({
  code: xmlTag(text, 'Code') ?? '',
  message: xmlTag(text, 'Message') ?? ''
})

export const stripQuotes = (etag = '') => String(etag).replace(/^"+|"+$/g, '')

export class S3Client {
  constructor({ endpoint, access_key, secret_key, region = 'us-east-1' }) {
    this.endpoint = endpoint.replace(/\/+$/, '')
    this.access_key = access_key
    this.secret_key = secret_key
    this.region = region
    this.bucket_li = []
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
    region = this.region
  }) {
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

    const res = await fetch(url, {
      method,
      headers: hdr,
      body: method === 'GET' || method === 'HEAD' ? undefined : raw_body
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
    assert.equal(
      res.status,
      200,
      `CreateBucket ${bucket} failed (${res.status}): ${res.text}`
    )
    return bucket
  }

  async putObject(bucket, key, body, headers = {}) {
    const res = await this.request({
      method: 'PUT',
      path: encodeS3Path(bucket, key),
      headers,
      body
    })
    assert.equal(
      res.status,
      200,
      `PutObject ${bucket}/${key} failed (${res.status}): ${res.text}`
    )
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

  // Force-cleans all tracked buckets, aborting open uploads and purging
  // versioned objects or governance locks where possible.
  async cleanupAll() {
    for (const bucket of [...this.bucket_li].reverse()) {
      await this.purgeBucket(bucket)
    }
    this.bucket_li.length = 0
  }

  async purgeBucket(bucket) {
    try {
      await this.request({
        method: 'DELETE',
        path: encodeS3Path(bucket, undefined, 'policy')
      })
      await this.request({
        method: 'DELETE',
        path: encodeS3Path(bucket, undefined, 'publicAccessBlock')
      })
      const uploads = await this.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, 'uploads')
      })
      if (uploads.status === 200) {
        const block_li = xmlTagAll(uploads.text, 'Upload')
        for (const block of block_li) {
          const key = xmlTag(block, 'Key'),
            upload_id = xmlTag(block, 'UploadId')
          if (key && upload_id) {
            await this.request({
              method: 'DELETE',
              path: encodeS3Path(
                bucket,
                key,
                `uploadId=${encodeURIComponent(upload_id)}`
              )
            })
          }
        }
      }
      const versions = await this.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, 'versions')
      })
      if (versions.status === 200) {
        for (const tag of ['Version', 'DeleteMarker']) {
          for (const block of xmlTagAll(versions.text, tag)) {
            const key = xmlTag(block, 'Key'),
              ver = xmlTag(block, 'VersionId')
            if (key) {
              const query = ver ? `versionId=${encodeURIComponent(ver)}` : ''
              await this.request({
                method: 'DELETE',
                path: encodeS3Path(bucket, key, query),
                headers: { 'x-amz-bypass-governance-retention': 'true' }
              })
            }
          }
        }
      }
      const list = await this.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, 'list-type=2')
      })
      if (list.status === 200) {
        for (const key of xmlTagAll(list.text, 'Key')) {
          await this.request({
            method: 'DELETE',
            path: encodeS3Path(bucket, key),
            headers: { 'x-amz-bypass-governance-retention': 'true' }
          })
        }
      }
      await this.request({
        method: 'DELETE',
        path: encodeS3Path(bucket)
      })
    } catch {
      // Best-effort cleanup so primary assertion failures surface cleanly.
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
