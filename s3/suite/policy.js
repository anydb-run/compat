// Bucket policy, PublicAccessBlock, expired POST policy, and Object Lock tests (55 cases).

import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { deriveSigningKey, formatAmzDate } from '../config.js'
import { assertS3Error, encodeS3Path, sleep, xmlTag, xmlTagAll } from './client.js'

const publicReadPolicy = (bucket) =>
  JSON.stringify({
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'PublicRead',
        Effect: 'Allow',
        Principal: '*',
        Action: ['s3:GetObject', 's3:ListBucket'],
        Resource: [`arn:aws:s3:::${bucket}`, `arn:aws:s3:::${bucket}/*`]
      }
    ]
  })

const createLockBucket = (client, prefix = 'p-ol') =>
  client.createBucket(client.uniqueBucket(prefix), {
    'x-amz-bucket-object-lock-enabled': 'true'
  })

const futureIso = (offset_ms = 3_600_000) => new Date(Date.now() + offset_ms).toISOString()

const retentionXml = (mode, until_iso) =>
  `<Retention><Mode>${mode}</Mode><RetainUntilDate>${until_iso}</RetainUntilDate></Retention>`

const legalHoldXml = (status) => `<LegalHold><Status>${status}</Status></LegalHold>`

const latestVersionId = async (client, bucket, key) => {
  const head = await client.headObject(bucket, key)
  assert.equal(head.status, 200)
  const vid = head.headers.get('x-amz-version-id')
  assert.ok(vid)
  return vid
}

