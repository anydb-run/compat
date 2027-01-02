import { describe, expect, test } from 'bun:test'
import { createHash, createHmac, pbkdf2Sync } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_DB, DEFAULT_USER, dsnParse } from '../../lib/daemon.js'
import {
  bindEncode,
  closeEncode,
  configResolve,
  describeEncode,
  executeEncode,
  fileRun,
  parameterDescriptionParse,
  parse,
  parseEncode,
  pgExtendedConnect,
  pgFrameEncode,
  sltFileList,
  suiteFileList,
  syncEncode
} from './run.js'
import { pgConnect } from './wire.js'

const configOf = (arg_li, env = {}) => configResolve(parse(arg_li), env)

describe('sqllogictest DSN parsing', () => {
  test('key-value DSNs expose every connection field', () => {
    expect(dsnParse("host=10.0.0.5 port=6432 user=alice password='se cret' dbname=test")).toEqual({
      host: '10.0.0.5',
      port: '6432',
      user: 'alice',
      password: 'se cret',
      database: 'test'
    })
  })

  test('URI DSNs decode credentials and defaults', () => {
    expect(dsnParse('postgresql://anydb:pw@db.example.com:6543/anydb')).toEqual({
      host: 'db.example.com',
      port: '6543',
      user: 'anydb',
      password: 'pw',
      database: 'anydb'
    })
    expect(dsnParse('postgres://db.example.com')).toMatchObject({
      host: 'db.example.com',
      port: '5432',
      user: DEFAULT_USER,
      database: DEFAULT_DB
    })
  })
})

describe('sqllogictest run configuration', () => {
  test('defaults rebuild and start the daemon', () => {
    expect(configOf([])).toMatchObject({
      host: '127.0.0.1',
      port: '5432',
      user: DEFAULT_USER,
      database: DEFAULT_DB,
      external: false,
      start: true,
      build: true,
      extended: false
    })
  })

  test('--extended enables extended query protocol mode without breaking defaults', () => {
    expect(configOf(['--extended'])).toMatchObject({
      extended: true,
      start: true,
      build: true
    })
    expect(
      configOf(['--dsn', 'postgresql://anydb@127.0.0.1:5432/anydb', '--extended'])
    ).toMatchObject({
      extended: true,
      external: true,
      start: false,
      build: false
    })
  })

  test('--no-build keeps the local launch but skips cargo', () => {
    expect(configOf(['--no-build'])).toMatchObject({
      start: true,
      build: false
    })
  })

  test('--no-start connects to an existing daemon without building', () => {
    expect(configOf(['--no-start'])).toMatchObject({
      start: false,
      build: false
    })
  })

  test('--dsn switches to external mode and parses its endpoint', () => {
    const dsn = 'host=10.0.0.5 port=6432 user=bob password=pw dbname=db'
    expect(configOf(['--dsn', dsn])).toMatchObject({
      host: '10.0.0.5',
      port: '6432',
      user: 'bob',
      password: 'pw',
      database: 'db',
      external: true,
      start: false,
      build: false
    })
  })

  test('flag credentials fill a DSN that omits them', () => {
    expect(
      configOf([
        '--dsn',
        'host=10.0.0.5 port=15432',
        '--password',
        'realpw',
        '--user',
        'alice',
        '--db',
        'mydb'
      ])
    ).toMatchObject({
      host: '10.0.0.5',
      port: '15432',
      user: 'alice',
      password: 'realpw',
      database: 'mydb'
    })
  })

  test('ANYDB_DSN is used when no flag is present', () => {
    expect(configOf([], { ANYDB_DSN: 'postgresql://env:pw@env-host:6543/env' })).toMatchObject({
      host: 'env-host',
      port: '6543',
      user: 'env',
      external: true
    })
  })

  test('defaults run the local suite and the upstream corpus', () => {
    const { suite_li } = configOf([])
    expect(suite_li.length).toBe(2)
    expect(suite_li[0].endsWith(join('sqllogictest', 'suite'))).toBe(true)
    expect(suite_li[1].endsWith(join('postgres'))).toBe(true)
  })

  test('--suite overrides the default suite list', () => {
    expect(configOf(['--suite', '/tmp/corpus']).suite_li).toEqual(['/tmp/corpus'])
  })

  test('--help parses without touching runtime state', () => {
    expect(parse(['--help']).help).toBe(true)
  })

  test('unknown options are rejected', () => {
    expect(() => parse(['--bogus'])).toThrow()
  })
})

