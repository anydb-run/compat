import { describe, expect, test } from 'bun:test'
import { createHash, createHmac, pbkdf2Sync } from 'node:crypto'
import {
  commandCount,
  dataRowParse,
  dataRowRawParse,
  pgConnect,
  pgError,
  rowDescriptionParse,
  scramFieldsParse,
  scramProof,
  sqlPrefix,
  timeoutResolve
} from './wire.js'

const frame = (type, payload) => {
    const header = Buffer.alloc(5)
    header.write(type, 0, 'latin1')
    header.writeInt32BE(payload.length + 4, 1)
    return Buffer.concat([header, payload])
  },
  dataRowPayload = (value_li) => {
    const payload_li = [Buffer.alloc(2)]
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
    return Buffer.concat(payload_li)
  },
  rowDescPayload = (col_li) => {
    const part_li = [Buffer.alloc(2)]
    part_li[0].writeInt16BE(col_li.length, 0)
    for (const col of col_li) {
      part_li.push(Buffer.from(`${col}\0`, 'utf8'), Buffer.alloc(18))
    }
    return Buffer.concat(part_li)
  },
  readyPayload = () => Buffer.from('I', 'latin1'),
  authOkPayload = () => Buffer.alloc(4)

// RFC 7677 section 3.3 SCRAM-SHA-256 example.
const RFC = {
  password: 'pencil',
  salt: Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64'),
  iterations: 4096,
  client_first_bare: 'n=user,r=rOprNGfwEbeRWgbNEkqO',
  server_first:
    'r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096',
  client_final_no_proof: 'c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0'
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
    expect(out.server_signature).toBe('6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=')
  })
})

describe('server message decoding', () => {
  test('decodes ErrorResponse fields into severity, code and message', () => {
    const payload = Buffer.from('SERROR\0C42P01\0Mrelation "t" does not exist\0\0')
    expect(pgError(payload)).toEqual({
      severity: 'ERROR',
      code: '42P01',
      message: 'relation "t" does not exist',
      detail: ''
    })
  })

  test('decodes DataRow text values, NULL and empty strings', () => {
    const value_li = ['abc', '', null]
    expect(dataRowParse(dataRowPayload(value_li))).toEqual(['abc', '(empty)', 'NULL'])
    expect(dataRowRawParse(dataRowPayload(value_li))).toEqual(['abc', '', null])
  })

  test('parses column names from RowDescription payloads', () => {
    expect(rowDescriptionParse(rowDescPayload(['one', 'two']))).toEqual(['one', 'two'])
  })

  test('rejects truncated DataRow and RowDescription payloads with protocol errors instead of RangeError', () => {
    for (const bad of [Buffer.alloc(0), Buffer.alloc(1), Buffer.from([0xff, 0xff])]) {
      expect(() => dataRowRawParse(bad)).toThrow('truncated server message')
      expect(() => rowDescriptionParse(bad)).toThrow('truncated server message')
    }

    const truncated_col_len = Buffer.from([0x00, 0x01, 0x00, 0x00])
    expect(() => dataRowRawParse(truncated_col_len)).toThrow('truncated server message')

    const truncated_col_body = Buffer.alloc(2 + 4 + 3)
    truncated_col_body.writeInt16BE(1, 0)
    truncated_col_body.writeInt32BE(10, 2)
    truncated_col_body.write('abc', 6, 'utf8')
    expect(() => dataRowRawParse(truncated_col_body)).toThrow('truncated server message')

    const bad_negative_len = Buffer.alloc(6)
    bad_negative_len.writeInt16BE(1, 0)
    bad_negative_len.writeInt32BE(-2, 2)
    expect(() => dataRowRawParse(bad_negative_len)).toThrow('invalid DataRow column length')
  })

  test('validates SCRAM field syntax and rejects malformed key-value pairs', () => {
    expect(scramFieldsParse('r=abc,s=c2FsdA==,i=4096')).toEqual({
      r: 'abc',
      s: 'c2FsdA==',
      i: '4096'
    })
    for (const bad of ['r:abc', 'rxabc', 'r', '', 'r=1,bad', 'r=1,r=2']) {
      expect(() => scramFieldsParse(bad)).toThrow()
    }
  })

  test('extracts the affected count from command tags', () => {
    expect(commandCount('INSERT 0 3')).toBe(3)
    expect(commandCount('UPDATE 2')).toBe(2)
    expect(commandCount('SELECT 0')).toBe(0)
    expect(commandCount('CREATE TABLE')).toBe(0)
  })
})

