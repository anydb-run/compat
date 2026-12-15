// Minimal MariaDB wire client used by the compatibility suites.
//
// It speaks the server handshake with `mysql_native_password`, the classic
// `COM_QUERY` result-set flow (column definitions, EOF framing and text rows)
// and returns values exactly as a native client sees them. Keeping the client
// in-process preserves session state (`USE`, temporary tables, transactions)
// without spawning an external `mysql` binary.

import { createHash } from 'node:crypto'

const ORG_ATTR = Buffer.from('_org'),
  COM_QUIT = 0x01,
  COM_QUERY = 0x03,
  COM_INIT_DB = 0x02,
  CLIENT_PROTOCOL_41 = 0x0200,
  CLIENT_CONNECT_WITH_DB = 0x0008,
  CLIENT_SECURE_CONNECTION = 0x8000,
  CLIENT_PLUGIN_AUTH = 0x0008_0000,
  CLIENT_PLUGIN_AUTH_LENENC = 0x0020_0000,
  CLIENT_TRANSACTIONS = 0x0000_2000,
  CLIENT_MULTI_RESULTS = 0x0002_0000,
  CLIENT_CONNECT_ATTRS = 0x0010_0000,
  CLIENT_LOCAL_FILES = 0x0000_0080,
  SERVER_STATUS_WARNINGS = 0x0002,
  SERVER_MORE_RESULTS_EXISTS = 0x0008,
  EOF_HEADER = 0xfe,
  ERR_HEADER = 0xff,
  OK_HEADER = 0x00,
  LOCAL_INFILE_HEADER = 0xfb,
  MAX_PACKET = 0x0100_0000,
  CHARSET = 0x2d

const sha1 = (value) => createHash('sha1').update(value).digest(),
  xorBytes = (left, right) => {
    const out = Buffer.alloc(left.length)
    for (let index = 0; index < left.length; ++index)
      out[index] = left[index] ^ right[index]
    return out
  },
  // mysql_native_password response: SHA1(password) XOR
  // SHA1(scramble || SHA1(SHA1(password))).
  nativeToken = (password, scramble) => {
    if (!password) return Buffer.alloc(0)
    const stage1 = sha1(Buffer.from(password)),
      stage2 = sha1(stage1)
    return xorBytes(stage1, sha1(Buffer.concat([scramble, stage2])))
  }

// Reads one length-encoded integer and returns it with the next offset.
export const lenencInt = (buffer, at) => {
  const first = buffer[at]
  if (first < 0xfb) return [first, at + 1]
  if (first === 0xfc) return [buffer.readUInt16LE(at + 1), at + 3]
  if (first === 0xfd) return [buffer.readUIntLE(at + 1, 3), at + 4]
  if (first === 0xfe) return [Number(buffer.readBigUInt64LE(at + 1)), at + 9]
  return [null, at + 1]
}

// Reads one length-encoded string or NULL.
export const lenencRead = (buffer, at) => {
  if (buffer[at] === 0xfb) return [null, at + 1]
  const [len, next] = lenencInt(buffer, at)
  return [buffer.subarray(next, next + len), next + len]
}

// Parses an ERR packet into its native code, SQLSTATE and message.
export const errParse = (body) => {
  const code = body.readUInt16LE(1)
  const marked = body[3] === 0x23
  const sqlstate_at = marked ? 4 : 3
  const sqlstate = marked ? body.toString('latin1', 4, 9) : ''
  const message_at = marked ? 9 : sqlstate_at
  return {
    code,
    sqlstate,
    message: body.toString('utf8', message_at)
  }
}

// Parses an OK packet including the affected-row and insert-id fields.
export const okParse = (body) => {
  const [affected, after_affected] = lenencInt(body, 1),
    [insert_id, after_insert] = lenencInt(body, after_affected)
  let at = after_insert
  const status = at + 2 <= body.length ? body.readUInt16LE(at) : 0
  at += 2
  const warnings = at + 2 <= body.length ? body.readUInt16LE(at) : 0
  return { affected, insert_id, status, warnings }
}

// Parses one ColumnDefinition41 payload.
export const columnParse = (body) => {
  let at = 0
  const field = () => {
    const [value, next] = lenencRead(body, at)
    at = next
    return value === null ? '' : value.toString('utf8')
  }
  const catalog = field(),
    schema = field(),
    table = field(),
    org_table = field(),
    name = field(),
    org_name = field(),
    fixed_len = body[at]
  at += 1 + fixed_len
  return { catalog, schema, table, org_table, name, org_name }
}

