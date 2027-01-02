import { describe, expect, test } from 'bun:test'
import { respRead, respText } from '../repl_e2e/resp.js'
import {
  CAP_MASK_VALKEY_ALL,
  ENGINE_MASK_VALKEY,
  configResolve,
  dualDaemonArgv,
  jsonCellParse,
  parse
} from './config.js'
import { dualDaemonEnv, help, main } from './run.js'
import { byteaTextDecode, runAuthRevokeSuite } from './suite.js'

const pgMsg = (type, payload = Buffer.alloc(0)) => {
    const out = Buffer.alloc(5 + payload.length)
    out.write(type, 0, 'latin1')
    out.writeInt32BE(payload.length + 4, 1)
    payload.copy(out, 5)
    return out
  },
  pgAuthOk = () => {
    const p = Buffer.alloc(4)
    p.writeInt32BE(0, 0)
    return pgMsg('R', p)
  },
  pgReady = () => pgMsg('Z', Buffer.from('I')),
  pgCommandComplete = (tag) => pgMsg('C', Buffer.from(`${tag}\0`)),
  pgRowDesc = (colName) => {
    const name = Buffer.from(`${colName}\0`),
      tail = Buffer.alloc(18)
    tail.writeInt16BE(-1, 6)
    tail.writeInt32BE(25, 8)
    tail.writeInt16BE(-1, 12)
    tail.writeInt32BE(-1, 14)
    const count = Buffer.alloc(2)
    count.writeInt16BE(1, 0)
    return pgMsg('T', Buffer.concat([count, name, tail]))
  },
  pgDataRow = (text) => {
    const raw = Buffer.from(String(text), 'utf8'),
      buf = Buffer.alloc(6 + raw.length)
    buf.writeInt16BE(1, 0)
    buf.writeInt32BE(raw.length, 2)
    raw.copy(buf, 6)
    return pgMsg('D', buf)
  }

