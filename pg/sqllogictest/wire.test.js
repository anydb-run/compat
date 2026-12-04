import { describe, expect, test } from 'bun:test'
import { commandCount, dataRowParse, pgError, scramProof } from './wire.js'

// RFC 7677 section 3.3 SCRAM-SHA-256 example.
const RFC = {
  password: 'pencil',
  salt: Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64'),
  iterations: 4096,
  client_first_bare: 'n=user,r=rOprNGfwEbeRWgbNEkqO',
  server_first:
    'r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096',
  client_final_no_proof:
    'c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0'
}

describe('SCRAM-SHA-256', () => {
  test('matches the RFC 7677 client proof and server signature', () => {
    const out = scramProof(
      RFC.password,
      RFC.salt,
      RFC.iterations,
      RFC.client_first_bare,
      RFC.server_first,
      RFC.client_final_no_proof
    )
    expect(out.proof).toBe('dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=')
    expect(out.server_signature).toBe(
      '6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4='
    )
  })
})

describe('server message decoding', () => {
  test('decodes ErrorResponse fields into severity, code and message', () => {
    const payload = Buffer.from(
      'SERROR\0C42P01\0Mrelation "t" does not exist\0\0'
    )
    expect(pgError(payload)).toEqual({
      severity: 'ERROR',
      code: '42P01',
      message: 'relation "t" does not exist',
      detail: ''
    })
  })

  test('decodes DataRow text values, NULL and empty strings', () => {
    const value_li = ['abc', '', null],
      payload_li = [Buffer.alloc(2)]
    payload_li[0].writeInt16BE(value_li.length, 0)
    for (const value of value_li) {
      const header = Buffer.alloc(4)
      if (value === null) {
        header.writeInt32BE(-1, 0)
        payload_li.push(header)
        continue
      }
      const body = Buffer.from(value)
      header.writeInt32BE(body.length, 0)
      payload_li.push(header, body)
    }
    expect(dataRowParse(Buffer.concat(payload_li))).toEqual([
      'abc',
      '(empty)',
      'NULL'
    ])
  })

  test('extracts the affected count from command tags', () => {
    expect(commandCount('INSERT 0 3')).toBe(3)
    expect(commandCount('UPDATE 2')).toBe(2)
    expect(commandCount('SELECT 0')).toBe(0)
    expect(commandCount('CREATE TABLE')).toBe(0)
  })
})