describe('sqllogictest suite discovery', () => {
  test('lists suite files in deterministic order', () => {
    const file_li = sltFileList(join(import.meta.dirname, 'suite'))
    expect(file_li.length).toBeGreaterThanOrEqual(8)
    expect([...file_li].sort()).toEqual(file_li)
    expect(file_li[0]).toBe('01_ddl.slt')
  })

  test('filters files by relative path text', () => {
    const file_li = sltFileList(join(import.meta.dirname, 'suite'), 'null')
    expect(file_li).toEqual(['07_null.slt'])
  })

  test('suiteFileList merges existing directories and skips absent ones', () => {
    const local = join(import.meta.dirname, 'suite'),
      missing = join(import.meta.dirname, 'missing-suite'),
      entry_li = suiteFileList([local, missing])
    expect(entry_li.length).toBeGreaterThanOrEqual(8)
    expect(entry_li.every((item) => item.suite === local)).toBe(true)
  })

  test('the default suite list includes the checked-out upstream corpus', () => {
    const { suite_li } = configOf([]),
      upstream = suite_li[1],
      entry_li = suiteFileList([upstream])
    if (!existsSync(upstream)) return
    expect(entry_li.map((item) => item.file)).toEqual([
      'postgres_extended_test.slt',
      'postgres_simple_test.slt'
    ])
  })
})

const cstrRead = (buf, offset) => {
    const end = buf.indexOf(0, offset)
    if (end < 0) throw new Error('unterminated cstr')
    return [buf.toString('utf8', offset, end), end + 1]
  },
  rowDescPayload = (col_li) => {
    const part_li = [Buffer.alloc(2)]
    part_li[0].writeInt16BE(col_li.length, 0)
    for (const col of col_li) part_li.push(Buffer.from(`${col}\0`, 'utf8'), Buffer.alloc(18))
    return Buffer.concat(part_li)
  },
  dataRowPayload = (value_li) => {
    const part_li = [Buffer.alloc(2)]
    part_li[0].writeInt16BE(value_li.length, 0)
    for (const value of value_li) {
      const hdr = Buffer.alloc(4)
      if (value === null) {
        hdr.writeInt32BE(-1, 0)
        part_li.push(hdr)
        continue
      }
      const body = Buffer.from(value, 'utf8')
      hdr.writeInt32BE(body.length, 0)
      part_li.push(hdr, body)
    }
    return Buffer.concat(part_li)
  },
  paramDescPayload = (oid_li) => {
    const buf = Buffer.alloc(2 + oid_li.length * 4)
    buf.writeInt16BE(oid_li.length, 0)
    for (let index = 0; index < oid_li.length; ++index)
      buf.writeUInt32BE(oid_li[index] >>> 0, 2 + index * 4)
    return buf
  },
  readyPayload = (status = 'I') => Buffer.from(status, 'latin1'),
  authOkPayload = () => Buffer.alloc(4),
  parseMockBind = (payload) => {
    let offset = 0
    const [portal, next_p] = cstrRead(payload, offset)
    offset = next_p
    const [statement, next_s] = cstrRead(payload, offset)
    offset = next_s
    const fmt_cnt = payload.readInt16BE(offset)
    offset += 2
    const param_format_li = []
    for (let i = 0; i < fmt_cnt; ++i) {
      param_format_li.push(payload.readInt16BE(offset))
      offset += 2
    }
    const param_cnt = payload.readInt16BE(offset)
    offset += 2
    const param_li = []
    for (let i = 0; i < param_cnt; ++i) {
      const len = payload.readInt32BE(offset)
      offset += 4
      if (len === -1) {
        param_li.push(null)
      } else {
        param_li.push(Buffer.from(payload.subarray(offset, offset + len)))
        offset += len
      }
    }
    const res_fmt_cnt = payload.readInt16BE(offset)
    offset += 2
    const result_format_li = []
    for (let i = 0; i < res_fmt_cnt; ++i) {
      result_format_li.push(payload.readInt16BE(offset))
      offset += 2
    }
    return { portal, statement, param_format_li, param_li, result_format_li }
  },
  parseMockParse = (payload) => {
    const [name, next_n] = cstrRead(payload, 0),
      [sql, next_s] = cstrRead(payload, next_n),
      cnt = payload.readInt16BE(next_s),
      param_type_li = []
    for (let i = 0; i < cnt; ++i) param_type_li.push(payload.readUInt32BE(next_s + 2 + i * 4))
    return { name, sql, param_type_li }
  },
  parseMockDescribe = (payload) => ({
    kind: String.fromCharCode(payload[0]),
    name: cstrRead(payload, 1)[0]
  }),
  parseMockExecute = (payload) => {
    const [portal, next] = cstrRead(payload, 0)
    return { portal, max_rows: payload.readInt32BE(next) }
  }