class PacketReader {
  constructor(socket) {
    this.socket = socket
    this.buffer = Buffer.alloc(0)
    this.wait_li = []
    this.error = null
    this.ended = false
    socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk])
      this.drain()
    })
    socket.on('error', (error) => {
      this.error = error
      this.drain()
    })
    socket.on('close', () => {
      this.ended = true
      this.drain()
    })
  }

  drain() {
    while (this.wait_li.length) {
      if (this.buffer.length < 4) {
        if (this.error) this.wait_li.shift().reject(this.error)
        else if (this.ended)
          this.wait_li.shift().reject(new Error('connection closed'))
        return
      }
      const len = this.buffer.readUIntLE(0, 3)
      if (this.buffer.length < 4 + len) return
      const seq = this.buffer[3]
      const body = this.buffer.subarray(4, 4 + len)
      this.buffer = this.buffer.subarray(4 + len)
      this.wait_li.shift().resolve({ seq, body })
    }
  }

  read() {
    return new Promise((resolve, reject) => {
      this.wait_li.push({ resolve, reject })
      this.drain()
    })
  }
}

// One live connection. `query` serializes execution on the socket.
export class MysqlConnection {
  constructor(socket, reader, state) {
    this.socket = socket
    this.reader = reader
    this.seq = state.seq
    this.queue = Promise.resolve()
    this.closed = false
  }

  write(body) {
    const header = Buffer.alloc(4)
    header.writeUIntLE(body.length, 0, 3)
    header[3] = this.seq
    this.seq = (this.seq + 1) & 0xff
    this.socket.write(Buffer.concat([header, body]))
  }

  async packet() {
    return this.reader.read()
  }

  // Runs one query and returns columns, rows, affected rows and warnings.
  query(sql) {
    const run = async () => this.queryNow(sql)
    const result = this.queue.then(run, run)
    this.queue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  async queryNow(sql) {
    if (this.closed) throw new Error('query on a closed connection')
    const payload = Buffer.concat([
      Buffer.from([COM_QUERY]),
      Buffer.from(sql, 'utf8')
    ])
    this.write(payload)
    return this.readResult()
  }

  // Switches the selected database without a full reconnect.
  async use(database) {
    this.write(
      Buffer.concat([Buffer.from([COM_INIT_DB]), Buffer.from(database, 'utf8')])
    )
    const { body } = await this.packet()
    if (body[0] === ERR_HEADER) throw mysqlError(errParse(body))
    if (body[0] !== OK_HEADER)
      throw new Error(`unexpected COM_INIT_DB reply 0x${body[0].toString(16)}`)
    return okParse(body)
  }

  async readResult() {
    const { body } = await this.packet()
    if (body[0] === ERR_HEADER) {
      return { error: errParse(body), columns: [], rows: [] }
    }
    if (body[0] === OK_HEADER) {
      const ok = okParse(body)
      return {
        columns: [],
        rows: [],
        affected: ok.affected,
        insert_id: ok.insert_id,
        status: ok.status,
        warnings: ok.warnings
      }
    }
    if (body[0] === LOCAL_INFILE_HEADER)
      throw new Error('LOCAL INFILE is not supported by this client')
    const [column_cnt, after_cnt] = lenencInt(body, 0)
    if (after_cnt !== body.length || column_cnt === null)
      throw new Error('malformed column-count packet')
    const columns = []
    for (let index = 0; index < column_cnt; ++index) {
      const column = await this.packet()
      columns.push(columnParse(column.body))
    }
    const field_end = await this.packet()
    if (field_end.body[0] !== EOF_HEADER)
      throw new Error('missing EOF after column definitions')
    const rows = []
    let status = 0,
      warnings = 0
    for (;;) {
      const packet = await this.packet()
      if (packet.body[0] === ERR_HEADER)
        return { error: errParse(packet.body), columns, rows }
      if (packet.body[0] === EOF_HEADER && packet.body.length < 9) {
        if (packet.body.length >= 5) {
          warnings = packet.body.readUInt16LE(1)
          status = packet.body.readUInt16LE(3)
        }
        break
      }
      const row = []
      let at = 0
      while (at < packet.body.length) {
        const [value, next] = lenencRead(packet.body, at)
        row.push(value === null ? null : value.toString('utf8'))
        at = next
      }
      rows.push(row)
    }
    if (status & SERVER_MORE_RESULTS_EXISTS)
      throw new Error('multi-result responses are not supported')
    return { columns, rows, affected: 0, status, warnings }
  }

  async warnings() {
    const out = await this.query('SHOW WARNINGS')
    return out.rows ?? []
  }

  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.write(Buffer.from([COM_QUIT]))
    } catch {
      // The peer may already be gone; closing the socket is enough.
    }
    this.socket.end()
  }
}

const mysqlError = (error) => {
  const out = new Error(error.message)
  out.code = error.code
  out.sqlstate = error.sqlstate
  return out
}

