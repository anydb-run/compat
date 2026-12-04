import { describe, expect, test } from 'bun:test'
import {
  HASH_BLAKE3,
  HASH_SIP24,
  blake3Create,
  canonFloat,
  canonInteger,
  canonNumeric,
  canonTimestamp,
  canonValue,
  canonVector,
  frameRow,
  hashRowGen,
  rowHasherCreate,
  siphash24Create
} from './canonical.js'
import { csvRecordGen, csvRecordLi } from './csv.js'

const paint = (len) => {
    const out = new Uint8Array(len)
    for (let i = 0; i < len; ++i) out[i] = i % 251
    return out
  },
  BLAKE3_VECTOR = {
    0: 'af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262',
    1: '2d3adedff11b61f14c886e35afa036736dcd87a74d27b5c1510225d0f592e213',
    2: '7b7015bb92cf0b318037702a6cdd81dee41224f734684c2c122cd6359cb1ee63',
    3: 'e1be4d7a8ab5560aa4199eea339849ba8e293d55ca0a81006726d184519e647f',
    63: 'e9bc37a594daad83be9470df7f7b3798297c3d834ce80ba85d6e207627b7db7b',
    64: '4eed7141ea4a5cd4b788606bd23f46e212af9cacebacdc7d1f4c6dc7f2511b98',
    65: 'de1e5fa0be70df6d2be8fffd0e99ceaa8eb6e8c93a63f2d8d1c30ecb6b263dee',
    1023: '10108970eeda3eb932baac1428c7a2163b0e924c9a9e25b35bba72b28f70bd11',
    1024: '42214739f095a406f3fc83deb889744ac00df831c10daa55189b5d121c855af7',
    1025: 'd00278ae47eb27b34faecf67b4fe263f82d5412916c1ffd97c8cb7fb814b8444',
    2048: 'e776b6028c7cd22a4d0ba182a8bf62205d2ef576467e838ed6f2529b85fba24a',
    2049: '5f4d72f40d7a5f82b15ca2b2e44b1de3c2ef86c426c95c1af0b6879522563030',
    3072: 'b98cb0ff3623be03326b373de6b9095218513e64f1ee2edd2525c7ad1e5cffd2',
    3073: '7124b49501012f81cc7f11ca069ec9226cecb8a2c850cfe644e327d22d3e1cd3',
    4096: '015094013f57a5277b59d8475c0501042c0b642e531b0a1c8f58d2163229e969',
    5000: 'ee78d92070de3df1c57c37002abf0a6b1a6589acdeef4d8ffac7cf3d9e8f2836',
    5120: '9cadc15fed8b5d854562b26a9536d9707cadeda9b143978f319ab34230535833',
    6144: '3e2e5b74e048f3add6d21faab3f83aa44d3b2278afb83b80b3c35164ebeca205',
    7168: '61da957ec2499a95d6b8023e2b0e604ec7f6b50e80a9678b89d2628e99ada77a',
    8192: 'aae792484c8efe4f19e2ca7d371d8c467ffb10748d8a5a1ae579948f718a2a63'
  },
  SIP24_VECTOR = {
    0: '726fdb47dd0e0e31',
    1: '74f839c593dc67fd',
    8: '93f5f5799a932462',
    15: 'a129ca6149be45e5',
    16: '3f2acc7f57c29bdb',
    31: '32d892fad841c342',
    63: '958a324ceb064572'
  }

describe('BLAKE3', () => {
  test('matches the official vectors', () => {
    for (const [len, expected] of Object.entries(BLAKE3_VECTOR)) {
      const hasher = blake3Create()
      hasher.update(paint(Number(len)))
      expect(hasher.digestHex()).toBe(expected)
    }
    const abc = blake3Create()
    abc.update('abc')
    expect(abc.digestHex()).toBe(
      '6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85'
    )
  })

  test('arbitrary update splits agree and digest is pure', () => {
    const bytes = paint(5000),
      whole = blake3Create(),
      split = blake3Create()
    whole.update(bytes)
    for (let i = 0; i < bytes.length; i += 137)
      split.update(bytes.subarray(i, i + 137))
    expect(split.digestHex()).toBe(whole.digestHex())
    expect(whole.digestHex()).toBe(whole.digestHex())
  })
})

describe('SipHash-2-4', () => {
  test('matches the reference key vectors', () => {
    for (const [len, expected] of Object.entries(SIP24_VECTOR)) {
      const hasher = siphash24Create()
      hasher.update(Uint8Array.from({ length: Number(len) }, (_, i) => i))
      expect(hasher.digestHex()).toBe(expected)
    }
  })

  test('split updates and repeated digest are stable', () => {
    const bytes = paint(1000),
      whole = siphash24Create(),
      split = siphash24Create()
    whole.update(bytes)
    for (let i = 0; i < bytes.length; i += 7)
      split.update(bytes.subarray(i, i + 7))
    expect(split.digestHex()).toBe(whole.digestHex())
    expect(whole.digestHex()).toBe(whole.digestHex())
    expect(whole.digestHex()).toHaveLength(16)
  })
})

