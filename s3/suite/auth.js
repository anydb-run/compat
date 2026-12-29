// SigV4 header authentication, negative signature checks, presigned URLs,
// CORS presigned requests, and POST Policy form upload tests (38 cases).

import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { deriveSigningKey, formatAmzDate } from '../config.js'
import { assertS3Error, encodeS3Path, xmlTag } from './client.js'

const signPostPolicy = (client, policy_obj, opts = {}) => {
  const { amz_date, date_stamp } = formatAmzDate(opts.date),
    ak = opts.access_key ?? client.access_key,
    sk = opts.secret_key ?? client.secret_key,
    credential = `${ak}/${date_stamp}/${client.region}/s3/aws4_request`,
    policy_json =
      typeof policy_obj === 'string' ? policy_obj : JSON.stringify(policy_obj),
    policy_b64 = Buffer.from(policy_json).toString('base64'),
    signing_key = deriveSigningKey(sk, date_stamp, client.region, 's3'),
    signature = createHmac('sha256', signing_key)
      .update(policy_b64)
      .digest('hex')
  return { amz_date, credential, policy_b64, signature }
}

const buildPostFields = (
  bucket,
  key,
  signed,
  extra_fields = [],
  { omit_signature = false, omit_key = false } = {}
) => {
  const fields = []
  if (!omit_key && key !== undefined) fields.push(['key', key])
  fields.push(['bucket', bucket])
  fields.push(['policy', signed.policy_b64])
  fields.push(['x-amz-algorithm', 'AWS4-HMAC-SHA256'])
  fields.push(['x-amz-credential', signed.credential])
  fields.push(['x-amz-date', signed.amz_date])
  if (!omit_signature) fields.push(['x-amz-signature', signed.signature])
  for (const pair of extra_fields) fields.push(pair)
  return fields
}

const defaultPostPolicy = (bucket, key_prefix = 'uploads/', extra_conds = []) => ({
  expiration: new Date(Date.now() + 300_000).toISOString(),
  conditions: [
    { bucket },
    ['starts-with', '$key', key_prefix],
    ['starts-with', '$x-amz-algorithm', ''],
    ['starts-with', '$x-amz-credential', ''],
    ['starts-with', '$x-amz-date', ''],
    ...extra_conds
  ]
})

