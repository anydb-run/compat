// Object CRUD, range reads, copy, batch delete, conditional headers,
// versioning, tagging, checksums, attributes, atomic I/O, and SSE-C tests (122 cases).

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { md5Base64, sha256Base64, signSigV4Headers } from '../config.js'
import {
  assertS3Error,
  encodeS3Path,
  makeSsecKey,
  ssecHeaders,
  stripQuotes,
  xmlTag,
  xmlTagAll
} from './client.js'

const MIB = 1024 * 1024

const makePatternBuf = (bytes, fill_byte) => Buffer.alloc(bytes, fill_byte)

const checkUniformBuf = (buf, expected_len) => {
  if (buf.length !== expected_len || buf.length === 0) return false
  const first = buf[0]
  return buf.every((b) => b === first)
}

const deleteObjectsXml = (items) => {
  const inner = items
    .map((it) => {
      const ver = it.versionId ? `<VersionId>${it.versionId}</VersionId>` : ''
      return `<Object><Key>${it.key}</Key>${ver}</Object>`
    })
    .join('')
  return `<Delete>${inner}</Delete>`
}

const postDeleteObjects = async (client, bucket, items) => {
  const body = deleteObjectsXml(items)
  return client.request({
    method: 'POST',
    path: encodeS3Path(bucket, undefined, 'delete'),
    body,
    headers: { 'content-md5': md5Base64(body) }
  })
}

const putObjectWithTags = async (client, bucket, key, body, tags) => {
  await client.putObject(bucket, key, body)
  const tag_xml =
    '<Tagging><TagSet>' +
    tags
      .map(([k, v]) => `<Tag><Key>${k}</Key><Value>${v}</Value></Tag>`)
      .join('') +
    '</TagSet></Tagging>'
  const res = await client.request({
    method: 'PUT',
    path: encodeS3Path(bucket, key, 'tagging'),
    body: tag_xml
  })
  assert.equal(res.status, 200)
}

