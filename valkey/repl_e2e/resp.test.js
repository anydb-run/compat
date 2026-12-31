import { describe, expect, test } from 'bun:test'
import { infoMap, respDecoder, respEncode, respRead, respText } from './resp.js'

const CRLF = '\r\n'

describe('respEncode', () => {
  test('encodes a binary-safe bulk array', () => {
    expect(respEncode(['SET', 'k', 'v']).toString('binary')).toBe(
      `*3${CRLF}$3${CRLF}SET${CRLF}$1${CRLF}k${CRLF}$1${CRLF}v${CRLF}`
    )
  })

  test('keeps NUL and 0xFF payload lengths exact', () => {
    const value = Buffer.from([0x00, 0xff, 0x00])
    const raw = respEncode(['SET', value, value])
    expect(raw.toString('binary')).toBe(
      `*3${CRLF}$3${CRLF}SET${CRLF}$3${CRLF}\x00\xff\x00${CRLF}` + `$3${CRLF}\x00\xff\x00${CRLF}`
    )
  })
})

describe('respRead', () => {
  test('decodes simple, error, integer, bulk and null replies', () => {
    expect(respText(respRead(Buffer.from(`+OK${CRLF}`))[0])).toBe('OK')
    const [errReply, errUsed] = respRead(Buffer.from(`-ERR bad${CRLF}`))
    expect(errReply).toBeInstanceOf(Error)
    expect(errReply.message).toBe('RESP error reply: ERR bad')
    expect(errUsed).toBe(`-ERR bad${CRLF}`.length)
    expect(respRead(Buffer.from(`:42${CRLF}`))[0]).toBe(42)
    expect(respRead(Buffer.from(`$3${CRLF}abc${CRLF}`))[0].toString()).toBe('abc')
    expect(respRead(Buffer.from(`$-1${CRLF}`))[0]).toBeNull()
    expect(respRead(Buffer.from(`*-1${CRLF}`))[0]).toBeNull()
  })

  test('rejects negative bulk and array lengths below -1', () => {
    expect(() => respRead(Buffer.from(`$-2${CRLF}`))).toThrow('negative RESP bulk length -2')
    expect(() => respRead(Buffer.from(`*-2${CRLF}`))).toThrow('negative RESP array length -2')
  })

  test('decodes a nested array and reports the consumed width', () => {
    const raw = Buffer.from(`*2${CRLF}$1${CRLF}a${CRLF}:7${CRLF}`)
    const [value, used] = respRead(raw)
    expect(value[0].toString()).toBe('a')
    expect(value[1]).toBe(7)
    expect(used).toBe(raw.length)
  })

  test('returns null while a frame is incomplete', () => {
    expect(respRead(Buffer.from(`$5${CRLF}ab`))).toBeNull()
    expect(respRead(Buffer.from(`*2${CRLF}$1${CRLF}a${CRLF}`))).toBeNull()
  })
})

describe('respDecoder', () => {
  test('yields every frame across arbitrary chunk boundaries', () => {
    const [push, next] = respDecoder()
    push(Buffer.from(`+OK${CRLF}$3${CRLF}`))
    expect(respText(next())).toBe('OK')
    expect(next()).toBeUndefined()
    push(Buffer.from(`abc${CRLF}:5${CRLF}`))
    expect(respText(next())).toBe('abc')
    expect(next()).toBe(5)
    expect(next()).toBeUndefined()
  })

  test('advances past an error frame and decodes the following frame', () => {
    const [push, next] = respDecoder()
    push(Buffer.from(`-ERR bad`))
    expect(next()).toBeUndefined()
    push(Buffer.from(`${CRLF}+OK${CRLF}$3${CRLF}xyz${CRLF}`))
    expect(() => next()).toThrow('RESP error reply: ERR bad')
    expect(respText(next())).toBe('OK')
    expect(respText(next())).toBe('xyz')
    expect(next()).toBeUndefined()
  })

  test('throws on negative bulk length below -1 instead of waiting for more bytes', () => {
    const [push, next] = respDecoder()
    push(Buffer.from(`$-2${CRLF}`))
    expect(() => next()).toThrow('negative RESP bulk length -2')
  })
})

describe('infoMap', () => {
  test('parses fields and skips section headers', () => {
    const map = infoMap(
      Buffer.from(`# Replication${CRLF}role:slave${CRLF}master_link_status:up${CRLF}`)
    )
    expect(map.get('role')).toBe('slave')
    expect(map.get('master_link_status')).toBe('up')
    expect(map.has('# Replication')).toBe(false)
  })
})