export const authScenarioLi = [
  // Header & anonymous auth
  {
    name: 'test_list_buckets_bad_auth',
    run: async (client) => {
      const res = await client.request({
        method: 'GET',
        path: '/',
        secret_key: 'wrong-secret-key'
      })
      assertS3Error(res, 403, 'SignatureDoesNotMatch')
    }
  },
  {
    name: 'test_list_buckets_invalid_auth',
    run: async (client) => {
      const res = await client.request({
        method: 'GET',
        path: '/',
        access_key: 'AK00000000000000000000000000000000'
      })
      assertS3Error(res, 403, 'InvalidAccessKeyId')
    }
  },
  {
    name: 'test_object_put_authenticated',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-put'))
      await client.putObject(b, 'auth.txt', 'authenticated-write')
      assert.equal(
        (await client.getObject(b, 'auth.txt')).text,
        'authenticated-write'
      )
    }
  },
  {
    name: 'test_object_write_expires',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-exp')),
        expires_val = 'Wed, 21 Oct 2037 07:28:00 GMT'
      await client.putObject(b, 'exp.txt', 'expiring', { expires: expires_val })
      const got = await client.getObject(b, 'exp.txt')
      assert.equal(got.status, 200)
      assert.equal(got.headers.get('expires'), expires_val)
    }
  },
  {
    name: 'test_object_anon_put',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-anonput'))
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, 'anon.txt'),
        body: 'nope',
        signed: false
      })
      assertS3Error(res, 403, 'AccessDenied')
    }
  },
  {
    name: 'test_bucket_list_objects_anonymous_fail',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-anonl1'))
      const res = await client.request({
        method: 'GET',
        path: encodeS3Path(b),
        signed: false
      })
      assertS3Error(res, 403, 'AccessDenied')
    }
  },
  {
    name: 'test_bucket_listv2_objects_anonymous_fail',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-anonl2'))
      const res = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'list-type=2'),
        signed: false
      })
      assertS3Error(res, 403, 'AccessDenied')
    }
  },

  // Presigned URLs & CORS presigned
  {
    name: 'test_object_raw_authenticated',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-rawok'))
      await client.putObject(b, 'raw.txt', 'raw-content')
      const url = client.presign({
          method: 'GET',
          path: encodeS3Path(b, 'raw.txt'),
          expires_sec: 120
        }),
        res = await fetch(url)
      assert.equal(res.status, 200)
      assert.equal(await res.text(), 'raw-content')
    }
  },
  {
    name: 'test_object_raw_authenticated_bucket_gone',
    run: async (client) => {
      const b = client.uniqueBucket('a-rawbg'),
        url = client.presign({
          method: 'GET',
          path: encodeS3Path(b, 'raw.txt'),
          expires_sec: 120
        }),
        res = await fetch(url)
      assert.equal(res.status, 404)
      assert.equal(xmlTag(await res.text(), 'Code'), 'NoSuchBucket')
    }
  },
  {
    name: 'test_object_raw_authenticated_object_gone',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-rawog')),
        url = client.presign({
          method: 'GET',
          path: encodeS3Path(b, 'missing.txt'),
          expires_sec: 120
        }),
        res = await fetch(url)
      assert.equal(res.status, 404)
      assert.equal(xmlTag(await res.text(), 'Code'), 'NoSuchKey')
    }
  },
  {
    name: 'test_object_raw_get_x_amz_expires_out_range_zero',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-exp0'))
      await client.putObject(b, 'k.txt', 'data')
      const url = client.presign({
          method: 'GET',
          path: encodeS3Path(b, 'k.txt'),
          expires_sec: 0
        }),
        res = await fetch(url)
      assert.equal(res.status, 400)
      assert.equal(
        xmlTag(await res.text(), 'Code'),
        'AuthorizationHeaderMalformed'
      )
    }
  },
  {
    name: 'test_object_raw_get_x_amz_expires_not_expired',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-expok'))
      await client.putObject(b, 'k.txt', 'still-valid')
      const url = client.presign({
          method: 'GET',
          path: encodeS3Path(b, 'k.txt'),
          expires_sec: 60
        }),
        res = await fetch(url)
      assert.equal(res.status, 200)
      assert.equal(await res.text(), 'still-valid')
    }
  },
  {
    name: 'test_cors_presigned_get_object',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-corsg'))
      await client.putObject(b, 'c.txt', 'cors-get')
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'cors'),
        body: '<CORSConfiguration><CORSRule><AllowedOrigin>https://app.example.com</AllowedOrigin><AllowedMethod>GET</AllowedMethod><AllowedHeader>*</AllowedHeader></CORSRule></CORSConfiguration>'
      })
      const url = client.presign({
          method: 'GET',
          path: encodeS3Path(b, 'c.txt'),
          expires_sec: 120
        }),
        res = await fetch(url, {
          headers: { origin: 'https://app.example.com' }
        })
      assert.equal(res.status, 200)
      assert.equal(
        res.headers.get('access-control-allow-origin'),
        'https://app.example.com'
      )
      assert.equal(await res.text(), 'cors-get')
    }
  },
  {
    name: 'test_cors_presigned_put_object',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-corsp'))
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'cors'),
        body: '<CORSConfiguration><CORSRule><AllowedOrigin>https://app.example.com</AllowedOrigin><AllowedMethod>PUT</AllowedMethod><AllowedHeader>*</AllowedHeader></CORSRule></CORSConfiguration>'
      })
      const url = client.presign({
          method: 'PUT',
          path: encodeS3Path(b, 'p.txt'),
          expires_sec: 120
        }),
        res = await fetch(url, {
          method: 'PUT',
          headers: { origin: 'https://app.example.com' },
          body: 'cors-put'
        })
      assert.equal(res.status, 200)
      assert.equal(
        res.headers.get('access-control-allow-origin'),
        'https://app.example.com'
      )
      assert.equal((await client.getObject(b, 'p.txt')).text, 'cors-put')
    }
  },

  // POST Object form upload & policy validation (24 cases)
  {
    name: 'test_post_object_authenticated_request',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-postok')),
        signed = signPostPolicy(client, defaultPostPolicy(b)),
        fields = buildPostFields(b, 'uploads/ok.txt', signed),
        res = await client.postForm(b, fields, {
          name: 'ok.txt',
          content: 'posted-ok'
        })
      assert.ok([200, 201, 204].includes(res.status))
      assert.equal((await client.getObject(b, 'uploads/ok.txt')).text, 'posted-ok')
    }
  },
  {
    name: 'test_post_object_authenticated_no_content_type',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-postnct')),
        signed = signPostPolicy(client, defaultPostPolicy(b)),
        fields = buildPostFields(b, 'uploads/noct.bin', signed),
        res = await client.postForm(b, fields, {
          name: 'noct.bin',
          content: 'no-ct',
          type: null
        })
      assert.ok([200, 201, 204].includes(res.status))
      assert.equal((await client.getObject(b, 'uploads/noct.bin')).text, 'no-ct')
    }
  },
  {
    name: 'test_post_object_authenticated_request_bad_access_key',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-postbak')),
        signed = signPostPolicy(client, defaultPostPolicy(b), {
          access_key: 'AK00000000000000000000000000000000'
        }),
        fields = buildPostFields(b, 'uploads/x.txt', signed),
        res = await client.postForm(b, fields)
      assertS3Error(res, 403, 'InvalidAccessKeyId')
    }
  },
  {
    name: 'test_post_object_invalid_access_key',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-postiak')),
        signed = signPostPolicy(client, defaultPostPolicy(b), {
          access_key: 'INVALID_AK'
        }),
        fields = buildPostFields(b, 'uploads/x.txt', signed),
        res = await client.postForm(b, fields)
      assertS3Error(res, 403, 'InvalidAccessKeyId')
    }
  },
  {
    name: 'test_post_object_invalid_signature',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-postisig')),
        signed = signPostPolicy(client, defaultPostPolicy(b), {
          secret_key: 'wrong-secret'
        }),
        fields = buildPostFields(b, 'uploads/x.txt', signed),
        res = await client.postForm(b, fields)
      assertS3Error(res, 403, 'SignatureDoesNotMatch')
    }
  },
  {
    name: 'test_post_object_missing_signature',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-postmsig')),
        signed = signPostPolicy(client, defaultPostPolicy(b)),
        fields = buildPostFields(b, 'uploads/x.txt', signed, [], {
          omit_signature: true
        }),
        res = await client.postForm(b, fields)
      assertS3Error(res, 403, 'AccessDenied')
    }
  },
  {
    name: 'test_post_object_case_insensitive_condition_fields',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-postcic')),
        policy = {
          expiration: new Date(Date.now() + 300_000).toISOString(),
          conditions: [
            { bUcKeT: b },
            ['starts-with', '$KeY', 'uploads/'],
            ['starts-with', '$X-Amz-Algorithm', ''],
            ['starts-with', '$X-Amz-Credential', ''],
            ['starts-with', '$X-Amz-Date', '']
          ]
        },
        signed = signPostPolicy(client, policy),
        fields = buildPostFields(b, 'uploads/case.txt', signed),
        res = await client.postForm(b, fields, {
          name: 'case.txt',
          content: 'ci-ok'
        })
      assert.ok([200, 201, 204].includes(res.status))
    }
  },
  {
    name: 'test_post_object_condition_is_case_sensitive',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-postccs')),
        policy = {
          expiration: new Date(Date.now() + 300_000).toISOString(),
          Conditions: [{ bucket: b }]
        },
        signed = signPostPolicy(client, policy),
        fields = buildPostFields(b, 'uploads/x.txt', signed),
        res = await client.postForm(b, fields)
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },
  {
    name: 'test_post_object_expires_is_case_sensitive',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-postecs')),
        policy = {
          Expiration: new Date(Date.now() + 300_000).toISOString(),
          conditions: [{ bucket: b }]
        },
        signed = signPostPolicy(client, policy),
        fields = buildPostFields(b, 'uploads/x.txt', signed),
        res = await client.postForm(b, fields)
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },
  {
    name: 'test_post_object_empty_conditions',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-postemp')),
        policy = {
          expiration: new Date(Date.now() + 300_000).toISOString(),
          conditions: []
        },
        signed = signPostPolicy(client, policy),
        fields = buildPostFields(b, 'uploads/x.txt', signed),
        res = await client.postForm(b, fields)
      assertS3Error(res, 403, 'AccessDenied')
    }
  },
  {
    name: 'test_post_object_escaped_field_values',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-postesc')),
        exp = new Date(Date.now() + 300_000).toISOString(),
        raw_policy =
          `{"expiration":"${exp}","conditions":[{"bucket":"${b}"},` +
          `["starts-with","$key","up\\u006coads/"],` +
          `["starts-with","$x-amz-algorithm",""],` +
          `["starts-with","$x-amz-credential",""],` +
          `["starts-with","$x-amz-date",""]]}`,
        signed = signPostPolicy(client, raw_policy),
        fields = buildPostFields(b, 'uploads/esc.txt', signed),
        res = await client.postForm(b, fields, {
          name: 'esc.txt',
          content: 'escaped'
        })
      assert.ok([200, 201, 204].includes(res.status))
      assert.equal((await client.getObject(b, 'uploads/esc.txt')).text, 'escaped')
    }
  },
  {
    name: 'test_post_object_ignored_header',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-postign')),
        signed = signPostPolicy(client, defaultPostPolicy(b)),
        fields = buildPostFields(b, 'uploads/ign.txt', signed, [
          ['x-ignore-extra', 'ignored-val'],
          ['submit', 'Upload']
        ]),
        res = await client.postForm(b, fields, {
          name: 'ign.txt',
          content: 'ign-ok'
        })
      assert.ok([200, 201, 204].includes(res.status))
      assert.equal((await client.getObject(b, 'uploads/ign.txt')).text, 'ign-ok')
    }
  },
  {
    name: 'test_post_object_invalid_content_length_argument',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-posticl')),
        policy = defaultPostPolicy(b, 'uploads/', [
          ['content-length-range', 100, 10]
        ]),
        signed = signPostPolicy(client, policy),
        fields = buildPostFields(b, 'uploads/x.txt', signed),
        res = await client.postForm(b, fields)
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },
  {
    name: 'test_post_object_missing_content_length_argument',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-postmcl')),
        policy = defaultPostPolicy(b, 'uploads/', [
          ['content-length-range', 0]
        ]),
        signed = signPostPolicy(client, policy),
        fields = buildPostFields(b, 'uploads/x.txt', signed),
        res = await client.postForm(b, fields)
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },
  {
    name: 'test_post_object_missing_conditions_list',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-postmcond')),
        policy = { expiration: new Date(Date.now() + 300_000).toISOString() },
        signed = signPostPolicy(client, policy),
        fields = buildPostFields(b, 'uploads/x.txt', signed),
        res = await client.postForm(b, fields)
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },
  {
    name: 'test_post_object_missing_expires_condition',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-postmexp')),
        policy = { conditions: [{ bucket: b }] },
        signed = signPostPolicy(client, policy),
        fields = buildPostFields(b, 'uploads/x.txt', signed),
        res = await client.postForm(b, fields)
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },
  {
    name: 'test_post_object_no_key_specified',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-postnk')),
        signed = signPostPolicy(client, defaultPostPolicy(b)),
        fields = buildPostFields(b, undefined, signed, [], { omit_key: true }),
        res = await client.postForm(b, fields)
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },
  {
    name: 'test_post_object_upload_larger_than_chunk',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-postlg')),
        payload = Buffer.alloc(128 * 1024, 0x4b),
        signed = signPostPolicy(client, defaultPostPolicy(b)),
        fields = buildPostFields(b, 'uploads/big.bin', signed),
        res = await client.postForm(b, fields, {
          name: 'big.bin',
          content: payload
        })
      assert.ok([200, 201, 204].includes(res.status))
      const got = await client.getObject(b, 'uploads/big.bin')
      assert.equal(Buffer.compare(got.body, payload), 0)
    }
  },
  {
    name: 'test_post_object_upload_size_below_minimum',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-postmin')),
        policy = defaultPostPolicy(b, 'uploads/', [
          ['content-length-range', 100, 1024]
        ]),
        signed = signPostPolicy(client, policy),
        fields = buildPostFields(b, 'uploads/small.txt', signed),
        res = await client.postForm(b, fields, {
          name: 'small.txt',
          content: 'tiny'
        })
      assertS3Error(res, 400, 'EntityTooSmall')
    }
  },
  {
    name: 'test_post_object_upload_size_limit_exceeded',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-postmax')),
        policy = defaultPostPolicy(b, 'uploads/', [
          ['content-length-range', 0, 5]
        ]),
        signed = signPostPolicy(client, policy),
        fields = buildPostFields(b, 'uploads/big.txt', signed),
        res = await client.postForm(b, fields, {
          name: 'big.txt',
          content: 'exceeds-five-bytes'
        })
      assertS3Error(res, 400, 'EntityTooLarge')
    }
  },
  {
    name: 'test_post_object_upload_size_rgw_chunk_size_bug',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-postrgw')),
        payload = Buffer.alloc(65_536, 0x52),
        signed = signPostPolicy(client, defaultPostPolicy(b)),
        fields = buildPostFields(b, 'uploads/chunk.bin', signed),
        res = await client.postForm(b, fields, {
          name: 'chunk.bin',
          content: payload
        })
      assert.ok([200, 201, 204].includes(res.status))
      assert.equal(
        Buffer.compare((await client.getObject(b, 'uploads/chunk.bin')).body, payload),
        0
      )
    }
  },
  {
    name: 'test_post_object_user_specified_header',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-postuhdr')),
        policy = defaultPostPolicy(b, 'uploads/', [
          ['starts-with', '$x-amz-meta-tag', '']
        ]),
        signed = signPostPolicy(client, policy),
        fields = buildPostFields(b, 'uploads/meta.txt', signed, [
          ['x-amz-meta-tag', 'custom-val']
        ]),
        res = await client.postForm(b, fields, {
          name: 'meta.txt',
          content: 'meta-body'
        })
      assert.ok([200, 201, 204].includes(res.status))
      const head = await client.headObject(b, 'uploads/meta.txt')
      assert.equal(head.headers.get('x-amz-meta-tag'), 'custom-val')
    }
  },
  {
    name: 'test_post_object_tags_authenticated_request',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-posttag')),
        policy = defaultPostPolicy(b, 'uploads/', [
          ['starts-with', '$x-amz-tagging', '']
        ]),
        signed = signPostPolicy(client, policy),
        fields = buildPostFields(b, 'uploads/tag.txt', signed, [
          ['x-amz-tagging', 'env=post']
        ]),
        res = await client.postForm(b, fields, {
          name: 'tag.txt',
          content: 'tagged'
        })
      assert.ok([200, 201, 204].includes(res.status))
      const tags = await client.request({
        method: 'GET',
        path: encodeS3Path(b, 'uploads/tag.txt', 'tagging')
      })
      assert.equal(tags.status, 200)
      assert.equal(xmlTag(tags.text, 'Key'), 'env')
      assert.equal(xmlTag(tags.text, 'Value'), 'post')
    }
  },
  {
    name: 'test_post_object_set_key_from_filename',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('a-postfn')),
        signed = signPostPolicy(client, defaultPostPolicy(b)),
        fields = buildPostFields(b, 'uploads/${filename}', signed),
        res = await client.postForm(b, fields, {
          name: 'from-name.txt',
          content: 'filename-sub'
        })
      assert.ok([200, 201, 204].includes(res.status))
      assert.equal(
        (await client.getObject(b, 'uploads/from-name.txt')).text,
        'filename-sub'
      )
    }
  }
]