describe('PostgreSQL v3 extended query frames', () => {
  test('encodes Parse, Bind, Describe, Execute, Close and Sync wire frames', () => {
    const p = parseEncode({ name: 's1', sql: 'SELECT $1::int, $2::text', param_type_li: [23, 25] })
    expect(String.fromCharCode(p[0])).toBe('P')
    expect(p.readInt32BE(1)).toBe(p.length - 1)
    expect(parseMockParse(p.subarray(5))).toEqual({
      name: 's1',
      sql: 'SELECT $1::int, $2::text',
      param_type_li: [23, 25]
    })

    const b = bindEncode({
      portal: 'p1',
      statement: 's1',
      param_li: ['42', null, Buffer.from([1, 2])],
      param_format_li: [0, 0, 1],
      result_format_li: [0]
    })
    expect(String.fromCharCode(b[0])).toBe('B')
    const decoded_b = parseMockBind(b.subarray(5))
    expect(decoded_b.portal).toBe('p1')
    expect(decoded_b.statement).toBe('s1')
    expect(decoded_b.param_format_li).toEqual([0, 0, 1])
    expect(decoded_b.param_li[0].toString('utf8')).toBe('42')
    expect(decoded_b.param_li[1]).toBeNull()
    expect([...decoded_b.param_li[2]]).toEqual([1, 2])
    expect(decoded_b.result_format_li).toEqual([0])

    const d = describeEncode('S', 's1')
    expect(String.fromCharCode(d[0])).toBe('D')
    expect(parseMockDescribe(d.subarray(5))).toEqual({ kind: 'S', name: 's1' })

    const e = executeEncode({ portal: 'p1', max_rows: 10 })
    expect(String.fromCharCode(e[0])).toBe('E')
    expect(parseMockExecute(e.subarray(5))).toEqual({ portal: 'p1', max_rows: 10 })

    const c = closeEncode('P', 'p1')
    expect(String.fromCharCode(c[0])).toBe('C')
    expect(parseMockDescribe(c.subarray(5))).toEqual({ kind: 'P', name: 'p1' })

    const s = syncEncode()
    expect([...s]).toEqual([0x53, 0, 0, 0, 4])
  })

  test('validates frame options and ParameterDescription bounds', () => {
    expect(() => bindEncode({ param_li: ['a', 'b'], param_format_li: [0, 1, 0] })).toThrow(
      RangeError
    )
    expect(() => describeEncode('X', '')).toThrow(RangeError)
    expect(() => closeEncode('X', '')).toThrow(RangeError)
    expect(() => executeEncode({ max_rows: -1 })).toThrow(RangeError)

    expect(parameterDescriptionParse(paramDescPayload([23, 25]))).toEqual([23, 25])
    expect(() => parameterDescriptionParse(Buffer.alloc(1))).toThrow('truncated server message')
    expect(() => parameterDescriptionParse(Buffer.from([0, 1, 0, 0]))).toThrow(
      'truncated server message'
    )
    expect(() => parameterDescriptionParse(Buffer.from([0xff, 0xff]))).toThrow(
      'truncated server message'
    )
  })
})

