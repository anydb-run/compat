// Multipart upload lifecycle, copy-part, abort, and validation tests.

import assert from 'node:assert/strict'
import { assertS3Error, encodeS3Path, xmlTag, xmlTagAll } from './client.js'

const FIVE_MIB = 5 * 1024 * 1024

export const multipartScenarioLi = [
  {
    name: 'multipart_upload_list_complete_and_read',
    run: async (client) => {
      const bucket = await client.createBucket(client.uniqueBucket('mp-ok')),
        key = 'big/object.bin',
        init = await client.request({
          method: 'POST',
          path: encodeS3Path(bucket, key, 'uploads'),
          headers: {
            'content-type': 'application/octet-stream',
            'x-amz-meta-mode': 'multipart'
          }
        })
      assert.equal(init.status, 200)
      const upload_id = xmlTag(init.text, 'UploadId')
      assert.ok(upload_id)

      const list_u = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, 'uploads')
      })
      assert.equal(list_u.status, 200)
      assert.ok(xmlTagAll(list_u.text, 'UploadId').includes(upload_id))

      const part1 = Buffer.alloc(FIVE_MIB, 0x41),
        part2 = Buffer.from('tail-part-data'),
        up1 = await client.request({
          method: 'PUT',
          path: encodeS3Path(
            bucket,
            key,
            `partNumber=1&uploadId=${encodeURIComponent(upload_id)}`
          ),
          body: part1
        }),
        up2 = await client.request({
          method: 'PUT',
          path: encodeS3Path(
            bucket,
            key,
            `partNumber=2&uploadId=${encodeURIComponent(upload_id)}`
          ),
          body: part2
        })
      assert.equal(up1.status, 200)
      assert.equal(up2.status, 200)
      const etag1 = up1.headers.get('etag'),
        etag2 = up2.headers.get('etag')
      assert.ok(etag1 && etag2)

      const list_p = await client.request({
        method: 'GET',
        path: encodeS3Path(
          bucket,
          key,
          `uploadId=${encodeURIComponent(upload_id)}`
        )
      })
      assert.equal(list_p.status, 200)
      assert.equal(xmlTagAll(list_p.text, 'PartNumber').length, 2)

      const complete_xml =
        `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${etag1}</ETag></Part><Part><PartNumber>2</PartNumber><ETag>${etag2}</ETag></Part></CompleteMultipartUpload>`
      const comp = await client.request({
        method: 'POST',
        path: encodeS3Path(
          bucket,
          key,
          `uploadId=${encodeURIComponent(upload_id)}`
        ),
        body: complete_xml
      })
      assert.equal(comp.status, 200)
      assert.ok(xmlTag(comp.text, 'ETag')?.includes('-2'))

      const head = await client.headObject(bucket, key)
      assert.equal(head.status, 200)
      assert.equal(
        head.headers.get('content-length'),
        String(part1.length + part2.length)
      )
      assert.equal(head.headers.get('x-amz-meta-mode'), 'multipart')

      const tail = await client.getObject(bucket, key, {
        range: `bytes=${part1.length}-${part1.length + part2.length - 1}`
      })
      assert.equal(tail.status, 206)
      assert.deepEqual(tail.body, part2)
    }
  },
  {
    name: 'multipart_upload_part_copy_with_range',
    run: async (client) => {
      const bucket = await client.createBucket(client.uniqueBucket('mp-cp')),
        src_data = '0123456789abcdefghijklmnopqrstuvwxyz'
      await client.putObject(bucket, 'source.txt', src_data)

      const init = await client.request({
        method: 'POST',
        path: encodeS3Path(bucket, 'copied.txt', 'uploads')
      })
      assert.equal(init.status, 200)
      const upload_id = xmlTag(init.text, 'UploadId')

      const p1 = await client.request({
        method: 'PUT',
        path: encodeS3Path(
          bucket,
          'copied.txt',
          `partNumber=1&uploadId=${encodeURIComponent(upload_id)}`
        ),
        headers: {
          'x-amz-copy-source': `/${bucket}/source.txt`,
          'x-amz-copy-source-range': 'bytes=10-19'
        }
      })
      assert.equal(p1.status, 200)
      const etag1 = xmlTag(p1.text, 'ETag')
      assert.ok(etag1)

      const comp = await client.request({
        method: 'POST',
        path: encodeS3Path(
          bucket,
          'copied.txt',
          `uploadId=${encodeURIComponent(upload_id)}`
        ),
        body: `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${etag1}</ETag></Part></CompleteMultipartUpload>`
      })
      assert.equal(comp.status, 200)
      assert.equal((await client.getObject(bucket, 'copied.txt')).text, 'abcdefghij')
    }
  },
  {
    name: 'multipart_abort_and_error_validation',
    run: async (client) => {
      const bucket = await client.createBucket(client.uniqueBucket('mp-err')),
        init = await client.request({
          method: 'POST',
          path: encodeS3Path(bucket, 'abort.bin', 'uploads')
        })
      assert.equal(init.status, 200)
      const upload_id = xmlTag(init.text, 'UploadId')

      const up = await client.request({
        method: 'PUT',
        path: encodeS3Path(
          bucket,
          'abort.bin',
          `partNumber=1&uploadId=${encodeURIComponent(upload_id)}`
        ),
        body: 'tiny-part'
      })
      assert.equal(up.status, 200)

      const bad_etag = await client.request({
        method: 'POST',
        path: encodeS3Path(
          bucket,
          'abort.bin',
          `uploadId=${encodeURIComponent(upload_id)}`
        ),
        body: '<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>"wrong"</ETag></Part></CompleteMultipartUpload>'
      })
      assertS3Error(bad_etag, 400, 'InvalidPart')

      const abort = await client.request({
        method: 'DELETE',
        path: encodeS3Path(
          bucket,
          'abort.bin',
          `uploadId=${encodeURIComponent(upload_id)}`
        )
      })
      assert.equal(abort.status, 204)

      const after_abort = await client.request({
        method: 'GET',
        path: encodeS3Path(
          bucket,
          'abort.bin',
          `uploadId=${encodeURIComponent(upload_id)}`
        )
      })
      assertS3Error(after_abort, 404, 'NoSuchUpload')
    }
  }
]