// Starts an in-process mock PG v3 + RESP2 server pair over real loopback TCP.
const startMockCluster = ({ keepValidAfterRevoke = false, allowCreateRole = true } = {}) => {
  const state = {
      resourceId: 1001,
      nextPrincipalId: 42,
      nextCredId: 77,
      acls: new Map(),
      tokens: new Map(),
      kv: new Map(),
      queries: []
    },
    pgServer = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          socket.data = { buf: Buffer.alloc(0), started: false }
        },
        data(socket, chunk) {
          socket.data.buf = Buffer.concat([socket.data.buf, Buffer.from(chunk)])
          while (socket.data.buf.length >= 4) {
            if (!socket.data.started) {
              const len = socket.data.buf.readInt32BE(0)
              if (socket.data.buf.length < len) return
              socket.data.buf = socket.data.buf.subarray(len)
              socket.data.started = true
              socket.write(Buffer.concat([pgAuthOk(), pgReady()]))
              continue
            }
            if (socket.data.buf.length < 5) return
            const type = String.fromCharCode(socket.data.buf[0]),
              len = socket.data.buf.readInt32BE(1)
            if (socket.data.buf.length < 1 + len) return
            const body = socket.data.buf.subarray(5, 1 + len)
            socket.data.buf = socket.data.buf.subarray(1 + len)
            if (type === 'X') {
              socket.end()
              return
            }
            if (type !== 'Q') continue
            const sql = body.toString('utf8').replace(/\0+$/, '').trim()
            state.queries.push(sql)
            const replyRows = (col, rowValLi, tag = 'SELECT 1') => {
              const parts = [pgRowDesc(col)]
              for (const val of rowValLi) parts.push(pgDataRow(val))
              parts.push(pgCommandComplete(tag), pgReady())
              socket.write(Buffer.concat(parts))
            }
            if (sql.startsWith('SELECT anydb.valkey_enable')) {
              replyRows('valkey_enable', [JSON.stringify({ resource_id: state.resourceId })])
            } else if (sql.startsWith('CREATE ROLE ')) {
              if (!allowCreateRole) {
                const err = Buffer.from('SERROR\0C42501\0Mpermission denied\0\0')
                socket.write(Buffer.concat([pgMsg('E', err), pgReady()]))
              } else {
                socket.write(Buffer.concat([pgCommandComplete('CREATE ROLE'), pgReady()]))
              }
            } else if (sql.startsWith('SELECT db_user_id FROM anydb.db_user')) {
              const pid = state.nextPrincipalId++
              replyRows('db_user_id', [String(pid)])
            } else if (sql.startsWith('SELECT anydb.valkey_acl_set(')) {
              const m = /\((\d+)::bigint,\s*(\d+),\s*'([^']*)',\s*(\d+)::bigint\)/.exec(sql),
                pid = Number(m[1]),
                dbId = Number(m[2]),
                prefix = m[3],
                cap = Number(m[4])
              state.acls.set(pid, { dbId, prefix, cap })
              replyRows('valkey_acl_set', [JSON.stringify({ resource_id: state.resourceId })])
            } else if (sql.startsWith('SELECT anydb.token_new(')) {
              const credId = state.nextCredId++,
                pidMatch = /^SELECT anydb\.token_new\((\d+)::bigint/.exec(sql),
                pid = pidMatch ? Number(pidMatch[1]) : 1,
                token = `adb1.mock.${credId}.${pid}`
              state.tokens.set(credId, {
                credential_id: credId,
                principal_id: pid,
                engine_mask: ENGINE_MASK_VALKEY,
                cap_mask: CAP_MASK_VALKEY_ALL,
                resource_id: state.resourceId,
                token,
                enabled: true
              })
              replyRows('token_new', [
                JSON.stringify({
                  ok: true,
                  credential_id: credId,
                  tenant_id: 1,
                  principal_id: pid,
                  label: 'ev1_06',
                  engine_mask: ENGINE_MASK_VALKEY,
                  cap_mask: CAP_MASK_VALKEY_ALL,
                  resource_id: state.resourceId,
                  token
                })
              ])
            } else if (sql.startsWith('SELECT anydb.token_ls(')) {
              const m = /\((\d+)::bigint\)/.exec(sql),
                pid = Number(m[1]),
                list = [...state.tokens.values()].filter((t) => t.principal_id === pid)
              replyRows('token_ls', [JSON.stringify({ ok: true, tokens: list })])
            } else if (sql.startsWith('SELECT anydb.token_revoke(')) {
              const m = /\((\d+)::bigint\)/.exec(sql),
                credId = Number(m[1]),
                entry = state.tokens.get(credId)
              if (entry) entry.enabled = false
              replyRows('token_revoke', [JSON.stringify({ ok: true, revoked: Boolean(entry) })])
            } else if (sql.startsWith('SELECT anydb.valkey_acl_rm(')) {
              const m = /\((\d+)::bigint\)/.exec(sql)
              state.acls.delete(Number(m[1]))
              replyRows('valkey_acl_rm', [JSON.stringify({ resource_id: state.resourceId })])
            } else if (sql.startsWith('DROP ROLE ')) {
              socket.write(Buffer.concat([pgCommandComplete('DROP ROLE'), pgReady()]))
            } else {
              socket.write(Buffer.concat([pgCommandComplete('SELECT 0'), pgReady()]))
            }
          }
        }
      }
    }),
    respErr = (msg) => Buffer.from(`-${msg}\r\n`),
    respSimple = (msg) => Buffer.from(`+${msg}\r\n`),
    respBulk = (val) =>
      val === null ? Buffer.from('$-1\r\n') : Buffer.from(`$${val.length}\r\n${val}\r\n`),
    valkeyServer = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          socket.data = { buf: Buffer.alloc(0), auth: null }
        },
        data(socket, chunk) {
          socket.data.buf = Buffer.concat([socket.data.buf, Buffer.from(chunk)])
          for (;;) {
            let parsed
            try {
              parsed = respRead(socket.data.buf, 0)
            } catch {
              socket.end()
              return
            }
            if (parsed === null) return
            const [frame, next] = parsed
            socket.data.buf = socket.data.buf.subarray(next)
            const arg_li = Array.isArray(frame) ? frame.map((item) => respText(item)) : [],
              cmd = (arg_li[0] ?? '').toUpperCase()

            if (cmd === 'QUIT') {
              socket.write(respSimple('OK'))
              socket.end()
              return
            }
            if (cmd === 'AUTH') {
              const [resStr, tok] = arg_li.slice(1),
                found = [...state.tokens.values()].find(
                  (entry) =>
                    String(entry.resource_id) === resStr &&
                    entry.token === tok &&
                    (entry.enabled || keepValidAfterRevoke)
                )
              if (!found) {
                socket.data.auth = null
                socket.write(respErr('WRONGPASS invalid resource or API token'))
                continue
              }
              socket.data.auth = found
              socket.write(respSimple('OK'))
              continue
            }

            const session = socket.data.auth
            if (!session || (!session.enabled && !keepValidAfterRevoke)) {
              socket.data.auth = null
              socket.write(respErr('NOAUTH Authentication required.'))
              continue
            }

            const acl = state.acls.get(session.principal_id) ?? { dbId: 0, prefix: '', cap: 7 }
            if (cmd === 'PING') {
              socket.write(respSimple('PONG'))
            } else if (cmd === 'SELECT') {
              socket.write(respSimple('OK'))
            } else if (cmd === 'SET' || cmd === 'GET' || cmd === 'DEL') {
              const key = arg_li[1] ?? ''
              if (acl.prefix !== '' && !key.startsWith(acl.prefix)) {
                socket.write(respErr('NOPERM access denied'))
                continue
              }
              if (cmd === 'SET') {
                state.kv.set(key, arg_li[2] ?? '')
                socket.write(respSimple('OK'))
              } else if (cmd === 'GET') {
                const v = state.kv.get(key)
                socket.write(respBulk(v === undefined ? null : v))
              } else {
                const existed = state.kv.delete(key)
                socket.write(Buffer.from(`:${existed ? 1 : 0}\r\n`))
              }
            } else {
              socket.write(respErr('ERR unsupported command'))
            }
          }
        }
      }
    })

  return {
    state,
    pgPort: String(pgServer.port),
    valkeyPort: String(valkeyServer.port),
    stop: () => {
      pgServer.stop(true)
      valkeyServer.stop(true)
    }
  }
}

