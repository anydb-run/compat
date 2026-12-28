// Bucket CRUD, naming validation, configuration subresources, and quota tests.

import assert from 'node:assert/strict'
import { assertS3Error, encodeS3Path, xmlTag, xmlTagAll } from './client.js'

export const bucketScenarioLi = [
  {
    name: 'bucket_create_head_list_delete',
    run: async (client) => {
      const bucket = client.uniqueBucket('b-crud'),
        svc_head = await client.request({ method: 'HEAD', path: '/' })
      assert.equal(svc_head.status, 200)

      await client.createBucket(bucket)
      const head = await client.request({
        method: 'HEAD',
        path: encodeS3Path(bucket)
      })
      assert.equal(head.status, 200)

      const list = await client.request({ method: 'GET', path: '/' })
      assert.equal(list.status, 200)
      assert.ok(xmlTagAll(list.text, 'Name').includes(bucket))

      const dup = await client.request({
        method: 'PUT',
        path: encodeS3Path(bucket)
      })
      assertS3Error(dup, 409, 'BucketAlreadyOwnedByYou')

      await client.putObject(bucket, 'keep.txt', 'hello')
      const non_empty = await client.request({
        method: 'DELETE',
        path: encodeS3Path(bucket)
      })
      assertS3Error(non_empty, 409, 'BucketNotEmpty')

      assert.equal((await client.deleteObject(bucket, 'keep.txt')).status, 204)
      assert.equal(
        (await client.request({ method: 'DELETE', path: encodeS3Path(bucket) }))
          .status,
        204
      )
      assert.equal(
        (await client.request({ method: 'HEAD', path: encodeS3Path(bucket) }))
          .status,
        404
      )
    }
  },
  {
    name: 'bucket_naming_and_missing_bucket',
    run: async (client) => {
      for (const bad of ['ab', 'BadUpper', '192.168.1.10', '-leading-dash']) {
        const res = await client.request({
          method: 'PUT',
          path: encodeS3Path(bad)
        })
        assertS3Error(res, 400, 'InvalidBucketName')
      }
      const missing = client.uniqueBucket('missing'),
        head = await client.request({
          method: 'HEAD',
          path: encodeS3Path(missing)
        })
      assert.equal(head.status, 404)
      const del = await client.request({
        method: 'DELETE',
        path: encodeS3Path(missing)
      })
      assertS3Error(del, 404, 'NoSuchBucket')
    }
  },
  {
    name: 'bucket_location_and_versioning',
    run: async (client) => {
      const bucket = await client.createBucket(client.uniqueBucket('b-loc'))
      const loc = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, 'location')
      })
      assert.equal(loc.status, 200)
      assert.ok(loc.text.includes('LocationConstraint'))

      const init_ver = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, 'versioning')
      })
      assert.equal(init_ver.status, 200)

      const enable_xml =
        '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Enabled</Status></VersioningConfiguration>'
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(bucket, undefined, 'versioning'),
            body: enable_xml
          })
        ).status,
        200
      )
      const enabled = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, 'versioning')
      })
      assert.equal(xmlTag(enabled.text, 'Status'), 'Enabled')

      const suspend_xml =
        '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Suspended</Status></VersioningConfiguration>'
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(bucket, undefined, 'versioning'),
            body: suspend_xml
          })
        ).status,
        200
      )
      const suspended = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, 'versioning')
      })
      assert.equal(xmlTag(suspended.text, 'Status'), 'Suspended')
    }
  },
  {
    name: 'bucket_tagging_and_bounds',
    run: async (client) => {
      const bucket = await client.createBucket(client.uniqueBucket('b-tag'))
      const tag_xml =
        '<Tagging><TagSet><Tag><Key>env</Key><Value>compat</Value></Tag><Tag><Key>team</Key><Value>storage</Value></Tag></TagSet></Tagging>'
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(bucket, undefined, 'tagging'),
            body: tag_xml
          })
        ).status,
        204
      )
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, 'tagging')
      })
      assert.equal(got.status, 200)
      assert.ok(xmlTagAll(got.text, 'Key').includes('env'))
      assert.ok(xmlTagAll(got.text, 'Value').includes('compat'))

      const empty_key = await client.request({
        method: 'PUT',
        path: encodeS3Path(bucket, undefined, 'tagging'),
        body: '<Tagging><TagSet><Tag><Key></Key><Value>v</Value></Tag></TagSet></Tagging>'
      })
      assert.equal(empty_key.status, 400)

      assert.equal(
        (
          await client.request({
            method: 'DELETE',
            path: encodeS3Path(bucket, undefined, 'tagging')
          })
        ).status,
        204
      )
    }
  },
  {
    name: 'bucket_cors_and_preflight',
    run: async (client) => {
      const bucket = await client.createBucket(client.uniqueBucket('b-cors'))
      const cors_xml =
        '<CORSConfiguration><CORSRule><AllowedOrigin>https://app.example.com</AllowedOrigin><AllowedMethod>GET</AllowedMethod><AllowedMethod>PUT</AllowedMethod><AllowedHeader>*</AllowedHeader><MaxAgeSeconds>600</MaxAgeSeconds></CORSRule></CORSConfiguration>'
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(bucket, undefined, 'cors'),
            body: cors_xml
          })
        ).status,
        200
      )
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, 'cors')
      })
      assert.equal(got.status, 200)
      assert.equal(xmlTag(got.text, 'AllowedOrigin'), 'https://app.example.com')

      const preflight = await client.request({
        method: 'OPTIONS',
        path: encodeS3Path(bucket, 'demo.txt'),
        signed: false,
        headers: {
          origin: 'https://app.example.com',
          'access-control-request-method': 'GET'
        }
      })
      assert.ok([200, 204].includes(preflight.status))
      assert.equal(
        preflight.headers.get('access-control-allow-origin'),
        'https://app.example.com'
      )

      assert.equal(
        (
          await client.request({
            method: 'DELETE',
            path: encodeS3Path(bucket, undefined, 'cors')
          })
        ).status,
        204
      )
      const after_del = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, 'cors')
      })
      assertS3Error(after_del, 404, 'NoSuchCORSConfiguration')
    }
  },
  {
    name: 'bucket_lifecycle_and_encryption',
    run: async (client) => {
      const bucket = await client.createBucket(client.uniqueBucket('b-lc'))
      const bad_days0 =
        '<LifecycleConfiguration><Rule><ID>zero</ID><Filter><Prefix>tmp/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>0</Days></Expiration></Rule></LifecycleConfiguration>'
      const bad_res = await client.request({
        method: 'PUT',
        path: encodeS3Path(bucket, undefined, 'lifecycle'),
        body: bad_days0
      })
      assert.equal(bad_res.status, 400)

      const good_lc =
        '<LifecycleConfiguration><Rule><ID>expire-logs</ID><Filter><Prefix>logs/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>30</Days></Expiration></Rule></LifecycleConfiguration>'
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(bucket, undefined, 'lifecycle'),
            body: good_lc
          })
        ).status,
        200
      )
      const got_lc = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, 'lifecycle')
      })
      assert.equal(got_lc.status, 200)
      assert.equal(xmlTag(got_lc.text, 'ID'), 'expire-logs')
      assert.equal(
        (
          await client.request({
            method: 'DELETE',
            path: encodeS3Path(bucket, undefined, 'lifecycle')
          })
        ).status,
        204
      )

      const enc_xml =
        '<ServerSideEncryptionConfiguration><Rule><ApplyServerSideEncryptionByDefault><SSEAlgorithm>AES256</SSEAlgorithm></ApplyServerSideEncryptionByDefault><BucketKeyEnabled>true</BucketKeyEnabled></Rule></ServerSideEncryptionConfiguration>'
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(bucket, undefined, 'encryption'),
            body: enc_xml
          })
        ).status,
        200
      )
      const got_enc = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, 'encryption')
      })
      assert.equal(got_enc.status, 200)
      assert.equal(xmlTag(got_enc.text, 'SSEAlgorithm'), 'AES256')
      assert.equal(
        (
          await client.request({
            method: 'DELETE',
            path: encodeS3Path(bucket, undefined, 'encryption')
          })
        ).status,
        204
      )
    }
  },
  {
    name: 'bucket_quota_and_usage',
    run: async (client) => {
      const bucket = await client.createBucket(client.uniqueBucket('b-quota'))
      const quota_xml =
        '<QuotaConfiguration><MaxLogicalBytes>1024</MaxLogicalBytes><MaxObjectCount>5</MaxObjectCount></QuotaConfiguration>'
      const put_q = await client.request({
        method: 'PUT',
        path: encodeS3Path(bucket, undefined, 'quota'),
        body: quota_xml
      })
      assert.equal(put_q.status, 200)

      const got_q = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, 'quota')
      })
      assert.equal(got_q.status, 200)
      assert.equal(xmlTag(got_q.text, 'MaxLogicalBytes'), '1024')

      await client.putObject(bucket, 'small.bin', Buffer.alloc(128, 7))
      const usage = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, 'usage')
      })
      assert.equal(usage.status, 200)

      const over = await client.request({
        method: 'PUT',
        path: encodeS3Path(bucket, 'too-big.bin'),
        body: Buffer.alloc(2048, 9)
      })
      assert.ok(
        [403, 413, 507].includes(over.status),
        `expected quota rejection, got ${over.status}: ${over.text}`
      )

      assert.equal(
        (
          await client.request({
            method: 'DELETE',
            path: encodeS3Path(bucket, undefined, 'quota')
          })
        ).status,
        204
      )
    }
  }
]
