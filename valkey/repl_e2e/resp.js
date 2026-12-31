// Minimal RESP2 codec and client used by the replication E2E.
//
// Only the five RESP2 types a replication link and the introspection commands
// produce are decoded. A malformed frame throws instead of degrading, so a
// truncated reply can never be mistaken for an empty value.

const CRLF = '\r\n',
  NIL_BYTE = -1

// Encodes one command as a RESP2 bulk array. Buffers are copied verbatim, so a
// key or value may carry `\0` and `\xFF` without escaping.
export const respEncode = (arg_li) => {
  const part_li = [Buffer.from(`*${arg_li.length}${CRLF}`)]
  for (const arg of arg_li) {
    const raw = Buffer.isBuffer(arg) ? arg : Buffer.from(String(arg))
    part_li.push(Buffer.from(`$${raw.length}${CRLF}`), raw, Buffer.from(CRLF))
  }
  return Buffer.concat(part_li)
}

// Reads one CRLF-terminated line after `head` and returns its body and the next
// unread position, or null when the terminator is not buffered yet.
const lineRead = (buf, head) => {
  const end = buf.indexOf(CRLF, head)
  if (end < 0) return null
  return [buf.subarray(head, end), end + 2]
}

// Decodes one complete RESP2 frame at `at`.
//
// Returns `[value, next]`, or null when more bytes are required. Simple strings
// become Buffers, error replies become Error instances, integers become numbers,
// bulk strings become Buffers (or null) and arrays become arrays (or null).
export const respRead = (buf, at = 0) => {
  if (at >= buf.length) return null
  const type = buf[at],
    line = lineRead(buf, at + 1)
  if (line === null) return null
  const [body, head] = line
  if (type === 0x2b) return [body, head]
  if (type === 0x2d) return [new Error(`RESP error reply: ${body.toString('utf8')}`), head]
  if (type === 0x3a) return [Number(body.toString('utf8')), head]
  if (type === 0x24) {
    const len = Number(body.toString('utf8'))
    if (len === NIL_BYTE) return [null, head]
    if (len < 0) throw new Error(`negative RESP bulk length ${len}`)
    if (head + len + 2 > buf.length) return null
    return [buf.subarray(head, head + len), head + len + 2]
  }
  if (type === 0x2a) {
    const cnt = Number(body.toString('utf8'))
    if (cnt === NIL_BYTE) return [null, head]
    if (cnt < 0) throw new Error(`negative RESP array length ${cnt}`)
    const value_li = []
    let cursor = head
    for (let index = 0; index < cnt; ++index) {
      const item = respRead(buf, cursor)
      if (item === null) return null
      value_li.push(item[0])
      cursor = item[1]
    }
    return [value_li, cursor]
  }
  throw new Error(`unknown RESP type byte 0x${type.toString(16)}`)
}

// Incremental decoder: `push` appends transport bytes, `next` yields complete
// values, throws decoded RESP error replies after advancing past them, and
// returns undefined while a frame is still incomplete.
export const respDecoder = () => {
  let buf = Buffer.alloc(0)
  const push = (data) => {
    buf = buf.length === 0 ? Buffer.from(data) : Buffer.concat([buf, data])
  }
  const next = () => {
    const parsed = respRead(buf, 0)
    if (parsed === null) return undefined
    buf = buf.subarray(parsed[1])
    if (parsed[0] instanceof Error) throw parsed[0]
    return parsed[0]
  }
  return [push, next]
}

// Normalizes one decoded value into response text.
export const respText = (value) => (Buffer.isBuffer(value) ? value.toString('utf8') : String(value))

// Parses an `INFO` body into a field map.
export const infoMap = (value) => {
  const map = new Map()
  for (const line of respText(value).split(CRLF))
    if (line !== '' && !line.startsWith('#')) {
      const colon = line.indexOf(':')
      if (colon > 0) map.set(line.slice(0, colon), line.slice(colon + 1))
    }
  return map
}

// Opens one RESP2 connection. A non-empty password is authenticated before the
// client is returned, so a rejected credential fails at connect time.
export const respConnect = async (host, port, password) => {
  const wait_li = [],
    [push, next] = respDecoder()
  let closed = false,
    socket
  const failAll = (error) => {
    while (wait_li.length > 0) wait_li.shift()[1](error)
  }
  const drain = () => {
    while (wait_li.length > 0) {
      let value
      try {
        value = next()
      } catch (error) {
        wait_li.shift()[1](error)
        continue
      }
      if (value === undefined) return
      wait_li.shift()[0](value)
    }
  }
  socket = await Bun.connect({
    hostname: host,
    port: Number(port),
    socket: {
      data(_socket, data) {
        push(data)
        drain()
      },
      close() {
        closed = true
        failAll(new Error('RESP connection closed'))
      },
      error(_socket, error) {
        closed = true
        failAll(error)
      }
    }
  })
  const command = (arg_li) =>
    new Promise((resolve, reject) => {
      if (closed) {
        reject(new Error('RESP connection is closed'))
        return
      }
      wait_li.push([resolve, reject])
      socket.write(respEncode(arg_li))
    })
  const close = () => {
    if (closed) return
    closed = true
    failAll(new Error('RESP connection closed by the caller'))
    socket.end()
  }
  if (password !== undefined && password !== '') {
    const reply = await command(['AUTH', password])
    if (respText(reply) !== 'OK') throw new Error(`AUTH was rejected with ${respText(reply)}`)
  }
  return [command, close]
}