describe('valkey auth_e2e config', () => {
  test('resolves local dual-listener defaults with distinct free ports', () => {
    let port = 17000
    const cfg = configResolve(parse([]), {}, () => ++port)
    expect(cfg.start).toBe(true)
    expect(cfg.build).toBe(true)
    expect(cfg.external).toBe(false)
    expect(cfg.valkey.host).toBe('127.0.0.1')
    expect(cfg.valkey.port).toBe('17001')
    expect(cfg.pg.host).toBe('127.0.0.1')
    expect(cfg.pg.port).toBe('17002')
    expect(cfg.pg.user).toBe('root')
    expect(cfg.pg.database).toBe('postgres')
    expect(cfg.refresh_timeout_ms).toBe(18_000)
  })

  test('injects ANYDB_INIT_USER and ANYDB_INIT_PASSWORD into dual-listener daemon env', () => {
    let port = 17100
    const cfg = configResolve(
      parse([]),
      {
        ANYDB_INIT_USER: 'init_admin',
        ANYDB_INIT_PASSWORD: 'init-secret-password'
      },
      () => ++port
    )
    expect(cfg.pg.user).toBe('init_admin')
    expect(cfg.pg.password).toBe('init-secret-password')
    expect(cfg.valkey.password).toBe('init-secret-password')
    const env = dualDaemonEnv(cfg, {})
    expect(env).toEqual({
      ANYDB_INIT_USER: 'init_admin',
      ANYDB_INIT_PASSWORD: 'init-secret-password',
      ANYDB_PASSWORD: 'init-secret-password',
      ANYDB_POSTGRESQL_PASSWORD: 'init-secret-password',
      ANYDB_VALKEY_PASSWORD: 'init-secret-password'
    })
  })

  test('resolves external DSNs and password precedence without spawning daemon', () => {
    const cfg = configResolve(
      parse([
        '--dsn',
        'valkey://:vk-pw@10.0.0.9:6380',
        '--pg-dsn',
        'postgresql://admin:pg-pw@10.0.0.9:5433/prod',
        '--refresh-timeout-ms',
        '0',
        '--json'
      ]),
      {}
    )
    expect(cfg.start).toBe(false)
    expect(cfg.build).toBe(false)
    expect(cfg.external).toBe(true)
    expect(cfg.valkey).toMatchObject({ host: '10.0.0.9', port: '6380', password: 'vk-pw' })
    expect(cfg.pg).toMatchObject({
      host: '10.0.0.9',
      port: '5433',
      user: 'admin',
      password: 'pg-pw',
      database: 'prod'
    })
    expect(cfg.refresh_timeout_ms).toBe(0)
    expect(cfg.json).toBe(true)
  })

  test('rejects invalid ports, equal PG/Valkey ports, and negative timeouts', () => {
    expect(() => configResolve(parse(['--port', '70000']), {})).toThrow('--port')
    expect(() => configResolve(parse(['--refresh-timeout-ms', '-1']), {})).toThrow(
      '--refresh-timeout-ms'
    )
    expect(() =>
      configResolve(parse(['--no-start', '--port', '6379', '--pg-port', '6379']), {})
    ).toThrow('must differ')
  })

  test('builds dual-listener anydbd argv enabling PG and Valkey together', () => {
    const cfg = configResolve(
      parse(['--host', '127.0.0.1', '--port', '7100', '--pg-port', '7200', '--config', './conf']),
      {}
    )
    expect(dualDaemonArgv('/bin/anydbd', cfg)).toEqual([
      '/bin/anydbd',
      '--pg-enabled',
      'true',
      '--pg-plain-listen',
      '127.0.0.1:7200',
      '--valkey-enabled',
      'true',
      '--valkey-plain-listen',
      '127.0.0.1:7100',
      '--admin-listen',
      '127.0.0.1:8100',
      '--mariadb-enabled',
      'false',
      '--oracle-enabled',
      'false',
      '--s3-enabled',
      'false',
      '--conf-dir',
      `${process.cwd()}/conf`
    ])
  })

  test('decodes PostgreSQL bytea text and JSON cells cleanly', () => {
    expect(byteaTextDecode('\\x703a')).toBe('p:')
    expect(byteaTextDecode('')).toBe('')
    expect(byteaTextDecode('team:')).toBe('team:')
    expect(jsonCellParse([['{"ok":true,"revoked":true}']], 'token_revoke')).toEqual({
      ok: true,
      revoked: true
    })
    expect(() => jsonCellParse([], 'token_revoke')).toThrow('empty SQL payload')
  })

  test('handles --help without touching network or cargo', async () => {
    const orig = console.log
    console.log = () => {}
    try {
      help()
      expect(await main(['--help'], {})).toBe(0)
    } finally {
      console.log = orig
    }
  })
})

