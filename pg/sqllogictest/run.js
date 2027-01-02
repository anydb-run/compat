#!/usr/bin/env -S bun --no-env-file
// Reproducible sqllogictest runner against a live anydbd.
//
// Two deployment modes:
//
// - Local node: `bun pg/sqllogictest/run.js` rebuilds
//   `anydb_srv` and starts `anydbd` on `--host:--port`, then runs the
//   local `suite/` and the checked-out upstream `sqllogictest-rs` PostgreSQL
//   corpus.
// - External endpoint: pass `--dsn` (or set `ANYDB_DSN`) for an already
//   running `anydbd`. No local build or process is started.
//
// The runner connects over the PostgreSQL v3 simple-query protocol, keeps one
// connection per `.slt` file, and reports the first mismatch of every record
// with a stable expected/actual diff.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import {
  DEFAULT_DB,
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_USER,
  REPO_ROOT,
  configResolve as daemonConfigResolve,
  daemonCrashIn,
  daemonEnsure,
  daemonLogText,
  daemonSignalBind,
  daemonStop,
  dsnParse,
  optParse,
  sleep
} from '../../lib/daemon.js'
import { conditionRuns, errorMatch, resultCompare, sltParse } from './slt.js'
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

const DIR = import.meta.dirname,
  DEFAULT_SUITE = join(DIR, 'suite'),
  // Upstream `sqllogictest-rs` PostgreSQL corpus checked out beside this repo.
  UPSTREAM_SUITE = join(
    REPO_ROOT,
    'ref',
    'suite',
    'sqllogictest_rs',
    'sqllogictest-engines',
    'src',
    'postgres'
  ),
  DEFAULT_SUITE_LI = [DEFAULT_SUITE, UPSTREAM_SUITE],
  ERROR_KIND_LI = ['any', 'regex', 'sqlstate', 'multiline'],
  PROTOCOL_VERSION = 196608,
  PASSWORD_AUTH = 3,
  MD5_AUTH = 5,
  SASL_AUTH = 10,
  SASL_CONTINUE = 11,
  SASL_FINAL = 12,
  AUTH_OK = 0,
  MAX_FRAME = 1 << 28,
  MAX_EXECUTE_ROWS = 2_147_483_647

const md5Hex = (value) => createHash('md5').update(value).digest('hex'),
  cstrBytes = (text) => Buffer.concat([Buffer.from(String(text), 'utf8'), Buffer.from([0])])

// Encodes one PostgreSQL v3 frontend frame: 1-byte type, int32 length, payload.
export const pgFrameEncode = (type, payload = Buffer.alloc(0)) => {
  const header = Buffer.alloc(5)
  header.write(type, 0, 'latin1')
  header.writeInt32BE(payload.length + 4, 1)
  return Buffer.concat([header, payload])
}

// Encodes a Parse ('P') extended-query message.
export const parseEncode = ({ name = '', sql, param_type_li = [] }) => {
  const count_buf = Buffer.alloc(2 + param_type_li.length * 4)
  count_buf.writeInt16BE(param_type_li.length, 0)
  for (let index = 0; index < param_type_li.length; ++index)
    count_buf.writeUInt32BE(param_type_li[index] >>> 0, 2 + index * 4)
  return pgFrameEncode('P', Buffer.concat([cstrBytes(name), cstrBytes(sql), count_buf]))
}

