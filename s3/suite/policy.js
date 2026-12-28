// Bucket policy, PublicAccessBlock, and Object Lock (retention & legal hold) tests.

import assert from 'node:assert/strict'
import { assertS3Error, encodeS3Path, xmlTag } from './client.js'

export const policyScenarioLi = [
  {
    name: 'bucket_policy_public_access_block_and_status',
    run: async (client) => {
      const bucket = await client.createBucket(client.uniqueBucket('p-pab')),
        public_policy = JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            {
              Sid: 'PublicRead',
              Effect: 'Allow',
              Principal: '*',
              Action: 's3:GetObject',
              Resource: `arn:aws:s3:::${bucket}/*`
            }
          ]
        })

      await client.putObject(bucket, 'pub.txt', 'open-content')
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(bucket, undefined, 'policy'),
            body: public_policy
          })
        ).status,
        204
      )

      const status = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, 'policyStatus')
      })
      assert.equal(status.status, 200)
      assert.equal(xmlTag(status.text, 'IsPublic'), 'true')

      const anon_ok = await client.getObject(bucket, 'pub.txt', {}, '')
      assert.equal(anon_ok.status, 200)
      const direct_anon = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, 'pub.txt'),
        signed: false
      })
      assert.equal(direct_anon.status, 200)

      const pab_xml =
        '<PublicAccessBlockConfiguration><BlockPublicAcls>true</BlockPublicAcls><IgnorePublicAcls>true</IgnorePublicAcls><BlockPublicPolicy>true</BlockPublicPolicy><RestrictPublicBuckets>true</RestrictPublicBuckets></PublicAccessBlockConfiguration>'
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(bucket, undefined, 'publicAccessBlock'),
            body: pab_xml
          })
        ).status,
        200
      )

      const blocked_anon = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, 'pub.txt'),
        signed: false
      })
      assertS3Error(blocked_anon, 403, 'AccessDenied')

      const blocked_put_policy = await client.request({
        method: 'PUT',
        path: encodeS3Path(bucket, undefined, 'policy'),
        body: public_policy
      })
      assertS3Error(blocked_put_policy, 403, 'AccessDenied')
    }
  },
  {
    name: 'object_lock_legal_hold_and_governance_retention',
    run: async (client) => {
      const bucket = await client.createBucket(client.uniqueBucket('p-lock'), {
        'x-amz-bucket-object-lock-enabled': 'true'
      })
      const lock_cfg = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, 'object-lock')
      })
      assert.equal(lock_cfg.status, 200)
      assert.equal(xmlTag(lock_cfg.text, 'ObjectLockEnabled'), 'Enabled')

      await client.putObject(bucket, 'locked.txt', 'immutable-data')
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(bucket, 'locked.txt', 'legal-hold'),
            body: '<LegalHold><Status>ON</Status></LegalHold>'
          })
        ).status,
        200
      )
      const hold_state = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, 'locked.txt', 'legal-hold')
      })
      assert.equal(hold_state.status, 200)
      assert.equal(xmlTag(hold_state.text, 'Status'), 'ON')

      const ver_list = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, undefined, 'versions')
      })
      const ver_id = xmlTag(ver_list.text, 'VersionId')
      assert.ok(ver_id)

      const del_held = await client.deleteObject(
        bucket,
        'locked.txt',
        {},
        `versionId=${encodeURIComponent(ver_id)}`
      )
      assertS3Error(del_held, 403, 'AccessDenied')

      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(bucket, 'locked.txt', 'legal-hold'),
            body: '<LegalHold><Status>OFF</Status></LegalHold>'
          })
        ).status,
        200
      )

      const retain_until = new Date(Date.now() + 3_600_000).toISOString()
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(bucket, 'locked.txt', 'retention'),
            body: `<Retention><Mode>GOVERNANCE</Mode><RetainUntilDate>${retain_until}</RetainUntilDate></Retention>`
          })
        ).status,
        200
      )
      const del_gov = await client.deleteObject(
        bucket,
        'locked.txt',
        {},
        `versionId=${encodeURIComponent(ver_id)}`
      )
      assertS3Error(del_gov, 403, 'AccessDenied')

      const del_bypass = await client.deleteObject(
        bucket,
        'locked.txt',
        { 'x-amz-bypass-governance-retention': 'true' },
        `versionId=${encodeURIComponent(ver_id)}`
      )
      assert.equal(del_bypass.status, 204)
    }
  }
]
