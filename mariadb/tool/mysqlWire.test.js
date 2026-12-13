import { describe, expect, test } from 'bun:test'
import {
  columnParse,
  errParse,
  lenencInt,
  lenencRead,
  okParse
} from './mysqlWire.js'

const enc = (value) => {
  const buffer = Buffer.from(value)
  return Buffer.concat([Buffer.from([buffer.length]), buffer])
}

describe('MariaDB wire codec', () => {
  test('reads length-encoded integers at every width', () => {
    expect(lenencInt(Buffer.from([5]), 0)).toEqual([5, 1])
    const two = Buffer.alloc(3)
    two[0] = 0xfc
    two.writeUInt16LE(300, 1)
    expect(lenencInt(two, 0)).toEqual([300, 3])
    const three = Buffer.alloc(4)
    three[0] = 0xfd
    three.writeUIntLE(70_000, 1, 3)
    expect(lenencInt(three, 0)).toEqual([70_000, 4])
  })

  test('reads length-encoded strings and NULL', () => {
    expect(lenencRead(enc('abc'), 0)).toEqual([Buffer.from('abc'), 4])
    expect(lenencRead(Buffer.from([0xfb]), 0)).toEqual([null, 1])
  })

  test('parses an ERR packet', () => {
    const body = Buffer.concat([
      Buffer.from([0xff]),
      Buffer.from([0x38, 0x04]),
      Buffer.from('#42S02'),
      Buffer.from("Table 'x' doesn't exist")
    ])
    expect(errParse(body)).toEqual({
      code: 1080,
      sqlstate: '42S02',
      message: "Table 'x' doesn't exist"
    })
  })

  test('parses an OK packet with affected rows and warnings', () => {
    const body = Buffer.from([0x00, 0x03, 0x00, 0x02, 0x00, 0x01, 0x00])
    expect(okParse(body)).toMatchObject({ affected: 3, insert_id: 0, warnings: 1 })
  })

  test('parses one ColumnDefinition41 payload', () => {
    const body = Buffer.concat([
      enc('def'),
      enc('mtr'),
      enc('t'),
      enc('t'),
      enc('a'),
      enc('a'),
      Buffer.from([0x0c]),
      Buffer.alloc(12)
    ])
    expect(columnParse(body)).toMatchObject({ schema: 'mtr', table: 't', name: 'a' })
  })
})