describe('pgConnect wire extensions', () => {
  test('supports raw_rows, column_li, notice_li and CopyInResponse CopyFail', async () => {
    const received_li = [],
      server = Bun.listen({
        hostname: '127.0.0.1',
        port: 0,
        socket: {
          open(socket) {
            socket.data = { started: false, buf: Buffer.alloc(0) }
          },
          data(socket, chunk) {
            socket.data.buf = Buffer.concat([socket.data.buf, Buffer.from(chunk)])
            if (!socket.data.started) {
              if (socket.data.buf.length < 8) return
              const len = socket.data.buf.readInt32BE(0)
              if (socket.data.buf.length < len) return
              socket.data.buf = socket.data.buf.subarray(len)
              socket.data.started = true
              socket.write(Buffer.concat([frame('R', authOkPayload()), frame('Z', readyPayload())]))
            }
            while (socket.data.buf.length >= 5) {
              const type = String.fromCharCode(socket.data.buf[0]),
                len = socket.data.buf.readInt32BE(1)
              if (socket.data.buf.length < 1 + len) return
              const payload = socket.data.buf.subarray(5, 1 + len)
              socket.data.buf = socket.data.buf.subarray(1 + len)
              received_li.push(type)
              if (type === 'Q') {
                const sql = payload.toString('utf8').replace(/\0+$/, '')
                if (sql === 'SELECT_TEST') {
                  socket.write(
                    Buffer.concat([
                      frame('N', Buffer.from('SNOTICE\0C00000\0Mhello notice\0\0')),
                      frame('T', rowDescPayload(['col_a', 'col_b', 'col_c'])),
                      frame('D', dataRowPayload(['val', '', null])),
                      frame('C', Buffer.from('SELECT 1\0')),
                      frame('Z', readyPayload())
                    ])
                  )
                } else if (sql === 'COPY_TEST') {
                  socket.write(frame('G', Buffer.from([0, 0, 0])))
                }
              } else if (type === 'f') {
                socket.write(
                  Buffer.concat([
                    frame('E', Buffer.from('SERROR\0C57014\0Mcopy aborted\0\0')),
                    frame('Z', readyPayload())
                  ])
                )
              }
            }
          },
          close() {},
          error() {}
        }
      })

    try {
      const conn_raw = await pgConnect({
        host: '127.0.0.1',
        port: server.port,
        user: 'anydb',
        password: 'secret',
        database: 'anydb',
        raw_rows: true
      })
      try {
        const res = await conn_raw.query('SELECT_TEST')
        expect(res.column_li).toEqual(['col_a', 'col_b', 'col_c'])
        expect(res.columns).toBe(3)
        expect(res.row_li).toEqual([['val', '', null]])
        expect(res.notice_li).toEqual([
          { severity: 'NOTICE', code: '00000', message: 'hello notice', detail: '' }
        ])

        const copy_res = await conn_raw.query('COPY_TEST')
        expect(copy_res.error?.code).toBe('57014')
        expect(received_li).toContain('f')
      } finally {
        conn_raw.close()
      }

      const conn_default = await pgConnect({
        host: '127.0.0.1',
        port: server.port,
        user: 'anydb',
        password: 'secret',
        database: 'anydb'
      })
      try {
        const res = await conn_default.query('SELECT_TEST')
        expect(res.row_li).toEqual([['val', '(empty)', 'NULL']])
      } finally {
        conn_default.close()
      }
    } finally {
      server.stop(true)
    }
  })

  test('rejects pending query cleanly on TCP FIN half-close without hanging', async () => {
    const server = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          socket.data = { started: false, buf: Buffer.alloc(0) }
        },
        data(socket, chunk) {
          socket.data.buf = Buffer.concat([socket.data.buf, Buffer.from(chunk)])
          if (!socket.data.started) {
            if (socket.data.buf.length < 8) return
            const len = socket.data.buf.readInt32BE(0)
            if (socket.data.buf.length < len) return
            socket.data.buf = socket.data.buf.subarray(len)
            socket.data.started = true
            socket.write(Buffer.concat([frame('R', authOkPayload()), frame('Z', readyPayload())]))
          }
          if (socket.data.buf.length >= 5 && socket.data.buf[0] === 0x51) {
            // Send a TCP FIN without replying with ReadyForQuery.
            socket.end()
          }
        },
        close() {},
        error() {}
      }
    })

    try {
      const conn = await pgConnect({
        host: '127.0.0.1',
        port: server.port,
        user: 'anydb',
        password: 'secret',
        database: 'anydb',
        timeout_ms: 5000
      })
      await expect(conn.query('SELECT 1')).rejects.toThrow('server closed connection (FIN)')
    } finally {
      server.stop(true)
    }
  })

  test('times out hung query with SQL prefix and clears password/timer cleanly', async () => {
    const server = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          socket.data = { started: false, buf: Buffer.alloc(0) }
        },
        data(socket, chunk) {
          socket.data.buf = Buffer.concat([socket.data.buf, Buffer.from(chunk)])
          if (!socket.data.started) {
            if (socket.data.buf.length < 8) return
            const len = socket.data.buf.readInt32BE(0)
            if (socket.data.buf.length < len) return
            socket.data.buf = socket.data.buf.subarray(len)
            socket.data.started = true
            socket.write(Buffer.concat([frame('R', authOkPayload()), frame('Z', readyPayload())]))
          }
          // Intentionally ignore query messages to trigger timeout.
        },
        close() {},
        error() {}
      }
    })

    try {
      const conn = await pgConnect({
        host: '127.0.0.1',
        port: server.port,
        user: 'anydb',
        password: 'super-secret-password',
        database: 'anydb',
        timeout_ms: 100
      })
      let caught = null
      try {
        await conn.query("ALTER USER alice PASSWORD 'super-secret-password'")
      } catch (err) {
        caught = err
      }
      expect(caught).toBeTruthy()
      expect(caught.code).toBe('ETIMEDOUT')
      expect(caught.message).toContain('timed out after 100ms')
      expect(caught.message).toContain('ALTER USER alice PASSWORD ***')
      expect(caught.message).not.toContain('super-secret-password')
      conn.close()
    } finally {
      server.stop(true)
    }
  })

  test('times out hung handshake and validates timeout_ms', async () => {
    await expect(
      pgConnect({
        host: '127.0.0.1',
        port: 5432,
        user: 'anydb',
        password: 'secret',
        database: 'anydb',
        timeout_ms: 0
      })
    ).rejects.toThrow('invalid timeout_ms')

    await expect(
      pgConnect({
        host: '127.0.0.1',
        port: 5432,
        user: 'anydb',
        password: 'secret',
        database: 'anydb',
        timeout_ms: 1.5
      })
    ).rejects.toThrow('invalid timeout_ms')

    const server = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open() {},
        data() {
          // Intentionally stall startup handshake.
        },
        close() {},
        error() {}
      }
    })

    try {
      let caught = null
      try {
        await pgConnect({
          host: '127.0.0.1',
          port: server.port,
          user: 'anydb',
          password: 'super-secret-password',
          database: 'anydb',
          timeout_ms: 100
        })
      } catch (err) {
        caught = err
      }
      expect(caught).toBeTruthy()
      expect(caught.code).toBe('ETIMEDOUT')
      expect(caught.message).toContain('handshake timed out after 100ms')
      expect(caught.message).not.toContain('super-secret-password')
    } finally {
      server.stop(true)
    }

    for (const bad of [true, false, 2_147_483_648, '   ', 'NaN', Symbol('x'), {}]) {
      await expect(
        pgConnect({
          host: '127.0.0.1',
          port: 5432,
          user: 'anydb',
          password: 'secret',
          database: 'anydb',
          timeout_ms: bad
        })
      ).rejects.toThrow(RangeError)
    }
  })

  test('validates SCRAM-SHA-256 server_first nonce prefix and field format', async () => {
    const startScramServer = (makeServerFirst, makeServerFinal = null) => {
      const salt = Buffer.from('c2FsdF9ieXRlcw==', 'base64'),
        iterations = 4096
      return Bun.listen({
        hostname: '127.0.0.1',
        port: 0,
        socket: {
          open(socket) {
            socket.data = { started: false, buf: Buffer.alloc(0), client_first_bare: '' }
          },
          data(socket, chunk) {
            socket.data.buf = Buffer.concat([socket.data.buf, Buffer.from(chunk)])
            if (!socket.data.started) {
              if (socket.data.buf.length < 8) return
              const len = socket.data.buf.readInt32BE(0)
              if (socket.data.buf.length < len) return
              socket.data.buf = socket.data.buf.subarray(len)
              socket.data.started = true
              const sasl_auth = Buffer.concat([
                Buffer.from([0, 0, 0, 10]),
                Buffer.from('SCRAM-SHA-256\0\0', 'utf8')
              ])
              socket.write(frame('R', sasl_auth))
              return
            }
            while (socket.data.buf.length >= 5) {
              const type = String.fromCharCode(socket.data.buf[0]),
                len = socket.data.buf.readInt32BE(1)
              if (socket.data.buf.length < 1 + len) return
              const payload = socket.data.buf.subarray(5, 1 + len)
              socket.data.buf = socket.data.buf.subarray(1 + len)
              if (type === 'p') {
                const text = payload.toString('utf8')
                if (text.startsWith('SCRAM-SHA-256\0')) {
                  const client_first = payload
                    .subarray('SCRAM-SHA-256\0'.length + 4)
                    .toString('utf8')
                  socket.data.client_first_bare = client_first.slice(3)
                  const client_nonce = socket.data.client_first_bare.split(',')[1].slice(2)
                  socket.data.server_first = makeServerFirst(
                    client_nonce,
                    salt.toString('base64'),
                    iterations
                  )
                  socket.write(
                    frame(
                      'R',
                      Buffer.concat([
                        Buffer.from([0, 0, 0, 11]),
                        Buffer.from(socket.data.server_first, 'utf8')
                      ])
                    )
                  )
                } else {
                  const client_final = text,
                    proof_at = client_final.lastIndexOf(',p='),
                    client_final_no_proof = client_final.slice(0, proof_at),
                    salted = pbkdf2Sync('secret', salt, iterations, 32, 'sha256'),
                    server_key = createHmac('sha256', salted).update('Server Key').digest(),
                    auth_msg = `${socket.data.client_first_bare},${socket.data.server_first},${client_final_no_proof}`,
                    sig = createHmac('sha256', server_key).update(auth_msg).digest('base64'),
                    server_final = makeServerFinal ? makeServerFinal(sig) : `v=${sig}`
                  // Verify hash helper path works cleanly.
                  createHash('sha256').update(salted).digest()
                  socket.write(
                    Buffer.concat([
                      frame(
                        'R',
                        Buffer.concat([
                          Buffer.from([0, 0, 0, 12]),
                          Buffer.from(server_final, 'utf8')
                        ])
                      ),
                      frame('R', authOkPayload()),
                      frame('Z', readyPayload())
                    ])
                  )
                }
              }
            }
          },
          close() {},
          error() {}
        }
      })
    }

    const ok_srv = startScramServer(
      (nonce, salt_b64, iter) => `r=${nonce}server,s=${salt_b64},i=${iter}`
    )
    try {
      const conn = await pgConnect({
        host: '127.0.0.1',
        port: ok_srv.port,
        user: 'anydb',
        password: 'secret',
        database: 'anydb'
      })
      conn.close()
    } finally {
      ok_srv.stop(true)
    }

    const bad_nonce_srv = startScramServer(
      (_nonce, salt_b64, iter) => `r=wrongprefix,s=${salt_b64},i=${iter}`
    )
    try {
      await expect(
        pgConnect({
          host: '127.0.0.1',
          port: bad_nonce_srv.port,
          user: 'anydb',
          password: 'secret',
          database: 'anydb'
        })
      ).rejects.toThrow('SCRAM server nonce mismatch')
    } finally {
      bad_nonce_srv.stop(true)
    }

    const bad_field_srv = startScramServer(
      (nonce, salt_b64, iter) => `r:${nonce}server,s=${salt_b64},i=${iter}`
    )
    try {
      await expect(
        pgConnect({
          host: '127.0.0.1',
          port: bad_field_srv.port,
          user: 'anydb',
          password: 'secret',
          database: 'anydb'
        })
      ).rejects.toThrow('invalid SCRAM server message')
    } finally {
      bad_field_srv.stop(true)
    }

    const bad_final_srv = startScramServer(
      (nonce, salt_b64, iter) => `r=${nonce}server,s=${salt_b64},i=${iter}`,
      (sig) => `v:${sig}`
    )
    try {
      await expect(
        pgConnect({
          host: '127.0.0.1',
          port: bad_final_srv.port,
          user: 'anydb',
          password: 'secret',
          database: 'anydb'
        })
      ).rejects.toThrow('invalid SCRAM server message')
    } finally {
      bad_final_srv.stop(true)
    }
  })

  test('retains trailing ErrorResponse and NoticeResponse after C or I in multi-statement simple query', async () => {
    const server = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          socket.data = { started: false, buf: Buffer.alloc(0) }
        },
        data(socket, chunk) {
          socket.data.buf = Buffer.concat([socket.data.buf, Buffer.from(chunk)])
          if (!socket.data.started) {
            if (socket.data.buf.length < 8) return
            const len = socket.data.buf.readInt32BE(0)
            if (socket.data.buf.length < len) return
            socket.data.buf = socket.data.buf.subarray(len)
            socket.data.started = true
            socket.write(Buffer.concat([frame('R', authOkPayload()), frame('Z', readyPayload())]))
          }
          while (socket.data.buf.length >= 5) {
            const type = String.fromCharCode(socket.data.buf[0]),
              len = socket.data.buf.readInt32BE(1)
            if (socket.data.buf.length < 1 + len) return
            const payload = socket.data.buf.subarray(5, 1 + len)
            socket.data.buf = socket.data.buf.subarray(1 + len)
            if (type === 'Q') {
              const sql = payload.toString('utf8').replace(/\0+$/, '')
              if (sql === 'AFTER_C') {
                socket.write(
                  Buffer.concat([
                    frame('C', Buffer.from('CREATE TABLE\0')),
                    frame('N', Buffer.from('SWARNING\0C01000\0Mlate warning\0\0')),
                    frame('E', Buffer.from('SERROR\0C22012\0Mdivision by zero\0\0')),
                    frame('Z', readyPayload())
                  ])
                )
              } else if (sql === 'AFTER_I') {
                socket.write(
                  Buffer.concat([
                    frame('I', Buffer.alloc(0)),
                    frame('N', Buffer.from('SNOTICE\0C00000\0Mafter empty\0\0')),
                    frame('E', Buffer.from('SERROR\0C42601\0Msyntax error\0\0')),
                    frame('Z', readyPayload())
                  ])
                )
              } else if (sql === 'C_THEN_SELECT') {
                socket.write(
                  Buffer.concat([
                    frame('C', Buffer.from('INSERT 0 1\0')),
                    frame('T', rowDescPayload(['id'])),
                    frame('D', dataRowPayload(['42'])),
                    frame('C', Buffer.from('SELECT 1\0')),
                    frame('Z', readyPayload())
                  ])
                )
              } else if (sql === 'TWO_SELECTS_AND_ERR') {
                socket.write(
                  Buffer.concat([
                    frame('T', rowDescPayload(['a'])),
                    frame('D', dataRowPayload(['1'])),
                    frame('C', Buffer.from('SELECT 1\0')),
                    frame('T', rowDescPayload(['b', 'c'])),
                    frame('D', dataRowPayload(['2', '3'])),
                    frame('C', Buffer.from('SELECT 1\0')),
                    frame('N', Buffer.from('SNOTICE\0C00000\0Mtrailing notice\0\0')),
                    frame('E', Buffer.from('SERROR\0C42000\0Mtrailing error\0\0')),
                    frame('Z', readyPayload())
                  ])
                )
              }
            }
          }
        },
        close() {},
        error() {}
      }
    })

    try {
      const conn = await pgConnect({
        host: '127.0.0.1',
        port: server.port,
        user: 'anydb',
        password: 'secret',
        database: 'anydb'
      })
      try {
        const after_c = await conn.query('AFTER_C')
        expect(after_c.error).toEqual({
          severity: 'ERROR',
          code: '22012',
          message: 'division by zero',
          detail: ''
        })
        expect(after_c.notice_li).toEqual([
          { severity: 'WARNING', code: '01000', message: 'late warning', detail: '' }
        ])

        const after_i = await conn.query('AFTER_I')
        expect(after_i.error?.code).toBe('42601')
        expect(after_i.notice_li.map((item) => item.message)).toEqual(['after empty'])

        const c_then_select = await conn.query('C_THEN_SELECT')
        expect(c_then_select.error).toBeNull()
        expect(c_then_select.column_li).toEqual(['id'])
        expect(c_then_select.row_li).toEqual([['42']])
        expect(c_then_select.tag).toBe('SELECT 1')

        const two_selects = await conn.query('TWO_SELECTS_AND_ERR')
        expect(two_selects.column_li).toEqual(['a'])
        expect(two_selects.row_li).toEqual([['1']])
        expect(two_selects.notice_li.map((item) => item.message)).toEqual(['trailing notice'])
        expect(two_selects.error?.message).toBe('trailing error')
      } finally {
        conn.close()
      }
    } finally {
      server.stop(true)
    }
  })
})

