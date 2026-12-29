// Bucket CRUD, naming validation, listing (v1 & v2), tagging, CORS,
// lifecycle, and default encryption compatibility tests (129 cases).

import assert from 'node:assert/strict'
import { assertS3Error, encodeS3Path, xmlTag, xmlTagAll } from './client.js'

const exactLenBucket = (client, prefix, len) => {
  const base = client.uniqueBucket(prefix).replace(/[^a-z0-9]/g, 'a')
  if (base.length >= len) return base.slice(0, len)
  return (base + 'x'.repeat(len - base.length)).slice(0, len)
}

const listV1 = async (client, bucket, params = {}) => {
  const qs = Object.entries(params)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&')
  const res = await client.request({
    method: 'GET',
    path: encodeS3Path(bucket, undefined, qs)
  })
  return {
    res,
    keys: xmlTagAll(res.text, 'Key'),
    prefixes: xmlTagAll(res.text, 'CommonPrefixes').map((b) =>
      xmlTag(b, 'Prefix')
    )
  }
}

const listV2 = async (client, bucket, params = {}) =>
  listV1(client, bucket, { 'list-type': '2', ...params })

const seedKeys = async (client, bucket, keys) => {
  await Promise.all(keys.map((k) => client.putObject(bucket, k, k)))
}

const listSpec = (name, run) => ({ name, run })

