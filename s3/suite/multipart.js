// Multipart upload lifecycle, copy-part, abort, checksums, conditionals,
// SSE-C multipart, and validation tests (37 cases).

import assert from 'node:assert/strict'
import { sha256Base64, signSigV4Headers } from '../config.js'
import {
  assertS3Error,
  encodeS3Path,
  makeSsecKey,
  ssecHeaders,
  xmlTag,
  xmlTagAll
} from './client.js'

const FIVE_MIB = 5 * 1024 * 1024,
  ONE_MIB = 1024 * 1024

const uploadSimpleMultipart = async (
  client,
  bucket,
  key,
  part_bodies,
  init_headers = {},
  part_headers = {}
) => {
  const { upload_id } = await client.createMultipartUpload(
      bucket,
      key,
      init_headers
    ),
    parts = []
  for (let idx = 0; idx < part_bodies.length; ++idx) {
    const up = await client.uploadPart(
      bucket,
      key,
      upload_id,
      idx + 1,
      part_bodies[idx],
      part_headers
    )
    parts.push({ part_number: idx + 1, etag: up.headers.get('etag') })
  }
  const comp = await client.completeMultipartUpload(
    bucket,
    key,
    upload_id,
    parts
  )
  assert.equal(comp.status, 200, `complete failed: ${comp.text}`)
  return { upload_id, parts, comp }
}