describe('canonical scalar forms', () => {
  test('numeric strips insignificant zeros', () => {
    expect(canonNumeric('1.5000')).toBe('1.5')
    expect(canonNumeric('00012.3400')).toBe('12.34')
    expect(canonNumeric('-0.000')).toBe('0')
    expect(canonNumeric('+0.0')).toBe('0')
    expect(canonNumeric('1000')).toBe('1000')
    expect(canonNumeric('NaN')).toBe('NaN')
    expect(canonNumeric('-Infinity')).toBe('-Infinity')
    expect(canonNumeric('1.2300e+5')).toBe('1.23e5')
  })

  test('floats normalize -0 and preserve specials', () => {
    expect(canonFloat('-0')).toBe('0')
    expect(canonFloat('-0.0')).toBe('0')
    expect(canonFloat('NaN')).toBe('NaN')
    expect(canonFloat('Infinity')).toBe('Infinity')
    expect(canonFloat('1.5')).toBe('1.5')
    expect(canonFloat('1.500')).toBe('1.5')
    expect(canonFloat('1.0')).toBe('1')
  })

  test('vectors normalize spacing and components', () => {
    expect(canonVector('[1.5000, -0.0, 2]')).toBe('[1.5,0,2]')
    expect(canonVector('[ 1 , 2 ]')).toBe('[1,2]')
  })

  test('booleans, integers, bytea and jsonb are canonical', () => {
    expect(canonValue('t', 'boolean')).toBe('true')
    expect(canonValue('f', 'bool')).toBe('false')
    expect(canonInteger('+0007')).toBe('7')
    expect(canonInteger('-0')).toBe('0')
    expect(canonValue('\\xAB', 'bytea')).toBe('\\xab')
    expect(canonValue('{"b":1,"a":2}', 'jsonb')).toBe('{"a":2,"b":1}')
  })

  test('timestamps converge from stock PG, wire and ISO 8601 spellings', () => {
    const expected = '2024-01-01T00:00:01Z'
    for (const text of [
      '2024-01-01 00:00:01+00',
      '2024-01-01 00:00:01+00:00',
      '2024-01-01 00:00:01.000000',
      '2024-01-01 00:00:01',
      '2024-01-01T00:00:01Z'
    ])
      expect(canonTimestamp(text)).toBe(expected)
    expect(canonValue('2024-01-01 00:00:01+00', 'timestamptz')).toBe(expected)
    expect(canonValue('2024-01-01 00:00:01.000000', 'timestamp')).toBe(expected)
    expect(canonValue('2024-01-01T00:00:01Z', 'timestamp with time zone')).toBe(
      expected
    )
  })

  test('fractional microseconds are normalized', () => {
    expect(canonTimestamp('2024-01-01 00:00:01.123456+00')).toBe(
      '2024-01-01T00:00:01.123456Z'
    )
    expect(canonTimestamp('2024-01-01T00:00:01.123Z')).toBe(
      '2024-01-01T00:00:01.123Z'
    )
    expect(canonTimestamp('2024-01-01 00:00:01.123000')).toBe(
      '2024-01-01T00:00:01.123Z'
    )
    expect(canonTimestamp('2024-01-01 00:00:01.000000')).toBe(
      '2024-01-01T00:00:01Z'
    )
  })

  test('explicit offsets are applied before rendering UTC', () => {
    expect(canonTimestamp('2024-01-01 05:30:01+05:30')).toBe(
      '2024-01-01T00:00:01Z'
    )
    expect(canonTimestamp('2023-12-31 19:00:01-05')).toBe(
      '2024-01-01T00:00:01Z'
    )
    expect(canonTimestamp('2024-01-01 00:00:01+00')).toBe(
      '2024-01-01T00:00:01Z'
    )
  })

  test('preserves null and passes through non-timestamp text', () => {
    expect(canonValue(null, 'timestamptz')).toBe(null)
    expect(canonValue(undefined, 'timestamp')).toBe(null)
    expect(canonTimestamp('not a timestamp')).toBe('not a timestamp')
    expect(canonTimestamp('infinity')).toBe('infinity')
    expect(canonTimestamp('-infinity')).toBe('-infinity')
  })

  test('row hashes agree across PG19, wire and ISO8601 timestamp formats', () => {
    const field_li = [{ name: 't', type: 'timestamptz' }],
      digest = (value) => {
        const hasher = rowHasherCreate(field_li)
        hasher.add([value])
        return hasher.digestHex()
      },
      pg19 = digest('2024-01-01 00:00:01+00'),
      wire = digest('2024-01-01 00:00:01.000000'),
      iso = digest('2024-01-01T00:00:01Z')
    expect(wire).toBe(pg19)
    expect(iso).toBe(pg19)
  })
})

