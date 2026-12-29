// Object CRUD, range reads, copy, batch delete, conditional headers,
// versioning, tagging, checksums, and SSE-C tests.

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { md5Base64, sha256Base64 } from '../config.js'
import {
  assertS3Error,
  encodeS3Path,
  stripQuotes,
  xmlEscape,
  xmlTag,
  xmlTagAll
} from './client.js'

export const objectScenarioLi = [
  {
    name: 'object_put_get_head_metadata_delete',
    run: async (client) => {
      const bucket = await client.createBucket(client.uniqueBucket('o-crud')),
        payload = Buffer.from([0, 1, 2, 127, 128, 255, 65, 66, 67]),
        key = 'dir/sub folder/file+1.bin'

      await client.putObject(bucket, 'empty.bin', Buffer.alloc(0))
      const empty_head = await client.headObject(bucket, 'empty.bin')
      assert.equal(empty_head.status, 200)
      assert.equal(empty_head.headers.get('content-length'), '0')

      const put = await client.putObject(bucket, key, payload, {
        'content-type': 'application/octet-stream',
        'cache-control': 'max-age=60',
        'x-amz-meta-owner': 'compat'
      })
      const etag = put.headers.get('etag')
      assert.ok(etag && etag.length > 2)

      const head = await client.headObject(bucket, key)
      assert.equal(head.status, 200)
      assert.equal(head.headers.get('content-length'), String(payload.length))
      assert.equal(head.headers.get('x-amz-meta-owner'), 'compat')
      assert.equal(head.headers.get('etag'), etag)

      const get = await client.getObject(bucket, key)
      assert.equal(get.status, 200)
      assert.deepEqual(get.body, payload)

      assert.equal((await client.deleteObject(bucket, key)).status, 204)
      assertS3Error(await client.getObject(bucket, key), 404, 'NoSuchKey')
    }
  },
  {
    name: 'object_list_v1_v2_prefix_delimiter_pagination',
    run: async (client) => {
      const bucket = await client.createBucket(client.uniqueBucket('o-list'))
      for (const k of ['a/1.txt', 'a/2.txt', 'a/nested/3.txt', 'b/1.txt', 'z.txt'])
        await client.putObject(bucket, k, k)

      const v2_delim = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, 'list-type=2&delimiter=%2F')
      })
      assert.equal(v2_delim.status, 200)
      assert.deepEqual(xmlTagAll(v2_delim.text, 'Key'), ['z.txt'])
      assert.deepEqual(
        xmlTagAll(v2_delim.text, 'CommonPrefixes').map((b) => xmlTag(b, 'Prefix')),
        ['a/', 'b/']
      )

      const page1 = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, 'list-type=2&max-keys=2')
      })
      assert.equal(page1.status, 200)
      assert.equal(xmlTag(page1.text, 'IsTruncated'), 'true')
      const token = xmlTag(page1.text, 'NextContinuationToken')
      assert.ok(token)

      const page2 = await client.request({
        method: 'GET',
        path: encodeS3Path(
          bucket,
          undefined,
          `list-type=2&max-keys=10&continuation-token=${encodeURIComponent(token)}`
        )
      })
      assert.equal(page2.status, 200)
      assert.equal(xmlTag(page2.text, 'IsTruncated'), 'false')
      const combined = [
        ...xmlTagAll(page1.text, 'Key'),
        ...xmlTagAll(page2.text, 'Key')
      ]
      assert.deepEqual(combined, [
        'a/1.txt',
        'a/2.txt',
        'a/nested/3.txt',
        'b/1.txt',
        'z.txt'
      ])

      const v1 = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, 'prefix=a%2F&max-keys=2')
      })
      assert.equal(v1.status, 200)
      assert.deepEqual(xmlTagAll(v1.text, 'Key'), ['a/1.txt', 'a/2.txt'])
    }
  },
  {
    name: 'object_range_reads_and_invalid_range',
    run: async (client) => {
      const bucket = await client.createBucket(client.uniqueBucket('o-range')),
        data = '0123456789abcdefghij'
      await client.putObject(bucket, 'r.txt', data)

      const first = await client.getObject(bucket, 'r.txt', {
        range: 'bytes=0-4'
      })
      assert.equal(first.status, 206)
      assert.equal(first.text, '01234')
      assert.equal(first.headers.get('content-range'), 'bytes 0-4/20')

      const tail = await client.getObject(bucket, 'r.txt', {
        range: 'bytes=-5'
      })
      assert.equal(tail.status, 206)
      assert.equal(tail.text, 'fghij')

      const open = await client.getObject(bucket, 'r.txt', {
        range: 'bytes=15-'
      })
      assert.equal(open.status, 206)
      assert.equal(open.text, 'fghij')

      const bad = await client.getObject(bucket, 'r.txt', {
        range: 'bytes=999-1005'
      })
      assertS3Error(bad, 416, 'InvalidRange')
    }
  },
  {
    name: 'object_copy_metadata_and_batch_delete',
    run: async (client) => {
      const src_bucket = await client.createBucket(client.uniqueBucket('o-csrc')),
        dst_bucket = await client.createBucket(client.uniqueBucket('o-cdst'))
      await client.putObject(src_bucket, 'src.txt', 'copy-payload', {
        'content-type': 'text/plain',
        'x-amz-meta-tag': 'v1'
      })

      const copy = await client.request({
        method: 'PUT',
        path: encodeS3Path(dst_bucket, 'dst.txt'),
        headers: {
          'x-amz-copy-source': `/${src_bucket}/src.txt`,
          'x-amz-metadata-directive': 'REPLACE',
          'content-type': 'application/json',
          'x-amz-meta-tag': 'v2'
        }
      })
      assert.equal(copy.status, 200)
      assert.ok(xmlTag(copy.text, 'ETag'))

      const dst_get = await client.getObject(dst_bucket, 'dst.txt')
      assert.equal(dst_get.text, 'copy-payload')
      assert.equal(dst_get.headers.get('content-type'), 'application/json')
      assert.equal(dst_get.headers.get('x-amz-meta-tag'), 'v2')

      const del_xml =
        '<Delete><Object><Key>dst.txt</Key></Object><Object><Key>nonexistent.txt</Key></Object></Delete>'
      const batch_del = await client.request({
        method: 'POST',
        path: encodeS3Path(dst_bucket, undefined, 'delete'),
        body: del_xml,
        headers: { 'content-md5': md5Base64(del_xml) }
      })
      assert.equal(batch_del.status, 200)
      assert.equal(xmlTagAll(batch_del.text, 'Deleted').length, 2)
      assert.equal((await client.getObject(dst_bucket, 'dst.txt')).status, 404)
    }
  },
  {
    name: 'object_conditional_headers_and_writes',
    run: async (client) => {
      const bucket = await client.createBucket(client.uniqueBucket('o-cond'))
      const first = await client.request({
        method: 'PUT',
        path: encodeS3Path(bucket, 'cond.txt'),
        body: 'v1',
        headers: { 'if-none-match': '*' }
      })
      assert.equal(first.status, 200)
      const etag1 = first.headers.get('etag')

      const conflict = await client.request({
        method: 'PUT',
        path: encodeS3Path(bucket, 'cond.txt'),
        body: 'v2',
        headers: { 'if-none-match': '*' }
      })
      assertS3Error(conflict, 412, 'PreconditionFailed')

      const wrong_match = await client.request({
        method: 'PUT',
        path: encodeS3Path(bucket, 'cond.txt'),
        body: 'v2',
        headers: { 'if-match': '"deadbeef"' }
      })
      assertS3Error(wrong_match, 412, 'PreconditionFailed')

      const good_match = await client.request({
        method: 'PUT',
        path: encodeS3Path(bucket, 'cond.txt'),
        body: 'v2',
        headers: { 'if-match': stripQuotes(etag1) }
      })
      assert.equal(good_match.status, 200)
      const etag2 = good_match.headers.get('etag')

      const not_mod = await client.getObject(bucket, 'cond.txt', {
        'if-none-match': etag2
      })
      assert.equal(not_mod.status, 304)

      const get_mismatch = await client.getObject(bucket, 'cond.txt', {
        'if-match': etag1
      })
      assertS3Error(get_mismatch, 412, 'PreconditionFailed')
    }
  },
  {
    name: 'object_versioning_tagging_and_attributes',
    run: async (client) => {
      const bucket = await client.createBucket(client.uniqueBucket('o-ver'))
      await client.request({
        method: 'PUT',
        path: encodeS3Path(bucket, undefined, 'versioning'),
        body: '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Enabled</Status></VersioningConfiguration>'
      })

      const p1 = await client.putObject(bucket, 'doc.txt', 'ver-1'),
        p2 = await client.putObject(bucket, 'doc.txt', 'ver-2-longer'),
        v1 = p1.headers.get('x-amz-version-id'),
        v2 = p2.headers.get('x-amz-version-id')
      assert.ok(v1 && v2 && v1 !== v2)

      assert.equal(
        (await client.getObject(bucket, 'doc.txt', {}, `versionId=${encodeURIComponent(v1)}`))
          .text,
        'ver-1'
      )
      assert.equal((await client.getObject(bucket, 'doc.txt')).text, 'ver-2-longer')

      const tag_res = await client.request({
        method: 'PUT',
        path: encodeS3Path(bucket, 'doc.txt', 'tagging'),
        body: '<Tagging><TagSet><Tag><Key>k</Key><Value>v</Value></Tag></TagSet></Tagging>'
      })
      assert.equal(tag_res.status, 200)
      const got_tags = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, 'doc.txt', 'tagging')
      })
      assert.equal(got_tags.status, 200)
      assert.equal(xmlTag(got_tags.text, 'Value'), 'v')

      const attrs = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, 'doc.txt', 'attributes'),
        headers: { 'x-amz-object-attributes': 'ETag,ObjectSize' }
      })
      assert.equal(attrs.status, 200)
      assert.equal(xmlTag(attrs.text, 'ObjectSize'), String('ver-2-longer'.length))

      const del_marker = await client.deleteObject(bucket, 'doc.txt')
      assert.equal(del_marker.status, 204)
      assert.equal(del_marker.headers.get('x-amz-delete-marker'), 'true')
      assert.equal((await client.getObject(bucket, 'doc.txt')).status, 404)

      const list_vers = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, 'versions')
      })
      assert.equal(list_vers.status, 200)
      assert.ok(xmlTagAll(list_vers.text, 'Version').length >= 2)
      assert.ok(xmlTagAll(list_vers.text, 'DeleteMarker').length >= 1)
    }
  },
  {
    name: 'object_checksum_and_ssec',
    run: async (client) => {
      const bucket = await client.createBucket(client.uniqueBucket('o-sec')),
        payload = Buffer.from('checksum-and-ssec-data')

      const bad_sum = await client.request({
        method: 'PUT',
        path: encodeS3Path(bucket, 'bad-sum.txt'),
        body: payload,
        headers: {
          'x-amz-checksum-sha256': sha256Base64('wrong-content')
        }
      })
      assert.equal(bad_sum.status, 400)

      const good_sum = await client.putObject(bucket, 'good-sum.txt', payload, {
        'x-amz-checksum-sha256': sha256Base64(payload)
      })
      assert.equal(good_sum.status, 200)

      const raw_key = randomBytes(32),
        key_b64 = raw_key.toString('base64'),
        key_md5 = md5Base64(raw_key),
        ssec_hdr = {
          'x-amz-server-side-encryption-customer-algorithm': 'AES256',
          'x-amz-server-side-encryption-customer-key': key_b64,
          'x-amz-server-side-encryption-customer-key-md5': key_md5
        }
      await client.putObject(bucket, 'ssec.bin', payload, ssec_hdr)

      const no_key = await client.getObject(bucket, 'ssec.bin')
      assert.equal(no_key.status, 400)

      const wrong_raw = randomBytes(32),
        wrong_key = await client.getObject(bucket, 'ssec.bin', {
          'x-amz-server-side-encryption-customer-algorithm': 'AES256',
          'x-amz-server-side-encryption-customer-key': wrong_raw.toString('base64'),
          'x-amz-server-side-encryption-customer-key-md5': md5Base64(wrong_raw)
        })
      assert.equal(wrong_key.status, 403)

      const ok_ssec = await client.getObject(bucket, 'ssec.bin', ssec_hdr)
      assert.equal(ok_ssec.status, 200)
      assert.deepEqual(ok_ssec.body, payload)

      const escaped = xmlEscape('ssec.bin')
      assert.equal(escaped, 'ssec.bin')
    }
  }
]