describe('valkey auth_e2e offline suite', () => {
  test('verifies full AUTH, NOPERM, QUIT, and anydb.token_revoke lifecycle against mock TCP servers', async () => {
    const mock = startMockCluster()
    try {
      const check_li = await runAuthRevokeSuite({
        pg: {
          host: '127.0.0.1',
          port: mock.pgPort,
          user: 'anydb',
          password: 'secret',
          database: 'anydb'
        },
        valkey: {
          host: '127.0.0.1',
          port: mock.valkeyPort,
          password: 'secret'
        },
        refreshTimeoutMs: 1_500
      })
      const map = new Map(check_li.map(([id, ok, detail]) => [id, { ok, detail }]))
      expect(map.get('pg:valkey-enable')?.ok).toBe(true)
      expect(map.get('pg:token-new')?.ok).toBe(true)
      expect(map.get('pg:token-ls-active')?.ok).toBe(true)
      expect(map.get('valkey:auth-token')?.ok).toBe(true)
      expect(map.get('valkey:acl-allow')?.ok).toBe(true)
      expect(map.get('valkey:acl-noperm')?.ok).toBe(true)
      expect(map.get('valkey:quit')?.ok).toBe(true)
      expect(map.get('pg:token-revoke')?.ok).toBe(true)
      expect(map.get('pg:token-ls-revoked')?.ok).toBe(true)
      expect(map.get('valkey:revoke-immediate-new-auth')?.ok).toBe(true)
      expect(map.get('valkey:revoke-live-conn')?.ok).toBe(true)
      expect(mock.state.acls.size).toBe(0)
      expect(mock.state.kv.size).toBe(0)
    } finally {
      mock.stop()
    }
  })

  test('falls back to 5-arg token_new and temporary caller ACL when CREATE ROLE is denied', async () => {
    const mock = startMockCluster({ allowCreateRole: false })
    try {
      const check_li = await runAuthRevokeSuite({
        pg: {
          host: '127.0.0.1',
          port: mock.pgPort,
          user: 'anydb',
          password: 'secret',
          database: 'anydb'
        },
        valkey: {
          host: '127.0.0.1',
          port: mock.valkeyPort,
          password: 'secret'
        },
        refreshTimeoutMs: 500
      })
      expect(check_li.length).toBeGreaterThanOrEqual(10)
      expect(check_li.every(([, ok]) => ok)).toBe(true)
      expect(mock.state.acls.size).toBe(0)
    } finally {
      mock.stop()
    }
  })

  test('fails closed via CLI main when revoked token is still accepted on Valkey', async () => {
    const mock = startMockCluster({ keepValidAfterRevoke: true }),
      origLog = console.log,
      lines = []
    console.log = (...args) => lines.push(args.join(' '))
    try {
      const code = await main(
        [
          '--dsn',
          `valkey://:secret@127.0.0.1:${mock.valkeyPort}`,
          '--pg-dsn',
          `postgres://anydb:secret@127.0.0.1:${mock.pgPort}/anydb`,
          '--refresh-timeout-ms',
          '0',
          '--json'
        ],
        {}
      )
      expect(code).toBe(1)
      const report = JSON.parse(lines.at(-1))
      expect(report.ok).toBe(false)
      const immediate = report.checks.find(([id]) => id === 'valkey:revoke-immediate-new-auth')
      expect(immediate?.[1]).toBe(false)
    } finally {
      console.log = origLog
      mock.stop()
    }
  })
})