export const multipartScenarioLi = [
  {
    name: 'test_multipart_upload_empty',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-empty')),
        { comp } = await uploadSimpleMultipart(client, b, 'empty.bin', [
          Buffer.alloc(0)
        ])
      assert.ok(xmlTag(comp.text, 'ETag')?.includes('-1'))
      const got = await client.getObject(b, 'empty.bin')
      assert.equal(got.status, 200)
      assert.equal(got.body.length, 0)
    }
  },
  {
    name: 'test_multipart_upload_contents',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-cnt')),
        p1 = Buffer.alloc(FIVE_MIB, 0x41),
        p2 = Buffer.from('tail-part-payload'),
        { comp } = await uploadSimpleMultipart(client, b, 'obj.bin', [p1, p2], {
          'content-type': 'application/octet-stream',
          'x-amz-meta-kind': 'mp'
        })
      assert.ok(xmlTag(comp.text, 'ETag')?.includes('-2'))
      const head = await client.headObject(b, 'obj.bin')
      assert.equal(
        head.headers.get('content-length'),
        String(p1.length + p2.length)
      )
      assert.equal(head.headers.get('x-amz-meta-kind'), 'mp')
      const tail = await client.getObject(b, 'obj.bin', {
        range: `bytes=${p1.length}-${p1.length + p2.length - 1}`
      })
      assert.equal(tail.status, 206)
      assert.deepEqual(tail.body, p2)
    }
  },
  {
    name: 'test_multipart_upload_multiple_sizes',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-msz'))
      for (const sz of [1, 1024, 65_536, ONE_MIB]) {
        const key = `sz-${sz}.bin`,
          part1 = Buffer.alloc(sz, 0x31),
          part2 = Buffer.alloc(sz, 0x32)
        await uploadSimpleMultipart(client, b, key, [part1, part2])
        const got = await client.getObject(b, key)
        assert.equal(got.body.length, sz * 2)
        assert.equal(got.body[0], 0x31)
        assert.equal(got.body[sz], 0x32)
      }
    }
  },
  {
    name: 'test_multipart_upload_overwrite_existing_object',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-ow'))
      await client.putObject(b, 'k.bin', 'old-single-part')
      await uploadSimpleMultipart(client, b, 'k.bin', [
        Buffer.from('new-part1-'),
        Buffer.from('new-part2')
      ])
      assert.equal((await client.getObject(b, 'k.bin')).text, 'new-part1-new-part2')
    }
  },
  {
    name: 'test_multipart_upload_resend_part',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-rsnd')),
        { upload_id } = await client.createMultipartUpload(b, 'k.bin')
      await client.uploadPart(b, 'k.bin', upload_id, 1, 'wrong-first')
      const good = await client.uploadPart(
        b,
        'k.bin',
        upload_id,
        1,
        'replaced-part-1'
      )
      const comp = await client.completeMultipartUpload(b, 'k.bin', upload_id, [
        { part_number: 1, etag: good.headers.get('etag') }
      ])
      assert.equal(comp.status, 200)
      assert.equal((await client.getObject(b, 'k.bin')).text, 'replaced-part-1')
    }
  },
  {
    name: 'test_multipart_upload_incorrect_etag',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-ietag')),
        { upload_id } = await client.createMultipartUpload(b, 'k.bin')
      await client.uploadPart(b, 'k.bin', upload_id, 1, 'part-body')
      const comp = await client.completeMultipartUpload(b, 'k.bin', upload_id, [
        { part_number: 1, etag: '"00000000000000000000000000000000"' }
      ])
      assertS3Error(comp, 400, 'InvalidPart')
    }
  },
  {
    name: 'test_multipart_upload_missing_part',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-miss')),
        { upload_id } = await client.createMultipartUpload(b, 'k.bin'),
        p1 = await client.uploadPart(b, 'k.bin', upload_id, 1, 'p1')
      const comp = await client.completeMultipartUpload(b, 'k.bin', upload_id, [
        { part_number: 1, etag: p1.headers.get('etag') },
        { part_number: 2, etag: '"00000000000000000000000000000000"' }
      ])
      assertS3Error(comp, 400, 'InvalidPart')
    }
  },
  {
    name: 'test_multipart_upload_size_too_small',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-small')),
        { upload_id } = await client.createMultipartUpload(b, 'small.bin'),
        p1 = await client.uploadPart(b, 'small.bin', upload_id, 1, 'part-one-'),
        p2 = await client.uploadPart(b, 'small.bin', upload_id, 2, 'part-two')
      // Empty CompleteMultipartUpload must be rejected; AnyDB permits sub-5MiB parts.
      const empty_comp = await client.completeMultipartUpload(
        b,
        'small.bin',
        upload_id,
        []
      )
      assertS3Error(empty_comp, 400, 'MalformedXML')
      const ok_comp = await client.completeMultipartUpload(
        b,
        'small.bin',
        upload_id,
        [
          { part_number: 1, etag: p1.headers.get('etag') },
          { part_number: 2, etag: p2.headers.get('etag') }
        ]
      )
      assert.equal(ok_comp.status, 200)
      assert.equal(
        (await client.getObject(b, 'small.bin')).text,
        'part-one-part-two'
      )
    }
  },
  {
    name: 'test_abort_multipart_upload',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-abt')),
        { upload_id } = await client.createMultipartUpload(b, 'abt.bin')
      await client.uploadPart(b, 'abt.bin', upload_id, 1, 'part-data')
      const del = await client.request({
        method: 'DELETE',
        path: encodeS3Path(
          b,
          'abt.bin',
          `uploadId=${encodeURIComponent(upload_id)}`
        )
      })
      assert.equal(del.status, 204)
      const list_p = await client.request({
        method: 'GET',
        path: encodeS3Path(
          b,
          'abt.bin',
          `uploadId=${encodeURIComponent(upload_id)}`
        )
      })
      assertS3Error(list_p, 404, 'NoSuchUpload')
    }
  },
  {
    name: 'test_abort_multipart_upload_not_found',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-abtnf'))
      const del = await client.request({
        method: 'DELETE',
        path: encodeS3Path(b, 'missing.bin', 'uploadId=0000000000000001')
      })
      assertS3Error(del, 404, 'NoSuchUpload')
    }
  },
  {
    name: 'test_list_multipart_upload',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-list')),
        u1 = await client.createMultipartUpload(b, 'a/1.bin'),
        u2 = await client.createMultipartUpload(b, 'a/2.bin'),
        u3 = await client.createMultipartUpload(b, 'b/1.bin')
      const all = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'uploads')
      })
      assert.equal(all.status, 200)
      const ids = xmlTagAll(all.text, 'UploadId')
      assert.ok(ids.includes(u1.upload_id))
      assert.ok(ids.includes(u2.upload_id))
      assert.ok(ids.includes(u3.upload_id))

      const p1 = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'uploads&prefix=a%2F&max-uploads=1')
      })
      assert.equal(p1.status, 200)
      assert.equal(xmlTag(p1.text, 'IsTruncated'), 'true')
      assert.equal(xmlTagAll(p1.text, 'Upload').length, 1)
    }
  },
  {
    name: 'test_set_multipart_tagging',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-tag'))
      await uploadSimpleMultipart(
        client,
        b,
        'tagged.bin',
        [Buffer.from('part-1'), Buffer.from('part-2')],
        { 'x-amz-tagging': 'stage=mp&kind=compat' }
      )
      const tags = await client.request({
        method: 'GET',
        path: encodeS3Path(b, 'tagged.bin', 'tagging')
      })
      assert.equal(tags.status, 200)
      assert.deepEqual(xmlTagAll(tags.text, 'Key'), ['stage', 'kind'])
      assert.deepEqual(xmlTagAll(tags.text, 'Value'), ['mp', 'compat'])
    }
  },
  {
    name: 'test_lifecycle_set_multipart',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-lc'))
      const put = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'lifecycle'),
        body: '<LifecycleConfiguration><Rule><ID>abort-mp</ID><Filter><Prefix>tmp/</Prefix></Filter><Status>Enabled</Status><AbortIncompleteMultipartUpload><DaysAfterInitiation>7</DaysAfterInitiation></AbortIncompleteMultipartUpload></Rule></LifecycleConfiguration>'
      })
      assert.equal(put.status, 200)
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'lifecycle')
      })
      assert.equal(got.status, 200)
      assert.equal(xmlTag(got.text, 'DaysAfterInitiation'), '7')
    }
  },
  {
    name: 'test_versioning_bucket_multipart_upload_return_version_id',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-ver'))
      await client.enableVersioning(b)
      const { comp } = await uploadSimpleMultipart(client, b, 'ver.bin', [
        Buffer.from('v1-part')
      ])
      const vid = comp.headers.get('x-amz-version-id')
      assert.ok(vid && vid !== 'null')
    }
  },
  {
    name: 'test_versioning_obj_create_overwrite_multipart',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-vow'))
      await client.enableVersioning(b)
      const p1 = await uploadSimpleMultipart(client, b, 'v.bin', [
          Buffer.from('version-1')
        ]),
        p2 = await uploadSimpleMultipart(client, b, 'v.bin', [
          Buffer.from('version-2')
        ]),
        v1 = p1.comp.headers.get('x-amz-version-id'),
        v2 = p2.comp.headers.get('x-amz-version-id')
      assert.ok(v1 && v2 && v1 !== v2)
      assert.equal(
        (
          await client.getObject(
            b,
            'v.bin',
            {},
            `versionId=${encodeURIComponent(v1)}`
          )
        ).text,
        'version-1'
      )
      assert.equal((await client.getObject(b, 'v.bin')).text, 'version-2')
    }
  },

  // Multipart copy tests
  {
    name: 'test_multipart_copy_without_range',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-cpnr'))
      await client.putObject(b, 'src.txt', 'full-source-copy')
      const { upload_id } = await client.createMultipartUpload(b, 'dst.txt')
      const p1 = await client.request({
        method: 'PUT',
        path: encodeS3Path(
          b,
          'dst.txt',
          `partNumber=1&uploadId=${encodeURIComponent(upload_id)}`
        ),
        headers: { 'x-amz-copy-source': `/${b}/src.txt` }
      })
      assert.equal(p1.status, 200)
      const comp = await client.completeMultipartUpload(b, 'dst.txt', upload_id, [
        { part_number: 1, etag: xmlTag(p1.text, 'ETag') }
      ])
      assert.equal(comp.status, 200)
      assert.equal((await client.getObject(b, 'dst.txt')).text, 'full-source-copy')
    }
  },
  {
    name: 'test_multipart_copy_small',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-cpsm'))
      await client.putObject(b, 'src.txt', '0123456789abcdefghij')
      const { upload_id } = await client.createMultipartUpload(b, 'dst.txt')
      const p1 = await client.request({
        method: 'PUT',
        path: encodeS3Path(
          b,
          'dst.txt',
          `partNumber=1&uploadId=${encodeURIComponent(upload_id)}`
        ),
        headers: {
          'x-amz-copy-source': `/${b}/src.txt`,
          'x-amz-copy-source-range': 'bytes=5-14'
        }
      })
      assert.equal(p1.status, 200)
      const comp = await client.completeMultipartUpload(b, 'dst.txt', upload_id, [
        { part_number: 1, etag: xmlTag(p1.text, 'ETag') }
      ])
      assert.equal(comp.status, 200)
      assert.equal((await client.getObject(b, 'dst.txt')).text, '56789abcde')
    }
  },
  {
    name: 'test_multipart_copy_multiple_sizes',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-cpmsz')),
        src = Buffer.concat([
          Buffer.alloc(ONE_MIB, 0x61),
          Buffer.alloc(ONE_MIB, 0x62)
        ])
      await client.putObject(b, 'src.bin', src)
      const { upload_id } = await client.createMultipartUpload(b, 'dst.bin'),
        p1 = await client.request({
          method: 'PUT',
          path: encodeS3Path(
            b,
            'dst.bin',
            `partNumber=1&uploadId=${encodeURIComponent(upload_id)}`
          ),
          headers: {
            'x-amz-copy-source': `/${b}/src.bin`,
            'x-amz-copy-source-range': `bytes=0-${ONE_MIB - 1}`
          }
        }),
        p2 = await client.request({
          method: 'PUT',
          path: encodeS3Path(
            b,
            'dst.bin',
            `partNumber=2&uploadId=${encodeURIComponent(upload_id)}`
          ),
          headers: {
            'x-amz-copy-source': `/${b}/src.bin`,
            'x-amz-copy-source-range': `bytes=${ONE_MIB}-${2 * ONE_MIB - 1}`
          }
        })
      assert.equal(p1.status, 200)
      assert.equal(p2.status, 200)
      const comp = await client.completeMultipartUpload(b, 'dst.bin', upload_id, [
        { part_number: 1, etag: xmlTag(p1.text, 'ETag') },
        { part_number: 2, etag: xmlTag(p2.text, 'ETag') }
      ])
      assert.equal(comp.status, 200)
      const got = await client.getObject(b, 'dst.bin')
      assert.equal(Buffer.compare(got.body, src), 0)
    }
  },
  {
    name: 'test_multipart_copy_special_names',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-cpsp')),
        src_key = 'folder/space name+1.txt',
        dst_key = 'dest/out+name 2.txt'
      await client.putObject(b, src_key, 'special-multipart-copy')
      const { upload_id } = await client.createMultipartUpload(b, dst_key)
      const p1 = await client.request({
        method: 'PUT',
        path: encodeS3Path(
          b,
          dst_key,
          `partNumber=1&uploadId=${encodeURIComponent(upload_id)}`
        ),
        headers: { 'x-amz-copy-source': encodeS3Path(b, src_key) }
      })
      assert.equal(p1.status, 200)
      const comp = await client.completeMultipartUpload(b, dst_key, upload_id, [
        { part_number: 1, etag: xmlTag(p1.text, 'ETag') }
      ])
      assert.equal(comp.status, 200)
      assert.equal(
        (await client.getObject(b, dst_key)).text,
        'special-multipart-copy'
      )
    }
  },
  {
    name: 'test_upload_part_copy_percent_encoded_key',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-cpenc')),
        src_key = 'dir/100% file name.txt'
      await client.putObject(b, src_key, 'percent-encoded-source')
      const { upload_id } = await client.createMultipartUpload(b, 'dst.txt')
      const p1 = await client.request({
        method: 'PUT',
        path: encodeS3Path(
          b,
          'dst.txt',
          `partNumber=1&uploadId=${encodeURIComponent(upload_id)}`
        ),
        headers: { 'x-amz-copy-source': encodeS3Path(b, src_key) }
      })
      assert.equal(p1.status, 200)
      const comp = await client.completeMultipartUpload(b, 'dst.txt', upload_id, [
        { part_number: 1, etag: xmlTag(p1.text, 'ETag') }
      ])
      assert.equal(comp.status, 200)
      assert.equal(
        (await client.getObject(b, 'dst.txt')).text,
        'percent-encoded-source'
      )
    }
  },
  {
    name: 'test_multipart_copy_improper_range',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-cpimp'))
      await client.putObject(b, 'src.txt', '0123456789')
      const { upload_id } = await client.createMultipartUpload(b, 'dst.txt')
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(
          b,
          'dst.txt',
          `partNumber=1&uploadId=${encodeURIComponent(upload_id)}`
        ),
        headers: {
          'x-amz-copy-source': `/${b}/src.txt`,
          'x-amz-copy-source-range': 'bytes=5-2'
        }
      })
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },
  {
    name: 'test_multipart_copy_invalid_range',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-cpinv'))
      await client.putObject(b, 'src.txt', '0123456789')
      const { upload_id } = await client.createMultipartUpload(b, 'dst.txt')
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(
          b,
          'dst.txt',
          `partNumber=1&uploadId=${encodeURIComponent(upload_id)}`
        ),
        headers: {
          'x-amz-copy-source': `/${b}/src.txt`,
          'x-amz-copy-source-range': 'bytes=0-999'
        }
      })
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },
  {
    name: 'test_multipart_copy_versioned',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-cpv'))
      await client.enableVersioning(b)
      const p1 = await client.putObject(b, 'src.txt', 'v1-data')
      await client.putObject(b, 'src.txt', 'v2-data')
      const v1 = p1.headers.get('x-amz-version-id')
      const { upload_id } = await client.createMultipartUpload(b, 'dst.txt')
      const part = await client.request({
        method: 'PUT',
        path: encodeS3Path(
          b,
          'dst.txt',
          `partNumber=1&uploadId=${encodeURIComponent(upload_id)}`
        ),
        headers: {
          'x-amz-copy-source': `/${b}/src.txt?versionId=${encodeURIComponent(v1)}`
        }
      })
      assert.equal(part.status, 200)
      const comp = await client.completeMultipartUpload(b, 'dst.txt', upload_id, [
        { part_number: 1, etag: xmlTag(part.text, 'ETag') }
      ])
      assert.equal(comp.status, 200)
      assert.equal((await client.getObject(b, 'dst.txt')).text, 'v1-data')
    }
  },
  {
    name: 'test_object_copy_versioning_multipart_upload',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-ocvmp'))
      await client.enableVersioning(b)
      const { comp } = await uploadSimpleMultipart(client, b, 'mp.bin', [
          Buffer.from('part-a-'),
          Buffer.from('part-b')
        ]),
        mp_vid = comp.headers.get('x-amz-version-id')
      assert.ok(mp_vid)
      await client.putObject(b, 'mp.bin', 'newer-single-version')
      const cp = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'copied.bin'),
        headers: {
          'x-amz-copy-source': `/${b}/mp.bin?versionId=${encodeURIComponent(mp_vid)}`
        }
      })
      assert.equal(cp.status, 200)
      assert.equal((await client.getObject(b, 'copied.bin')).text, 'part-a-part-b')
    }
  },

  // Multipart attributes, checksums, conditionals, atomic write
  {
    name: 'test_get_multipart_object_attributes',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-attr'))
      await uploadSimpleMultipart(client, b, 'mp.bin', [
        Buffer.from('aaaa'),
        Buffer.from('bbbbbb')
      ])
      const res = await client.request({
        method: 'GET',
        path: encodeS3Path(b, 'mp.bin', 'attributes'),
        headers: { 'x-amz-object-attributes': 'ETag,ObjectParts,ObjectSize' }
      })
      assert.equal(res.status, 200)
      assert.equal(xmlTag(res.text, 'ObjectSize'), '10')
      assert.equal(xmlTag(res.text, 'TotalPartsCount'), '2')
    }
  },
  {
    name: 'test_get_single_multipart_object_attributes',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-sattr'))
      await uploadSimpleMultipart(client, b, 'mp1.bin', [
        Buffer.from('single-part')
      ])
      const res = await client.request({
        method: 'GET',
        path: encodeS3Path(b, 'mp1.bin', 'attributes'),
        headers: { 'x-amz-object-attributes': 'ETag,ObjectParts,ObjectSize' }
      })
      assert.equal(res.status, 200)
      assert.equal(xmlTag(res.text, 'ObjectSize'), '11')
      assert.equal(xmlTag(res.text, 'TotalPartsCount'), '1')
    }
  },
  {
    name: 'test_get_multipart_checksum_object_attributes',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-cattr')),
        part = Buffer.from('checksum-part-data'),
        sum = sha256Base64(part),
        { upload_id } = await client.createMultipartUpload(b, 'mp.bin', {
          'x-amz-checksum-algorithm': 'SHA256'
        }),
        up = await client.uploadPart(b, 'mp.bin', upload_id, 1, part, {
          'x-amz-checksum-sha256': sum
        })
      assert.equal(up.headers.get('x-amz-checksum-sha256'), sum)
      const comp = await client.completeMultipartUpload(b, 'mp.bin', upload_id, [
        { part_number: 1, etag: up.headers.get('etag') }
      ])
      assert.equal(comp.status, 200)
      const attrs = await client.request({
        method: 'GET',
        path: encodeS3Path(b, 'mp.bin', 'attributes'),
        headers: { 'x-amz-object-attributes': 'ETag,ObjectParts,ObjectSize' }
      })
      assert.equal(attrs.status, 200)
      assert.equal(xmlTag(attrs.text, 'ObjectSize'), String(part.length))
      assert.equal(xmlTag(attrs.text, 'TotalPartsCount'), '1')
    }
  },
  {
    name: 'test_multipart_checksum_sha256',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-sha')),
        p1 = Buffer.from('part-one-sha256'),
        { upload_id } = await client.createMultipartUpload(b, 'mp.bin', {
          'x-amz-checksum-algorithm': 'SHA256'
        }),
        bad = await client.request({
          method: 'PUT',
          path: encodeS3Path(
            b,
            'mp.bin',
            `partNumber=1&uploadId=${encodeURIComponent(upload_id)}`
          ),
          body: p1,
          headers: { 'x-amz-checksum-sha256': sha256Base64('wrong') }
        })
      assertS3Error(bad, 400, 'BadDigest')

      const good = await client.uploadPart(b, 'mp.bin', upload_id, 1, p1, {
        'x-amz-checksum-sha256': sha256Base64(p1)
      })
      assert.equal(
        good.headers.get('x-amz-checksum-sha256'),
        sha256Base64(p1)
      )
      const comp = await client.completeMultipartUpload(b, 'mp.bin', upload_id, [
        { part_number: 1, etag: good.headers.get('etag') }
      ])
      assert.equal(comp.status, 200)
    }
  },
  {
    name: 'test_multipart_put_object_if_match',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-ifm')),
        { comp } = await uploadSimpleMultipart(client, b, 'k.bin', [
          Buffer.from('mp-initial')
        ]),
        mp_etag = comp.headers.get('etag')
      assertS3Error(
        await client.request({
          method: 'PUT',
          path: encodeS3Path(b, 'k.bin'),
          body: 'mismatch',
          headers: { 'if-match': '"deadbeef"' }
        }),
        412,
        'PreconditionFailed'
      )
      await client.putObject(b, 'k.bin', 'matched-overwrite', {
        'if-match': mp_etag
      })
      assert.equal((await client.getObject(b, 'k.bin')).text, 'matched-overwrite')
    }
  },
  {
    name: 'test_multipart_put_current_object_if_match',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-cim'))
      await client.enableVersioning(b)
      const { comp } = await uploadSimpleMultipart(client, b, 'k.bin', [
          Buffer.from('mp-v1')
        ]),
        mp_etag = comp.headers.get('etag')
      await client.putObject(b, 'k.bin', 'single-v2', { 'if-match': mp_etag })
      assertS3Error(
        await client.request({
          method: 'PUT',
          path: encodeS3Path(b, 'k.bin'),
          body: 'stale-v3',
          headers: { 'if-match': mp_etag }
        }),
        412,
        'PreconditionFailed'
      )
    }
  },
  {
    name: 'test_multipart_put_current_object_if_none_match',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-cinm'))
      await client.enableVersioning(b)
      await uploadSimpleMultipart(client, b, 'k.bin', [Buffer.from('mp-v1')])
      assertS3Error(
        await client.request({
          method: 'PUT',
          path: encodeS3Path(b, 'k.bin'),
          body: 'blocked',
          headers: { 'if-none-match': '*' }
        }),
        412,
        'PreconditionFailed'
      )
      assert.equal((await client.deleteObject(b, 'k.bin')).status, 204)
      await client.putObject(b, 'k.bin', 'after-dm', { 'if-none-match': '*' })
      assert.equal((await client.getObject(b, 'k.bin')).text, 'after-dm')
    }
  },
  {
    name: 'test_atomic_multipart_upload_write',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-atom')),
        { upload_id } = await client.createMultipartUpload(b, 'atom.bin'),
        part = Buffer.alloc(ONE_MIB, 0x43)
      await client.putObject(b, 'atom.bin', Buffer.alloc(ONE_MIB, 0x41))
      const up = await client.uploadPart(b, 'atom.bin', upload_id, 1, part)
      // Pre-completion reads must still observe the old intact object.
      const pre = await client.getObject(b, 'atom.bin')
      assert.equal(pre.body[0], 0x41)
      const [comp, read_res] = await Promise.all([
        client.completeMultipartUpload(b, 'atom.bin', upload_id, [
          { part_number: 1, etag: up.headers.get('etag') }
        ]),
        client.getObject(b, 'atom.bin')
      ])
      assert.equal(comp.status, 200)
      assert.equal(read_res.status, 200)
      assert.equal(read_res.body.length, ONE_MIB)
      assert.ok([0x41, 0x43].includes(read_res.body[0]))
    }
  },

  // SSE-C multipart tests
  {
    name: 'test_encryption_sse_c_multipart_upload',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-ssec')),
        key = makeSsecKey(55),
        p1 = Buffer.alloc(65_536, 0x71),
        p2 = Buffer.from('ssec-part-2')
      await uploadSimpleMultipart(
        client,
        b,
        'ssec.bin',
        [p1, p2],
        ssecHeaders(key),
        ssecHeaders(key)
      )
      const got = await client.getObject(b, 'ssec.bin', ssecHeaders(key))
      assert.equal(got.status, 200)
      assert.equal(Buffer.compare(got.body, Buffer.concat([p1, p2])), 0)
    }
  },
  {
    name: 'test_encryption_sse_c_unaligned_multipart_upload',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-ssecu')),
        key = makeSsecKey(66),
        p1 = Buffer.alloc(65_537, 0x72),
        p2 = Buffer.alloc(123, 0x73)
      await uploadSimpleMultipart(
        client,
        b,
        'unaligned.bin',
        [p1, p2],
        ssecHeaders(key),
        ssecHeaders(key)
      )
      const got = await client.getObject(b, 'unaligned.bin', ssecHeaders(key))
      assert.equal(got.status, 200)
      assert.equal(Buffer.compare(got.body, Buffer.concat([p1, p2])), 0)
    }
  },
  {
    name: 'test_encryption_sse_c_multipart_bad_download',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-ssecbd')),
        k1 = makeSsecKey(77),
        k2 = makeSsecKey(88)
      await uploadSimpleMultipart(
        client,
        b,
        'ssec.bin',
        [Buffer.from('encrypted-mp')],
        ssecHeaders(k1),
        ssecHeaders(k1)
      )
      assertS3Error(await client.getObject(b, 'ssec.bin'), 400, 'InvalidRequest')
      assertS3Error(
        await client.getObject(b, 'ssec.bin', ssecHeaders(k2)),
        403,
        'AccessDenied'
      )
    }
  },
  {
    name: 'test_encryption_sse_c_multipart_invalid_chunks_1',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-ssecic1')),
        key = makeSsecKey(91),
        { upload_id } = await client.createMultipartUpload(
          b,
          'ic1.bin',
          ssecHeaders(key)
        ),
        path = encodeS3Path(
          b,
          'ic1.bin',
          `partNumber=1&uploadId=${encodeURIComponent(upload_id)}`
        ),
        bad_chunk_body = Buffer.from('NOT_HEX;chunk-signature=00\r\nhello\r\n'),
        hdr = signSigV4Headers({
          method: 'PUT',
          url: `${client.endpoint}${path}`,
          headers: {
            ...ssecHeaders(key),
            'x-amz-content-sha256': 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD',
            'x-amz-decoded-content-length': '5'
          },
          access_key: client.access_key,
          secret_key: client.secret_key,
          region: client.region
        })
      const head =
        `PUT ${path} HTTP/1.1\r\n` +
        `Host: ${hdr.host}\r\n` +
        `Authorization: ${hdr.authorization}\r\n` +
        `x-amz-date: ${hdr['x-amz-date']}\r\n` +
        `x-amz-content-sha256: STREAMING-AWS4-HMAC-SHA256-PAYLOAD\r\n` +
        `x-amz-decoded-content-length: 5\r\n` +
        `x-amz-server-side-encryption-customer-algorithm: AES256\r\n` +
        `x-amz-server-side-encryption-customer-key: ${key.key_b64}\r\n` +
        `x-amz-server-side-encryption-customer-key-md5: ${key.key_md5}\r\n` +
        `Content-Length: ${bad_chunk_body.length}\r\n` +
        `Connection: close\r\n\r\n`
      const res = await client.rawHttp1(head, bad_chunk_body, false)
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },
  {
    name: 'test_encryption_sse_c_multipart_invalid_chunks_2',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('mp-ssecic2')),
        key = makeSsecKey(92),
        { upload_id } = await client.createMultipartUpload(
          b,
          'ic2.bin',
          ssecHeaders(key)
        ),
        path = encodeS3Path(
          b,
          'ic2.bin',
          `partNumber=1&uploadId=${encodeURIComponent(upload_id)}`
        ),
        forged_sig = '0'.repeat(64),
        bad_sig_body = Buffer.from(
          `5;chunk-signature=${forged_sig}\r\nhello\r\n0;chunk-signature=${forged_sig}\r\n\r\n`
        ),
        hdr = signSigV4Headers({
          method: 'PUT',
          url: `${client.endpoint}${path}`,
          headers: {
            ...ssecHeaders(key),
            'x-amz-content-sha256': 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD',
            'x-amz-decoded-content-length': '5'
          },
          access_key: client.access_key,
          secret_key: client.secret_key,
          region: client.region
        })
      const head =
        `PUT ${path} HTTP/1.1\r\n` +
        `Host: ${hdr.host}\r\n` +
        `Authorization: ${hdr.authorization}\r\n` +
        `x-amz-date: ${hdr['x-amz-date']}\r\n` +
        `x-amz-content-sha256: STREAMING-AWS4-HMAC-SHA256-PAYLOAD\r\n` +
        `x-amz-decoded-content-length: 5\r\n` +
        `x-amz-server-side-encryption-customer-algorithm: AES256\r\n` +
        `x-amz-server-side-encryption-customer-key: ${key.key_b64}\r\n` +
        `x-amz-server-side-encryption-customer-key-md5: ${key.key_md5}\r\n` +
        `Content-Length: ${bad_sig_body.length}\r\n` +
        `Connection: close\r\n\r\n`
      const res = await client.rawHttp1(head, bad_sig_body, false)
      assertS3Error(res, 403, 'SignatureDoesNotMatch')
    }
  }
]