// Connects, authenticates and returns a reusable connection.
export const mysqlConnect = async ({
  host = '127.0.0.1',
  port = 3306,
  user = 'anydb',
  password = 'secret',
  database = '',
  org = 'anydb'
} = {}) => {
  const net = await import('node:net')
  const socket = net.connect({ host, port: Number(port) })
  socket.setNoDelay(true)
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  const reader = new PacketReader(socket)
  const handshake = await reader.read()
  if (handshake.body[0] !== 0x0a)
    throw new Error(`unexpected MariaDB protocol 0x${handshake.body[0]}`)
  let at = 1
  const end = handshake.body.indexOf(0, at)
  at = end + 1
  at += 4
  const scramble1 = handshake.body.subarray(at, at + 8)
  at += 8 + 1
  at += 2
  at += 1
  at += 2
  at += 2
  const auth_len = handshake.body[at]
  at += 1 + 10
  const tail = handshake.body.subarray(at)
  const nul = tail.indexOf(0)
  const scramble2 = tail.subarray(0, nul < 0 ? tail.length : nul)
  const plugin_raw =
    nul < 0 ? '' : tail.subarray(nul + 1).toString('utf8')
  const plugin = plugin_raw.replace(/\0+$/, '') || 'mysql_native_password'
  const scramble = Buffer.concat([scramble1, scramble2]).subarray(
    0,
    Math.max(auth_len - 1, 20)
  )
  let capability =
    CLIENT_PROTOCOL_41 |
    CLIENT_SECURE_CONNECTION |
    CLIENT_PLUGIN_AUTH |
    CLIENT_PLUGIN_AUTH_LENENC |
    CLIENT_CONNECT_ATTRS
  if (database) capability |= CLIENT_CONNECT_WITH_DB
  const token = nativeToken(password, scramble)
  const head = Buffer.alloc(4 + 4 + 1 + 23)
  head.writeUInt32LE(capability >>> 0, 0)
  head.writeUInt32LE(MAX_PACKET, 4)
  head[8] = CHARSET
  const db = database ? Buffer.from(database + '\0', 'utf8') : Buffer.alloc(0)
  const attr = org
    ? Buffer.concat([
        Buffer.from([ORG_ATTR.length]),
        ORG_ATTR,
        Buffer.from([Buffer.byteLength(org)]),
        Buffer.from(org, 'utf8')
      ])
    : Buffer.alloc(0)
  const attr_len = Buffer.from([attr.length])
  const body = Buffer.concat([
    head,
    Buffer.from(user + '\0', 'utf8'),
    Buffer.from([token.length]),
    token,
    db,
    Buffer.from(plugin + '\0', 'utf8'),
    attr_len,
    attr
  ])
  const header = Buffer.alloc(4)
  header.writeUIntLE(body.length, 0, 3)
  header[3] = handshake.seq + 1
  socket.write(Buffer.concat([header, body]))
  let reply = await reader.read()
  // An auth switch repeats the plugin and a fresh scramble.
  if (reply.body[0] === 0xfe) {
    let offset = 1
    const plugin_end = reply.body.indexOf(0, offset)
    const switch_plugin = reply.body.toString('utf8', offset, plugin_end)
    offset = plugin_end + 1
    const switch_scramble = reply.body
      .subarray(offset)
      .subarray(0, reply.body.length - offset - 1)
    let switch_token
    if (switch_plugin === 'mysql_native_password')
      switch_token = nativeToken(password, switch_scramble)
    else if (switch_plugin === 'caching_sha2_password') {
      const stage1 = createHash('sha256').update(password).digest()
      const stage2 = createHash('sha256').update(stage1).digest()
      const stage3 = createHash('sha256')
        .update(Buffer.concat([stage2, switch_scramble]))
        .digest()
      switch_token = xorBytes(stage1, stage3)
    } else throw new Error(`unsupported auth plugin ${switch_plugin}`)
    const switch_header = Buffer.alloc(4)
    switch_header.writeUIntLE(switch_token.length, 0, 3)
    switch_header[3] = (reply.seq + 1) & 0xff
    socket.write(Buffer.concat([switch_header, switch_token]))
    reply = await reader.read()
  }
  // caching_sha2 fast-auth and full-auth markers.
  if (reply.body[0] === 0x01) {
    if (reply.body[1] === 0x03) reply = await reader.read()
    else if (reply.body[1] === 0x04)
      throw new Error('caching_sha2 full authentication requires TLS')
  }
  if (reply.body[0] === ERR_HEADER)
    throw mysqlError(errParse(reply.body))
  if (reply.body[0] !== OK_HEADER)
    throw new Error(`unexpected login reply 0x${reply.body[0].toString(16)}`)
  // Every command starts a fresh sequence; the login reply consumed 0..2.
  return new MysqlConnection(socket, reader, { seq: 0 })
}

export const mysqlClose = (conn) => conn?.close()

export { COM_QUERY, CLIENT_LOCAL_FILES, SERVER_STATUS_WARNINGS }