describe('timeoutResolve', () => {
  test('accepts defaults and valid positive 32-bit integers', () => {
    const prev = process.env.ANYDB_PG_QUERY_TIMEOUT_MS
    delete process.env.ANYDB_PG_QUERY_TIMEOUT_MS
    try {
      expect(timeoutResolve(undefined)).toBe(30000)
      expect(timeoutResolve(null)).toBe(30000)
      expect(timeoutResolve('')).toBe(30000)
      expect(timeoutResolve(1)).toBe(1)
      expect(timeoutResolve(2_147_483_647)).toBe(2_147_483_647)
      expect(timeoutResolve('2147483647')).toBe(2_147_483_647)
      expect(timeoutResolve(' 150 ')).toBe(150)
    } finally {
      if (prev === undefined) delete process.env.ANYDB_PG_QUERY_TIMEOUT_MS
      else process.env.ANYDB_PG_QUERY_TIMEOUT_MS = prev
    }
  })

  test('rejects booleans, non-number/non-string types, whitespace, and out-of-range values', () => {
    const bad_li = [
      true,
      false,
      2_147_483_648,
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '   ',
      '\t\n',
      'NaN',
      Symbol('x'),
      {},
      [],
      [5],
      10n
    ]
    for (const bad of bad_li) {
      expect(() => timeoutResolve(bad)).toThrow(RangeError)
      expect(() => timeoutResolve(bad)).toThrow(`invalid timeout_ms: ${String(bad)}`)
    }

    const nullProto = Object.create(null)
    expect(() => timeoutResolve(nullProto)).toThrow(RangeError)
    expect(() => timeoutResolve(nullProto)).toThrow('invalid timeout_ms: [object Object]')

    const throwingObj = {
      toString() {
        throw new TypeError('cannot stringify')
      }
    }
    expect(() => timeoutResolve(throwingObj)).toThrow(RangeError)
  })

  test('resolves ANYDB_PG_QUERY_TIMEOUT_MS and allows explicit parameter overrides', () => {
    const prev = process.env.ANYDB_PG_QUERY_TIMEOUT_MS
    try {
      process.env.ANYDB_PG_QUERY_TIMEOUT_MS = '1500'
      expect(timeoutResolve(undefined)).toBe(1500)
      expect(timeoutResolve(null)).toBe(1500)
      expect(timeoutResolve('')).toBe(30000)
      expect(timeoutResolve(250)).toBe(250)
      expect(timeoutResolve(' 420 ')).toBe(420)

      process.env.ANYDB_PG_QUERY_TIMEOUT_MS = 'invalid'
      expect(() => timeoutResolve(undefined)).toThrow(RangeError)
      expect(timeoutResolve(500)).toBe(500)

      process.env.ANYDB_PG_QUERY_TIMEOUT_MS = '0'
      expect(() => timeoutResolve(undefined)).toThrow(RangeError)
      expect(timeoutResolve(1000)).toBe(1000)

      process.env.ANYDB_PG_QUERY_TIMEOUT_MS = ''
      expect(timeoutResolve(undefined)).toBe(30000)
    } finally {
      if (prev === undefined) delete process.env.ANYDB_PG_QUERY_TIMEOUT_MS
      else process.env.ANYDB_PG_QUERY_TIMEOUT_MS = prev
    }
  })
})