export const objectScenarioLi = [
  // Basic CRUD, metadata, ranges, checksums, and attributes
  {
    name: 'test_basic_key_count',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-kcnt'))
      for (const k of ['a', 'b', 'c', 'd', 'e']) {
        await client.putObject(b, k, k)
      }
      const res = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'list-type=2')
      })
      assert.equal(res.status, 200)
      assert.equal(xmlTag(res.text, 'KeyCount'), '5')
      assert.equal(xmlTagAll(res.text, 'Key').length, 5)
    }
  },
  {
    name: 'test_object_head_zero_bytes',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-zero'))
      await client.putObject(b, 'empty.bin', Buffer.alloc(0))
      const head = await client.headObject(b, 'empty.bin')
      assert.equal(head.status, 200)
      assert.equal(head.headers.get('content-length'), '0')
    }
  },
  {
    name: 'test_object_read_not_exist',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-miss'))
      assertS3Error(await client.getObject(b, 'nope.txt'), 404, 'NoSuchKey')
    }
  },
  {
    name: 'test_object_write_to_nonexist_bucket',
    run: async (client) => {
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(client.uniqueBucket('o-nobkt'), 'k.txt'),
        body: 'hi'
      })
      assertS3Error(res, 404, 'NoSuchBucket')
    }
  },
  {
    name: 'test_object_delete_key_bucket_gone',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-delgone'))
      assert.equal(
        (await client.request({ method: 'DELETE', path: encodeS3Path(b) }))
          .status,
        204
      )
      assertS3Error(await client.deleteObject(b, 'k.txt'), 404, 'NoSuchBucket')
    }
  },
  {
    name: 'test_object_write_file',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-file')),
        payload = Buffer.from([0, 1, 2, 127, 128, 255, 65, 66, 67])
      await client.putObject(b, 'bin/data.bin', payload)
      const got = await client.getObject(b, 'bin/data.bin')
      assert.equal(got.status, 200)
      assert.deepEqual(got.body, payload)
    }
  },
  {
    name: 'test_object_write_check_etag',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-etag')),
        payload = Buffer.from('etag-check-payload'),
        put = await client.putObject(b, 'k.txt', payload),
        etag = stripQuotes(put.headers.get('etag')),
        expected = createHash('md5').update(payload).digest('hex')
      assert.equal(etag.length, 32)
      assert.equal(etag, expected)
    }
  },
  {
    name: 'test_object_write_cache_control',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-cc'))
      await client.putObject(b, 'cc.txt', 'cached', {
        'cache-control': 'public, max-age=120'
      })
      const got = await client.getObject(b, 'cc.txt')
      assert.equal(got.status, 200)
      assert.equal(got.headers.get('cache-control'), 'public, max-age=120')
    }
  },
  {
    name: 'test_object_write_read_update_read_delete',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-crud'))
      await client.putObject(b, 'k.txt', 'v1')
      assert.equal((await client.getObject(b, 'k.txt')).text, 'v1')
      await client.putObject(b, 'k.txt', 'v2-updated')
      assert.equal((await client.getObject(b, 'k.txt')).text, 'v2-updated')
      assert.equal((await client.deleteObject(b, 'k.txt')).status, 204)
      assertS3Error(await client.getObject(b, 'k.txt'), 404, 'NoSuchKey')
    }
  },
  {
    name: 'test_object_metadata_replaced_on_put',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-mrep'))
      await client.putObject(b, 'm.txt', '1', { 'x-amz-meta-a': '1' })
      await client.putObject(b, 'm.txt', '2', { 'x-amz-meta-b': '2' })
      const head = await client.headObject(b, 'm.txt')
      assert.equal(head.status, 200)
      assert.equal(head.headers.get('x-amz-meta-a'), null)
      assert.equal(head.headers.get('x-amz-meta-b'), '2')
    }
  },
  {
    name: 'test_object_set_get_metadata_none_to_empty',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-mne'))
      await client.putObject(b, 'm.txt', 'data', { 'x-amz-meta-empty': '' })
      const head = await client.headObject(b, 'm.txt')
      assert.equal(head.status, 200)
      assert.equal(head.headers.get('x-amz-meta-empty'), '')
    }
  },
  {
    name: 'test_object_set_get_metadata_none_to_good',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-mng'))
      await client.putObject(b, 'm.txt', 'data', {
        'x-amz-meta-owner': 'anydb'
      })
      const head = await client.headObject(b, 'm.txt')
      assert.equal(head.status, 200)
      assert.equal(head.headers.get('x-amz-meta-owner'), 'anydb')
    }
  },
  {
    name: 'test_object_set_get_metadata_overwrite_to_empty',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-moe'))
      await client.putObject(b, 'm.txt', '1', { 'x-amz-meta-k': 'val' })
      await client.putObject(b, 'm.txt', '2', { 'x-amz-meta-k': '' })
      const head = await client.headObject(b, 'm.txt')
      assert.equal(head.status, 200)
      assert.equal(head.headers.get('x-amz-meta-k'), '')
    }
  },
  {
    name: 'test_object_raw_response_headers',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-rhdr'))
      await client.putObject(b, 'doc.txt', 'body', {
        'content-type': 'text/plain'
      })
      const got = await client.getObject(
        b,
        'doc.txt',
        {},
        'response-content-type=application%2Fjson&response-cache-control=no-store&response-content-disposition=attachment'
      )
      assert.equal(got.status, 200)
      assert.equal(got.headers.get('content-type'), 'application/json')
      assert.equal(got.headers.get('cache-control'), 'no-store')
      assert.equal(got.headers.get('content-disposition'), 'attachment')
    }
  },
  {
    name: 'test_ranged_request_empty_object',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-remp'))
      await client.putObject(b, 'empty.bin', Buffer.alloc(0))
      const res = await client.getObject(b, 'empty.bin', { range: 'bytes=0-0' })
      assertS3Error(res, 416, 'InvalidRange')
    }
  },
  {
    name: 'test_ranged_request_invalid_range',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-rinv'))
      await client.putObject(b, 'r.txt', '0123456789')
      assertS3Error(
        await client.getObject(b, 'r.txt', { range: 'bytes=50-60' }),
        416,
        'InvalidRange'
      )
    }
  },
  {
    name: 'test_ranged_request_response_code',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-r206'))
      await client.putObject(b, 'r.txt', '0123456789')
      const res = await client.getObject(b, 'r.txt', { range: 'bytes=2-5' })
      assert.equal(res.status, 206)
      assert.equal(res.text, '2345')
      assert.equal(res.headers.get('content-range'), 'bytes 2-5/10')
    }
  },
  {
    name: 'test_ranged_big_request_response_code',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-rbig')),
        data = makePatternBuf(256 * 1024, 0x42)
      await client.putObject(b, 'big.bin', data)
      const res = await client.getObject(b, 'big.bin', {
        range: 'bytes=1024-66559'
      })
      assert.equal(res.status, 206)
      assert.equal(res.body.length, 65536)
      assert.equal(res.headers.get('content-range'), 'bytes 1024-66559/262144')
    }
  },
  {
    name: 'test_ranged_request_return_trailing_bytes_response_code',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-rtail'))
      await client.putObject(b, 'r.txt', '0123456789')
      const res = await client.getObject(b, 'r.txt', { range: 'bytes=-4' })
      assert.equal(res.status, 206)
      assert.equal(res.text, '6789')
      assert.equal(res.headers.get('content-range'), 'bytes 6-9/10')
    }
  },
  {
    name: 'test_ranged_request_skip_leading_bytes_response_code',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-rlead'))
      await client.putObject(b, 'r.txt', '0123456789')
      const res = await client.getObject(b, 'r.txt', { range: 'bytes=6-' })
      assert.equal(res.status, 206)
      assert.equal(res.text, '6789')
      assert.equal(res.headers.get('content-range'), 'bytes 6-9/10')
    }
  },
  {
    name: 'test_object_checksum_sha256',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-sha')),
        data = Buffer.from('sha256-verified-payload')
      const bad = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'bad.txt'),
        body: data,
        headers: { 'x-amz-checksum-sha256': sha256Base64('wrong') }
      })
      assertS3Error(bad, 400, 'BadDigest')

      const good = await client.putObject(b, 'good.txt', data, {
        'x-amz-checksum-sha256': sha256Base64(data)
      })
      assert.equal(
        good.headers.get('x-amz-checksum-sha256'),
        sha256Base64(data)
      )
    }
  },
  {
    name: 'test_get_object_attributes',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-attr'))
      await client.putObject(b, 'a.txt', 'attr-body')
      const res = await client.request({
        method: 'GET',
        path: encodeS3Path(b, 'a.txt', 'attributes'),
        headers: { 'x-amz-object-attributes': 'ETag,StorageClass,ObjectSize' }
      })
      assert.equal(res.status, 200)
      assert.equal(xmlTag(res.text, 'ObjectSize'), '9')
      assert.equal(xmlTag(res.text, 'StorageClass'), 'STANDARD')
      assert.ok((xmlTag(res.text, 'ETag') ?? '').length > 0)
    }
  },
  {
    name: 'test_get_checksum_object_attributes',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-cattr')),
        data = 'checksum-attributes',
        digest = sha256Base64(data)
      await client.putObject(b, 'c.txt', data, {
        'x-amz-checksum-sha256': digest
      })
      const res = await client.request({
        method: 'GET',
        path: encodeS3Path(b, 'c.txt', 'attributes'),
        headers: { 'x-amz-object-attributes': 'ETag,Checksum,ObjectSize' }
      })
      assert.equal(res.status, 200)
      assert.equal(xmlTag(res.text, 'ChecksumSHA256'), digest)
      assert.equal(xmlTag(res.text, 'ObjectSize'), String(data.length))
    }
  },
  {
    name: 'test_get_versioned_object_attributes',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-vattr'))
      await client.enableVersioning(b)
      const p1 = await client.putObject(b, 'v.txt', 'first'),
        p2 = await client.putObject(b, 'v.txt', 'second-longer'),
        v1 = p1.headers.get('x-amz-version-id'),
        v2 = p2.headers.get('x-amz-version-id')
      assert.ok(v1 && v2 && v1 !== v2)
      const a1 = await client.request({
        method: 'GET',
        path: encodeS3Path(
          b,
          'v.txt',
          `attributes&versionId=${encodeURIComponent(v1)}`
        ),
        headers: { 'x-amz-object-attributes': 'ObjectSize' }
      })
      assert.equal(a1.status, 200)
      assert.equal(xmlTag(a1.text, 'ObjectSize'), '5')
    }
  },
  {
    name: 'test_get_sse_c_encrypted_object_attributes',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-sattr')),
        key = makeSsecKey()
      await client.putObject(b, 'enc.bin', 'secret-attr-data', ssecHeaders(key))
      const res = await client.request({
        method: 'GET',
        path: encodeS3Path(b, 'enc.bin', 'attributes'),
        headers: { 'x-amz-object-attributes': 'ETag,ObjectSize' }
      })
      assert.equal(res.status, 200)
      assert.equal(xmlTag(res.text, 'ObjectSize'), '16')
    }
  },

  // Object Tagging (10 cases)
  {
    name: 'test_put_obj_with_tags',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-ptag'))
      await client.putObject(b, 't.txt', 'tagged', {
        'x-amz-tagging': 'env=prod&team=core'
      })
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, 't.txt', 'tagging')
      })
      assert.equal(got.status, 200)
      assert.deepEqual(xmlTagAll(got.text, 'Key'), ['env', 'team'])
      assert.deepEqual(xmlTagAll(got.text, 'Value'), ['prod', 'core'])
    }
  },
  {
    name: 'test_get_obj_tagging',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-gtag'))
      await putObjectWithTags(client, b, 't.txt', 'v', [['k1', 'v1']])
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, 't.txt', 'tagging')
      })
      assert.equal(got.status, 200)
      assert.equal(xmlTag(got.text, 'Key'), 'k1')
      assert.equal(xmlTag(got.text, 'Value'), 'v1')
    }
  },
  {
    name: 'test_get_obj_head_tagging',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-htag'))
      await putObjectWithTags(client, b, 't.txt', 'v', [
        ['k1', 'v1'],
        ['k2', 'v2']
      ])
      const head = await client.headObject(b, 't.txt')
      assert.equal(head.status, 200)
      assert.equal(head.headers.get('x-amz-tagging-count'), '2')
    }
  },
  {
    name: 'test_put_modify_tags',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-mtag'))
      await putObjectWithTags(client, b, 't.txt', 'v', [['old', '1']])
      await putObjectWithTags(client, b, 't.txt', 'v', [['new', '2']])
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, 't.txt', 'tagging')
      })
      assert.deepEqual(xmlTagAll(got.text, 'Key'), ['new'])
      assert.deepEqual(xmlTagAll(got.text, 'Value'), ['2'])
    }
  },
  {
    name: 'test_put_delete_tags',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-dtag'))
      await putObjectWithTags(client, b, 't.txt', 'v', [['k', 'v']])
      assert.equal(
        (
          await client.request({
            method: 'DELETE',
            path: encodeS3Path(b, 't.txt', 'tagging')
          })
        ).status,
        204
      )
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, 't.txt', 'tagging')
      })
      assert.equal(got.status, 200)
      assert.deepEqual(xmlTagAll(got.text, 'Key'), [])
    }
  },
  {
    name: 'test_put_max_tags',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-maxt')),
        tags = Array.from({ length: 10 }, (_, i) => [`k${i}`, `v${i}`])
      await client.putObject(b, 't.txt', 'v', {
        'x-amz-tagging': tags.map(([k, v]) => `${k}=${v}`).join('&')
      })
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, 't.txt', 'tagging')
      })
      assert.equal(xmlTagAll(got.text, 'Tag').length, 10)
    }
  },
  {
    name: 'test_put_max_kvsize_tags',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-maxkv')),
        max_k = 'k'.repeat(128),
        max_v = 'v'.repeat(256)
      await putObjectWithTags(client, b, 't.txt', 'v', [[max_k, max_v]])
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, 't.txt', 'tagging')
      })
      assert.equal(xmlTag(got.text, 'Key'), max_k)
      assert.equal(xmlTag(got.text, 'Value'), max_v)
    }
  },
  {
    name: 'test_put_excess_tags',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-exct')),
        hdr_tags = Array.from({ length: 11 }, (_, i) => `k${i}=v${i}`).join('&')
      const res_hdr = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 't.txt'),
        body: 'v',
        headers: { 'x-amz-tagging': hdr_tags }
      })
      assertS3Error(res_hdr, 400, 'InvalidTag')

      await client.putObject(b, 't2.txt', 'v')
      const xml_51 =
        '<Tagging><TagSet>' +
        Array.from(
          { length: 51 },
          (_, i) => `<Tag><Key>k${i}</Key><Value>v${i}</Value></Tag>`
        ).join('') +
        '</TagSet></Tagging>'
      const res_xml = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 't2.txt', 'tagging'),
        body: xml_51
      })
      assertS3Error(res_xml, 400, 'InvalidTag')
    }
  },
  {
    name: 'test_put_excess_key_tags',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-exck'))
      await client.putObject(b, 't.txt', 'v')
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 't.txt', 'tagging'),
        body: `<Tagging><TagSet><Tag><Key>${'k'.repeat(129)}</Key><Value>v</Value></Tag></TagSet></Tagging>`
      })
      assertS3Error(res, 400, 'InvalidTag')
    }
  },
  {
    name: 'test_put_excess_val_tags',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-excv'))
      await client.putObject(b, 't.txt', 'v')
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 't.txt', 'tagging'),
        body: `<Tagging><TagSet><Tag><Key>k</Key><Value>${'v'.repeat(257)}</Value></Tag></TagSet></Tagging>`
      })
      assertS3Error(res, 400, 'InvalidTag')
    }
  },
  {
    name: 'test_delete_tags_obj_public',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-dpub'))
      await putObjectWithTags(client, b, 'pub.txt', 'open', [['k', 'v']])
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'policy'),
        body: JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: '*',
              Action: ['s3:GetObject', 's3:DeleteObjectTagging'],
              Resource: `arn:aws:s3:::${b}/*`
            }
          ]
        })
      })
      // AnyDB rejects anonymous DELETE ?tagging while permitting authenticated cleanup.
      const anon_del = await client.request({
        method: 'DELETE',
        path: encodeS3Path(b, 'pub.txt', 'tagging'),
        signed: false
      })
      assertS3Error(anon_del, 403, 'AccessDenied')

      const signed_del = await client.request({
        method: 'DELETE',
        path: encodeS3Path(b, 'pub.txt', 'tagging')
      })
      assert.equal(signed_del.status, 204)
    }
  },

  // SSE-C single-object & encryption header conflicts (11 cases)
  {
    name: 'test_encryption_sse_c_present',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-secp')),
        key = makeSsecKey()
      await client.putObject(b, 's.bin', 'secret-payload', ssecHeaders(key))
      const got = await client.getObject(b, 's.bin', ssecHeaders(key))
      assert.equal(got.status, 200)
      assert.equal(got.text, 'secret-payload')
    }
  },
  {
    name: 'test_encryption_sse_c_method_head',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-sech')),
        key = makeSsecKey()
      await client.putObject(b, 's.bin', 'head-secret', ssecHeaders(key))
      assert.equal((await client.headObject(b, 's.bin')).status, 400)
      const ok = await client.headObject(b, 's.bin', ssecHeaders(key))
      assert.equal(ok.status, 200)
      assert.equal(
        ok.headers.get('x-amz-server-side-encryption-customer-algorithm'),
        'AES256'
      )
    }
  },
  {
    name: 'test_encryption_sse_c_other_key',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-seco')),
        k1 = makeSsecKey(1),
        k2 = makeSsecKey(2)
      await client.putObject(b, 's.bin', 'data', ssecHeaders(k1))
      assertS3Error(
        await client.getObject(b, 's.bin', ssecHeaders(k2)),
        403,
        'AccessDenied'
      )
    }
  },
  {
    name: 'test_encryption_sse_c_no_key',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-secnk')),
        k = makeSsecKey()
      await client.putObject(b, 's.bin', 'data', ssecHeaders(k))
      assertS3Error(await client.getObject(b, 's.bin'), 400, 'InvalidRequest')
    }
  },
  {
    name: 'test_encryption_sse_c_no_md5',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-secnm')),
        k = makeSsecKey()
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 's.bin'),
        body: 'data',
        headers: {
          'x-amz-server-side-encryption-customer-algorithm': 'AES256',
          'x-amz-server-side-encryption-customer-key': k.key_b64
        }
      })
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },
  {
    name: 'test_encryption_key_no_sse_c',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-seckn')),
        k = makeSsecKey()
      await client.putObject(b, 'plain.txt', 'plain')
      const res = await client.getObject(b, 'plain.txt', ssecHeaders(k))
      assertS3Error(res, 400, 'InvalidRequest')
    }
  },
  {
    name: 'test_encryption_sse_c_invalid_md5',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-secim')),
        k1 = makeSsecKey(3),
        k2 = makeSsecKey(4)
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 's.bin'),
        body: 'data',
        headers: {
          'x-amz-server-side-encryption-customer-algorithm': 'AES256',
          'x-amz-server-side-encryption-customer-key': k1.key_b64,
          'x-amz-server-side-encryption-customer-key-md5': k2.key_md5
        }
      })
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },
  {
    name: 'test_put_obj_enc_conflict_c_s3',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-ecs3')),
        k = makeSsecKey()
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'x.bin'),
        body: 'data',
        headers: {
          ...ssecHeaders(k),
          'x-amz-server-side-encryption': 'AES256'
        }
      })
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },
  {
    name: 'test_put_obj_enc_conflict_c_kms',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-eckms')),
        k = makeSsecKey()
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'x.bin'),
        body: 'data',
        headers: {
          ...ssecHeaders(k),
          'x-amz-server-side-encryption': 'aws:kms'
        }
      })
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },
  {
    name: 'test_put_obj_enc_conflict_s3_kms',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-es3k'))
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'x.bin'),
        body: 'data',
        headers: {
          'x-amz-server-side-encryption': 'AES256',
          'x-amz-server-side-encryption-aws-kms-key-id': 'alias/test'
        }
      })
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },
  {
    name: 'test_put_obj_enc_conflict_bad_enc_kms',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-ebad'))
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'x.bin'),
        body: 'data',
        headers: {
          'x-amz-server-side-encryption': 'INVALID_ALG'
        }
      })
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },

  // Conditional GET & PUT (20 cases)
  {
    name: 'test_get_object_ifmatch_good',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-gimg')),
        put = await client.putObject(b, 'k.txt', 'hello')
      const res = await client.getObject(b, 'k.txt', {
        'if-match': put.headers.get('etag')
      })
      assert.equal(res.status, 200)
      assert.equal(res.text, 'hello')
    }
  },
  {
    name: 'test_get_object_ifmatch_failed',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-gimf'))
      await client.putObject(b, 'k.txt', 'hello')
      assertS3Error(
        await client.getObject(b, 'k.txt', { 'if-match': '"deadbeef"' }),
        412,
        'PreconditionFailed'
      )
    }
  },
  {
    name: 'test_get_object_ifnonematch_good',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-ginmg'))
      await client.putObject(b, 'k.txt', 'hello')
      const res = await client.getObject(b, 'k.txt', {
        'if-none-match': '"different"'
      })
      assert.equal(res.status, 200)
      assert.equal(res.text, 'hello')
    }
  },
  {
    name: 'test_get_object_ifnonematch_failed',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-ginmf')),
        put = await client.putObject(b, 'k.txt', 'hello')
      const res = await client.getObject(b, 'k.txt', {
        'if-none-match': put.headers.get('etag')
      })
      assert.equal(res.status, 304)
    }
  },
  {
    name: 'test_get_object_ifmodifiedsince_good',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-gimsg'))
      await client.putObject(b, 'k.txt', 'hello')
      const head = await client.headObject(b, 'k.txt'),
        lm = Date.parse(head.headers.get('last-modified')),
        past = new Date(lm - 60_000).toUTCString()
      const res = await client.getObject(b, 'k.txt', {
        'if-modified-since': past
      })
      assert.equal(res.status, 200)
    }
  },
  {
    name: 'test_get_object_ifmodifiedsince_failed',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-gimsf'))
      await client.putObject(b, 'k.txt', 'hello')
      const head = await client.headObject(b, 'k.txt'),
        lm = Date.parse(head.headers.get('last-modified')),
        future = new Date(lm + 60_000).toUTCString()
      const res = await client.getObject(b, 'k.txt', {
        'if-modified-since': future
      })
      assert.equal(res.status, 304)
    }
  },
  {
    name: 'test_get_object_ifunmodifiedsince_good',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-giusg'))
      await client.putObject(b, 'k.txt', 'hello')
      const head = await client.headObject(b, 'k.txt'),
        lm = Date.parse(head.headers.get('last-modified')),
        future = new Date(lm + 60_000).toUTCString()
      const res = await client.getObject(b, 'k.txt', {
        'if-unmodified-since': future
      })
      assert.equal(res.status, 200)
    }
  },
  {
    name: 'test_get_object_ifunmodifiedsince_failed',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-giusf'))
      await client.putObject(b, 'k.txt', 'hello')
      const head = await client.headObject(b, 'k.txt'),
        lm = Date.parse(head.headers.get('last-modified')),
        past = new Date(lm - 60_000).toUTCString()
      assertS3Error(
        await client.getObject(b, 'k.txt', { 'if-unmodified-since': past }),
        412,
        'PreconditionFailed'
      )
    }
  },
  {
    name: 'test_put_object_ifmatch_good',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-pimg')),
        put = await client.putObject(b, 'k.txt', 'v1')
      const res = await client.putObject(b, 'k.txt', 'v2', {
        'if-match': put.headers.get('etag')
      })
      assert.equal(res.status, 200)
      assert.equal((await client.getObject(b, 'k.txt')).text, 'v2')
    }
  },
  {
    name: 'test_put_object_ifmatch_failed',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-pimf'))
      await client.putObject(b, 'k.txt', 'v1')
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt'),
        body: 'v2',
        headers: { 'if-match': '"deadbeef"' }
      })
      assertS3Error(res, 412, 'PreconditionFailed')
    }
  },
  {
    name: 'test_put_object_ifmatch_nonexisted_failed',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-pimne'))
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'missing.txt'),
        body: 'v1',
        headers: { 'if-match': '"deadbeef"' }
      })
      assertS3Error(res, 412, 'PreconditionFailed')
    }
  },
  {
    name: 'test_put_object_ifmatch_overwrite_existed_good',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-pimow')),
        put = await client.putObject(b, 'k.txt', 'v1')
      await client.putObject(b, 'k.txt', 'v2', {
        'if-match': stripQuotes(put.headers.get('etag'))
      })
      assert.equal((await client.getObject(b, 'k.txt')).text, 'v2')
    }
  },
  {
    name: 'test_put_object_ifnonmatch_good',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-pinmg'))
      await client.putObject(b, 'k.txt', 'v1')
      await client.putObject(b, 'k.txt', 'v2', {
        'if-none-match': '"other-etag"'
      })
      assert.equal((await client.getObject(b, 'k.txt')).text, 'v2')
    }
  },
  {
    name: 'test_put_object_ifnonmatch_failed',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-pinmf')),
        put = await client.putObject(b, 'k.txt', 'v1')
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt'),
        body: 'v2',
        headers: { 'if-none-match': put.headers.get('etag') }
      })
      assertS3Error(res, 412, 'PreconditionFailed')
    }
  },
  {
    name: 'test_put_object_ifnonmatch_nonexisted_good',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-pinmne'))
      await client.putObject(b, 'k.txt', 'created', { 'if-none-match': '*' })
      assert.equal((await client.getObject(b, 'k.txt')).text, 'created')
    }
  },
  {
    name: 'test_put_object_ifnonmatch_overwrite_existed_failed',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-pinmow'))
      await client.putObject(b, 'k.txt', 'v1')
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt'),
        body: 'v2',
        headers: { 'if-none-match': '*' }
      })
      assertS3Error(res, 412, 'PreconditionFailed')
    }
  },
  {
    name: 'test_put_object_if_match',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-pimall')),
        p1 = await client.putObject(b, 'k.txt', 'v1', {
          'if-none-match': '*'
        })
      const p2 = await client.putObject(b, 'k.txt', 'v2', {
        'if-match': p1.headers.get('etag')
      })
      assert.equal(p2.status, 200)
      assertS3Error(
        await client.request({
          method: 'PUT',
          path: encodeS3Path(b, 'k.txt'),
          body: 'v3',
          headers: { 'if-match': p1.headers.get('etag') }
        }),
        412,
        'PreconditionFailed'
      )
    }
  },
  {
    name: 'test_put_current_object_if_match',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-pcim'))
      await client.enableVersioning(b)
      const p1 = await client.putObject(b, 'k.txt', 'v1'),
        p2 = await client.putObject(b, 'k.txt', 'v2')
      assertS3Error(
        await client.request({
          method: 'PUT',
          path: encodeS3Path(b, 'k.txt'),
          body: 'v3',
          headers: { 'if-match': p1.headers.get('etag') }
        }),
        412,
        'PreconditionFailed'
      )
      await client.putObject(b, 'k.txt', 'v3', {
        'if-match': p2.headers.get('etag')
      })
    }
  },
  {
    name: 'test_put_current_object_if_none_match',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-pcinm'))
      await client.enableVersioning(b)
      await client.putObject(b, 'k.txt', 'v1')
      assertS3Error(
        await client.request({
          method: 'PUT',
          path: encodeS3Path(b, 'k.txt'),
          body: 'v2',
          headers: { 'if-none-match': '*' }
        }),
        412,
        'PreconditionFailed'
      )
      assert.equal((await client.deleteObject(b, 'k.txt')).status, 204)
      await client.putObject(b, 'k.txt', 'recreated', {
        'if-none-match': '*'
      })
      assert.equal((await client.getObject(b, 'k.txt')).text, 'recreated')
    }
  },

  // Multi-object delete (4 cases)
  {
    name: 'test_multi_object_delete',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-mdel'))
      for (const k of ['k1', 'k2', 'k3']) await client.putObject(b, k, k)
      const res = await postDeleteObjects(client, b, [
        { key: 'k1' },
        { key: 'k2' }
      ])
      assert.equal(res.status, 200)
      assert.equal(xmlTagAll(res.text, 'Deleted').length, 2)
      assert.equal((await client.getObject(b, 'k1')).status, 404)
      assert.equal((await client.getObject(b, 'k3')).status, 200)
    }
  },
  {
    name: 'test_multi_objectv2_delete',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-m2del'))
      for (const k of ['a', 'b']) await client.putObject(b, k, k)
      const res = await postDeleteObjects(client, b, [
        { key: 'a' },
        { key: 'missing' }
      ])
      assert.equal(res.status, 200)
      assert.equal(xmlTagAll(res.text, 'Deleted').length, 2)
      const list = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'list-type=2')
      })
      assert.deepEqual(xmlTagAll(list.text, 'Key'), ['b'])
    }
  },
  {
    name: 'test_multi_object_delete_key_limit',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-mdlim')),
        items_1001 = Array.from({ length: 1001 }, (_, i) => ({
          key: `k-${i}`
        }))
      assertS3Error(
        await postDeleteObjects(client, b, items_1001),
        400,
        'MalformedXML'
      )
      const items_1000 = items_1001.slice(0, 1000)
      const ok = await postDeleteObjects(client, b, items_1000)
      assert.equal(ok.status, 200)
      assert.equal(xmlTagAll(ok.text, 'Deleted').length, 1000)
    }
  },
  {
    name: 'test_multi_objectv2_delete_key_limit',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-m2dlim')),
        items_1001 = Array.from({ length: 1001 }, (_, i) => ({
          key: `k-${i}`
        }))
      assertS3Error(
        await postDeleteObjects(client, b, items_1001),
        400,
        'MalformedXML'
      )
    }
  },

  // Object copy & conditional copy & SSE-C copy (19 cases)
  {
    name: 'test_object_copy_zero_size',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-cpz'))
      await client.putObject(b, 'src', Buffer.alloc(0))
      const cp = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'dst'),
        headers: { 'x-amz-copy-source': `/${b}/src` }
      })
      assert.equal(cp.status, 200)
      assert.equal((await client.getObject(b, 'dst')).body.length, 0)
    }
  },
  {
    name: 'test_object_copy_same_bucket',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-cps'))
      await client.putObject(b, 'src.txt', 'copy-same')
      const cp = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'dst.txt'),
        headers: { 'x-amz-copy-source': `/${b}/src.txt` }
      })
      assert.equal(cp.status, 200)
      assert.equal((await client.getObject(b, 'dst.txt')).text, 'copy-same')
    }
  },
  {
    name: 'test_object_copy_diff_bucket',
    run: async (client) => {
      const b1 = await client.createBucket(client.uniqueBucket('o-cpd1')),
        b2 = await client.createBucket(client.uniqueBucket('o-cpd2'))
      await client.putObject(b1, 'src.txt', 'cross-bucket')
      const cp = await client.request({
        method: 'PUT',
        path: encodeS3Path(b2, 'dst.txt'),
        headers: { 'x-amz-copy-source': `/${b1}/src.txt` }
      })
      assert.equal(cp.status, 200)
      assert.equal((await client.getObject(b2, 'dst.txt')).text, 'cross-bucket')
    }
  },
  {
    name: 'test_object_copy_to_itself',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-cpself'))
      await client.putObject(b, 'self.txt', 'self-body', {
        'x-amz-meta-x': '1'
      })
      const cp = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'self.txt'),
        headers: {
          'x-amz-copy-source': `/${b}/self.txt`,
          'x-amz-metadata-directive': 'REPLACE',
          'x-amz-meta-x': '2'
        }
      })
      assert.equal(cp.status, 200)
      const got = await client.getObject(b, 'self.txt')
      assert.equal(got.text, 'self-body')
      assert.equal(got.headers.get('x-amz-meta-x'), '2')
    }
  },
  {
    name: 'test_object_copy_to_itself_with_metadata',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-cpsm'))
      await client.putObject(b, 'self.txt', 'payload', {
        'content-type': 'text/plain',
        'x-amz-meta-orig': 'keep'
      })
      const cp = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'self.txt'),
        headers: {
          'x-amz-copy-source': `/${b}/self.txt`,
          'x-amz-metadata-directive': 'REPLACE',
          'content-type': 'application/octet-stream',
          'x-amz-meta-updated': 'yes'
        }
      })
      assert.equal(cp.status, 200)
      const head = await client.headObject(b, 'self.txt')
      assert.equal(head.headers.get('content-type'), 'application/octet-stream')
      assert.equal(head.headers.get('x-amz-meta-orig'), null)
      assert.equal(head.headers.get('x-amz-meta-updated'), 'yes')
    }
  },
  {
    name: 'test_object_copy_retaining_metadata',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-cpret'))
      await client.putObject(b, 'src.txt', 'payload', {
        'content-type': 'text/csv',
        'x-amz-meta-keep': 'yes'
      })
      const cp = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'dst.txt'),
        headers: {
          'x-amz-copy-source': `/${b}/src.txt`,
          'x-amz-metadata-directive': 'COPY'
        }
      })
      assert.equal(cp.status, 200)
      const head = await client.headObject(b, 'dst.txt')
      assert.equal(head.headers.get('content-type'), 'text/csv')
      assert.equal(head.headers.get('x-amz-meta-keep'), 'yes')
    }
  },
  {
    name: 'test_object_copy_replacing_metadata',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-cprep'))
      await client.putObject(b, 'src.txt', 'payload', {
        'x-amz-meta-old': 'a'
      })
      const cp = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'dst.txt'),
        headers: {
          'x-amz-copy-source': `/${b}/src.txt`,
          'x-amz-metadata-directive': 'REPLACE',
          'x-amz-meta-new': 'b'
        }
      })
      assert.equal(cp.status, 200)
      const head = await client.headObject(b, 'dst.txt')
      assert.equal(head.headers.get('x-amz-meta-old'), null)
      assert.equal(head.headers.get('x-amz-meta-new'), 'b')
    }
  },
  {
    name: 'test_object_copy_verify_contenttype',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-cpct'))
      await client.putObject(b, 'src.json', '{"a":1}', {
        'content-type': 'application/json'
      })
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'dst.json'),
        headers: { 'x-amz-copy-source': `/${b}/src.json` }
      })
      assert.equal(
        (await client.headObject(b, 'dst.json')).headers.get('content-type'),
        'application/json'
      )
    }
  },
  {
    name: 'test_object_copy_bucket_not_found',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-cpbnf'))
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'dst.txt'),
        headers: {
          'x-amz-copy-source': `/${client.uniqueBucket('no-such')}/src.txt`
        }
      })
      assertS3Error(res, 404, 'NoSuchBucket')
    }
  },
  {
    name: 'test_object_copy_key_not_found',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-cpknf'))
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'dst.txt'),
        headers: { 'x-amz-copy-source': `/${b}/missing.txt` }
      })
      assertS3Error(res, 404, 'NoSuchKey')
    }
  },
  {
    name: 'test_object_copy_16m',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-cp16m')),
        payload = makePatternBuf(16 * MIB, 0x5a)
      await client.putObject(b, 'src16m.bin', payload)
      const cp = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'dst16m.bin'),
        headers: { 'x-amz-copy-source': `/${b}/src16m.bin` }
      })
      assert.equal(cp.status, 200)
      const got = await client.getObject(b, 'dst16m.bin')
      assert.equal(got.status, 200)
      assert.equal(Buffer.compare(got.body, payload), 0)
    }
  },
  {
    name: 'test_object_copy_versioned_bucket',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-cpver'))
      await client.enableVersioning(b)
      const p1 = await client.putObject(b, 'src.txt', 'v1')
      await client.putObject(b, 'src.txt', 'v2')
      const v1 = p1.headers.get('x-amz-version-id')
      const cp = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'dst.txt'),
        headers: {
          'x-amz-copy-source': `/${b}/src.txt?versionId=${encodeURIComponent(v1)}`
        }
      })
      assert.equal(cp.status, 200)
      assert.equal((await client.getObject(b, 'dst.txt')).text, 'v1')
    }
  },
  {
    name: 'test_object_copy_versioned_url_encoding',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-cpvurl'))
      await client.enableVersioning(b)
      const key = 'dir/sub file+1.txt',
        p1 = await client.putObject(b, key, 'encoded-v1')
      await client.putObject(b, key, 'encoded-v2')
      const v1 = p1.headers.get('x-amz-version-id')
      const cp = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'dst.txt'),
        headers: {
          'x-amz-copy-source':
            encodeS3Path(b, key) + `?versionId=${encodeURIComponent(v1)}`
        }
      })
      assert.equal(cp.status, 200)
      assert.equal((await client.getObject(b, 'dst.txt')).text, 'encoded-v1')
    }
  },
  {
    name: 'test_copy_object_ifmatch_good',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-cpimg')),
        put = await client.putObject(b, 'src.txt', 'data')
      const cp = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'dst.txt'),
        headers: {
          'x-amz-copy-source': `/${b}/src.txt`,
          'x-amz-copy-source-if-match': put.headers.get('etag')
        }
      })
      assert.equal(cp.status, 200)
    }
  },
  {
    name: 'test_copy_object_ifmatch_failed',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-cpimf'))
      await client.putObject(b, 'src.txt', 'data')
      const cp = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'dst.txt'),
        headers: {
          'x-amz-copy-source': `/${b}/src.txt`,
          'x-amz-copy-source-if-match': '"deadbeef"'
        }
      })
      assertS3Error(cp, 412, 'PreconditionFailed')
    }
  },
  {
    name: 'test_copy_object_ifnonematch_good',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-cpinmg'))
      await client.putObject(b, 'src.txt', 'data')
      const cp = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'dst.txt'),
        headers: {
          'x-amz-copy-source': `/${b}/src.txt`,
          'x-amz-copy-source-if-none-match': '"deadbeef"'
        }
      })
      assert.equal(cp.status, 200)
    }
  },
  {
    name: 'test_copy_object_ifnonematch_failed',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-cpinmf')),
        put = await client.putObject(b, 'src.txt', 'data')
      const cp = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'dst.txt'),
        headers: {
          'x-amz-copy-source': `/${b}/src.txt`,
          'x-amz-copy-source-if-none-match': put.headers.get('etag')
        }
      })
      assertS3Error(cp, 412, 'PreconditionFailed')
    }
  },
  {
    name: 'test_copy_enc',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-cpenc')),
        k1 = makeSsecKey(11),
        k2 = makeSsecKey(22)
      await client.putObject(b, 'src.bin', 'secret-copy', ssecHeaders(k1))
      const cp = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'dst.bin'),
        headers: {
          'x-amz-copy-source': `/${b}/src.bin`,
          ...ssecHeaders(k1, true),
          ...ssecHeaders(k2, false)
        }
      })
      assert.equal(cp.status, 200)
      assert.equal(
        (await client.getObject(b, 'dst.bin', ssecHeaders(k2))).text,
        'secret-copy'
      )
    }
  },
  {
    name: 'test_copy_part_enc',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-cppenc')),
        k1 = makeSsecKey(33),
        k2 = makeSsecKey(44)
      await client.putObject(b, 'src.bin', '0123456789abcdef', ssecHeaders(k1))
      const { upload_id } = await client.createMultipartUpload(
        b,
        'dst-mp.bin',
        ssecHeaders(k2)
      )
      const p1 = await client.request({
        method: 'PUT',
        path: encodeS3Path(
          b,
          'dst-mp.bin',
          `partNumber=1&uploadId=${encodeURIComponent(upload_id)}`
        ),
        headers: {
          'x-amz-copy-source': `/${b}/src.bin`,
          'x-amz-copy-source-range': 'bytes=4-11',
          ...ssecHeaders(k1, true),
          ...ssecHeaders(k2, false)
        }
      })
      assert.equal(p1.status, 200)
      const etag1 = xmlTag(p1.text, 'ETag')
      assert.ok(etag1)
      const comp = await client.completeMultipartUpload(
        b,
        'dst-mp.bin',
        upload_id,
        [{ part_number: 1, etag: etag1 }]
      )
      assert.equal(comp.status, 200)
      assert.equal(
        (await client.getObject(b, 'dst-mp.bin', ssecHeaders(k2))).text,
        '456789ab'
      )
    }
  },

  // Versioning (18 cases)
  {
    name: 'test_versioning_bucket_create_suspend',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-vcs'))
      await client.enableVersioning(b)
      let ver = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'versioning')
      })
      assert.equal(xmlTag(ver.text, 'Status'), 'Enabled')
      await client.suspendVersioning(b)
      ver = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'versioning')
      })
      assert.equal(xmlTag(ver.text, 'Status'), 'Suspended')
    }
  },
  {
    name: 'test_versioning_bucket_atomic_upload_return_version_id',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-varvid'))
      await client.enableVersioning(b)
      const puts = await Promise.all(
        Array.from({ length: 4 }, (_, i) =>
          client.putObject(b, 'race.txt', `v-${i}`)
        )
      )
      const vids = new Set(puts.map((p) => p.headers.get('x-amz-version-id')))
      assert.equal(vids.size, 4)
    }
  },
  {
    name: 'test_versioning_obj_create_read_remove',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-vcrr'))
      await client.enableVersioning(b)
      const p1 = await client.putObject(b, 'k.txt', 'v1'),
        v1 = p1.headers.get('x-amz-version-id')
      assert.equal((await client.getObject(b, 'k.txt')).text, 'v1')
      const del = await client.deleteObject(b, 'k.txt')
      assert.equal(del.status, 204)
      assert.equal(del.headers.get('x-amz-delete-marker'), 'true')
      assert.equal((await client.getObject(b, 'k.txt')).status, 404)
      assert.equal(
        (
          await client.getObject(
            b,
            'k.txt',
            {},
            `versionId=${encodeURIComponent(v1)}`
          )
        ).text,
        'v1'
      )
    }
  },
  {
    name: 'test_versioning_obj_create_read_remove_head',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-vcrrh'))
      await client.enableVersioning(b)
      const p1 = await client.putObject(b, 'k.txt', 'v1'),
        v1 = p1.headers.get('x-amz-version-id')
      assert.equal(
        (await client.headObject(b, 'k.txt')).headers.get('x-amz-version-id'),
        v1
      )
      const dm = await client.deleteObject(b, 'k.txt'),
        dm_vid = dm.headers.get('x-amz-version-id')
      assert.equal((await client.headObject(b, 'k.txt')).status, 404)
      assert.equal(
        (
          await client.headObject(
            b,
            'k.txt',
            {},
            `versionId=${encodeURIComponent(dm_vid)}`
          )
        ).status,
        405
      )
    }
  },
  {
    name: 'test_versioning_obj_create_versions_remove_all',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-vrmall'))
      await client.enableVersioning(b)
      await client.putObject(b, 'k.txt', '1')
      await client.putObject(b, 'k.txt', '2')
      await client.deleteObject(b, 'k.txt')
      const list = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'versions')
      })
      const items = [
        ...xmlTagAll(list.text, 'Version'),
        ...xmlTagAll(list.text, 'DeleteMarker')
      ]
      for (const block of items) {
        const vid = xmlTag(block, 'VersionId')
        assert.equal(
          (
            await client.deleteObject(
              b,
              'k.txt',
              {},
              `versionId=${encodeURIComponent(vid)}`
            )
          ).status,
          204
        )
      }
      const after = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'versions')
      })
      assert.equal(xmlTagAll(after.text, 'Version').length, 0)
      assert.equal(xmlTagAll(after.text, 'DeleteMarker').length, 0)
    }
  },
  {
    name: 'test_versioning_obj_create_versions_remove_special_names',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-vsp'))
      await client.enableVersioning(b)
      for (const key of ['a b.txt', 'c+d.txt', '_under/score.txt']) {
        const p1 = await client.putObject(b, key, 'v1'),
          v1 = p1.headers.get('x-amz-version-id')
        assert.equal(
          (
            await client.deleteObject(
              b,
              key,
              {},
              `versionId=${encodeURIComponent(v1)}`
            )
          ).status,
          204
        )
      }
    }
  },
  {
    name: 'test_versioning_obj_list_marker',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-vlistm'))
      await client.enableVersioning(b)
      await client.putObject(b, 'k1', '1a')
      await client.putObject(b, 'k1', '1b')
      await client.putObject(b, 'k2', '2a')
      const p1 = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'versions&max-keys=2')
      })
      assert.equal(p1.status, 200)
      assert.equal(xmlTag(p1.text, 'IsTruncated'), 'true')
      const nkm = xmlTag(p1.text, 'NextKeyMarker'),
        nvm = xmlTag(p1.text, 'NextVersionIdMarker')
      const p2 = await client.request({
        method: 'GET',
        path: encodeS3Path(
          b,
          undefined,
          `versions&key-marker=${encodeURIComponent(nkm)}&version-id-marker=${encodeURIComponent(nvm)}`
        )
      })
      assert.equal(p2.status, 200)
      assert.equal(
        xmlTagAll(p1.text, 'Version').length +
          xmlTagAll(p2.text, 'Version').length,
        3
      )
    }
  },
  {
    name: 'test_versioning_obj_plain_null_version_overwrite',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-vnull1'))
      await client.putObject(b, 'k.txt', 'plain-null')
      await client.enableVersioning(b)
      await client.putObject(b, 'k.txt', 'versioned')
      assert.equal(
        (await client.getObject(b, 'k.txt', {}, 'versionId=null')).text,
        'plain-null'
      )
      assert.equal((await client.getObject(b, 'k.txt')).text, 'versioned')
    }
  },
  {
    name: 'test_versioning_obj_plain_null_version_overwrite_suspended',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-vnull2'))
      await client.putObject(b, 'k.txt', 'plain-1')
      await client.enableVersioning(b)
      await client.suspendVersioning(b)
      await client.putObject(b, 'k.txt', 'null-2')
      assert.equal(
        (await client.getObject(b, 'k.txt', {}, 'versionId=null')).text,
        'null-2'
      )
    }
  },
  {
    name: 'test_versioning_obj_plain_null_version_removal',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-vnull3'))
      await client.putObject(b, 'k.txt', 'plain')
      await client.enableVersioning(b)
      assert.equal(
        (await client.deleteObject(b, 'k.txt', {}, 'versionId=null')).status,
        204
      )
      assert.equal((await client.getObject(b, 'k.txt')).status, 404)
    }
  },
  {
    name: 'test_versioning_obj_suspend_versions',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-vsusp'))
      await client.enableVersioning(b)
      const p1 = await client.putObject(b, 'k.txt', 'v1'),
        v1 = p1.headers.get('x-amz-version-id')
      await client.suspendVersioning(b)
      const p2 = await client.putObject(b, 'k.txt', 'suspended-null')
      assert.equal(p2.headers.get('x-amz-version-id'), null)
      assert.equal(
        (
          await client.getObject(
            b,
            'k.txt',
            {},
            `versionId=${encodeURIComponent(v1)}`
          )
        ).text,
        'v1'
      )
    }
  },
  {
    name: 'test_versioning_multi_object_delete',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-vmdel'))
      await client.enableVersioning(b)
      const p1 = await client.putObject(b, 'k.txt', 'v1'),
        p2 = await client.putObject(b, 'k.txt', 'v2'),
        v1 = p1.headers.get('x-amz-version-id'),
        v2 = p2.headers.get('x-amz-version-id')
      const res = await postDeleteObjects(client, b, [
        { key: 'k.txt', versionId: v1 },
        { key: 'k.txt', versionId: v2 }
      ])
      assert.equal(res.status, 200)
      assert.equal(xmlTagAll(res.text, 'Deleted').length, 2)
      assert.equal((await client.getObject(b, 'k.txt')).status, 404)
    }
  },
  {
    name: 'test_versioning_multi_object_delete_with_marker',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-vmdelm'))
      await client.enableVersioning(b)
      await client.putObject(b, 'k.txt', 'v1')
      const dm = await client.deleteObject(b, 'k.txt'),
        dm_vid = dm.headers.get('x-amz-version-id')
      const res = await postDeleteObjects(client, b, [
        { key: 'k.txt', versionId: dm_vid }
      ])
      assert.equal(res.status, 200)
      assert.equal((await client.getObject(b, 'k.txt')).text, 'v1')
    }
  },
  {
    name: 'test_versioning_multi_object_delete_with_marker_create',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-vmdelmc'))
      await client.enableVersioning(b)
      await client.putObject(b, 'k.txt', 'v1')
      const res = await postDeleteObjects(client, b, [{ key: 'k.txt' }])
      assert.equal(res.status, 200)
      assert.equal(xmlTag(res.text, 'DeleteMarker'), 'true')
      assert.equal((await client.getObject(b, 'k.txt')).status, 404)
    }
  },
  {
    name: 'test_versioned_concurrent_object_create_and_remove',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-vconcr'))
      await client.enableVersioning(b)
      await Promise.all([
        client.putObject(b, 'k.txt', 'a'),
        client.putObject(b, 'k.txt', 'b'),
        client.deleteObject(b, 'k.txt')
      ])
      const list = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'versions')
      })
      assert.equal(list.status, 200)
    }
  },
  {
    name: 'test_versioned_concurrent_object_create_concurrent_remove',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-vconcrr'))
      await client.enableVersioning(b)
      await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          i % 2 === 0
            ? client.putObject(b, 'k.txt', `v-${i}`)
            : client.deleteObject(b, 'k.txt')
        )
      )
      const list = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'versions')
      })
      assert.equal(list.status, 200)
      assert.ok(xmlTagAll(list.text, 'Version').length >= 1)
    }
  },
  {
    name: 'test_versioning_concurrent_multi_object_delete',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-vcm'))
      await client.enableVersioning(b)
      const p1 = await client.putObject(b, 'a.txt', '1'),
        p2 = await client.putObject(b, 'b.txt', '2')
      const results = await Promise.all([
        postDeleteObjects(client, b, [
          { key: 'a.txt', versionId: p1.headers.get('x-amz-version-id') }
        ]),
        postDeleteObjects(client, b, [
          { key: 'b.txt', versionId: p2.headers.get('x-amz-version-id') }
        ])
      ])
      for (const r of results) assert.equal(r.status, 200)
    }
  },
  {
    name: 'test_versioning_copy_obj_version',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-vcp'))
      await client.enableVersioning(b)
      const p1 = await client.putObject(b, 'src.txt', 'old')
      await client.putObject(b, 'src.txt', 'new')
      const v1 = p1.headers.get('x-amz-version-id')
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'dst.txt'),
        headers: {
          'x-amz-copy-source': `/${b}/src.txt?versionId=${encodeURIComponent(v1)}`
        }
      })
      assert.equal((await client.getObject(b, 'dst.txt')).text, 'old')
    }
  },
  {
    name: 'test_versioning_obj_suspended_copy',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-vsuscp'))
      await client.enableVersioning(b)
      await client.suspendVersioning(b)
      await client.putObject(b, 'src.txt', 'null-src')
      const cp = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'dst.txt'),
        headers: { 'x-amz-copy-source': `/${b}/src.txt` }
      })
      assert.equal(cp.status, 200)
      assert.equal((await client.getObject(b, 'dst.txt')).text, 'null-src')
    }
  },

  // PublicAccessBlock restrict_public_buckets & Expect: 100-continue
  {
    name: 'test_block_public_restrict_public_buckets',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-rpb'))
      await client.putObject(b, 'pub.txt', 'open')
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'policy'),
        body: JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: '*',
              Action: 's3:GetObject',
              Resource: `arn:aws:s3:::${b}/*`
            }
          ]
        })
      })
      assert.equal(
        (
          await client.request({
            method: 'GET',
            path: encodeS3Path(b, 'pub.txt'),
            signed: false
          })
        ).status,
        200
      )
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'publicAccessBlock'),
        body: '<PublicAccessBlockConfiguration><RestrictPublicBuckets>true</RestrictPublicBuckets></PublicAccessBlockConfiguration>'
      })
      assertS3Error(
        await client.request({
          method: 'GET',
          path: encodeS3Path(b, 'pub.txt'),
          signed: false
        }),
        403,
        'AccessDenied'
      )
    }
  },
  {
    name: 'test_100_continue_error_retry',
    run: async (client) => {
      const missing_b = client.uniqueBucket('o-100miss'),
        body_buf = Buffer.from('expect-100-continue-payload'),
        bad_path = encodeS3Path(missing_b, 'k.txt'),
        bad_url = `${client.endpoint}${bad_path}`,
        bad_hdr = signSigV4Headers({
          method: 'PUT',
          url: bad_url,
          body: body_buf,
          access_key: client.access_key,
          secret_key: client.secret_key,
          region: client.region,
          headers: { expect: '100-continue' }
        })
      const bad_head =
        `PUT ${bad_path} HTTP/1.1\r\n` +
        `Host: ${bad_hdr.host}\r\n` +
        `Authorization: ${bad_hdr.authorization}\r\n` +
        `x-amz-date: ${bad_hdr['x-amz-date']}\r\n` +
        `x-amz-content-sha256: ${bad_hdr['x-amz-content-sha256']}\r\n` +
        `Content-Length: ${body_buf.length}\r\n` +
        `Expect: 100-continue\r\n` +
        `Connection: close\r\n\r\n`
      const bad_res = await client.rawHttp1(bad_head, body_buf, true)
      assertS3Error(bad_res, 404, 'NoSuchBucket')

      const b = await client.createBucket(client.uniqueBucket('o-100ok')),
        ok_path = encodeS3Path(b, 'k.txt'),
        ok_url = `${client.endpoint}${ok_path}`,
        ok_hdr = signSigV4Headers({
          method: 'PUT',
          url: ok_url,
          body: body_buf,
          access_key: client.access_key,
          secret_key: client.secret_key,
          region: client.region,
          headers: { expect: '100-continue' }
        })
      const ok_head =
        `PUT ${ok_path} HTTP/1.1\r\n` +
        `Host: ${ok_hdr.host}\r\n` +
        `Authorization: ${ok_hdr.authorization}\r\n` +
        `x-amz-date: ${ok_hdr['x-amz-date']}\r\n` +
        `x-amz-content-sha256: ${ok_hdr['x-amz-content-sha256']}\r\n` +
        `Content-Length: ${body_buf.length}\r\n` +
        `Expect: 100-continue\r\n` +
        `Connection: close\r\n\r\n`
      const ok_res = await client.rawHttp1(ok_head, body_buf, true)
      assert.equal(ok_res.status, 200)
      assert.equal((await client.getObject(b, 'k.txt')).text, body_buf.toString())
    }
  },

  // Atomic read/write concurrency (11 cases)
  ...[1, 4, 8].map((mb) => ({
    name: `test_atomic_read_${mb}mb`,
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket(`o-ar${mb}`)),
        size = mb * MIB,
        buf = makePatternBuf(size, 0x31)
      await client.putObject(b, 'obj.bin', buf)
      const reads = await Promise.all(
        Array.from({ length: 4 }, () => client.getObject(b, 'obj.bin'))
      )
      for (const r of reads) {
        assert.equal(r.status, 200)
        assert.equal(r.body.length, size)
        assert.ok(checkUniformBuf(r.body, size))
      }
    }
  })),
  ...[1, 4, 8].map((mb) => ({
    name: `test_atomic_write_${mb}mb`,
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket(`o-aw${mb}`)),
        size = mb * MIB,
        buf1 = makePatternBuf(size, 0x41),
        buf2 = makePatternBuf(size, 0x42)
      await client.putObject(b, 'obj.bin', buf1)
      const [w, r] = await Promise.all([
        client.putObject(b, 'obj.bin', buf2),
        client.getObject(b, 'obj.bin')
      ])
      assert.equal(w.status, 200)
      assert.equal(r.status, 200)
      assert.ok(checkUniformBuf(r.body, size))
      assert.ok([0x41, 0x42].includes(r.body[0]))
      assert.equal(
        Buffer.compare((await client.getObject(b, 'obj.bin')).body, buf2),
        0
      )
    }
  })),
  ...[1, 4, 8].map((mb) => ({
    name: `test_atomic_dual_write_${mb}mb`,
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket(`o-adw${mb}`)),
        size = mb * MIB,
        buf1 = makePatternBuf(size, 0x51),
        buf2 = makePatternBuf(size, 0x52)
      const [w1, w2] = await Promise.all([
        client.putObject(b, 'obj.bin', buf1),
        client.putObject(b, 'obj.bin', buf2)
      ])
      assert.equal(w1.status, 200)
      assert.equal(w2.status, 200)
      const got = await client.getObject(b, 'obj.bin')
      assert.equal(got.status, 200)
      assert.ok(checkUniformBuf(got.body, size))
      assert.ok([0x51, 0x52].includes(got.body[0]))
    }
  })),
  {
    name: 'test_atomic_conditional_write_1mb',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-acw1')),
        buf1 = makePatternBuf(MIB, 0x61),
        buf2 = makePatternBuf(MIB, 0x62)
      const [r1, r2] = await Promise.all([
        client.request({
          method: 'PUT',
          path: encodeS3Path(b, 'race.bin'),
          body: buf1,
          headers: { 'if-none-match': '*' }
        }),
        client.request({
          method: 'PUT',
          path: encodeS3Path(b, 'race.bin'),
          body: buf2,
          headers: { 'if-none-match': '*' }
        })
      ])
      const statuses = [r1.status, r2.status].sort((a, b) => a - b)
      assert.deepEqual(statuses, [200, 412])
      const got = await client.getObject(b, 'race.bin')
      assert.ok(checkUniformBuf(got.body, MIB))
    }
  },
  {
    name: 'test_atomic_dual_conditional_write_1mb',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-adcw1')),
        init = await client.putObject(b, 'race.bin', makePatternBuf(MIB, 0x70)),
        etag = init.headers.get('etag')
      const [r1, r2] = await Promise.all([
        client.request({
          method: 'PUT',
          path: encodeS3Path(b, 'race.bin'),
          body: makePatternBuf(MIB, 0x71),
          headers: { 'if-match': etag }
        }),
        client.request({
          method: 'PUT',
          path: encodeS3Path(b, 'race.bin'),
          body: makePatternBuf(MIB, 0x72),
          headers: { 'if-match': etag }
        })
      ])
      const statuses = [r1.status, r2.status].sort((a, b) => a - b)
      assert.deepEqual(statuses, [200, 412])
      assert.ok(checkUniformBuf((await client.getObject(b, 'race.bin')).body, MIB))
    }
  },
  {
    name: 'test_atomic_write_bucket_gone',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('o-awbg'))
      assert.equal(
        (await client.request({ method: 'DELETE', path: encodeS3Path(b) }))
          .status,
        204
      )
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'gone.bin'),
        body: makePatternBuf(64 * 1024, 0x33)
      })
      assertS3Error(res, 404, 'NoSuchBucket')
    }
  }
]