// Encodes a Bind ('B') extended-query message with text/binary/NULL parameters.
export const bindEncode = ({
  portal = '',
  statement = '',
  param_li = [],
  param_format_li = [],
  result_format_li = []
}) => {
  if (
    param_format_li.length !== 0 &&
    param_format_li.length !== 1 &&
    param_format_li.length !== param_li.length
  )
    throw new RangeError(
      `invalid param_format_li length ${param_format_li.length} for ${param_li.length} parameters`
    )
  const fmt_buf = Buffer.alloc(2 + param_format_li.length * 2)
  fmt_buf.writeInt16BE(param_format_li.length, 0)
  for (let index = 0; index < param_format_li.length; ++index)
    fmt_buf.writeInt16BE(param_format_li[index], 2 + index * 2)

  const val_cnt_buf = Buffer.alloc(2)
  val_cnt_buf.writeInt16BE(param_li.length, 0)
  const val_part_li = [val_cnt_buf]
  for (const param of param_li) {
    const len_buf = Buffer.alloc(4)
    if (param === null || param === undefined) {
      len_buf.writeInt32BE(-1, 0)
      val_part_li.push(len_buf)
      continue
    }
    const body =
      param instanceof Uint8Array ? Buffer.from(param) : Buffer.from(String(param), 'utf8')
    len_buf.writeInt32BE(body.length, 0)
    val_part_li.push(len_buf, body)
  }

  const res_fmt_buf = Buffer.alloc(2 + result_format_li.length * 2)
  res_fmt_buf.writeInt16BE(result_format_li.length, 0)
  for (let index = 0; index < result_format_li.length; ++index)
    res_fmt_buf.writeInt16BE(result_format_li[index], 2 + index * 2)

  return pgFrameEncode(
    'B',
    Buffer.concat([cstrBytes(portal), cstrBytes(statement), fmt_buf, ...val_part_li, res_fmt_buf])
  )
}

// Encodes a Describe ('D') message for a prepared statement ('S') or portal ('P').
export const describeEncode = (kind, name = '') => {
  if (kind !== 'S' && kind !== 'P') throw new RangeError(`invalid describe kind: ${kind}`)
  return pgFrameEncode('D', Buffer.concat([Buffer.from(kind, 'latin1'), cstrBytes(name)]))
}

// Encodes an Execute ('E') message for a portal.
export const executeEncode = ({ portal = '', max_rows = 0 } = {}) => {
  if (!Number.isSafeInteger(max_rows) || max_rows < 0 || max_rows > MAX_EXECUTE_ROWS)
    throw new RangeError(`invalid Execute max_rows: ${max_rows}`)
  const max_buf = Buffer.alloc(4)
  max_buf.writeInt32BE(max_rows, 0)
  return pgFrameEncode('E', Buffer.concat([cstrBytes(portal), max_buf]))
}

// Encodes a Close ('C') message for a prepared statement ('S') or portal ('P').
export const closeEncode = (kind, name = '') => {
  if (kind !== 'S' && kind !== 'P') throw new RangeError(`invalid close kind: ${kind}`)
  return pgFrameEncode('C', Buffer.concat([Buffer.from(kind, 'latin1'), cstrBytes(name)]))
}

// Encodes a Sync ('S') message.
export const syncEncode = () => pgFrameEncode('S', Buffer.alloc(0))

// Decodes a ParameterDescription ('t') payload into parameter type OIDs.
export const parameterDescriptionParse = (payload) => {
  if (payload.length < 2) throw new Error('truncated server message')
  const count = payload.readInt16BE(0)
  if (count < 0 || payload.length < 2 + count * 4) throw new Error('truncated server message')
  return Array.from({ length: count }, (_, index) => payload.readUInt32BE(2 + index * 4))
}