const makeDelimiterTests = (is_v2) => {
  const listFn = is_v2 ? listV2 : listV1,
    prefix_name = is_v2 ? 'test_bucket_listv2' : 'test_bucket_list'

  return [
    listSpec(`${prefix_name}_delimiter_basic`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-dlm'))
      await seedKeys(client, b, [
        'foo/bar',
        'foo/baz/xyzzy',
        'quux/thud',
        'asdf'
      ])
      const { res, keys, prefixes } = await listFn(client, b, {
        delimiter: '/'
      })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['asdf'])
      assert.deepEqual(prefixes, ['foo/', 'quux/'])
    }),
    listSpec(`${prefix_name}_delimiter_alt`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-dlma'))
      await seedKeys(client, b, ['bar', 'baz', 'cab', 'foo'])
      const { res, keys, prefixes } = await listFn(client, b, {
        delimiter: 'a'
      })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['foo'])
      assert.deepEqual(prefixes, ['ba', 'ca'])
    }),
    listSpec(`${prefix_name}_delimiter_dot`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-dlmd'))
      await seedKeys(client, b, ['b.a', 'b.b', 'c.a', 'top'])
      const { res, keys, prefixes } = await listFn(client, b, {
        delimiter: '.'
      })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['top'])
      assert.deepEqual(prefixes, ['b.', 'c.'])
    }),
    listSpec(`${prefix_name}_delimiter_empty`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-dlme'))
      await seedKeys(client, b, ['a/1', 'b/2', 'c'])
      const flat = await listFn(client, b, {})
      assert.equal(flat.res.status, 200)
      assert.deepEqual(flat.keys, ['a/1', 'b/2', 'c'])
      assert.deepEqual(flat.prefixes, [])
      // Explicit empty `?delimiter=` fails closed in AnyDB object_list.rs.
      const empty_q = await listFn(client, b, { delimiter: '' })
      assertS3Error(empty_q.res, 400, 'InvalidArgument')
    }),
    listSpec(`${prefix_name}_delimiter_none`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-dlmn'))
      await seedKeys(client, b, ['a/1', 'b/2'])
      const { res, keys, prefixes } = await listFn(client, b, {})
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['a/1', 'b/2'])
      assert.deepEqual(prefixes, [])
    }),
    listSpec(`${prefix_name}_delimiter_not_exist`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-dlmne'))
      await seedKeys(client, b, ['alpha', 'beta', 'gamma'])
      const { res, keys, prefixes } = await listFn(client, b, {
        delimiter: '/'
      })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['alpha', 'beta', 'gamma'])
      assert.deepEqual(prefixes, [])
    }),
    listSpec(`${prefix_name}_delimiter_percentage`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-dlmp'))
      await seedKeys(client, b, ['b%ar', 'b%az', 'c%ab', 'boop'])
      const { res, keys, prefixes } = await listFn(client, b, {
        delimiter: '%'
      })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['boop'])
      assert.deepEqual(prefixes, ['b%', 'c%'])
    }),
    listSpec(`${prefix_name}_delimiter_prefix_ends_with_delimiter`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-dlmpe'))
      await seedKeys(client, b, ['asar/', 'asdf', 'asdf/1'])
      const { res, keys, prefixes } = await listFn(client, b, {
        prefix: 'asdf/',
        delimiter: '/'
      })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['asdf/1'])
      assert.deepEqual(prefixes, [])
    }),
    listSpec(`${prefix_name}_delimiter_unreadable`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-dlmu'))
      await seedKeys(client, b, ['a\nb', 'a\nc', 'plain'])
      const { res, keys, prefixes } = await listFn(client, b, {
        delimiter: '\n'
      })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['plain'])
      assert.deepEqual(prefixes, ['a\n'])
    }),
    listSpec(`${prefix_name}_delimiter_whitespace`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-dlmw'))
      await seedKeys(client, b, ['b ar', 'b az', 'c ab', 'boop'])
      const { res, keys, prefixes } = await listFn(client, b, {
        delimiter: ' '
      })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['boop'])
      assert.deepEqual(prefixes, ['b ', 'c '])
    }),
    listSpec(`${prefix_name}_delimiter_prefix`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-dlmpx'))
      await seedKeys(client, b, ['d/1', 'd/2', 'd/sub/3', 'other'])
      const { res, keys, prefixes } = await listFn(client, b, {
        prefix: 'd/',
        delimiter: '/'
      })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['d/1', 'd/2'])
      assert.deepEqual(prefixes, ['d/sub/'])
    }),
    listSpec(`${prefix_name}_delimiter_prefix_underscore`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-dlmpu'))
      await seedKeys(client, b, ['_a/_1', '_a/_2', '_a/sub/3', '_b/1'])
      const { res, keys, prefixes } = await listFn(client, b, {
        prefix: '_a/',
        delimiter: '/'
      })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['_a/_1', '_a/_2'])
      assert.deepEqual(prefixes, ['_a/sub/'])
    }),
    listSpec(`${prefix_name}_prefix_basic`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-pxb'))
      await seedKeys(client, b, ['foo/bar', 'foo/baz', 'quux'])
      const { res, keys, prefixes } = await listFn(client, b, {
        prefix: 'foo/'
      })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['foo/bar', 'foo/baz'])
      assert.deepEqual(prefixes, [])
    }),
    listSpec(`${prefix_name}_prefix_alt`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-pxa'))
      await seedKeys(client, b, ['bar', 'baz', 'foo'])
      const { res, keys } = await listFn(client, b, { prefix: 'ba' })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['bar', 'baz'])
    }),
    listSpec(`${prefix_name}_prefix_empty`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-pxe'))
      await seedKeys(client, b, ['a', 'b'])
      const { res, keys } = await listFn(client, b, { prefix: '' })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['a', 'b'])
    }),
    listSpec(`${prefix_name}_prefix_none`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-pxn'))
      await seedKeys(client, b, ['a', 'b'])
      const { res, keys } = await listFn(client, b, {})
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['a', 'b'])
    }),
    listSpec(`${prefix_name}_prefix_not_exist`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-pxne'))
      await seedKeys(client, b, ['a', 'b'])
      const { res, keys } = await listFn(client, b, { prefix: 'missing/' })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, [])
    }),
    listSpec(`${prefix_name}_prefix_unreadable`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-pxu'))
      await seedKeys(client, b, ['a', 'b'])
      const { res, keys } = await listFn(client, b, { prefix: '\n' })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, [])
    }),
    listSpec(`${prefix_name}_prefix_delimiter_basic`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-pdb'))
      await seedKeys(client, b, [
        'foo/bar',
        'foo/baz/xyzzy',
        'quux/thud',
        'asdf'
      ])
      const { res, keys, prefixes } = await listFn(client, b, {
        prefix: 'foo/',
        delimiter: '/'
      })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['foo/bar'])
      assert.deepEqual(prefixes, ['foo/baz/'])
    }),
    listSpec(`${prefix_name}_prefix_delimiter_alt`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-pda'))
      await seedKeys(client, b, ['bar', 'bazar', 'cab', 'foo'])
      const { res, keys, prefixes } = await listFn(client, b, {
        prefix: 'ba',
        delimiter: 'a'
      })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['bar'])
      assert.deepEqual(prefixes, ['baza'])
    }),
    listSpec(
      `${prefix_name}_prefix_delimiter_delimiter_not_exist`,
      async (client) => {
        const b = await client.createBucket(client.uniqueBucket('b-pddne'))
        await seedKeys(client, b, ['b/a', 'b/c', 'd/e'])
        const { res, keys, prefixes } = await listFn(client, b, {
          prefix: 'b/',
          delimiter: 'z'
        })
        assert.equal(res.status, 200)
        assert.deepEqual(keys, ['b/a', 'b/c'])
        assert.deepEqual(prefixes, [])
      }
    ),
    listSpec(
      `${prefix_name}_prefix_delimiter_prefix_not_exist`,
      async (client) => {
        const b = await client.createBucket(client.uniqueBucket('b-pdpne'))
        await seedKeys(client, b, ['b/a', 'b/c'])
        const { res, keys, prefixes } = await listFn(client, b, {
          prefix: 'missing/',
          delimiter: '/'
        })
        assert.equal(res.status, 200)
        assert.deepEqual(keys, [])
        assert.deepEqual(prefixes, [])
      }
    ),
    listSpec(
      `${prefix_name}_prefix_delimiter_prefix_delimiter_not_exist`,
      async (client) => {
        const b = await client.createBucket(client.uniqueBucket('b-pdpdne'))
        await seedKeys(client, b, ['b/a', 'b/c'])
        const { res, keys, prefixes } = await listFn(client, b, {
          prefix: 'missing/',
          delimiter: 'z'
        })
        assert.equal(res.status, 200)
        assert.deepEqual(keys, [])
        assert.deepEqual(prefixes, [])
      }
    ),
    listSpec(`${prefix_name}_maxkeys_none`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-mkn'))
      await seedKeys(client, b, ['a', 'b', 'c'])
      const { res, keys } = await listFn(client, b, {})
      assert.equal(res.status, 200)
      assert.equal(xmlTag(res.text, 'MaxKeys'), '1000')
      assert.deepEqual(keys, ['a', 'b', 'c'])
    }),
    listSpec(`${prefix_name}_maxkeys_zero`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-mkz'))
      await seedKeys(client, b, ['a', 'b'])
      const { res, keys } = await listFn(client, b, { 'max-keys': '0' })
      assert.equal(res.status, 200)
      assert.equal(xmlTag(res.text, 'MaxKeys'), '0')
      assert.equal(xmlTag(res.text, 'IsTruncated'), 'false')
      assert.deepEqual(keys, [])
    }),
    listSpec(`${prefix_name}_maxkeys_one`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-mko'))
      await seedKeys(client, b, ['a', 'b', 'c'])
      const page1 = await listFn(client, b, { 'max-keys': '1' })
      assert.equal(page1.res.status, 200)
      assert.equal(xmlTag(page1.res.text, 'IsTruncated'), 'true')
      assert.deepEqual(page1.keys, ['a'])
    }),
    listSpec(`${prefix_name}_many`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-many')),
        expected = Array.from({ length: 25 }, (_, i) =>
          `k-${String(i).padStart(2, '0')}`
        )
      await seedKeys(client, b, expected)
      const collected = []
      let cursor
      for (let page = 0; page < 10; ++page) {
        const params = { 'max-keys': '10' }
        if (cursor) {
          params[is_v2 ? 'continuation-token' : 'marker'] = cursor
        }
        const cur = await listFn(client, b, params)
        assert.equal(cur.res.status, 200)
        collected.push(...cur.keys)
        if (xmlTag(cur.res.text, 'IsTruncated') !== 'true') break
        cursor = is_v2
          ? xmlTag(cur.res.text, 'NextContinuationToken')
          : xmlTag(cur.res.text, 'NextMarker') || cur.keys.at(-1)
      }
      assert.deepEqual(collected, expected)
    }),
    listSpec(`${prefix_name}_unordered`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-unord'))
      await seedKeys(client, b, ['d', 'a', 'c', 'b'])
      const { res, keys } = await listFn(client, b, {})
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['a', 'b', 'c', 'd'])
    }),
    listSpec(`${prefix_name}_encoding_basic`, async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-enc'))
      await seedKeys(client, b, ['a b.txt', 'dir/c+d.txt'])
      const { res, keys } = await listFn(client, b, {
        'encoding-type': 'url'
      })
      assert.equal(res.status, 200)
      assert.equal(xmlTag(res.text, 'EncodingType'), 'url')
      assert.deepEqual(keys, ['a%20b.txt', 'dir/c%2Bd.txt'])
    })
  ]
}

