// Minimal PostgreSQL v3 simple-query client used by the sqllogictest runner.
//
// It speaks the startup handshake (SCRAM-SHA-256, MD5 and cleartext) and the
// simple query protocol, returning text values exactly as a PostgreSQL client
// would see them. Keeping the client in-process preserves session state across
// records (`SET`, temporary tables, transactions) without a `psql` child.

import {
  createHash,
  createHmac,
  pbkdf2Sync,
  randomBytes,
  timingSafeEqual
} from 'node:crypto'

const PROTOCOL_VERSION = 196608,
  PASSWORD_AUTH = 3,
  MD5_AUTH = 5,
  SASL_AUTH = 10,
  SASL_CONTINUE = 11,
  SASL_FINAL = 12,
  AUTH_OK = 0,
  MAX_FRAME = 1 << 28

const sha256 = (value) => createHash('sha256').update(value).digest(),
  hmac = (key, value) => createHmac('sha256', key).update(value).digest(),
  md5 = (value) => createHash('md5').update(value).digest('hex'),
  // Reads one NUL-terminated string and returns it with the next offset.
  cstr = (buf, offset) => {
    const end = buf.indexOf(0, offset)
    if (end < 0) throw new Error('truncated server message')
    return [buf.toString('utf8', offset, end), end + 1]
  },
  // Encodes a frontend message: one type byte, int32 length, payload.
  encode = (type, payload) => {
    const header = Buffer.alloc(5)
    header.write(type, 0, 'latin1')
    header.writeInt32BE(payload.length + 4, 1)
    return Buffer.concat([header, payload])
  }

// Computes a SCRAM-SHA-256 client proof and the expected server signature.
// Exported so the handshake arithmetic can be verified without a server.
export const scramProof = (
  password,
  salt,
  iterations,
  client_first_bare,
  server_first,
  client_final_no_proof
) => {
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256'),
    client_key = hmac(salted, 'Client Key'),
    stored_key = sha256(client_key),
    auth_message = `${client_first_bare},${server_first},${client_final_no_proof}`,
    client_signature = hmac(stored_key, auth_message),
    proof = Buffer.alloc(client_key.length)
  for (let index = 0; index < client_key.length; ++index)
    proof[index] = client_key[index] ^ client_signature[index]
  return {
    proof: proof.toString('base64'),
    server_signature: hmac(hmac(salted, 'Server Key'), auth_message).toString(
      'base64'
    )
  }
}

// Parses an ErrorResponse payload into severity, SQLSTATE and message.
export const pgError = (payload) => {
  const field = {}
  let offset = 0
  while (offset < payload.length && payload[offset] !== 0) {
    const code = String.fromCharCode(payload[offset])
    const [value, next] = cstr(payload, offset + 1)
    field[code] = value
    offset = next
  }
  return {
    severity: field.S ?? '',
    code: field.C ?? '',
    message: field.M ?? '',
    detail: field.D ?? ''
  }
}

// Decodes one DataRow payload into text values. SQL NULL becomes `NULL` and an
// empty string becomes `(empty)`, matching the reference PostgreSQL engine.
export const dataRowParse = (payload) => {
  const count = payload.readInt16BE(0),
    value_li = []
  let offset = 2
  for (let index = 0; index < count; ++index) {
    const len = payload.readInt32BE(offset)
    offset += 4
    if (len < 0) {
      value_li.push('NULL')
      continue
    }
    const text = payload.toString('utf8', offset, offset + len)
    offset += len
    value_li.push(text === '' ? '(empty)' : text)
  }
  return value_li
}

// Extracts the affected row count from a CommandComplete tag.
export const commandCount = (tag) => {
  const match = /(\d+)$/.exec(tag)
  return match ? Number(match[1]) : 0
}