// Connects using PostgreSQL v3 extended query protocol (Parse/Bind/Describe/Execute/Sync).
export const pgExtendedConnect = async ({
  host,
  port,
  user,
  password,
  database,
  raw_rows = false,
  timeout_ms
}) => {
  const resolved_timeout_ms = timeoutResolve(timeout_ms),
    state = {
      buf: Buffer.alloc(0),
      msg_li: [],
      wake_li: [],
      ended: false,
      end_error: null,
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
    socket = await Bun.connect({
      hostname: host,
      port: Number(port),
      socket: {
        data(_socket, chunk) {
          state.buf = Buffer.concat([state.buf, Buffer.from(chunk)])
          pump()
          wake()
        },
        end(sock) {
          state.ended = true
          if (!state.end_error) state.end_error = new Error('server closed connection (FIN)')
          wake()
          try {
            sock.end()
          } catch {
            // The socket may already be closed.
          }
        },
        close() {
          state.ended = true
          if (!state.end_error) state.end_error = new Error('server closed the connection')
          wake()
        },
        error(_socket, err) {
          state.error = err
          wake()
        },
        open() {}
      }
    }),
    abortSocket = () => {
      try {
        if (typeof socket.terminate === 'function') socket.terminate()
        else socket.end()
      } catch {
        // The socket may already be gone.
      }
    },
    timeoutError = (message) => {
      const err = new Error(message)
      err.code = 'ETIMEDOUT'
      state.error = err
      wake()
      abortSocket()
      return err
    },
    nextMsg = async (deadline, timeout_msg) => {
      for (;;) {
        if (state.msg_li.length > 0) return state.msg_li.shift()
        if (state.error) throw state.error
        if (state.ended) throw state.end_error ?? new Error('server closed the connection')
        const remain_ms = deadline - Date.now()
        if (remain_ms <= 0) throw timeoutError(timeout_msg())
        await new Promise((resolve) => {
          let settled = false
          const onWake = () => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve()
          }
          const timer = setTimeout(() => {
            if (settled) return
            settled = true
            const index = state.wake_li.indexOf(onWake)
            if (index >= 0) state.wake_li.splice(index, 1)
            timeoutError(timeout_msg())
            resolve()
          }, remain_ms)
          state.wake_li.push(onWake)
        })
      }
    },
    send = (type, payload) => {
      socket.write(pgFrameEncode(type, payload))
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
    authenticate = async () => {
      const deadline = Date.now() + resolved_timeout_ms,
        timeout_msg = () => `PostgreSQL handshake timed out after ${resolved_timeout_ms}ms`,
        nonce = randomBytes(18).toString('base64'),
        client_first_bare = `n=,r=${nonce}`,
        client_first = `n,,${client_first_bare}`
      let scram = null
      sendStartup()
      for (;;) {
        const msg = await nextMsg(deadline, timeout_msg)
        if (msg.type === 'E') throw pgError(msg.payload)
        if (msg.type === 'Z') return
        if (msg.type !== 'R') continue
        if (msg.payload.length < 4) throw new Error('truncated server message')
        const code = msg.payload.readInt32BE(0)
        if (code === AUTH_OK) break
        if (code === PASSWORD_AUTH) {
          send('p', Buffer.from(`${password}\0`))
        } else if (code === MD5_AUTH) {
          if (msg.payload.length < 8) throw new Error('truncated server message')
          const salt = msg.payload.subarray(4, 8),
            inner = md5Hex(Buffer.from(password + user)),
            outer = `md5${md5Hex(Buffer.concat([Buffer.from(inner), salt]))}`
          send('p', Buffer.from(`${outer}\0`))
        } else if (code === SASL_AUTH) {
          const mechanisms = msg.payload.toString('utf8', 4)
          if (!mechanisms.split('\0').includes('SCRAM-SHA-256'))
            throw new Error(`unsupported SASL mechanisms: ${mechanisms}`)
          const len = Buffer.alloc(4)
          len.writeInt32BE(Buffer.byteLength(client_first), 0)
          send('p', Buffer.concat([Buffer.from('SCRAM-SHA-256\0'), len, Buffer.from(client_first)]))
        } else if (code === SASL_CONTINUE) {
          if (scram) throw new Error('unexpected SCRAM continue')
          const server_first = msg.payload.toString('utf8', 4),
            field = scramFieldsParse(server_first)
          if (!field.r || !field.r.startsWith(nonce)) throw new Error('SCRAM server nonce mismatch')
          if (!field.s || !field.i) throw new Error('invalid SCRAM server message')
          const salt = Buffer.from(field.s, 'base64'),
            iterations = Number(field.i)
          if (!Number.isSafeInteger(iterations) || iterations < 1)
            throw new Error('invalid SCRAM iteration count')
          const client_final_no_proof = `c=biws,r=${field.r}`,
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
            field = scramFieldsParse(server_final)
          if (field.e) throw new Error(`SCRAM authentication failed: ${field.e}`)
          if (!field.v || !scram) throw new Error('missing SCRAM server signature')
          const expected = Buffer.from(scram.server_signature),
            actual = Buffer.from(field.v)
          if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
            throw new Error('SCRAM server signature mismatch')
        } else {
          throw new Error(`unsupported authentication request: ${code}`)
        }
      }
      for (;;) {
        const msg = await nextMsg(deadline, timeout_msg)
        if (msg.type === 'E') throw pgError(msg.payload)
        if (msg.type === 'Z') return
      }
    }

  try {
    await authenticate()
  } catch (err) {
    abortSocket()
    throw err
  }

  const rowDecode = raw_rows ? dataRowRawParse : dataRowParse,
    roundTrip = async (wire_buf, label, { initial_columns = [] } = {}) => {
      const deadline = Date.now() + resolved_timeout_ms,
        timeout_msg = () =>
          `PostgreSQL extended query timed out after ${resolved_timeout_ms}ms: ${label}`
      socket.write(wire_buf)
      const row_li = [],
        notice_li = []
      let column_li = [...initial_columns],
        columns = column_li.length,
        param_oid_li = [],
        count = 0,
        tag = '',
        error = null,
        parse_complete = false,
        bind_complete = false,
        close_complete = false,
        no_data = false,
        empty_query = false,
        suspended = false,
        ready_status = '',
        active_rows = initial_columns.length > 0
      for (;;) {
        const msg = await nextMsg(deadline, timeout_msg)
        if (msg.type === 'E') {
          if (!error) error = pgError(msg.payload)
          active_rows = false
        } else if (msg.type === 'N') {
          notice_li.push(pgError(msg.payload))
        } else if (msg.type === '1') {
          parse_complete = true
        } else if (msg.type === '2') {
          bind_complete = true
        } else if (msg.type === '3') {
          close_complete = true
        } else if (msg.type === 't') {
          param_oid_li = parameterDescriptionParse(msg.payload)
        } else if (msg.type === 'T') {
          column_li = rowDescriptionParse(msg.payload)
          columns = column_li.length
          active_rows = true
        } else if (msg.type === 'n') {
          no_data = true
          column_li = []
          columns = 0
          active_rows = false
        } else if (msg.type === 'D') {
          if (active_rows) row_li.push(rowDecode(msg.payload))
        } else if (msg.type === 'G') {
          send('f', Buffer.from('COPY FROM stdin is not supported\0', 'utf8'))
        } else if (msg.type === 'C') {
          active_rows = false
          tag = msg.payload.toString('utf8').replace(/\0+$/, '')
          count = commandCount(tag)
        } else if (msg.type === 'I') {
          empty_query = true
        } else if (msg.type === 's') {
          active_rows = false
          suspended = true
        } else if (msg.type === 'Z') {
          ready_status = msg.payload.toString('latin1', 0, 1)
          break
        }
      }
      return {
        row_li,
        columns,
        column_li,
        param_oid_li,
        count,
        tag,
        error,
        notice_li,
        parse_complete,
        bind_complete,
        close_complete,
        no_data,
        empty_query,
        suspended,
        ready_status
      }
    },
    query = async (sql, param_li = [], opts = {}) => {
      const statement = opts.statement ?? '',
        portal = opts.portal ?? '',
        param_type_li = opts.param_type_li ?? [],
        param_format_li = opts.param_format_li ?? [],
        result_format_li = opts.result_format_li ?? [],
        max_rows = opts.max_rows ?? 0,
        frame_li = [parseEncode({ name: statement, sql, param_type_li })]
      if (opts.describe_statement) {
        frame_li.push(
          describeEncode('S', statement),
          bindEncode({ portal, statement, param_li, param_format_li, result_format_li })
        )
      } else {
        frame_li.push(
          bindEncode({ portal, statement, param_li, param_format_li, result_format_li }),
          describeEncode('P', portal)
        )
      }
      frame_li.push(executeEncode({ portal, max_rows }), syncEncode())
      return await roundTrip(Buffer.concat(frame_li), sqlPrefix(sql))
    },
    prepare = async (sql, param_type_li = [], name = '') => {
      const meta = await roundTrip(
        Buffer.concat([
          parseEncode({ name, sql, param_type_li }),
          describeEncode('S', name),
          syncEncode()
        ]),
        sqlPrefix(sql)
      )
      return {
        ...meta,
        name,
        execute: async (param_li = [], exec_opts = {}) =>
          await roundTrip(
            Buffer.concat([
              bindEncode({
                portal: exec_opts.portal ?? '',
                statement: name,
                param_li,
                param_format_li: exec_opts.param_format_li ?? [],
                result_format_li: exec_opts.result_format_li ?? []
              }),
              executeEncode({ portal: exec_opts.portal ?? '', max_rows: exec_opts.max_rows ?? 0 }),
              syncEncode()
            ]),
            sqlPrefix(sql),
            { initial_columns: meta.no_data ? [] : meta.column_li }
          ),
        close: async () =>
          await roundTrip(Buffer.concat([closeEncode('S', name), syncEncode()]), `CLOSE ${name}`)
      }
    },
    closeStatement = async (name = '') =>
      await roundTrip(Buffer.concat([closeEncode('S', name), syncEncode()]), `CLOSE S ${name}`),
    closePortal = async (name = '') =>
      await roundTrip(Buffer.concat([closeEncode('P', name), syncEncode()]), `CLOSE P ${name}`),
    close = () => {
      try {
        send('X', Buffer.alloc(0))
      } catch {
        // The socket may already be gone; closing is best effort.
      }
      state.ended = true
      if (!state.end_error) state.end_error = new Error('client closed the connection')
      wake()
      try {
        socket.end()
      } catch {
        // The socket may already be gone.
      }
    }

  return { query, prepare, closeStatement, closePortal, close }
}

// A per-process, per-port log path keeps concurrent replays apart.
export const logPathOf = (port) =>
  join(tmpdir(), `anydb-sqllogictest-anydbd-${process.pid}-${port}.log`)

// Resolves the probe endpoint, connection fields and build/start intent.
// `start` decides whether a local daemon is spawned, so `build` only applies to
// such runs.
export const configResolve = (opt, env = process.env) => {
  const cfg = daemonConfigResolve(opt, env),
    // The caller already resolved the fallbacks, so hand them to dsnParse
    // instead of letting its own defaults shadow --user/--password/--db.
    parsed = cfg.external
      ? dsnParse(cfg.dsn, {
          user: opt.user,
          password: cfg.password,
          database: opt.db
        })
      : null
  return {
    ...cfg,
    user: parsed?.user ?? opt.user,
    password: parsed?.password ?? cfg.password,
    database: parsed?.database ?? opt.db,
    suite_li: opt.suite
      ? [opt.suite]
      : env.SQLLOGICTEST_SUITE
        ? [env.SQLLOGICTEST_SUITE]
        : DEFAULT_SUITE_LI,
    filter: opt.filter ?? '',
    extended: opt.extended === true
  }
}

export const parse = (arg_li = Bun.argv.slice(2)) =>
  optParse(
    {
      user: { type: 'string', default: DEFAULT_USER },
      db: { type: 'string', default: DEFAULT_DB },
      suite: { type: 'string' },
      filter: { type: 'string' },
      list: { type: 'boolean', default: false },
      extended: { type: 'boolean', default: false }
    },
    arg_li
  )

// Discovers `.slt` files under one directory in deterministic order.
export const sltFileList = (suite_dir, filter = '') =>
  [...new Bun.Glob('**/*.slt').scanSync({ cwd: suite_dir })]
    .filter((file) => !filter || file.includes(filter))
    .sort()

// Discovers `.slt` files across suite directories. Missing optional
// directories are skipped so a standalone `compat` checkout still runs.
export const suiteFileList = (suite_li, filter = '') =>
  suite_li.flatMap((suite) =>
    existsSync(suite)
      ? sltFileList(suite, filter).map((file) => ({
          suite,
          file,
          path: join(suite, file)
        }))
      : []
  )

// Loads one `.slt` file, expanding includes relative to its directory.
const fileRecordLoad = (path, seen_li = []) => {
    if (seen_li.includes(path)) throw new Error(`include cycle at ${path}`)
    const text = readFileSync(path, 'utf8')
    return sltParse(text, path, (target) => {
      const dir = dirname(path),
        file_li = target.includes('*')
          ? [...new Bun.Glob(target).scanSync({ cwd: dir })].sort()
          : [target]
      return file_li.flatMap((file) => fileRecordLoad(resolve(dir, file), [...seen_li, path]))
    })
  },
  // Formats one failure with a deterministic expected/actual diff.
  failText = (path, record, detail) =>
    `${path}:${record.line} ${record.kind}\nSQL: ${record.sql.replaceAll('\n', '\n     ')}\n${detail}`,
  resultDiff = (compare) => {
    const len = Math.max(compare.expected_li.length, compare.actual_li.length),
      line_li = []
    for (let index = 0; index < len; ++index)
      if (compare.expected_li[index] !== compare.actual_li[index])
        line_li.push(
          `  [${index + 1}] expected: ${compare.expected_li[index] ?? '<none>'}`,
          `       actual: ${compare.actual_li[index] ?? '<none>'}`
        )
    return line_li.join('\n')
  }

// Executes one parsed file on one connection.
export const fileRun = async (conn, path) => {
  const record_li = fileRecordLoad(path),
    fail_li = []
  let sort_mode = null,
    hash_threshold = 0,
    run_cnt = 0
  for (const record of record_li) {
    if (record.kind === 'sortmode') {
      sort_mode = record.mode
      continue
    }
    if (record.kind === 'hash') {
      hash_threshold = record.threshold
      continue
    }
    if (record.kind === 'sleep') {
      await sleep(record.duration_ms)
      continue
    }
    if (record.kind === 'halt') break
    if (record.kind === 'connection') {
      if (record.name !== 'default')
        fail_li.push(failText(path, record, `  unsupported connection: ${record.name}`))
      continue
    }
    if (!conditionRuns(record.conditions)) continue
    ++run_cnt
    const out = await conn.query(record.sql)
    if (record.kind === 'statement') {
      const { expect } = record
      if (expect.kind === 'ok') {
        if (out.error)
          fail_li.push(failText(path, record, `  unexpected error: ${out.error.message}`))
      } else if (expect.kind === 'count') {
        if (out.error)
          fail_li.push(failText(path, record, `  unexpected error: ${out.error.message}`))
        else if (out.count !== expect.value)
          fail_li.push(
            failText(path, record, `  expected ${expect.value} affected rows, got ${out.count}`)
          )
      } else if (!errorMatch(expect, out.error)) {
        fail_li.push(
          failText(
            path,
            record,
            out.error
              ? `  error does not match expectation: ${JSON.stringify(expect.value ?? expect.kind)}`
              : '  expected an error, statement succeeded'
          )
        )
      }
      continue
    }
    if (ERROR_KIND_LI.includes(record.expect.kind)) {
      if (!errorMatch(record.expect, out.error))
        fail_li.push(
          failText(
            path,
            record,
            out.error
              ? `  error does not match expectation: ${JSON.stringify(record.expect.value ?? record.expect.kind)}`
              : '  expected an error, query succeeded'
          )
        )
      continue
    }
    if (out.error) {
      fail_li.push(failText(path, record, `  unexpected error: ${out.error.message}`))
      continue
    }
    // `sqllogictest-rs` treats the type string as one default type for
    // every column, so its length is not a column count.
    const compare = resultCompare(
      out.row_li,
      record.sort_mode ?? sort_mode,
      hash_threshold,
      record.expect.result_li,
      record.type_li
    )
    if (!compare.ok) fail_li.push(failText(path, record, resultDiff(compare)))
  }
  return { run_cnt, fail_li }
}

const help = () => {
    console.log(`sqllogictest corpus runner

Local node: rebuilds anydbd and starts \`anydbd\`.
External endpoint: pass --dsn (or set ANYDB_DSN) for an already running
server; run.js skips the build and process start.

Options:
  --dsn <dsn>      libpq connection string (also ANYDB_DSN)
  --host <host>    local listener host (default: ${DEFAULT_HOST})
  --port <port>    local listener port (default: ${DEFAULT_PORT})
  --user <user>    login role (default: ${DEFAULT_USER})
  --password <pw>  login password (also ANYDB_PASSWORD)
  --db <db>        database (default: ${DEFAULT_DB})
  --bin <path>     anydbd binary (default: anydb/target/debug/anydbd)
  --suite <dir>    single suite directory (default: local suite plus the
                   checked-out upstream \`sqllogictest-rs\` PostgreSQL corpus)
  --filter <text>  run files whose relative path contains the text
  --list           print discovered files without connecting
  --extended       use PostgreSQL v3 extended query protocol (Parse/Bind/Describe/Execute/Sync)
  --config <dir>           anydbd directory containing node.nt (or ANYDB_CONFIG)
  --no-build       skip the default \`cargo build -p anydb_srv\`
  --no-start       connect to an already running anydbd
  --help           show this help
`)
  },
  main = async () => {
    const argv = parse()
    if (argv.help) {
      help()
      return 0
    }
    const cfg = configResolve(argv),
      file_li = suiteFileList(cfg.suite_li, cfg.filter)
    if (cfg.suite_li.includes(UPSTREAM_SUITE) && !existsSync(UPSTREAM_SUITE))
      console.warn(
        `warning: upstream suite is missing at ${UPSTREAM_SUITE}; ` + 'running only the local suite'
      )
    if (file_li.length === 0) {
      console.error(`no .slt files under ${cfg.suite_li.join(', ')}`)
      return 1
    }
    if (argv.list) {
      console.log(file_li.map((item) => relative(REPO_ROOT, item.path)).join('\n'))
      return 0
    }

    let daemon = null
    const unbind = daemonSignalBind(() => daemon)
    const log_path = logPathOf(cfg.port)
    try {
      daemon = (
        await daemonEnsure({
          config: cfg.config,
          host: cfg.host,
          port: cfg.port,
          bin: cfg.bin,
          build: cfg.build,
          start: cfg.start,
          user: cfg.user,
          password: cfg.password,
          log_path
        })
      ).daemon

      let file_cnt = 0,
        record_cnt = 0,
        fail_cnt = 0
      const connect = cfg.extended ? pgExtendedConnect : pgConnect
      for (const item of file_li) {
        const label = relative(REPO_ROOT, item.path),
          t0 = Date.now()
        process.stderr.write(`[slt] start ${label}\n`)
        const conn = await connect(cfg)
        let run_cnt, fail_li
        try {
          ;({ run_cnt, fail_li } = await fileRun(conn, item.path))
        } finally {
          conn.close()
        }
        process.stderr.write(
          `[slt] done ${label} (${run_cnt} records, ${fail_li.length} fail, ${Date.now() - t0}ms)\n`
        )
        ++file_cnt
        record_cnt += run_cnt
        if (fail_li.length === 0) {
          console.log(`ok   ${label} (${run_cnt} records)`)
          continue
        }
        fail_cnt += fail_li.length
        console.log(`FAIL ${label} (${fail_li.length}/${run_cnt} records)`)
        console.log(fail_li.join('\n'))
      }

      if (daemon) {
        const crash = daemonCrashIn(await daemonLogText(log_path))
        if (crash) {
          console.error(`sqllogictest daemon crashed: ${crash}`)
          return 1
        }
      }
      console.log(`${file_cnt} files, ${record_cnt} records, ${fail_cnt} failures`)
      return fail_cnt === 0 ? 0 : 1
    } catch (error) {
      console.error(error.message)
      return 1
    } finally {
      unbind()
      await daemonStop(daemon)
    }
  }

if (import.meta.main) process.exit(await main())