export const bucketScenarioLi = [
  // Naming validation (20 cases)
  {
    name: 'test_bucket_create_naming_bad_short_one',
    run: async (client) => {
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path('a')
      })
      assertS3Error(res, 400, 'InvalidBucketName')
    }
  },
  {
    name: 'test_bucket_create_naming_bad_short_two',
    run: async (client) => {
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path('ab')
      })
      assertS3Error(res, 400, 'InvalidBucketName')
    }
  },
  {
    name: 'test_bucket_create_naming_bad_starts_nonalpha',
    run: async (client) => {
      for (const bad of ['-badbucket', '_badbucket', '.badbucket']) {
        const res = await client.request({
          method: 'PUT',
          path: encodeS3Path(bad)
        })
        assertS3Error(res, 400, 'InvalidBucketName')
      }
    }
  },
  {
    name: 'test_bucket_create_naming_dns_dash_at_end',
    run: async (client) => {
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path('bad-bucket-')
      })
      assertS3Error(res, 400, 'InvalidBucketName')
    }
  },
  {
    name: 'test_bucket_create_naming_dns_dash_dot',
    run: async (client) => {
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path('bad-.bucket')
      })
      assertS3Error(res, 400, 'InvalidBucketName')
    }
  },
  {
    name: 'test_bucket_create_naming_dns_dot_dash',
    run: async (client) => {
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path('bad.-bucket')
      })
      assertS3Error(res, 400, 'InvalidBucketName')
    }
  },
  {
    name: 'test_bucket_create_naming_dns_dot_dot',
    run: async (client) => {
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path('bad..bucket')
      })
      assertS3Error(res, 400, 'InvalidBucketName')
    }
  },
  {
    name: 'test_bucket_create_naming_dns_underscore',
    run: async (client) => {
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path('bad_bucket')
      })
      assertS3Error(res, 400, 'InvalidBucketName')
    }
  },
  {
    name: 'test_bucket_create_naming_bad_ip',
    run: async (client) => {
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path('192.168.1.10')
      })
      assertS3Error(res, 400, 'InvalidBucketName')
    }
  },
  {
    name: 'test_bucket_create_naming_dns_long',
    run: async (client) => {
      const too_long = exactLenBucket(client, 'long', 64),
        res = await client.request({
          method: 'PUT',
          path: encodeS3Path(too_long)
        })
      assertS3Error(res, 400, 'InvalidBucketName')
    }
  },
  {
    name: 'test_bucket_create_naming_good_contains_hyphen',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('good-hyphen'))
      assert.equal(
        (await client.request({ method: 'HEAD', path: encodeS3Path(b) })).status,
        200
      )
    }
  },
  {
    name: 'test_bucket_create_naming_good_contains_period',
    run: async (client) => {
      const b = await client.createBucket(
        `${client.uniqueBucket('good')}.period`
      )
      assert.equal(
        (await client.request({ method: 'HEAD', path: encodeS3Path(b) })).status,
        200
      )
    }
  },
  {
    name: 'test_bucket_create_naming_good_long_60',
    run: async (client) => {
      const b = exactLenBucket(client, 'b60', 60)
      await client.createBucket(b)
      assert.equal(b.length, 60)
    }
  },
  {
    name: 'test_bucket_create_naming_good_long_61',
    run: async (client) => {
      const b = exactLenBucket(client, 'b61', 61)
      await client.createBucket(b)
      assert.equal(b.length, 61)
    }
  },
  {
    name: 'test_bucket_create_naming_good_long_62',
    run: async (client) => {
      const b = exactLenBucket(client, 'b62', 62)
      await client.createBucket(b)
      assert.equal(b.length, 62)
    }
  },
  {
    name: 'test_bucket_create_naming_good_long_63',
    run: async (client) => {
      const b = exactLenBucket(client, 'b63', 63)
      await client.createBucket(b)
      assert.equal(b.length, 63)
    }
  },
  {
    name: 'test_bucket_create_naming_good_starts_alpha',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('alpha'))
      assert.ok(/^[a-z]/.test(b))
    }
  },
  {
    name: 'test_bucket_create_naming_good_starts_digit',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('9digit'))
      assert.ok(/^[0-9]/.test(b))
    }
  },
  {
    name: 'test_bucket_create_exists',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-dup'))
      const dup = await client.request({
        method: 'PUT',
        path: encodeS3Path(b)
      })
      assertS3Error(dup, 409, 'BucketAlreadyOwnedByYou')
    }
  },
  {
    name: 'test_bucket_recreate_not_overriding',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-recreate'))
      await client.putObject(b, 'keep.txt', 'intact')
      const dup = await client.request({
        method: 'PUT',
        path: encodeS3Path(b)
      })
      assertS3Error(dup, 409, 'BucketAlreadyOwnedByYou')
      assert.equal((await client.getObject(b, 'keep.txt')).text, 'intact')
    }
  },

  // Bucket CRUD, special keys, tagging (11 cases)
  {
    name: 'test_bucket_create_delete',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-cd'))
      assert.equal(
        (await client.request({ method: 'HEAD', path: encodeS3Path(b) })).status,
        200
      )
      assert.equal(
        (await client.request({ method: 'DELETE', path: encodeS3Path(b) }))
          .status,
        204
      )
      assert.equal(
        (await client.request({ method: 'HEAD', path: encodeS3Path(b) })).status,
        404
      )
    }
  },
  {
    name: 'test_bucket_delete_nonempty',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-ne'))
      await client.putObject(b, 'k', 'v')
      const res = await client.request({
        method: 'DELETE',
        path: encodeS3Path(b)
      })
      assertS3Error(res, 409, 'BucketNotEmpty')
    }
  },
  {
    name: 'test_bucket_delete_notexist',
    run: async (client) => {
      const res = await client.request({
        method: 'DELETE',
        path: encodeS3Path(client.uniqueBucket('b-missing'))
      })
      assertS3Error(res, 404, 'NoSuchBucket')
    }
  },
  {
    name: 'test_bucket_head',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-hd'))
      const res = await client.request({
        method: 'HEAD',
        path: encodeS3Path(b)
      })
      assert.equal(res.status, 200)
    }
  },
  {
    name: 'test_bucket_head_notexist',
    run: async (client) => {
      const res = await client.request({
        method: 'HEAD',
        path: encodeS3Path(client.uniqueBucket('b-hdmiss'))
      })
      assert.equal(res.status, 404)
    }
  },
  {
    name: 'test_bucket_notexist',
    run: async (client) => {
      const res = await client.request({
        method: 'GET',
        path: encodeS3Path(client.uniqueBucket('b-v1miss'))
      })
      assertS3Error(res, 404, 'NoSuchBucket')
    }
  },
  {
    name: 'test_bucketv2_notexist',
    run: async (client) => {
      const res = await client.request({
        method: 'GET',
        path: encodeS3Path(client.uniqueBucket('b-v2miss'), undefined, 'list-type=2')
      })
      assertS3Error(res, 404, 'NoSuchBucket')
    }
  },
  {
    name: 'test_buckets_create_then_list',
    run: async (client) => {
      const b1 = await client.createBucket(client.uniqueBucket('b-l1')),
        b2 = await client.createBucket(client.uniqueBucket('b-l2')),
        list = await client.request({ method: 'GET', path: '/' })
      assert.equal(list.status, 200)
      const names = xmlTagAll(list.text, 'Name')
      assert.ok(names.includes(b1))
      assert.ok(names.includes(b2))
    }
  },
  {
    name: 'test_buckets_list_ctime',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-ct')),
        list = await client.request({ method: 'GET', path: '/' })
      assert.equal(list.status, 200)
      assert.ok(xmlTagAll(list.text, 'Name').includes(b))
      const ctime_li = xmlTagAll(list.text, 'CreationDate')
      assert.ok(ctime_li.length > 0)
      assert.ok(!Number.isNaN(Date.parse(ctime_li[0])))
    }
  },
  {
    name: 'test_bucket_create_special_key_names',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-spkey')),
        specials = [
          'space key.txt',
          'plus+key.txt',
          'bang!key(1).txt',
          'sub/dir_key@1.txt',
          'utf8-文档.txt'
        ]
      await seedKeys(client, b, specials)
      for (const k of specials) {
        const got = await client.getObject(b, k)
        assert.equal(got.status, 200)
        assert.equal(got.text, k)
      }
      const listed = await listV2(client, b)
      assert.equal(listed.res.status, 200)
      for (const k of specials) assert.ok(listed.keys.includes(k))
    }
  },
  {
    name: 'test_set_bucket_tagging',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-tag'))
      const xml =
        '<Tagging><TagSet><Tag><Key>env</Key><Value>compat</Value></Tag><Tag><Key>tier</Key><Value>s3</Value></Tag></TagSet></Tagging>'
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(b, undefined, 'tagging'),
            body: xml
          })
        ).status,
        204
      )
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'tagging')
      })
      assert.equal(got.status, 200)
      assert.deepEqual(xmlTagAll(got.text, 'Key'), ['env', 'tier'])
      assert.deepEqual(xmlTagAll(got.text, 'Value'), ['compat', 's3'])
      assert.equal(
        (
          await client.request({
            method: 'DELETE',
            path: encodeS3Path(b, undefined, 'tagging')
          })
        ).status,
        204
      )
    }
  },

  // Bucket encryption & CORS (5 cases)
  {
    name: 'test_put_bucket_encryption_s3',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-encs'))
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'encryption'),
        body: '<ServerSideEncryptionConfiguration><Rule><ApplyServerSideEncryptionByDefault><SSEAlgorithm>AES256</SSEAlgorithm></ApplyServerSideEncryptionByDefault><BucketKeyEnabled>true</BucketKeyEnabled></Rule></ServerSideEncryptionConfiguration>'
      })
      assert.equal(res.status, 200)
    }
  },
  {
    name: 'test_get_bucket_encryption_s3',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-encg'))
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(b, undefined, 'encryption'),
            body: '<ServerSideEncryptionConfiguration><Rule><ApplyServerSideEncryptionByDefault><SSEAlgorithm>AES256</SSEAlgorithm></ApplyServerSideEncryptionByDefault></Rule></ServerSideEncryptionConfiguration>'
          })
        ).status,
        200
      )
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'encryption')
      })
      assert.equal(got.status, 200)
      assert.equal(xmlTag(got.text, 'SSEAlgorithm'), 'AES256')
    }
  },
  {
    name: 'test_delete_bucket_encryption_s3',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-encd'))
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(b, undefined, 'encryption'),
            body: '<ServerSideEncryptionConfiguration><Rule><ApplyServerSideEncryptionByDefault><SSEAlgorithm>AES256</SSEAlgorithm></ApplyServerSideEncryptionByDefault></Rule></ServerSideEncryptionConfiguration>'
          })
        ).status,
        200
      )
      assert.equal(
        (
          await client.request({
            method: 'DELETE',
            path: encodeS3Path(b, undefined, 'encryption')
          })
        ).status,
        204
      )
      const after = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'encryption')
      })
      assertS3Error(
        after,
        404,
        'ServerSideEncryptionConfigurationNotFoundError'
      )
    }
  },
  {
    name: 'test_set_cors',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-cors'))
      const xml =
        '<CORSConfiguration><CORSRule><AllowedOrigin>https://app.example.com</AllowedOrigin><AllowedMethod>GET</AllowedMethod><AllowedHeader>*</AllowedHeader></CORSRule></CORSConfiguration>'
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(b, undefined, 'cors'),
            body: xml
          })
        ).status,
        200
      )
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'cors')
      })
      assert.equal(got.status, 200)
      assert.equal(xmlTag(got.text, 'AllowedOrigin'), 'https://app.example.com')
      assert.equal(
        (
          await client.request({
            method: 'DELETE',
            path: encodeS3Path(b, undefined, 'cors')
          })
        ).status,
        204
      )
      assertS3Error(
        await client.request({
          method: 'GET',
          path: encodeS3Path(b, undefined, 'cors')
        }),
        404,
        'NoSuchCORSConfiguration'
      )
    }
  },
  {
    name: 'test_cors_header_option',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-corsopt'))
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(b, undefined, 'cors'),
            body: '<CORSConfiguration><CORSRule><AllowedOrigin>https://web.example.com</AllowedOrigin><AllowedMethod>GET</AllowedMethod><AllowedMethod>PUT</AllowedMethod><AllowedHeader>x-amz-*</AllowedHeader><MaxAgeSeconds>300</MaxAgeSeconds></CORSRule></CORSConfiguration>'
          })
        ).status,
        200
      )
      const pre = await client.request({
        method: 'OPTIONS',
        path: encodeS3Path(b, 'obj.txt'),
        signed: false,
        headers: {
          origin: 'https://web.example.com',
          'access-control-request-method': 'PUT',
          'access-control-request-headers': 'x-amz-meta-test'
        }
      })
      assert.ok([200, 204].includes(pre.status))
      assert.equal(
        pre.headers.get('access-control-allow-origin'),
        'https://web.example.com'
      )
      assert.ok(
        pre.headers.get('access-control-allow-methods')?.includes('PUT')
      )
    }
  },

  // Bucket Lifecycle (15 cases)
  {
    name: 'test_lifecycle_set',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-lcs'))
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'lifecycle'),
        body: '<LifecycleConfiguration><Rule><ID>r1</ID><Filter><Prefix>tmp/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>10</Days></Expiration></Rule></LifecycleConfiguration>'
      })
      assert.equal(res.status, 200)
    }
  },
  {
    name: 'test_lifecycle_get',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-lcg'))
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(b, undefined, 'lifecycle'),
            body: '<LifecycleConfiguration><Rule><ID>r-get</ID><Filter><Prefix>logs/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>30</Days></Expiration></Rule></LifecycleConfiguration>'
          })
        ).status,
        200
      )
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'lifecycle')
      })
      assert.equal(got.status, 200)
      assert.equal(xmlTag(got.text, 'ID'), 'r-get')
      assert.equal(xmlTag(got.text, 'Days'), '30')
    }
  },
  {
    name: 'test_lifecycle_delete',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-lcd'))
      await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'lifecycle'),
        body: '<LifecycleConfiguration><Rule><ID>r-del</ID><Filter><Prefix>d/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>5</Days></Expiration></Rule></LifecycleConfiguration>'
      })
      assert.equal(
        (
          await client.request({
            method: 'DELETE',
            path: encodeS3Path(b, undefined, 'lifecycle')
          })
        ).status,
        204
      )
      assertS3Error(
        await client.request({
          method: 'GET',
          path: encodeS3Path(b, undefined, 'lifecycle')
        }),
        404,
        'NoSuchLifecycleConfiguration'
      )
    }
  },
  {
    name: 'test_lifecycle_expiration_days0',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-lcd0'))
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'lifecycle'),
        body: '<LifecycleConfiguration><Rule><ID>zero</ID><Filter><Prefix>z/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>0</Days></Expiration></Rule></LifecycleConfiguration>'
      })
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },
  {
    name: 'test_lifecycle_get_no_id',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-lcnoid'))
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(b, undefined, 'lifecycle'),
            body: '<LifecycleConfiguration><Rule><Filter><Prefix>n/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>7</Days></Expiration></Rule></LifecycleConfiguration>'
          })
        ).status,
        200
      )
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'lifecycle')
      })
      assert.equal(got.status, 200)
      assert.ok((xmlTag(got.text, 'ID') ?? '').length > 0)
    }
  },
  {
    name: 'test_lifecycle_id_too_long',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-lclong')),
        long_id = 'x'.repeat(256)
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'lifecycle'),
        body: `<LifecycleConfiguration><Rule><ID>${long_id}</ID><Filter><Prefix>p/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>1</Days></Expiration></Rule></LifecycleConfiguration>`
      })
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },
  {
    name: 'test_lifecycle_invalid_status',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-lcstat'))
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'lifecycle'),
        body: '<LifecycleConfiguration><Rule><ID>bad</ID><Filter><Prefix>p/</Prefix></Filter><Status>Invalid</Status><Expiration><Days>1</Days></Expiration></Rule></LifecycleConfiguration>'
      })
      assertS3Error(res, 400, 'MalformedXML')
    }
  },
  {
    name: 'test_lifecycle_same_id',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-lcsame'))
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'lifecycle'),
        body: '<LifecycleConfiguration><Rule><ID>dup</ID><Filter><Prefix>a/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>1</Days></Expiration></Rule><Rule><ID>dup</ID><Filter><Prefix>b/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>2</Days></Expiration></Rule></LifecycleConfiguration>'
      })
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },
  {
    name: 'test_lifecycle_set_date',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-lcdate'))
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(b, undefined, 'lifecycle'),
            body: '<LifecycleConfiguration><Rule><ID>by-date</ID><Filter><Prefix>old/</Prefix></Filter><Status>Enabled</Status><Expiration><Date>2030-01-01T00:00:00.000Z</Date></Expiration></Rule></LifecycleConfiguration>'
          })
        ).status,
        200
      )
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'lifecycle')
      })
      assert.equal(got.status, 200)
      assert.ok(xmlTag(got.text, 'Date')?.startsWith('2030-01-01'))
    }
  },
  {
    name: 'test_lifecycle_set_deletemarker',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-lcdm'))
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(b, undefined, 'lifecycle'),
            body: '<LifecycleConfiguration><Rule><ID>dm</ID><Filter><Prefix>dm/</Prefix></Filter><Status>Enabled</Status><Expiration><ExpiredObjectDeleteMarker>true</ExpiredObjectDeleteMarker></Expiration></Rule></LifecycleConfiguration>'
          })
        ).status,
        200
      )
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'lifecycle')
      })
      assert.equal(got.status, 200)
      assert.equal(xmlTag(got.text, 'ExpiredObjectDeleteMarker'), 'true')
    }
  },
  {
    name: 'test_lifecycle_set_empty_filter',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-lcef'))
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(b, undefined, 'lifecycle'),
            body: '<LifecycleConfiguration><Rule><ID>all</ID><Filter></Filter><Status>Enabled</Status><Expiration><Days>14</Days></Expiration></Rule></LifecycleConfiguration>'
          })
        ).status,
        200
      )
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'lifecycle')
      })
      assert.equal(got.status, 200)
      assert.equal(xmlTag(got.text, 'Days'), '14')
    }
  },
  {
    name: 'test_lifecycle_set_filter',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-lcflt'))
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(b, undefined, 'lifecycle'),
            body: '<LifecycleConfiguration><Rule><ID>flt</ID><Filter><Prefix>archive/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>90</Days></Expiration></Rule></LifecycleConfiguration>'
          })
        ).status,
        200
      )
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'lifecycle')
      })
      assert.equal(got.status, 200)
      assert.equal(xmlTag(got.text, 'Prefix'), 'archive/')
    }
  },
  {
    name: 'test_lifecycle_set_invalid_date',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-lcbad'))
      const res = await client.request({
        method: 'PUT',
        path: encodeS3Path(b, undefined, 'lifecycle'),
        body: '<LifecycleConfiguration><Rule><ID>bad-dt</ID><Filter><Prefix>x/</Prefix></Filter><Status>Enabled</Status><Expiration><Date>not-an-iso-date</Date></Expiration></Rule></LifecycleConfiguration>'
      })
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },
  {
    name: 'test_lifecycle_set_noncurrent',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-lcnc'))
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(b, undefined, 'lifecycle'),
            body: '<LifecycleConfiguration><Rule><ID>nc</ID><Filter><Prefix>v/</Prefix></Filter><Status>Enabled</Status><NoncurrentVersionExpiration><NoncurrentDays>7</NoncurrentDays></NoncurrentVersionExpiration></Rule></LifecycleConfiguration>'
          })
        ).status,
        200
      )
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'lifecycle')
      })
      assert.equal(got.status, 200)
      assert.equal(xmlTag(got.text, 'NoncurrentDays'), '7')
    }
  },
  {
    name: 'test_lifecycle_expiration_versioning_enabled',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-lcver'))
      await client.enableVersioning(b)
      assert.equal(
        (
          await client.request({
            method: 'PUT',
            path: encodeS3Path(b, undefined, 'lifecycle'),
            body: '<LifecycleConfiguration><Rule><ID>ver-exp</ID><Filter><Prefix>ver/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>3</Days></Expiration><NoncurrentVersionExpiration><NoncurrentDays>1</NoncurrentDays></NoncurrentVersionExpiration></Rule></LifecycleConfiguration>'
          })
        ).status,
        200
      )
      const got = await client.request({
        method: 'GET',
        path: encodeS3Path(b, undefined, 'lifecycle')
      })
      assert.equal(got.status, 200)
      assert.equal(xmlTag(got.text, 'ID'), 'ver-exp')
      assert.equal(xmlTag(got.text, 'NoncurrentDays'), '1')
    }
  },

  // ListObjects V1 specific & shared delimiter/prefix (40 cases)
  {
    name: 'test_bucket_list_distinct',
    run: async (client) => {
      const b1 = await client.createBucket(client.uniqueBucket('b-d1')),
        b2 = await client.createBucket(client.uniqueBucket('b-d2'))
      await client.putObject(b1, 'only-b1.txt', '1')
      await client.putObject(b2, 'only-b2.txt', '2')
      assert.deepEqual((await listV1(client, b1)).keys, ['only-b1.txt'])
      assert.deepEqual((await listV1(client, b2)).keys, ['only-b2.txt'])
    }
  },
  {
    name: 'test_bucket_list_empty',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-empty'))
      const { res, keys } = await listV1(client, b)
      assert.equal(res.status, 200)
      assert.equal(xmlTag(res.text, 'IsTruncated'), 'false')
      assert.deepEqual(keys, [])
    }
  },
  {
    name: 'test_bucket_list_long_name',
    run: async (client) => {
      const b = exactLenBucket(client, 'longlist', 63)
      await client.createBucket(b)
      await client.putObject(b, 'item.txt', 'ok')
      const { res, keys } = await listV1(client, b)
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['item.txt'])
    }
  },
  {
    name: 'test_bucket_list_marker_after_list',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-ma'))
      await seedKeys(client, b, ['a', 'b', 'c'])
      const { res, keys } = await listV1(client, b, { marker: 'z' })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, [])
    }
  },
  {
    name: 'test_bucket_list_marker_empty',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-me'))
      await seedKeys(client, b, ['a', 'b'])
      const { res, keys } = await listV1(client, b, { marker: '' })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['a', 'b'])
    }
  },
  {
    name: 'test_bucket_list_marker_none',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-mn'))
      await seedKeys(client, b, ['a', 'b'])
      const { res, keys } = await listV1(client, b, {})
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['a', 'b'])
    }
  },
  {
    name: 'test_bucket_list_marker_not_in_list',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-mni'))
      await seedKeys(client, b, ['a', 'c', 'e'])
      const { res, keys } = await listV1(client, b, { marker: 'b' })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['c', 'e'])
    }
  },
  {
    name: 'test_bucket_list_marker_unreadable',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-mu'))
      await seedKeys(client, b, ['a', 'b'])
      const { res, keys } = await listV1(client, b, { marker: '\n' })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['a', 'b'])
    }
  },
  {
    name: 'test_bucket_list_maxkeys_invalid',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-mki'))
      const { res } = await listV1(client, b, { 'max-keys': 'invalid' })
      assertS3Error(res, 400, 'InvalidArgument')
    }
  },
  {
    name: 'test_bucket_list_special_prefix',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-spx'))
      await seedKeys(client, b, ['!special/1', '!special/2', 'normal/1'])
      const { res, keys } = await listV1(client, b, { prefix: '!special/' })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['!special/1', '!special/2'])
    }
  },
  {
    name: 'test_bucket_list_delimiter_not_skip_special',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-nss'))
      await seedKeys(client, b, [
        '1/',
        '1/a',
        '2',
        '3/b',
        '3_extra',
        '4'
      ])
      const { res, keys, prefixes } = await listV1(client, b, {
        delimiter: '/'
      })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['2', '3_extra', '4'])
      assert.deepEqual(prefixes, ['1/', '3/'])
    }
  },
  ...makeDelimiterTests(false),

  // ListObjects V2 specific & shared delimiter/prefix (38 cases)
  {
    name: 'test_bucket_listv2_continuationtoken',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-v2ct'))
      await seedKeys(client, b, ['k1', 'k2', 'k3', 'k4'])
      const p1 = await listV2(client, b, { 'max-keys': '2' })
      assert.equal(p1.res.status, 200)
      assert.equal(xmlTag(p1.res.text, 'IsTruncated'), 'true')
      const tok = xmlTag(p1.res.text, 'NextContinuationToken')
      assert.ok(tok)
      const p2 = await listV2(client, b, {
        'max-keys': '2',
        'continuation-token': tok
      })
      assert.equal(p2.res.status, 200)
      assert.deepEqual([...p1.keys, ...p2.keys], ['k1', 'k2', 'k3', 'k4'])
    }
  },
  {
    name: 'test_bucket_listv2_continuationtoken_empty',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-v2cte'))
      await seedKeys(client, b, ['a', 'b'])
      const { res, keys } = await listV2(client, b, {
        'continuation-token': ''
      })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['a', 'b'])
    }
  },
  {
    name: 'test_bucket_listv2_fetchowner_defaultempty',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-v2fod'))
      await client.putObject(b, 'k', 'v')
      const { res } = await listV2(client, b, {})
      assert.equal(res.status, 200)
      assert.equal(xmlTag(res.text, 'Owner'), undefined)
    }
  },
  {
    name: 'test_bucket_listv2_fetchowner_empty',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-v2foe'))
      await client.putObject(b, 'k', 'v')
      const { res } = await listV2(client, b, { 'fetch-owner': 'false' })
      assert.equal(res.status, 200)
      assert.equal(xmlTag(res.text, 'Owner'), undefined)
    }
  },
  {
    name: 'test_bucket_listv2_fetchowner_notempty',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-v2fone'))
      await client.putObject(b, 'k', 'v')
      const { res } = await listV2(client, b, { 'fetch-owner': 'true' })
      assert.equal(res.status, 200)
      assert.ok((xmlTag(res.text, 'ID') ?? '').length > 0)
    }
  },
  {
    name: 'test_bucket_listv2_startafter_after_list',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-v2saa'))
      await seedKeys(client, b, ['a', 'b'])
      const { res, keys } = await listV2(client, b, { 'start-after': 'z' })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, [])
    }
  },
  {
    name: 'test_bucket_listv2_startafter_not_in_list',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-v2sani'))
      await seedKeys(client, b, ['a', 'c', 'e'])
      const { res, keys } = await listV2(client, b, { 'start-after': 'b' })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['c', 'e'])
    }
  },
  {
    name: 'test_bucket_listv2_startafter_unreadable',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-v2sau'))
      await seedKeys(client, b, ['a', 'b'])
      const { res, keys } = await listV2(client, b, { 'start-after': '\n' })
      assert.equal(res.status, 200)
      assert.deepEqual(keys, ['a', 'b'])
    }
  },
  {
    name: 'test_bucket_listv2_both_continuationtoken_startafter',
    run: async (client) => {
      const b = await client.createBucket(client.uniqueBucket('b-v2bcs'))
      await seedKeys(client, b, ['a', 'b', 'c', 'd'])
      const p1 = await listV2(client, b, { 'max-keys': '1', 'start-after': 'a' })
      assert.deepEqual(p1.keys, ['b'])
      const tok = xmlTag(p1.res.text, 'NextContinuationToken')
      assert.ok(tok)
      const p2 = await listV2(client, b, {
        'start-after': 'a',
        'continuation-token': tok
      })
      assert.equal(p2.res.status, 200)
      assert.deepEqual(p2.keys, ['c', 'd'])
    }
  },
  ...makeDelimiterTests(true)
]