// Connects to one server and returns the query/close surface.
export const pgConnect = async ({ host, port, user, password, database }) => {
  const state = {
      buf: Buffer.alloc(0),
      msg_li: [],
      wake_li: [],
      ended: false,
      error: null
    },
    wake = () => {
      const wait_li = state.wake_li
      state.wake_li = []
      for (const resolve of wait_li) resolve()
    },
    pump = () => {
      while (state.buf.length >= 5) {
        const len = state.buf.readUInt32BE(1)
        if (len < 4 || len > MAX_FRAME) {
          state.error = new Error('invalid PostgreSQL frame length')
          wake()
          return
        }
        if (state.buf.length < 1 + len) return
        state.msg_li.push({
          type: String.fromCharCode(state.buf[0]),
          payload: Buffer.from(state.buf.subarray(5, 1 + len))
        })
        state.buf = state.buf.subarray(1 + len)
      }
    },
    nextMsg = async () => {
      for (;;) {
        if (state.msg_li.length > 0) return state.msg_li.shift()
        if (state.error) throw state.error
        if (state.ended) throw new Error('server closed the connection')
        await new Promise((resolve) => state.wake_li.push(resolve))
      }
    },
    socket = await Bun.connect({
      hostname: host,
      port: Number(port),
      socket: {
        data(_socket, chunk) {
          state.buf = Buffer.concat([state.buf, Buffer.from(chunk)])
          pump()
          wake()
        },
        close() {
          state.ended = true
          wake()
        },
        error(_socket, err) {
          state.error = err
          wake()
        },
        open() {}
      }
    }),
    send = (type, payload) => {
      socket.write(encode(type, payload))
    },
    sendStartup = () => {
      const body = Buffer.from(
          `user\0${user}\0database\0${database}\0client_encoding\0UTF8\0\0`,
          'utf8'
        ),
        header = Buffer.alloc(8)
      header.writeInt32BE(body.length + 8, 0)
      header.writeInt32BE(PROTOCOL_VERSION, 4)
      socket.write(Buffer.concat([header, body]))
    },
    // Runs the authentication exchange up to ReadyForQuery.
    authenticate = async () => {
      const nonce = randomBytes(18).toString('base64'),
        client_first_bare = `n=,r=${nonce}`,
        client_first = `n,,${client_first_bare}`
      let scram = null
      sendStartup()
      for (;;) {
        const msg = await nextMsg()
        if (msg.type === 'E') throw pgError(msg.payload)
        if (msg.type === 'Z') return
        if (msg.type !== 'R') continue
        const code = msg.payload.readInt32BE(0)
        if (code === AUTH_OK) break
        if (code === PASSWORD_AUTH) {
          send('p', Buffer.from(`${password}\0`))
        } else if (code === MD5_AUTH) {
          const salt = msg.payload.subarray(4, 8),
            inner = md5(Buffer.from(password + user)),
            outer = `md5${md5(Buffer.concat([Buffer.from(inner), salt]))}`
          send('p', Buffer.from(`${outer}\0`))
        } else if (code === SASL_AUTH) {
          const mechanisms = msg.payload.toString('utf8', 4)
          if (!mechanisms.split('\0').includes('SCRAM-SHA-256'))
            throw new Error(`unsupported SASL mechanisms: ${mechanisms}`)
          const len = Buffer.alloc(4)
          len.writeInt32BE(Buffer.byteLength(client_first), 0)
          send(
            'p',
            Buffer.concat([
              Buffer.from('SCRAM-SHA-256\0'),
              len,
              Buffer.from(client_first)
            ])
          )
        } else if (code === SASL_CONTINUE) {
          const server_first = msg.payload.toString('utf8', 4),
            field = Object.fromEntries(
              server_first
                .split(',')
                .filter((part) => part.length >= 2)
                .map((part) => [part[0], part.slice(2)])
            ),
            salt = Buffer.from(field.s, 'base64'),
            iterations = Number(field.i),
            client_final_no_proof = `c=biws,r=${field.r}`,
            { proof, server_signature } = scramProof(
              password,
              salt,
              iterations,
              client_first_bare,
              server_first,
              client_final_no_proof
            )
          scram = { server_signature }
          send('p', Buffer.from(`${client_final_no_proof},p=${proof}`))
        } else if (code === SASL_FINAL) {
          const server_final = msg.payload.toString('utf8', 4),
            field = Object.fromEntries(
              server_final
                .split(',')
                .filter((part) => part.length >= 2)
                .map((part) => [part[0], part.slice(2)])
            )
          if (!field.v || !scram)
            throw new Error('missing SCRAM server signature')
          const expected = Buffer.from(scram.server_signature),
            actual = Buffer.from(field.v)
          if (
            expected.length !== actual.length ||
            !timingSafeEqual(expected, actual)
          )
            throw new Error('SCRAM server signature mismatch')
        } else {
          throw new Error(`unsupported authentication request: ${code}`)
        }
      }
      for (;;) {
        const msg = await nextMsg()
        if (msg.type === 'E') throw pgError(msg.payload)
        if (msg.type === 'Z') return
      }
    }

  await authenticate()

  // Executes one simple-query round trip and drains through ReadyForQuery.
  const query = async (sql) => {
    send('Q', Buffer.concat([Buffer.from(sql, 'utf8'), Buffer.from([0])]))
    const row_li = []
    let columns = 0,
      count = 0,
      tag = '',
      error = null,
      done = false
    for (;;) {
      const msg = await nextMsg()
      if (msg.type === 'E') {
        // The first result set owns the record; later statements are drained
        // but never reported, matching the reference simple-query engine.
        if (!done && !error) error = pgError(msg.payload)
      } else if (msg.type === 'T') {
        if (!done) columns = msg.payload.readInt16BE(0)
      } else if (msg.type === 'D') {
        if (!done) row_li.push(dataRowParse(msg.payload))
      } else if (msg.type === 'C') {
        if (!done) {
          tag = msg.payload.toString('utf8').replace(/\0+$/, '')
          count = commandCount(tag)
          done = true
        }
      } else if (msg.type === 'I') {
        done = true
      } else if (msg.type === 'Z') {
        break
      }
    }
    return { row_li, columns, count, tag, error }
  }

  const close = () => {
    try {
      send('X', Buffer.alloc(0))
    } catch {
      // The socket may already be gone; closing is best effort.
    }
    socket.end()
  }

  return { query, close }
}
