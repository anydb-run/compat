// SigV4 header authentication, negative signature checks, presigned URLs,
// and POST object form upload tests.

import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { deriveSigningKey, formatAmzDate, sha256Hex } from '../config.js'
import { assertS3Error, encodeS3Path } from './client.js'

export const authScenarioLi = [
  {
    name: 'sigv4_negative_auth_matrix',
    run: async (client) => {
      const bucket = await client.createBucket(client.uniqueBucket('a-neg'))
      await client.putObject(bucket, 'secret.txt', 'classified')

      const anon = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, 'secret.txt'),
        signed: false
      })
      assertS3Error(anon, 403, 'AccessDenied')

      const bad_ak = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, 'secret.txt'),
        access_key: 'AK00000000000000000000000000000000'
      })
      assertS3Error(bad_ak, 403, 'InvalidAccessKeyId')

      const bad_sig = await client.request({
        method: 'GET',
        path: encodeS3Path(bucket, 'secret.txt'),
        secret_key: 'wrong-secret-key'
      })
      assertS3Error(bad_sig, 403, 'SignatureDoesNotMatch')

      const old_date = new Date(Date.now() - 3600 * 1000).toISOString().replace(/[:-]|\.\d{3}/g, ''),
        skewed = await client.request({
          method: 'GET',
          path: encodeS3Path(bucket, 'secret.txt'),
          amz_date: old_date
        })
      assertS3Error(skewed, 403, 'RequestTimeTooSkewed')

      const bad_hash = await client.request({
        method: 'PUT',
        path: encodeS3Path(bucket, 'bad.txt'),
        body: 'real-body',
        headers: { 'x-amz-content-sha256': sha256Hex('different-body') }
      })
      assert.ok([400, 403].includes(bad_hash.status))
    }
  },
  {
    name: 'presigned_put_and_get_roundtrip_and_negative',
    run: async (client) => {
      const bucket = await client.createBucket(client.uniqueBucket('a-pre')),
        put_url = client.presign({
          method: 'PUT',
          path: encodeS3Path(bucket, 'pre.txt'),
          expires_sec: 120
        })
      const put_res = await fetch(put_url, { method: 'PUT', body: 'via-presigned' })
      assert.equal(put_res.status, 200)

      const get_url = client.presign({
        method: 'GET',
        path: encodeS3Path(bucket, 'pre.txt'),
        expires_sec: 120
      })
      const get_res = await fetch(get_url)
      assert.equal(get_res.status, 200)
      assert.equal(await get_res.text(), 'via-presigned')

      const tampered = get_url.replace(/X-Amz-Signature=[0-9a-f]+/, 'X-Amz-Signature=' + '0'.repeat(64))
      const bad_sig = await fetch(tampered)
      assert.equal(bad_sig.status, 403)

      const expired_url = client.presign({
        method: 'GET',
        path: encodeS3Path(bucket, 'pre.txt'),
        expires_sec: 1,
        amz_date: '20200101T000000Z'
      })
      const expired = await fetch(expired_url)
      assert.equal(expired.status, 403)
    }
  },
  {
    name: 'post_object_form_upload_and_policy_check',
    run: async (client) => {
      const bucket = await client.createBucket(client.uniqueBucket('a-post')),
        { amz_date, date_stamp } = formatAmzDate(),
        credential = `${client.access_key}/${date_stamp}/${client.region}/s3/aws4_request`,
        policy_obj = {
          expiration: new Date(Date.now() + 300_000).toISOString(),
          conditions: [
            { bucket },
            ['starts-with', '$key', 'uploads/'],
            { 'x-amz-algorithm': 'AWS4-HMAC-SHA256' },
            { 'x-amz-credential': credential },
            { 'x-amz-date': amz_date }
          ]
        },
        policy_b64 = Buffer.from(JSON.stringify(policy_obj)).toString('base64'),
        signing_key = deriveSigningKey(
          client.secret_key,
          date_stamp,
          client.region,
          's3'
        ),
        signature = createHmac('sha256', signing_key)
          .update(policy_b64)
          .digest('hex')

      const form = new FormData()
      form.append('key', 'uploads/form.txt')
      form.append('policy', policy_b64)
      form.append('x-amz-algorithm', 'AWS4-HMAC-SHA256')
      form.append('x-amz-credential', credential)
      form.append('x-amz-date', amz_date)
      form.append('x-amz-signature', signature)
      form.append('file', new Blob(['posted-via-form']), 'form.txt')

      const res = await fetch(`${client.endpoint}${encodeS3Path(bucket)}`, {
        method: 'POST',
        body: form
      })
      assert.ok([200, 201, 204].includes(res.status), `POST form failed (${res.status}): ${await res.text()}`)
      assert.equal(
        (await client.getObject(bucket, 'uploads/form.txt')).text,
        'posted-via-form'
      )
    }
  }
]