describe('pgExtendedConnect over local TCP mock server', () => {
  test('supports pure query, parameter binding, prepared statements, Sync error recovery and fileRun', async () => {
    const wire_log = [],
      stmt_sql_map = new Map(),
      portal_map = new Map()
    let in_error = false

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
            socket.write(
              Buffer.concat([
                pgFrameEncode('R', authOkPayload()),
                pgFrameEncode('Z', readyPayload())
              ])
            )
          }
          while (socket.data.buf.length >= 5) {
            const type = String.fromCharCode(socket.data.buf[0]),
              len = socket.data.buf.readInt32BE(1)
            if (socket.data.buf.length < 1 + len) return
            const payload = Buffer.from(socket.data.buf.subarray(5, 1 + len))
            socket.data.buf = socket.data.buf.subarray(1 + len)
            wire_log.push(type)

            if (type === 'Q') {
              const sql = payload.toString('utf8').replace(/\0+$/, '')
              if (sql.includes('EXEC_FAIL')) {
                socket.write(
                  Buffer.concat([
                    pgFrameEncode('E', Buffer.from('SERROR\0C22012\0Mdivision by zero\0\0')),
                    pgFrameEncode('Z', readyPayload())
                  ])
                )
              } else if (sql.startsWith('INSERT')) {
                socket.write(
                  Buffer.concat([
                    pgFrameEncode('C', Buffer.from('INSERT 0 2\0')),
                    pgFrameEncode('Z', readyPayload())
                  ])
                )
              } else if (sql.includes('SELECT 1')) {
                socket.write(
                  Buffer.concat([
                    pgFrameEncode('T', rowDescPayload(['c1'])),
                    pgFrameEncode('D', dataRowPayload(['1'])),
                    pgFrameEncode('C', Buffer.from('SELECT 1\0')),
                    pgFrameEncode('Z', readyPayload())
                  ])
                )
              } else {
                socket.write(
                  Buffer.concat([
                    pgFrameEncode('C', Buffer.from('CREATE TABLE\0')),
                    pgFrameEncode('Z', readyPayload())
                  ])
                )
              }
              continue
            }

            if (type === 'S') {
              in_error = false
              socket.write(pgFrameEncode('Z', readyPayload()))
              continue
            }
            if (in_error) continue

            if (type === 'P') {
              const parsed = parseMockParse(payload)
              if (parsed.sql.includes('SYNTAX_ERR')) {
                in_error = true
                socket.write(
                  pgFrameEncode(
                    'E',
                    Buffer.from('SERROR\0C42601\0Msyntax error at or near "SYNTAX_ERR"\0\0')
                  )
                )
                continue
              }
              stmt_sql_map.set(parsed.name, parsed)
              socket.write(pgFrameEncode('1', Buffer.alloc(0)))
            } else if (type === 'B') {
              const bound = parseMockBind(payload)
              if (!stmt_sql_map.has(bound.statement)) {
                in_error = true
                socket.write(
                  pgFrameEncode('E', Buffer.from('SERROR\0C26000\0Mprepared statement missing\0\0'))
                )
                continue
              }
              portal_map.set(bound.portal, { stmt: stmt_sql_map.get(bound.statement), bound })
              socket.write(pgFrameEncode('2', Buffer.alloc(0)))
            } else if (type === 'D') {
              const desc = parseMockDescribe(payload),
                stmt =
                  desc.kind === 'S' ? stmt_sql_map.get(desc.name) : portal_map.get(desc.name)?.stmt
              if (!stmt) {
                in_error = true
                socket.write(pgFrameEncode('E', Buffer.from('SERROR\0C34000\0Mcursor missing\0\0')))
                continue
              }
              if (desc.kind === 'S')
                socket.write(pgFrameEncode('t', paramDescPayload(stmt.param_type_li)))
              if (stmt.sql.startsWith('INSERT') || stmt.sql.startsWith('CREATE')) {
                socket.write(pgFrameEncode('n', Buffer.alloc(0)))
              } else if (stmt.sql === '') {
                socket.write(pgFrameEncode('n', Buffer.alloc(0)))
              } else if (stmt.sql.includes('$1')) {
                socket.write(pgFrameEncode('T', rowDescPayload(['sum', 'label'])))
              } else {
                socket.write(pgFrameEncode('T', rowDescPayload(['val'])))
              }
            } else if (type === 'E') {
              const exec = parseMockExecute(payload),
                entry = portal_map.get(exec.portal)
              if (!entry) {
                in_error = true
                socket.write(pgFrameEncode('E', Buffer.from('SERROR\0C34000\0Mportal missing\0\0')))
                continue
              }
              const { sql } = entry.stmt.sql ? entry.stmt : { sql: '' },
                { param_li } = entry.bound
              if (sql === '') {
                socket.write(pgFrameEncode('I', Buffer.alloc(0)))
              } else if (sql.startsWith('INSERT')) {
                socket.write(pgFrameEncode('C', Buffer.from('INSERT 0 2\0')))
              } else if (sql.startsWith('CREATE')) {
                socket.write(pgFrameEncode('C', Buffer.from('CREATE TABLE\0')))
              } else if (sql.includes('EXEC_FAIL')) {
                in_error = true
                socket.write(
                  pgFrameEncode('E', Buffer.from('SERROR\0C22012\0Mdivision by zero\0\0'))
                )
              } else if (sql.includes('$1')) {
                const a = Number(param_li[0].toString('utf8')),
                  b = param_li[1] === null ? 0 : Number(param_li[1].toString('utf8')),
                  label = param_li[2] === null ? null : param_li[2].toString('utf8')
                socket.write(
                  Buffer.concat([
                    pgFrameEncode('N', Buffer.from('SNOTICE\0C00000\0Mbound exec\0\0')),
                    pgFrameEncode('D', dataRowPayload([String(a + b), label])),
                    pgFrameEncode('C', Buffer.from('SELECT 1\0'))
                  ])
                )
              } else if (exec.max_rows === 1) {
                socket.write(
                  Buffer.concat([
                    pgFrameEncode('D', dataRowPayload(['1'])),
                    pgFrameEncode('s', Buffer.alloc(0))
                  ])
                )
              } else {
                socket.write(
                  Buffer.concat([
                    pgFrameEncode('D', dataRowPayload(['1'])),
                    pgFrameEncode('C', Buffer.from('SELECT 1\0'))
                  ])
                )
              }
            } else if (type === 'C') {
              const close_req = parseMockDescribe(payload)
              if (close_req.kind === 'S') stmt_sql_map.delete(close_req.name)
              else portal_map.delete(close_req.name)
              socket.write(pgFrameEncode('3', Buffer.alloc(0)))
            }
          }
        },
        close() {},
        error() {}
      }
    })

    const tmp_dir = mkdtempSync(join(tmpdir(), 'slt-extended-'))
    try {
      const conn = await pgExtendedConnect({
        host: '127.0.0.1',
        port: server.port,
        user: 'anydb',
        password: 'secret',
        database: 'anydb'
      })
      try {
        // 1. Pure query via Parse/Bind/Describe('P')/Execute/Sync
        wire_log.length = 0
        const pure = await conn.query('SELECT 1')
        expect(wire_log).toEqual(['P', 'B', 'D', 'E', 'S'])
        expect(pure.parse_complete).toBe(true)
        expect(pure.bind_complete).toBe(true)
        expect(pure.column_li).toEqual(['val'])
        expect(pure.row_li).toEqual([['1']])
        expect(pure.tag).toBe('SELECT 1')
        expect(pure.count).toBe(1)
        expect(pure.ready_status).toBe('I')

        // 2. Parameter binding with NULL, text, OIDs and Describe('S')
        wire_log.length = 0
        const bound = await conn.query(
          'SELECT $1::int + coalesce($2::int, 0), $3::text',
          [10, null, 'ok'],
          { param_type_li: [23, 23, 25], describe_statement: true }
        )
        expect(wire_log).toEqual(['P', 'D', 'B', 'E', 'S'])
        expect(bound.param_oid_li).toEqual([23, 23, 25])
        expect(bound.row_li).toEqual([['10', 'ok']])
        expect(bound.notice_li[0].message).toBe('bound exec')

        // 3. Prepared statement reuse + CloseComplete
        const stmt = await conn.prepare('SELECT $1::int, $2::int, $3::text', [23, 23, 25], 's_add')
        expect(stmt.parse_complete).toBe(true)
        expect(stmt.param_oid_li).toEqual([23, 23, 25])
        expect(stmt.column_li).toEqual(['sum', 'label'])
        const r1 = await stmt.execute([4, 5, 'first'])
        expect(r1.bind_complete).toBe(true)
        expect(r1.row_li).toEqual([['9', 'first']])
        const r2 = await stmt.execute([10, null, null])
        expect(r2.row_li).toEqual([['10', 'NULL']])
        const closed = await stmt.close()
        expect(closed.close_complete).toBe(true)

        // 4. DML NoData, EmptyQueryResponse and PortalSuspended
        const dml = await conn.query('INSERT INTO t VALUES (1), (2)')
        expect(dml.no_data).toBe(true)
        expect(dml.count).toBe(2)

        const empty = await conn.query('')
        expect(empty.empty_query).toBe(true)
        expect(empty.no_data).toBe(true)

        const part = await conn.query('SELECT 1', [], { max_rows: 1 })
        expect(part.suspended).toBe(true)
        expect(part.row_li).toEqual([['1']])

        // 5. Parse error + Sync recovery keeps connection healthy
        const bad_parse = await conn.query('SYNTAX_ERR')
        expect(bad_parse.error?.code).toBe('42601')
        expect(bad_parse.ready_status).toBe('I')

        const bad_exec = await conn.query('SELECT EXEC_FAIL')
        expect(bad_exec.error?.code).toBe('22012')
        expect(bad_exec.ready_status).toBe('I')

        const recovered = await conn.query('SELECT 1')
        expect(recovered.error).toBeNull()
        expect(recovered.row_li).toEqual([['1']])
      } finally {
        conn.close()
      }

      // 6. End-to-end fileRun parity between simple query and extended query
      const slt_path = join(tmp_dir, 'parity.slt')
      writeFileSync(
        slt_path,
        `statement ok
CREATE TABLE t(a int)

statement count 2
INSERT INTO t VALUES (1), (2)

query I
SELECT 1
----
1

query error (22012)
SELECT EXEC_FAIL
`
      )

      const simple_conn = await pgConnect({
        host: '127.0.0.1',
        port: server.port,
        user: 'anydb',
        password: 'secret',
        database: 'anydb'
      })
      try {
        wire_log.length = 0
        const simple_res = await fileRun(simple_conn, slt_path)
        expect(simple_res).toEqual({ run_cnt: 4, fail_li: [] })
        expect(wire_log.every((t) => t === 'Q')).toBe(true)
      } finally {
        simple_conn.close()
      }

      const ext_conn = await pgExtendedConnect({
        host: '127.0.0.1',
        port: server.port,
        user: 'anydb',
        password: 'secret',
        database: 'anydb'
      })
      try {
        wire_log.length = 0
        const ext_res = await fileRun(ext_conn, slt_path)
        expect(ext_res).toEqual({ run_cnt: 4, fail_li: [] })
        expect(wire_log).toContain('P')
        expect(wire_log).toContain('B')
        expect(wire_log).toContain('D')
        expect(wire_log).toContain('E')
        expect(wire_log).toContain('S')
        expect(wire_log).not.toContain('Q')
      } finally {
        ext_conn.close()
      }
    } finally {
      rmSync(tmp_dir, { recursive: true, force: true })
      server.stop(true)
    }
  })

  test('authenticates with SCRAM-SHA-256 and handles timeout/FIN cleanly', async () => {
    const server_nonce_suffix = 'srvnonce',
      salt = Buffer.from('c2FsdHNhbHQ=', 'base64'),
      iterations = 4096,
      hmac = (k, v) => createHmac('sha256', k).update(v).digest(),
      sha256 = (v) => createHash('sha256').update(v).digest(),
      salted = pbkdf2Sync('secret', salt, iterations, 32, 'sha256'),
      stored_key = sha256(hmac(salted, 'Client Key')),
      server_key = hmac(salted, 'Server Key')

    const server = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          socket.data = { stage: 'startup', buf: Buffer.alloc(0), client_first_bare: '' }
        },
        data(socket, chunk) {
          socket.data.buf = Buffer.concat([socket.data.buf, Buffer.from(chunk)])
          if (socket.data.stage === 'startup') {
            if (socket.data.buf.length < 8) return
            const len = socket.data.buf.readInt32BE(0)
            if (socket.data.buf.length < len) return
            socket.data.buf = socket.data.buf.subarray(len)
            socket.data.stage = 'sasl_init'
            const sasl = Buffer.concat([
              Buffer.from([0, 0, 0, 10]),
              Buffer.from('SCRAM-SHA-256\0\0', 'utf8')
            ])
            socket.write(pgFrameEncode('R', sasl))
          }
          while (socket.data.buf.length >= 5) {
            const type = String.fromCharCode(socket.data.buf[0]),
              len = socket.data.buf.readInt32BE(1)
            if (socket.data.buf.length < 1 + len) return
            const payload = Buffer.from(socket.data.buf.subarray(5, 1 + len))
            socket.data.buf = socket.data.buf.subarray(1 + len)
            if (type === 'p' && socket.data.stage === 'sasl_init') {
              const [, next] = cstrRead(payload, 0),
                msg_len = payload.readInt32BE(next),
                client_first = payload.toString('utf8', next + 4, next + 4 + msg_len),
                client_first_bare = client_first.slice(3),
                r_part = client_first_bare.split(',').find((x) => x.startsWith('r=')),
                server_first = `${r_part}${server_nonce_suffix},s=${salt.toString('base64')},i=${iterations}`
              socket.data.client_first_bare = client_first_bare
              socket.data.server_first = server_first
              socket.data.stage = 'sasl_final'
              const cont = Buffer.concat([
                Buffer.from([0, 0, 0, 11]),
                Buffer.from(server_first, 'utf8')
              ])
              socket.write(pgFrameEncode('R', cont))
            } else if (type === 'p' && socket.data.stage === 'sasl_final') {
              const client_final = payload.toString('utf8'),
                parts = Object.fromEntries(client_final.split(',').map((s) => [s[0], s.slice(2)])),
                no_proof = `c=${parts.c},r=${parts.r}`,
                auth_msg = `${socket.data.client_first_bare},${socket.data.server_first},${no_proof}`,
                client_sig = hmac(stored_key, auth_msg),
                proof_buf = Buffer.from(parts.p, 'base64'),
                client_key = Buffer.alloc(client_sig.length)
              for (let i = 0; i < client_sig.length; ++i)
                client_key[i] = proof_buf[i] ^ client_sig[i]
              expect(sha256(client_key).equals(stored_key)).toBe(true)
              const server_sig = hmac(server_key, auth_msg).toString('base64'),
                fin = Buffer.concat([
                  Buffer.from([0, 0, 0, 12]),
                  Buffer.from(`v=${server_sig}`, 'utf8')
                ])
              socket.data.stage = 'ready'
              socket.write(
                Buffer.concat([
                  pgFrameEncode('R', fin),
                  pgFrameEncode('R', authOkPayload()),
                  pgFrameEncode('Z', readyPayload())
                ])
              )
            } else if (type === 'P') {
              const parsed = parseMockParse(payload)
              if (parsed.sql === 'DROP_FIN') {
                socket.end()
                return
              }
              if (parsed.sql === 'HANG') return
              socket.write(
                Buffer.concat([
                  pgFrameEncode('1', Buffer.alloc(0)),
                  pgFrameEncode('2', Buffer.alloc(0)),
                  pgFrameEncode('n', Buffer.alloc(0)),
                  pgFrameEncode('C', Buffer.from('SELECT 0\0')),
                  pgFrameEncode('Z', readyPayload())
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
      const conn_fin = await pgExtendedConnect({
        host: '127.0.0.1',
        port: server.port,
        user: 'anydb',
        password: 'secret',
        database: 'anydb',
        timeout_ms: 100
      })
      try {
        const ok = await conn_fin.query('SELECT 0')
        expect(ok.tag).toBe('SELECT 0')
        await expect(conn_fin.query('DROP_FIN')).rejects.toThrow('server closed connection (FIN)')
      } finally {
        conn_fin.close()
      }

      const conn_timeout = await pgExtendedConnect({
        host: '127.0.0.1',
        port: server.port,
        user: 'anydb',
        password: 'secret',
        database: 'anydb',
        timeout_ms: 60
      })
      try {
        await expect(conn_timeout.query('HANG')).rejects.toThrow(
          'PostgreSQL extended query timed out'
        )
      } finally {
        conn_timeout.close()
      }
    } finally {
      server.stop(true)
    }
  })
})
