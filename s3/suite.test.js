import { describe, expect, test } from 'bun:test'
import { SCENARIO_GROUP_MAP, suiteScenarios } from './suite.js'
import { encodeS3Path, parseS3Error, stripQuotes, xmlEscape, xmlTag, xmlTagAll } from './suite/client.js'

describe('S3 XML and path helpers', () => {
  test('encodes bucket, nested object key, and query cleanly', () => {
    expect(encodeS3Path()).toBe('/')
    expect(encodeS3Path('my-bucket')).toBe('/my-bucket')
    expect(encodeS3Path('my-bucket', 'a/b c+d.txt', 'list-type=2')).toBe(
      '/my-bucket/a/b%20c%2Bd.txt?list-type=2'
    )
  })

  test('parses single and repeated XML tags and S3 error blocks', () => {
    const xml =
      '<ListBucketResult><Name>b1</Name><Contents><Key>k1</Key></Contents><Contents><Key>k2</Key></Contents></ListBucketResult>'
    expect(xmlTag(xml, 'Name')).toBe('b1')
    expect(xmlTagAll(xml, 'Key')).toEqual(['k1', 'k2'])
    expect(
      parseS3Error('<Error><Code>NoSuchKey</Code><Message>missing</Message></Error>')
    ).toEqual({ code: 'NoSuchKey', message: 'missing' })
    expect(xmlEscape(`a&b<c>"d"'e'`)).toBe('a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;')
    expect(stripQuotes('"abc123"')).toBe('abc123')
  })
})

describe('S3 scenario registry', () => {
  test('exposes non-empty scenario lists across all protocol groups', () => {
    const all_li = suiteScenarios('all'),
      name_set = new Set(all_li.map((s) => s.name))
    expect(all_li.length).toBeGreaterThanOrEqual(15)
    expect(name_set.size).toBe(all_li.length)
    for (const [group, li] of Object.entries(SCENARIO_GROUP_MAP)) {
      expect(li.length).toBeGreaterThan(0)
      expect(suiteScenarios(group).every((s) => s.group === group)).toBe(true)
    }
    expect(suiteScenarios('manifest')).toEqual([])
    expect(() => suiteScenarios('unknown')).toThrow('unknown S3 suite scope')
  })
})