describe('row framing', () => {
  test('length prefixes prevent separator collisions', () => {
    const field_li = [
      { name: 'a', type: 'text' },
      { name: 'b', type: 'text' }
    ]
    expect(frameRow(field_li, ['a\x1fb', 'c'])).not.toBe(
      frameRow(field_li, ['a', 'b\x1fc'])
    )
    expect(frameRow(field_li, [null, ''])).not.toBe(
      frameRow(field_li, ['', ''])
    )
  })

  test('row hash normalizes numeric scale and binds the schema', () => {
    const field_li = [{ name: 'n', type: 'numeric(20,4)' }],
      left = rowHasherCreate(field_li),
      right = rowHasherCreate(field_li)
    left.add(['1.5000'])
    right.add(['1.5'])
    expect(left.digestHex()).toBe(right.digestHex())
    const other_type = rowHasherCreate([{ name: 'n', type: 'text' }])
    other_type.add(['1.5'])
    expect(other_type.digestHex()).not.toBe(left.digestHex())
  })

  test('row order and cardinality change the digest', () => {
    const field_li = [{ name: 'id', type: 'bigint' }],
      forward = rowHasherCreate(field_li),
      reverse = rowHasherCreate(field_li)
    forward.add(['1'])
    forward.add(['2'])
    reverse.add(['2'])
    reverse.add(['1'])
    expect(forward.digestHex()).not.toBe(reverse.digestHex())
    expect(forward.rowCount()).toBe(2)
  })

  test('hashRowGen streams a lazy iterator with O(1) retained rows', async () => {
    const field_li = [{ name: 'id', type: 'bigint' }]
    let alive = 0,
      max_alive = 0
    const rows = {
      async *[Symbol.asyncIterator]() {
        for (let i = 1; i <= 100000; ++i) {
          ++alive
          max_alive = Math.max(max_alive, alive)
          yield [String(i)]
          --alive
        }
      }
    }
    const result = await hashRowGen(rows, field_li, HASH_SIP24)
    expect(result.rowCount).toBe(100000)
    expect(result.digestHex).toHaveLength(16)
    expect(max_alive).toBe(1)
  })

  test('both hash families are selectable', () => {
    const field_li = [{ name: 'id', type: 'bigint' }],
      blake = rowHasherCreate(field_li, HASH_BLAKE3),
      sip = rowHasherCreate(field_li, HASH_SIP24)
    blake.add(['1'])
    sip.add(['1'])
    expect(blake.digestHex()).toHaveLength(64)
    expect(sip.digestHex()).toHaveLength(16)
  })
})

describe('streaming CSV reader', () => {
  test('parses records, quotes, newlines and null versus empty', async () => {
    const text = '1,2\n3,"a,b"\n4,"line\nbreak"\n5,"a""b"\n,"",\n'
    const rows = await csvRecordLi(text)
    expect(rows).toEqual([
      ['1', '2'],
      ['3', 'a,b'],
      ['4', 'line\nbreak'],
      ['5', 'a"b'],
      [null, '', null]
    ])
  })

  test('handles CRLF and escapes split across chunks', async () => {
    const chunks = {
      async *[Symbol.asyncIterator]() {
        yield 'a,"b'
        yield '""c"\r\n'
        yield 'd,e\r\n'
      }
    }
    const rows = []
    for await (const row of csvRecordGen(chunks)) rows.push(row)
    expect(rows).toEqual([
      ['a', 'b"c'],
      ['d', 'e']
    ])
  })

  test('concurrent streams keep independent UTF-8 decoders', async () => {
    const bytes = Buffer.from('é1,x\né2,y\n'),
      source = () => ({
        async *[Symbol.asyncIterator]() {
          for (const byte of bytes) yield Uint8Array.of(byte)
        }
      }),
      collect = async (iter) => {
        const out = []
        for await (const row of csvRecordGen(iter())) out.push(row)
        return out
      },
      [left, right] = await Promise.all([collect(source), collect(source)])
    expect(left).toEqual([
      ['é1', 'x'],
      ['é2', 'y']
    ])
    expect(right).toEqual(left)
  })

  test('rejects an unterminated quote', async () => {
    expect(csvRecordLi('a,"b')).rejects.toThrow()
  })
})