export const policyScenarioLi = [
  // Bucket policy & PublicAccessBlock (15 cases)
  {
    name: 'test_bucket_policy',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('p-pol1'))
      await client.putObject(b, 'pub.txt', 'hello-v1')
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(b, undefined, 'policy'),
            body: publicReadPolicy(b)
          })
        ).status,
        204
      )
      const list = await client.request({
        method: 'GET',
        path: encodeS3Path(b),
        signed: false
      })
      assert.equal(list.status, 200)
      assert.ok(xmlTagAll(list.text, 'Key').includes('pub.txt'))
      assert.equal(
        (
          await client.request({
            method: 'GET',
            path: encodeS3Path(b, 'pub.txt'),
            signed: false
          })
        ).text,
        'hello-v1'
      )
    }
  },
  {
    name: 'test_bucketv2_policy',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('p-pol2'))
      await client.putObject(b, 'pub.txt', 'hello-v2')
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(b, undefined, 'policy'),
            body: publicReadPolicy(b)
          })
        ).status,
        204
      )
      const list = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'list-type=2'),
        signed: false
      })
      assert.equal(list.status, 200)
      assert.ok(xmlTagAll(list.text, 'Key').includes('pub.txt'))
    }
  },
  {
    name: 'test_set_get_del_bucket_policy',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('p-sgd')),
        pol = publicReadPolicy(b)
      assertS3Error(
        await client.request({
          method: 'GET',
          path: encodeS3Path(b, undefined, 'policy')
        }),
        404,
        'NoSuchBucketPolicy'
      )
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(b, undefined, 'policy'),
            body: pol
          })
        ).status,
        204
      )
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'policy')
      })
      assert.equal(got.status, 200)
      assert.deepEqual(JSON.parse(got.text), JSON.parse(pol))
      assert.equal(
        (
          await client.request({
            method: 'DELETE',
            path: encodeS3Path(b, undefined, 'policy')
          })
        ).status,
        204
      )
      assertS3Error(
        await client.request({
          method: 'GET',
          path: encodeS3Path(b, undefined, 'policy')
        }),
        404,
        'NoSuchBucketPolicy'
      )
    }
  },
  {
    name: 'test_bucket_policy_another_bucket',
    run: async (client) => {
      const b1 = await client.createBucket(client.uniqueBucket('p-ab1')),
        b2 = await client.createBucket(client.uniqueBucket('p-ab2'))
      await client.putObject(b2, 'secret.txt', 'hidden')
      const put_pol = await client.request({
        method: 'PUT',
        path: encodeS3Path(b1, undefined, 'policy'),
        body: publicReadPolicy(b2)
      })
      assert.equal(put_pol.status, 204)
      assertS3Error(
        await client.request({
          method: 'GET',
          path: encodeS3Path(b2, 'secret.txt'),
          signed: false
        }),
        403,
        'AccessDenied'
      )
      assertS3Error(
        await client.request({
          method: 'GET',
          path: encodeS3Path(b1),
          signed: false
        }),
        403,
        'AccessDenied'
      )
    }
  },
  {
    name: 'test_bucketv2_policy_another_bucket',
    run: async (client) => {
      const b1 = await client.createBucket(client.uniqueBucket('p-ab21')),
        b2 = await client.createBucket(client.uniqueBucket('p-ab22'))
      await client.putObject(b2, 'secret.txt', 'hidden')
      const put_pol = await client.request({
        method: 'PUT',
        path: encodeS3Path(b1, undefined, 'policy'),
        body: publicReadPolicy(b2)
      })
      assert.equal(put_pol.status, 204)
      assertS3Error(
        await client.request({
          method: 'GET',
          path: encodeS3Path(b2, undefined, 'list-type=2'),
          signed: false
        }),
        403,
        'AccessDenied'
      )
    }
  },
  {
    name: 'test_get_bucket_policy_status',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('p-stat'))
      assertS3Error(
        await client.request({
          method: 'GET',
          path: encodeS3Path(b, undefined, 'policyStatus')
        }),
        404,
        'NoSuchBucketPolicy'
      )
      const put_pol = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'policy'),
        body: publicReadPolicy(b)
      })
      assert.equal(put_pol.status, 204)
      const st = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'policyStatus')
      })
      assert.equal(st.status, 200)
      assert.equal(xmlTag(st.text, 'IsPublic'), 'true')
    }
  },
  {
    name: 'test_get_nonpublicpolicy_principal_bucket_policy_status',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('p-npstat')),
        non_public = JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { AWS: 'arn:aws:iam::1:root' },
              Action: 's3:ListBucket',
              Resource: `arn:aws:s3:::${b}`
            }
          ]
        })
      const put_pol = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'policy'),
        body: non_public
      })
      assert.equal(put_pol.status, 204)
      const st = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'policyStatus')
      })
      assert.equal(st.status, 200)
      assert.equal(xmlTag(st.text, 'IsPublic'), 'false')
    }
  },
  {
    name: 'test_bucket_policy_allow_notprincipal',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('p-notp'))
      await client.putObject(b, 'open.txt', 'via-notprincipal')
      const pol = JSON.stringify({
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            NotPrincipal: { AWS: 'arn:aws:iam::999999:user/none' },
            Action: 's3:GetObject',
            Resource: `arn:aws:s3:::${b}/*`
          }
        ]
      })
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(b, undefined, 'policy'),
            body: pol
          })
        ).status,
        204
      )
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, 'open.txt'),
        signed: false
      })
      assert.equal(got.status, 200)
      assert.equal(got.text, 'via-notprincipal')
    }
  },
  {
    name: 'test_multipart_upload_on_a_bucket_with_policy',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('p-mpol'))
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'policy'),
        body: JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { AWS: 'arn:aws:iam::1:root' },
              Action: ['s3:PutObject', 's3:GetObject'],
              Resource: `arn:aws:s3:::${b}/*`
            }
          ]
        })
      })
      const { upload_id } = await client.createMultipartUpload(b, 'mp.bin'),
        p1 = await client.uploadPart(b, 'mp.bin', upload_id, 1, 'part-data')
      const comp = await client.completeMultipartUpload(b, 'mp.bin', upload_id, [
        { part_number: 1, etag: p1.headers.get('etag') }
      ])
      assert.equal(comp.status, 200)
      assert.equal((await client.getObject(b, 'mp.bin')).text, 'part-data')
    }
  },
  {
    name: 'test_put_get_delete_public_block',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('p-pab')),
        xml =
          '<PublicAccessBlockConfiguration><BlockPublicAcls>true</BlockPublicAcls><IgnorePublicAcls>true</IgnorePublicAcls><BlockPublicPolicy>true</BlockPublicPolicy><RestrictPublicBuckets>true</RestrictPublicBuckets></PublicAccessBlockConfiguration>'
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(b, undefined, 'publicAccessBlock'),
            body: xml
          })
        ).status,
        200
      )
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'publicAccessBlock')
      })
      assert.equal(got.status, 200)
      assert.equal(xmlTag(got.text, 'BlockPublicPolicy'), 'true')
      assert.equal(
        (
          await client.request({
            method: 'DELETE',
            path: encodeS3Path(b, undefined, 'publicAccessBlock')
          })
        ).status,
        204
      )
      assertS3Error(
        await client.request({
          method: 'GET',
          path: encodeS3Path(b, undefined, 'publicAccessBlock')
        }),
        404,
        'NoSuchPublicAccessBlockConfiguration'
      )
    }
  },
  {
    name: 'test_put_public_block',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('p-pabput'))
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'publicAccessBlock'),
        body: '<PublicAccessBlockConfiguration><BlockPublicPolicy>true</BlockPublicPolicy></PublicAccessBlockConfiguration>'
      })
      assert.equal(res.status, 200)
    }
  },
  {
    name: 'test_get_undefined_public_block',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('p-pab404'))
      const res = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'publicAccessBlock')
      })
      assertS3Error(res, 404, 'NoSuchPublicAccessBlockConfiguration')
    }
  },
  {
    name: 'test_block_public_policy',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('p-bpp'))
      const put_pab = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'publicAccessBlock'),
        body: '<PublicAccessBlockConfiguration><BlockPublicPolicy>true</BlockPublicPolicy></PublicAccessBlockConfiguration>'
      })
      assert.equal(put_pab.status, 200)
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'policy'),
        body: publicReadPolicy(b)
      })
      assertS3Error(res, 403, 'AccessDenied')
    }
  },
  {
    name: 'test_block_public_policy_with_principal',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('p-bppp'))
      const put_pab = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'publicAccessBlock'),
        body: '<PublicAccessBlockConfiguration><BlockPublicPolicy>true</BlockPublicPolicy></PublicAccessBlockConfiguration>'
      })
      assert.equal(put_pab.status, 200)
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'policy'),
        body: JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { AWS: 'arn:aws:iam::1:root' },
              Action: 's3:GetObject',
              Resource: `arn:aws:s3:::${b}/*`
            }
          ]
        })
      })
      assert.equal(res.status, 204)
    }
  },
  {
    name: 'test_get_public_block_deny_bucket_policy',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('p-gpbd'))
      await client.putObject(b, 'k.txt', 'data')
      const put_pol = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'policy'),
        body: publicReadPolicy(b)
      })
      assert.equal(put_pol.status, 204)
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'publicAccessBlock'),
        body: '<PublicAccessBlockConfiguration><RestrictPublicBuckets>true</RestrictPublicBuckets></PublicAccessBlockConfiguration>'
      })
      assertS3Error(
        await client.request({
          method: 'GET',
          path: encodeS3Path(b, 'k.txt'),
          signed: false
        }),
        403,
        'AccessDenied'
      )
    }
  },
  {
    name: 'test_post_object_expired_policy',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('p-postexp')),
        { amz_date, date_stamp } = formatAmzDate(),
        credential = `${client.access_key}/${date_stamp}/${client.region}/s3/aws4_request`,
        policy_obj = {
          expiration: new Date(Date.now() - 60_000).toISOString(),
          conditions: [
            { bucket: b },
            ['starts-with', '$key', 'uploads/'],
            ['starts-with', '$x-amz-algorithm', ''],
            ['starts-with', '$x-amz-credential', ''],
            ['starts-with', '$x-amz-date', '']
          ]
        },
        policy_b64 = Buffer.from(JSON.stringify(policy_obj)).toString('base64'),
        signing_key = deriveSigningKey(client.secret_key, date_stamp, client.region, 's3'),
        signature = createHmac('sha256', signing_key).update(policy_b64).digest('hex'),
        res = await client.postForm(b, [
          ['key', 'uploads/expired.txt'],
          ['bucket', b],
          ['policy', policy_b64],
          ['x-amz-algorithm', 'AWS4-HMAC-SHA256'],
          ['x-amz-credential', credential],
          ['x-amz-date', amz_date],
          ['x-amz-signature', signature]
        ])
      assertS3Error(res, 403, 'AccessDenied')
    }
  },

  // Object Lock invalid bucket checks (6 cases)
  {
    name: 'test_object_lock_get_legal_hold_invalid_bucket',
    run: async (client) => {
      const res = await client.request({
        method: 'GET',
        path: encodeS3Path(client.uniqueBucket('p-olnob'), 'k.txt', 'legal-hold')
      })
      assertS3Error(res, 404, 'NoSuchBucket')
    }
  },
  {
    name: 'test_object_lock_get_obj_lock_invalid_bucket',
    run: async (client) => {
      const res = await client.request({
        method: 'GET',
        path: encodeS3Path(client.uniqueBucket('p-olnob'), undefined, 'object-lock')
      })
      assertS3Error(res, 404, 'NoSuchBucket')
    }
  },
  {
    name: 'test_object_lock_get_obj_retention_invalid_bucket',
    run: async (client) => {
      const res = await client.request({
        method: 'GET',
        path: encodeS3Path(client.uniqueBucket('p-olnob'), 'k.txt', 'retention')
      })
      assertS3Error(res, 404, 'NoSuchBucket')
    }
  },
  {
    name: 'test_object_lock_put_legal_hold_invalid_bucket',
    run: async (client) => {
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(client.uniqueBucket('p-olnob'), 'k.txt', 'legal-hold'),
        body: legalHoldXml('ON')
      })
      assertS3Error(res, 404, 'NoSuchBucket')
    }
  },
  {
    name: 'test_object_lock_put_obj_lock_invalid_bucket',
    run: async (client) => {
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(client.uniqueBucket('p-olnob'), undefined, 'object-lock'),
        body: '<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled></ObjectLockConfiguration>'
      })
      assertS3Error(res, 404, 'NoSuchBucket')
    }
  },
  {
    name: 'test_object_lock_put_obj_retention_invalid_bucket',
    run: async (client) => {
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(client.uniqueBucket('p-olnob'), 'k.txt', 'retention'),
        body: retentionXml('GOVERNANCE', futureIso())
      })
      assertS3Error(res, 404, 'NoSuchBucket')
    }
  },

  // Object Lock configuration, legal hold, retention, and delete rules (33 cases)
  {
    name: 'test_object_lock_put_obj_lock',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olput')
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'object-lock'),
        body: '<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule><DefaultRetention><Mode>GOVERNANCE</Mode><Days>5</Days></DefaultRetention></Rule></ObjectLockConfiguration>'
      })
      assert.equal(res.status, 200)
    }
  },
  {
    name: 'test_object_lock_get_obj_lock',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olget')
      const res = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'object-lock')
      })
      assert.equal(res.status, 200)
      assert.equal(xmlTag(res.text, 'ObjectLockEnabled'), 'Enabled')
    }
  },
  {
    name: 'test_object_lock_put_obj_lock_enable_after_create',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('p-oleac'))
      await client.enableVersioning(b)
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'object-lock'),
        body: '<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled></ObjectLockConfiguration>'
      })
      assert.equal(res.status, 200)
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'object-lock')
      })
      assert.equal(xmlTag(got.text, 'ObjectLockEnabled'), 'Enabled')
    }
  },
  {
    name: 'test_object_lock_put_obj_lock_invalid_days',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olid')
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'object-lock'),
        body: '<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule><DefaultRetention><Mode>GOVERNANCE</Mode><Days>0</Days></DefaultRetention></Rule></ObjectLockConfiguration>'
      })
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },
  {
    name: 'test_object_lock_put_obj_lock_invalid_years',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-oliy')
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'object-lock'),
        body: '<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule><DefaultRetention><Mode>GOVERNANCE</Mode><Years>0</Years></DefaultRetention></Rule></ObjectLockConfiguration>'
      })
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },
  {
    name: 'test_object_lock_put_obj_lock_invalid_mode',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olim')
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'object-lock'),
        body: '<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule><DefaultRetention><Mode>INVALID</Mode><Days>1</Days></DefaultRetention></Rule></ObjectLockConfiguration>'
      })
      assertS3Error(res, 400, 'MalformedXML')
    }
  },
  {
    name: 'test_object_lock_put_obj_lock_invalid_status',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olis')
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'object-lock'),
        body: '<ObjectLockConfiguration><ObjectLockEnabled>Disabled</ObjectLockEnabled></ObjectLockConfiguration>'
      })
      assertS3Error(res, 400, 'MalformedXML')
    }
  },
  {
    name: 'test_object_lock_put_obj_lock_with_days_and_years',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-oldy')
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'object-lock'),
        body: '<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule><DefaultRetention><Mode>GOVERNANCE</Mode><Days>1</Days><Years>1</Years></DefaultRetention></Rule></ObjectLockConfiguration>'
      })
      assertS3Error(res, 400, 'MalformedXML')
    }
  },
  {
    name: 'test_object_lock_suspend_versioning',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olsusp')
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'versioning'),
        body: '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Suspended</Status></VersioningConfiguration>'
      })
      assertS3Error(res, 400, 'InvalidRequest')
    }
  },
  {
    name: 'test_object_lock_put_legal_hold',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olplh')
      await client.putObject(b, 'k.txt', 'data')
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'legal-hold'),
        body: legalHoldXml('ON')
      })
      assert.equal(res.status, 200)
    }
  },
  {
    name: 'test_object_lock_get_legal_hold',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olglh')
      await client.putObject(b, 'k.txt', 'data')
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'legal-hold'),
        body: legalHoldXml('ON')
      })
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, 'k.txt', 'legal-hold')
      })
      assert.equal(got.status, 200)
      assert.equal(xmlTag(got.text, 'Status'), 'ON')
    }
  },
  {
    name: 'test_object_lock_put_legal_hold_invalid_status',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-ollhis')
      await client.putObject(b, 'k.txt', 'data')
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'legal-hold'),
        body: legalHoldXml('MAYBE')
      })
      assertS3Error(res, 400, 'MalformedXML')
    }
  },
  {
    name: 'test_object_lock_delete_object_with_legal_hold_on',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-oldlhon')
      await client.putObject(b, 'k.txt', 'held')
      const vid = await latestVersionId(client, b, 'k.txt')
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'legal-hold'),
        body: legalHoldXml('ON')
      })
      assertS3Error(
        await client.deleteObject(b, 'k.txt', {}, `versionId=${encodeURIComponent(vid)}`),
        403,
        'AccessDenied'
      )
    }
  },
  {
    name: 'test_object_lock_delete_object_with_legal_hold_off',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-oldlhoff')
      await client.putObject(b, 'k.txt', 'released')
      const vid = await latestVersionId(client, b, 'k.txt')
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'legal-hold'),
        body: legalHoldXml('ON')
      })
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'legal-hold'),
        body: legalHoldXml('OFF')
      })
      assert.equal(
        (await client.deleteObject(b, 'k.txt', {}, `versionId=${encodeURIComponent(vid)}`)).status,
        204
      )
    }
  },
  {
    name: 'test_object_lock_delete_multipart_object_with_legal_hold_on',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olmplh'),
        { upload_id } = await client.createMultipartUpload(b, 'mp.bin'),
        p1 = await client.uploadPart(b, 'mp.bin', upload_id, 1, 'mp-held'),
        comp = await client.completeMultipartUpload(b, 'mp.bin', upload_id, [
          { part_number: 1, etag: p1.headers.get('etag') }
        ]),
        vid = comp.headers.get('x-amz-version-id')
      assert.ok(vid)
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'mp.bin', 'legal-hold'),
        body: legalHoldXml('ON')
      })
      assertS3Error(
        await client.deleteObject(b, 'mp.bin', {}, `versionId=${encodeURIComponent(vid)}`),
        403,
        'AccessDenied'
      )
    }
  },
  {
    name: 'test_object_lock_put_obj_retention',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olpret')
      await client.putObject(b, 'k.txt', 'retained')
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'retention'),
        body: retentionXml('GOVERNANCE', futureIso())
      })
      assert.equal(res.status, 200)
    }
  },
  {
    name: 'test_object_lock_get_obj_retention',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olgret')
      await client.putObject(b, 'k.txt', 'retained')
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'retention'),
        body: retentionXml('GOVERNANCE', futureIso())
      })
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, 'k.txt', 'retention')
      })
      assert.equal(got.status, 200)
      assert.equal(xmlTag(got.text, 'Mode'), 'GOVERNANCE')
    }
  },
  {
    name: 'test_object_lock_get_obj_retention_iso8601',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-oliso'),
        until = futureIso(3_600_000).replace(/\.\d{3}Z$/, 'Z')
      await client.putObject(b, 'k.txt', 'retained')
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'retention'),
        body: retentionXml('GOVERNANCE', until)
      })
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, 'k.txt', 'retention')
      })
      assert.equal(got.status, 200)
      const ret_date = xmlTag(got.text, 'RetainUntilDate')
      assert.ok(ret_date && !Number.isNaN(Date.parse(ret_date)))
    }
  },
  {
    name: 'test_object_lock_put_obj_retention_invalid_mode',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olrim')
      await client.putObject(b, 'k.txt', 'retained')
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'retention'),
        body: retentionXml('INVALID', futureIso())
      })
      assertS3Error(res, 400, 'MalformedXML')
    }
  },
  {
    name: 'test_object_lock_put_obj_retention_versionid',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olrv'),
        p1 = await client.putObject(b, 'k.txt', 'v1'),
        v1 = p1.headers.get('x-amz-version-id')
      await client.putObject(b, 'k.txt', 'v2')
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(b, 'k.txt', `retention&versionId=${encodeURIComponent(v1)}`),
            body: retentionXml('GOVERNANCE', futureIso())
          })
        ).status,
        200
      )
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, 'k.txt', `retention&versionId=${encodeURIComponent(v1)}`)
      })
      assert.equal(got.status, 200)
      assert.equal(xmlTag(got.text, 'Mode'), 'GOVERNANCE')
    }
  },
  {
    name: 'test_object_lock_delete_object_with_retention',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-oldret')
      await client.putObject(b, 'k.txt', 'locked')
      const vid = await latestVersionId(client, b, 'k.txt')
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'retention'),
        body: retentionXml('GOVERNANCE', futureIso())
      })
      assertS3Error(
        await client.deleteObject(b, 'k.txt', {}, `versionId=${encodeURIComponent(vid)}`),
        403,
        'AccessDenied'
      )
      assert.equal(
        (
          await client.deleteObject(
            b,
            'k.txt',
            { 'x-amz-bypass-governance-retention': 'true' },
            `versionId=${encodeURIComponent(vid)}`
          )
        ).status,
        204
      )
    }
  },
  {
    name: 'test_object_lock_delete_object_with_retention_and_marker',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-oldrm')
      await client.putObject(b, 'k.txt', 'locked')
      const vid = await latestVersionId(client, b, 'k.txt')
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'retention'),
        body: retentionXml('GOVERNANCE', futureIso())
      })
      const dm = await client.deleteObject(b, 'k.txt')
      assert.equal(dm.status, 204)
      assert.equal(dm.headers.get('x-amz-delete-marker'), 'true')
      assertS3Error(
        await client.deleteObject(b, 'k.txt', {}, `versionId=${encodeURIComponent(vid)}`),
        403,
        'AccessDenied'
      )
    }
  },
  {
    name: 'test_object_lock_delete_multipart_object_with_retention',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-oldmpret'),
        { upload_id } = await client.createMultipartUpload(b, 'mp.bin'),
        p1 = await client.uploadPart(b, 'mp.bin', upload_id, 1, 'mp-locked'),
        comp = await client.completeMultipartUpload(b, 'mp.bin', upload_id, [
          { part_number: 1, etag: p1.headers.get('etag') }
        ]),
        vid = comp.headers.get('x-amz-version-id')
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'mp.bin', 'retention'),
        body: retentionXml('GOVERNANCE', futureIso())
      })
      assertS3Error(
        await client.deleteObject(b, 'mp.bin', {}, `versionId=${encodeURIComponent(vid)}`),
        403,
        'AccessDenied'
      )
    }
  },
  {
    name: 'test_object_lock_multi_delete_object_with_retention',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olmdret')
      await client.putObject(b, 'k.txt', 'locked')
      const vid = await latestVersionId(client, b, 'k.txt')
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'retention'),
        body: retentionXml('GOVERNANCE', futureIso())
      })
      const body = `<Delete><Object><Key>k.txt</Key><VersionId>${vid}</VersionId></Object></Delete>`
      const res = await client.request({
        method: 'POST',
        path: encodeS3Path(b, undefined, 'delete'),
        body
      })
      assert.equal(res.status, 200)
      assert.ok(xmlTagAll(res.text, 'Error').length === 1)
      assert.equal(xmlTag(res.text, 'Code'), 'AccessDenied')
    }
  },
  {
    name: 'test_object_lock_changing_mode_from_compliance',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olcomp')
      await client.putObject(b, 'k.txt', 'compliance')
      // Generate the short window right before the retention PUT so cluster
      // round-trip latency does not consume the compliance window.
      const short_until = futureIso(5_000)
      let retention_set = false
      try {
        assert.equal(
          (
            await client.request({
              method: 'PUT',
              path: encodeS3Path(b, 'k.txt', 'retention'),
              body: retentionXml('COMPLIANCE', short_until)
            })
          ).status,
          200
        )
        retention_set = true
        const downgrade = await client.request({
          method: 'PUT',
          path: encodeS3Path(b, 'k.txt', 'retention'),
          headers: { 'x-amz-bypass-governance-retention': 'true' },
          body: retentionXml('GOVERNANCE', futureIso(60_000))
        })
        assertS3Error(downgrade, 403, 'AccessDenied')
      } finally {
        // Wait for the short COMPLIANCE window to expire so cleanup deletes cleanly.
        if (retention_set) {
          const wait_ms = Math.max(0, Date.parse(short_until) - Date.now() + 300)
          if (wait_ms > 0) await sleep(wait_ms)
        }
      }
    }
  },
  {
    name: 'test_object_lock_changing_mode_from_governance_with_bypass',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olgwb')
      await client.putObject(b, 'k.txt', 'gov')
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'retention'),
        body: retentionXml('GOVERNANCE', futureIso(3_600_000))
      })
      const shorten = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'retention'),
        headers: { 'x-amz-bypass-governance-retention': 'true' },
        body: retentionXml('GOVERNANCE', futureIso(120_000))
      })
      assert.equal(shorten.status, 200)
    }
  },
  {
    name: 'test_object_lock_changing_mode_from_governance_without_bypass',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olgnob')
      await client.putObject(b, 'k.txt', 'gov')
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'retention'),
        body: retentionXml('GOVERNANCE', futureIso(3_600_000))
      })
      const shorten = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'retention'),
        body: retentionXml('GOVERNANCE', futureIso(120_000))
      })
      assertS3Error(shorten, 403, 'AccessDenied')
    }
  },
  {
    name: 'test_object_lock_put_obj_retention_increase_period',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olinc')
      await client.putObject(b, 'k.txt', 'gov')
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'retention'),
        body: retentionXml('GOVERNANCE', futureIso(300_000))
      })
      const inc = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'retention'),
        body: retentionXml('GOVERNANCE', futureIso(3_600_000))
      })
      assert.equal(inc.status, 200)
    }
  },
  {
    name: 'test_object_lock_put_obj_retention_shorten_period',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olsh')
      await client.putObject(b, 'k.txt', 'gov')
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'retention'),
        body: retentionXml('GOVERNANCE', futureIso(3_600_000))
      })
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'retention'),
        body: retentionXml('GOVERNANCE', futureIso(60_000))
      })
      assertS3Error(res, 403, 'AccessDenied')
    }
  },
  {
    name: 'test_object_lock_put_obj_retention_shorten_period_bypass',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olshb')
      await client.putObject(b, 'k.txt', 'gov')
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'retention'),
        body: retentionXml('GOVERNANCE', futureIso(3_600_000))
      })
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'retention'),
        headers: { 'x-amz-bypass-governance-retention': 'true' },
        body: retentionXml('GOVERNANCE', futureIso(60_000))
      })
      assert.equal(res.status, 200)
    }
  },
  {
    name: 'test_object_lock_put_obj_retention_override_default_retention',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olovd')
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'object-lock'),
        body: '<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule><DefaultRetention><Mode>GOVERNANCE</Mode><Days>5</Days></DefaultRetention></Rule></ObjectLockConfiguration>'
      })
      await client.putObject(b, 'k.txt', 'default-locked')
      const override = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'k.txt', 'retention'),
        headers: { 'x-amz-bypass-governance-retention': 'true' },
        body: retentionXml('GOVERNANCE', futureIso(600_000))
      })
      assert.equal(override.status, 200)
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, 'k.txt', 'retention')
      })
      assert.equal(xmlTag(got.text, 'Mode'), 'GOVERNANCE')
    }
  },
  {
    name: 'test_object_lock_get_obj_metadata',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olmeta'),
        until = futureIso(3_600_000)
      await client.putObject(b, 'k.txt', 'locked-meta', {
        'x-amz-object-lock-mode': 'GOVERNANCE',
        'x-amz-object-lock-retain-until-date': until,
        'x-amz-object-lock-legal-hold': 'ON'
      })
      const head = await client.headObject(b, 'k.txt')
      assert.equal(head.status, 200)
      assert.equal(head.headers.get('x-amz-object-lock-mode'), 'GOVERNANCE')
      assert.equal(head.headers.get('x-amz-object-lock-legal-hold'), 'ON')
      assert.ok(head.headers.get('x-amz-object-lock-retain-until-date'))
    }
  },
  {
    name: 'test_object_lock_uploading_obj',
    run: async (client) => {
      const b = await createLockBucket(client, 'p-olup')
      await client.putObject(b, 'up.txt', 'immutable', {
        'x-amz-object-lock-mode': 'GOVERNANCE',
        'x-amz-object-lock-retain-until-date': futureIso(3_600_000)
      })
      const vid = await latestVersionId(client, b, 'up.txt')
      assertS3Error(
        await client.deleteObject(b, 'up.txt', {}, `versionId=${encodeURIComponent(vid)}`),
        403,
        'AccessDenied'
      )
    }
  }
]