describe('sqlPrefix', () => {
  test('masks standard, escaped, dollar-quoted, equals, unquoted, and unclosed passwords', () => {
    expect(sqlPrefix("ALTER USER alice PASSWORD E'a\\'b c'")).toBe('ALTER USER alice PASSWORD ***')
    expect(sqlPrefix("ALTER USER alice PASSWORD E'a\\\\' WITH SUPERUSER")).toBe(
      'ALTER USER alice PASSWORD *** WITH SUPERUSER'
    )
    expect(sqlPrefix('ALTER USER alice PASSWORD $$my secret$$')).toBe(
      'ALTER USER alice PASSWORD ***'
    )
    expect(sqlPrefix('ALTER USER alice PASSWORD $tag$my secret$tag$')).toBe(
      'ALTER USER alice PASSWORD ***'
    )
    expect(sqlPrefix('ALTER USER alice PASSWORD $tag$secret')).toBe('ALTER USER alice PASSWORD ***')
    expect(sqlPrefix("ALTER USER alice PASSWORD 'unclosed secret")).toBe(
      'ALTER USER alice PASSWORD ***'
    )
    expect(sqlPrefix("ALTER USER alice PASSWORD E'unclosed\\' secret")).toBe(
      'ALTER USER alice PASSWORD ***'
    )
    expect(sqlPrefix("ALTER USER alice PASSWORD = 'secret'")).toBe(
      'ALTER USER alice PASSWORD = ***'
    )
    expect(sqlPrefix("ALTER USER alice PASSWORD = E'a\\'b'")).toBe(
      'ALTER USER alice PASSWORD = ***'
    )
    expect(sqlPrefix('ALTER USER alice PASSWORD = $$my secret$$')).toBe(
      'ALTER USER alice PASSWORD = ***'
    )
    expect(sqlPrefix('ALTER USER alice PASSWORD = secret')).toBe('ALTER USER alice PASSWORD = ***')
    expect(sqlPrefix('CREATE USER MAPPING FOR bob SERVER s OPTIONS (password=secret)')).toBe(
      'CREATE USER MAPPING FOR bob SERVER s OPTIONS (password=***)'
    )
    expect(sqlPrefix("CREATE USER MAPPING FOR bob SERVER s OPTIONS (password='a b')")).toBe(
      'CREATE USER MAPPING FOR bob SERVER s OPTIONS (password=***)'
    )
    expect(sqlPrefix("OPTIONS (password=E'a\\'b', user 'bob')")).toBe(
      "OPTIONS (password=***, user 'bob')"
    )
    expect(sqlPrefix("OPTIONS (password=$$secret$$, user 'bob')")).toBe(
      "OPTIONS (password=***, user 'bob')"
    )
  })

  test('masks dynamic SQL doubled single quotes without leaking secrets or swallowing trailing SQL', () => {
    expect(sqlPrefix("ALTER USER alice PASSWORD ''secret''")).toBe('ALTER USER alice PASSWORD ***')
    expect(sqlPrefix("EXECUTE 'ALTER USER alice PASSWORD ''secret'''")).toBe(
      "EXECUTE 'ALTER USER alice PASSWORD ***'"
    )
    expect(sqlPrefix("EXECUTE 'ALTER USER alice PASSWORD ''sec''''ret'' WITH SUPERUSER'")).toBe(
      "EXECUTE 'ALTER USER alice PASSWORD *** WITH SUPERUSER'"
    )
    expect(sqlPrefix("EXECUTE 'ALTER USER alice PASSWORD ''sec''''ret'''")).toBe(
      "EXECUTE 'ALTER USER alice PASSWORD ***'"
    )
    expect(sqlPrefix("EXECUTE 'ALTER USER alice PASSWORD '''''")).toBe(
      "EXECUTE 'ALTER USER alice PASSWORD ***'"
    )
    expect(sqlPrefix("ALTER USER alice PASSWORD ''''secret''''")).toBe(
      'ALTER USER alice PASSWORD ***'
    )
    expect(sqlPrefix("EXECUTE 'ALTER USER alice PASSWORD ''''secret'''''")).toBe(
      "EXECUTE 'ALTER USER alice PASSWORD ***'"
    )
    expect(sqlPrefix("ALTER USER alice PASSWORD '' WITH SUPERUSER; SELECT 'ok'")).toBe(
      "ALTER USER alice PASSWORD *** WITH SUPERUSER; SELECT 'ok'"
    )
    expect(sqlPrefix("ALTER USER alice PASSWORD ''unclosed_secret")).toBe(
      'ALTER USER alice PASSWORD ***'
    )
    expect(sqlPrefix("EXECUTE 'ALTER USER alice PASSWORD E''sec\\''ret'''")).toBe(
      "EXECUTE 'ALTER USER alice PASSWORD ***'"
    )
    expect(sqlPrefix("EXECUTE 'ALTER USER alice PASSWORD E''sec\\\\'' WITH SUPERUSER'")).toBe(
      "EXECUTE 'ALTER USER alice PASSWORD *** WITH SUPERUSER'"
    )
    expect(sqlPrefix("EXECUTE 'ALTER USER alice PASSWORD U&''secret'''")).toBe(
      "EXECUTE 'ALTER USER alice PASSWORD ***'"
    )
  })

  test('masks passwords across SQL comments, U& literals, libpq escapes, double quotes, and non-ASCII dollar tags', () => {
    expect(sqlPrefix("ALTER USER alice PASSWORD /* comment */ 'secret'")).toBe(
      'ALTER USER alice PASSWORD /* comment */ ***'
    )
    expect(
      sqlPrefix("ALTER USER alice PASSWORD /* outer /* nested */ comment */ = /* c2 */ 'secret'")
    ).toBe('ALTER USER alice PASSWORD /* outer /* nested */ comment */ = /* c2 */ ***')
    expect(sqlPrefix("ALTER USER alice PASSWORD -- inline note\n'secret'")).toBe(
      'ALTER USER alice PASSWORD -- inline note ***'
    )
    expect(sqlPrefix("ALTER USER alice PASSWORD -- c1\r\n= -- c2\n'secret'")).toBe(
      'ALTER USER alice PASSWORD -- c1 = -- c2 ***'
    )
    expect(sqlPrefix("ALTER USER alice PASSWORD/*nospace*/'secret'")).toBe(
      'ALTER USER alice PASSWORD/*nospace*/***'
    )
    expect(sqlPrefix("ALTER USER alice PASSWORD U&'\\0073ecret'")).toBe(
      'ALTER USER alice PASSWORD ***'
    )
    expect(sqlPrefix("ALTER USER alice PASSWORD u&'sec''ret'")).toBe(
      'ALTER USER alice PASSWORD ***'
    )
    expect(sqlPrefix("ALTER USER alice PASSWORD U&'unclosed")).toBe('ALTER USER alice PASSWORD ***')
    expect(sqlPrefix('host=127.0.0.1 user=alice password=my\\ secret dbname=postgres')).toBe(
      'host=127.0.0.1 user=alice password=*** dbname=postgres'
    )
    expect(sqlPrefix('password=my\\ secret\\ 2')).toBe('password=***')
    expect(sqlPrefix('password=my\\\\ secret')).toBe('password=*** secret')
    expect(
      sqlPrefix('CREATE USER MAPPING FOR bob SERVER s OPTIONS (password="a b", user \'bob\')')
    ).toBe("CREATE USER MAPPING FOR bob SERVER s OPTIONS (password=***, user 'bob')")
    expect(sqlPrefix('ALTER USER alice PASSWORD = "a \\"b\\" c"')).toBe(
      'ALTER USER alice PASSWORD = ***'
    )
    expect(sqlPrefix('password="unclosed a b')).toBe('password=***')
    expect(sqlPrefix('ALTER USER alice PASSWORD $标签$secret$标签$')).toBe(
      'ALTER USER alice PASSWORD ***'
    )
    expect(sqlPrefix('ALTER USER alice PASSWORD $标签_1$sec ret$标签_1$')).toBe(
      'ALTER USER alice PASSWORD ***'
    )
    expect(sqlPrefix('ALTER USER alice PASSWORD $标签$unclosed secret')).toBe(
      'ALTER USER alice PASSWORD ***'
    )
  })

  test('redacts passwords before truncating SQL over 120 characters', () => {
    const long_secret = 'x'.repeat(160),
      prefix_secret = `ALTER USER alice PASSWORD '${long_secret}'`,
      redacted_short = sqlPrefix(prefix_secret)
    expect(redacted_short).toBe('ALTER USER alice PASSWORD ***')
    expect(redacted_short).not.toContain('xxxx')

    const pad = 'a'.repeat(105),
      boundary_sql = `SELECT '${pad}' FROM t; ALTER USER alice PASSWORD 'very_sensitive_secret_value_12345'`,
      redacted_truncated = sqlPrefix(boundary_sql)
    expect(redacted_truncated.endsWith('...')).toBe(true)
    expect(redacted_truncated.length).toBe(123)
    expect(redacted_truncated).not.toContain('very_sensitive')
    expect(redacted_truncated).not.toContain('12345')
  })

  test('ignores password tokens inside literals, identifiers, and comments before real passwords', () => {
    expect(sqlPrefix("SELECT 'password'; ALTER USER u WITH PASSWORD 'real_secret'")).toBe(
      "SELECT 'password'; ALTER USER u WITH PASSWORD ***"
    )
    expect(
      sqlPrefix("SELECT E'it\\'s password'; ALTER USER u WITH PASSWORD E'real\\'secret'")
    ).toBe("SELECT E'it\\'s password'; ALTER USER u WITH PASSWORD ***")
    expect(sqlPrefix("SELECT U&'password'; ALTER USER u WITH PASSWORD 'real_secret'")).toBe(
      "SELECT U&'password'; ALTER USER u WITH PASSWORD ***"
    )
    expect(sqlPrefix("SELECT N'password'; ALTER USER u WITH PASSWORD 'real_secret'")).toBe(
      "SELECT N'password'; ALTER USER u WITH PASSWORD ***"
    )
    expect(sqlPrefix('SELECT "password"; ALTER USER u WITH PASSWORD = \'real_secret\'')).toBe(
      'SELECT "password"; ALTER USER u WITH PASSWORD = ***'
    )
    expect(sqlPrefix("SELECT $$password '$$; ALTER USER u WITH PASSWORD $$real_secret$$")).toBe(
      "SELECT $$password '$$; ALTER USER u WITH PASSWORD ***"
    )
    expect(sqlPrefix("/* password ' */ ALTER USER u WITH PASSWORD 'real_secret'")).toBe(
      "/* password ' */ ALTER USER u WITH PASSWORD ***"
    )
    expect(sqlPrefix("/* outer /* password ' */ */ ALTER USER u WITH PASSWORD 'real_secret'")).toBe(
      "/* outer /* password ' */ */ ALTER USER u WITH PASSWORD ***"
    )
    expect(sqlPrefix("-- password '\nALTER USER u WITH PASSWORD 'real_secret'")).toBe(
      "-- password ' ALTER USER u WITH PASSWORD ***"
    )
    expect(sqlPrefix("SELECT password FROM users; ALTER USER u WITH PASSWORD 'real_secret'")).toBe(
      'SELECT password FROM users; ALTER USER u WITH PASSWORD ***'
    )
    expect(sqlPrefix('host=127.0.0.1 user=password password=real_secret')).toBe(
      'host=127.0.0.1 user=password password=***'
    )
    expect(
      sqlPrefix("EXECUTE 'SELECT ''password''; ALTER USER u WITH PASSWORD ''real_secret'''")
    ).toBe("EXECUTE 'SELECT ''password''; ALTER USER u WITH PASSWORD ***'")
  })

  test('terminates empty doubled-quote passwords before whitespace and delimiters without leaking later statements', () => {
    expect(sqlPrefix("ALTER USER u PASSWORD '' ; ALTER USER v PASSWORD ''real_secret''")).toBe(
      'ALTER USER u PASSWORD *** ; ALTER USER v PASSWORD ***'
    )
    expect(
      sqlPrefix("OPTIONS (password '', user 'bob'); ALTER USER v PASSWORD ''real_secret''")
    ).toBe("OPTIONS (password ***, user 'bob'); ALTER USER v PASSWORD ***")
    expect(
      sqlPrefix("EXECUTE 'ALTER USER u PASSWORD '''' ; ALTER USER v PASSWORD ''real_secret'''")
    ).toBe("EXECUTE 'ALTER USER u PASSWORD *** ; ALTER USER v PASSWORD ***'")
    expect(sqlPrefix("EXECUTE 'ALTER USER u PASSWORD '' my secret'''")).toBe(
      "EXECUTE 'ALTER USER u PASSWORD ***'"
    )
  })

  test('masks N-prefixed national character string passwords including spaces', () => {
    expect(sqlPrefix("ALTER USER u WITH PASSWORD N'my secret'")).toBe(
      'ALTER USER u WITH PASSWORD ***'
    )
    expect(sqlPrefix("ALTER USER u WITH PASSWORD n'my ''sec'' ret'")).toBe(
      'ALTER USER u WITH PASSWORD ***'
    )
    expect(sqlPrefix("ALTER USER u WITH PASSWORD = N'my secret'")).toBe(
      'ALTER USER u WITH PASSWORD = ***'
    )
    expect(sqlPrefix("OPTIONS (password=N'my secret', user 'bob')")).toBe(
      "OPTIONS (password=***, user 'bob')"
    )
    expect(sqlPrefix("EXECUTE 'ALTER USER u WITH PASSWORD N''my secret'''")).toBe(
      "EXECUTE 'ALTER USER u WITH PASSWORD ***'"
    )
  })

  test('masks passwords inside nested DO dollar-quoted EXECUTE blocks and DO LANGUAGE clauses', () => {
    expect(
      sqlPrefix("DO $body$ BEGIN EXECUTE $$ALTER USER u WITH PASSWORD 'secret'$$; END $body$")
    ).toBe('DO $body$ BEGIN EXECUTE $$ALTER USER u WITH PASSWORD ***$$; END $body$')
    expect(
      sqlPrefix(
        "DO LANGUAGE plpgsql $$ BEGIN EXECUTE 'ALTER USER u WITH PASSWORD ''secret'''; END $$"
      )
    ).toBe("DO LANGUAGE plpgsql $$ BEGIN EXECUTE 'ALTER USER u WITH PASSWORD ***'; END $$")
  })

  test('handles outer single-quote boundaries, triple-quoted literals, and typecast operators cleanly', () => {
    expect(sqlPrefix("EXECUTE 'SELECT E''a\\'; ALTER USER u PASSWORD 'secret'")).toBe(
      "EXECUTE 'SELECT E''a\\'; ALTER USER u PASSWORD ***"
    )
    expect(sqlPrefix("EXECUTE 'SELECT E''a\\\\'; ALTER USER u PASSWORD 'secret'")).toBe(
      "EXECUTE 'SELECT E''a\\\\'; ALTER USER u PASSWORD ***"
    )
    expect(sqlPrefix("EXECUTE 'ALTER USER u PASSWORD ''''' ; ALTER USER v PASSWORD 'secret'")).toBe(
      "EXECUTE 'ALTER USER u PASSWORD ***' ; ALTER USER v PASSWORD ***"
    )
    expect(sqlPrefix("EXECUTE 'SELECT \"unclosed'; ALTER USER u PASSWORD 'secret'")).toBe(
      "EXECUTE 'SELECT \"unclosed'; ALTER USER u PASSWORD ***"
    )
    expect(sqlPrefix("DO 'SELECT $$hello'; ALTER USER u PASSWORD 'secret'")).toBe(
      "DO 'SELECT $$hello'; ALTER USER u PASSWORD ***"
    )
    expect(sqlPrefix("DO 'BEGIN EXECUTE $$ALTER USER u PASSWORD ''secret''$$; END'")).toBe(
      "DO 'BEGIN EXECUTE $$ALTER USER u PASSWORD ***$$; END'"
    )
    expect(sqlPrefix("ALTER USER alice PASSWORD '''a''b'''; SELECT 'ok'")).toBe(
      "ALTER USER alice PASSWORD ***; SELECT 'ok'"
    )
    expect(sqlPrefix('SELECT password::text FROM users')).toBe('SELECT password::text FROM users')
    expect(sqlPrefix('SELECT password ::text FROM users')).toBe('SELECT password ::text FROM users')
  })
})
