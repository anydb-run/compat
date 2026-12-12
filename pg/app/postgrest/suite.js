#!/usr/bin/env -S bun --no-env-file
// Headless PostgREST v13.0.8 compatibility suite.
//
// Three real phases run against the active anydbd instance: the SQL fixture,
// the `--dump-config` / `--dump-schema` introspection, and the online HTTP
// server. No browser or Playwright automation is involved.

import { SQL } from 'bun'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sqlStatementSplit } from '../umami/sqlSplit.js'
import {
  API_ROLE,
  ANON_ROLE,
  DB_CHANNEL,
  READY_PATH,
  READY_STEP_MS,
  READY_TIMEOUT_MS,
  roleToken
} from './config.js'

const DIR = import.meta.dirname,
  BIN = process.env.POSTGREST_BIN,
  CONFIG = process.argv[process.argv.indexOf('--config') + 1],
  SERVER_PORT = Number(process.env.POSTGREST_SERVER_PORT),
  ADMIN_PORT = Number(process.env.POSTGREST_ADMIN_PORT),
  JWT_SECRET = process.env.POSTGREST_JWT_SECRET,
  SQL_URL = process.env.ANYDB_SQL_URL,
  SKIP_FIXTURE = process.env.POSTGREST_SKIP_FIXTURE === '1',
  BASE = `http://127.0.0.1:${SERVER_PORT}`,
  ADMIN_BASE = `http://127.0.0.1:${ADMIN_PORT}`

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  // One statement failure is fatal unless it is an idempotent fixture retry.
  fixtureIgnore = (stmt, error) => {
    const message = String(error.message ?? error)
    if (stmt.startsWith('CREATE ROLE') && message.includes('already exists'))
      return true
    if (stmt.startsWith('DROP ') && message.includes('does not exist'))
      return true
    if (
      (stmt.startsWith('GRANT ') || stmt.startsWith('CREATE POLICY')) &&
      (message.includes('already exists') || message.includes('duplicate'))
    )
      return true
    return false
  },
  fixtureRun = async (sql) => {
    const text = readFileSync(join(DIR, 'fixture.sql'), 'utf8'),
      stmt_li = sqlStatementSplit(text)
    assert.ok(stmt_li.length > 0, 'fixture.sql has no statements')
    for (const stmt of stmt_li) {
      try {
        await sql.unsafe(stmt)
      } catch (error) {
        if (fixtureIgnore(stmt, error)) continue
        throw new Error(
          `fixture statement failed: ${stmt.slice(0, 120)}\n${error.message}`
        )
      }
    }
  },
  sqlOpen = () => new SQL({ url: SQL_URL, max: 1 }),
  // Captures one PostgREST CLI command.
  runCapture = async (arg_li) => {
    const child = Bun.spawn(arg_li, { stdout: 'pipe', stderr: 'pipe' }),
      stdout = new Response(child.stdout).text(),
      stderr = new Response(child.stderr).text(),
      code = await child.exited,
      out = await stdout,
      err = await stderr
    if (code !== 0) {
      throw new Error(`${arg_li.join(' ')} exited with ${code}\n${err.trim()}`)
    }
    return out
  },
  dumpJson = async (flag) => {
    const out = await runCapture([BIN, flag, CONFIG])
    try {
      return JSON.parse(out)
    } catch {
      throw new Error(`${flag} did not print JSON: ${out.slice(0, 200)}`)
    }
  },
  tableOf = (schema, name) =>
    schema.dbTables.find(
      ([qi]) => qi.qiSchema === 'public' && qi.qiName === name
    )?.[1],
  relCheck = (schema, table, foreign, tag) =>
    schema.dbRelationships.some(([, rel_li]) =>
      rel_li.some((rel) => {
        const card = rel.relCardinality
        return (
          rel.relTable.qiName === table &&
          rel.relForeignTable.qiName === foreign &&
          card?.tag === tag
        )
      })
    )

const schemaCheck = (schema) => {
  for (const key of [
    'dbTables',
    'dbRelationships',
    'dbRoutines',
    'dbTimezones'
  ]) {
    assert.ok(Array.isArray(schema[key]), `${key} must be an array`)
  }
  const authors = tableOf(schema, 'authors'),
    books = tableOf(schema, 'books'),
    view = tableOf(schema, 'book_view')
  assert.ok(authors, 'authors is missing from dbTables')
  assert.ok(books, 'books is missing from dbTables')
  assert.ok(view, 'book_view is missing from dbTables')
  assert.equal(authors.tablePKCols[0], 'id')
  assert.equal(books.tableColumns.price.colType, 'numeric')
  assert.equal(books.tableColumns.price.colNominalType, 'numeric(10,2)')
  assert.equal(books.tableColumns.labels.colType, 'text[]')
  assert.deepEqual(books.tableColumns.status.colEnum, [
    'draft',
    'published',
    'archived'
  ])
  assert.equal(view.tableIsView, true)
  assert.equal(books.tableUpdatable, true)
  assert.ok(
    relCheck(schema, 'books', 'authors', 'M2O'),
    'books -> authors M2O relationship is missing'
  )
  assert.ok(
    relCheck(schema, 'authors', 'books', 'O2M'),
    'authors -> books O2M relationship is missing'
  )
  const routine_li = schema.dbRoutines.map(([qi]) => qi.qiName)
  for (const name of ['echo_int', 'whoami']) {
    assert.ok(routine_li.includes(name), `routine ${name} is missing`)
  }
  assert.ok(schema.dbTimezones.includes('UTC'), 'UTC timezone is missing')
  assert.ok(schema.dbTimezones.length > 0, 'timezone list is empty')
}

const httpJson = async (path, init = {}, status = 200) => {
    const response = await fetch(BASE + path, init),
      text = await response.text()
    assert.equal(
      response.status,
      status,
      `${init.method ?? 'GET'} ${path} -> ${response.status}: ${text}`
    )
    return text ? JSON.parse(text) : null
  },
  httpRaw = async (path, init = {}, status) => {
    const response = await fetch(BASE + path, init)
    if (status !== undefined && response.status !== status) {
      const text = await response.clone().text()
      assert.equal(
        response.status,
        status,
        `${init.method ?? 'GET'} ${path} -> ${response.status}: ${text}`
      )
    }
    return response
  },
  httpText = async (path, init = {}, status = 200) => {
    const response = await httpRaw(path, init, status)
    return response
  },
  headers = (extra = {}) => ({
    'Content-Type': 'application/json',
    ...extra
  }),
  bearer = (token) => ({ Authorization: 'Bearer ' + token }),
  readyWait = async (child) => {
    const deadline = Date.now() + READY_TIMEOUT_MS
    for (;;) {
      if (await fetch(ADMIN_BASE + READY_PATH).then(
        (r) => r.ok,
        () => false
      ))
        return
      if (child.exitCode !== null) {
        throw new Error('postgrest exited before becoming ready')
      }
      if (Date.now() >= deadline) {
        throw new Error('postgrest did not become ready')
      }
      await sleep(READY_STEP_MS)
    }
  }

const configPhase = async () => {
    const text = await runCapture([BIN, '--dump-config', CONFIG])
    for (const line of [
      `db-schemas = "public"`,
      `db-anon-role = "${ANON_ROLE}"`,
      `db-channel = "${DB_CHANNEL}"`,
      `server-port = ${SERVER_PORT}`,
      `admin-server-port = ${ADMIN_PORT}`
    ]) {
      assert.ok(text.includes(line), `dump-config lacks: ${line}`)
    }
    const schema = await dumpJson('--dump-schema')
    schemaCheck(schema)
    console.log('dump-config and dump-schema ok')
  },
  openApiPhase = async () => {
    const spec = await httpJson('/')
    assert.ok(spec.swagger || spec.openapi, 'OpenAPI version field is missing')
    for (const path of [
      '/books',
      '/authors',
      '/tags',
      '/notes',
      '/rpc/echo_int',
      '/rpc/whoami'
    ]) {
      assert.ok(spec.paths[path], `OpenAPI path ${path} is missing`)
    }
    console.log('OpenAPI ok')
  },
  queryPhase = async () => {
    const filtered = await httpJson(
      '/books?select=title,price&price=gt.10&order=price.desc&limit=2'
    )
    assert.equal(filtered.length, 2)
    assert.ok(filtered[0].price >= filtered[1].price)
    assert.ok(filtered.every((row) => row.price > 10))
    const page = await httpJson('/books?select=id&order=id&limit=1&offset=1')
    assert.equal(page[0].id, 2)

    const count = await httpRaw('/books?select=id', {
      headers: { Prefer: 'count=exact' }
    })
    assert.equal(count.status, 200)
    assert.match(count.headers.get('content-range'), /^(0-\d+|\*)\/3$/)

    const planned = await httpRaw('/books?select=id', {
      headers: { Prefer: 'count=planned' }
    })
    assert.ok([200, 206].includes(planned.status))
    assert.match(planned.headers.get('content-range'), /\/\d+$/)

    const single = await httpJson('/books?id=eq.1', {
      headers: { Accept: 'application/vnd.pgrst.object+json' }
    })
    assert.equal(single.id, 1)
    assert.equal(typeof single.title, 'string')

    const csv = await httpText('/books?select=id,title&order=id', {
      headers: { Accept: 'text/csv' }
    })
    assert.equal(csv.status, 200)
    assert.ok((await csv.text()).split('\n')[0].includes('title'))

    const m2o = await httpJson('/books?select=title,authors(name)&id=eq.1')
    assert.equal(m2o[0].authors.name, 'Ada')
    const o2m = await httpJson('/authors?select=name,books(title)&id=eq.1')
    assert.equal(o2m[0].books.length, 2)
    const m2m = await httpJson('/books?select=title,tags(label)&id=eq.1')
    assert.equal(m2m[0].tags.length, 2)
    console.log('filters, counts, CSV and nesting ok')
  },
  crudPhase = async () => {
    const auth = bearer(roleToken(JWT_SECRET, API_ROLE, 'alice')),
      created = await httpRaw(
      '/books',
      {
        method: 'POST',
        headers: headers({ ...auth, Prefer: 'return=headers-only' }),
        body: JSON.stringify({
          author_id: 1,
          title: 'Inserted Book',
          price: 7.25,
          status: 'draft'
        })
      },
      201
    )
    const location = created.headers.get('location')
    assert.ok(location && location.includes('/books?id=eq.'), 'Location is missing')
    const row = (await httpJson(location.slice(location.indexOf('/books'))))[0]
    assert.equal(row.title, 'Inserted Book')

    const patched = await httpJson(
      `/books?id=eq.${row.id}`,
      {
        method: 'PATCH',
        headers: headers({ ...auth, Prefer: 'return=representation' }),
        body: JSON.stringify({ price: 8.5 })
      },
      200
    )
    assert.equal(Number(patched[0].price), 8.5)

    const upsert = await httpRaw(
      '/books?id=eq.9001',
      {
        method: 'PUT',
        headers: headers({
          ...auth,
          Prefer: 'return=minimal,resolution=merge-duplicates'
        }),
        body: JSON.stringify({
          id: 9001,
          author_id: 1,
          title: 'Upserted Book',
          price: 1,
          status: 'published',
          published: true
        })
      },
      204
    )
    assert.equal(upsert.status, 204)
    const upserted = await httpJson('/books?id=eq.9001')
    assert.equal(upserted.length, 1)
    assert.equal(upserted[0].title, 'Upserted Book')

    const removed = await httpRaw(`/books?id=eq.${row.id}`, {
      method: 'DELETE',
      headers: auth
    })
    assert.equal(removed.status, 204)
    const gone = await httpJson(`/books?id=eq.${row.id}`)
    assert.equal(gone.length, 0)

    const rolled = await httpJson(
      '/books',
      {
        method: 'POST',
        headers: headers({ ...auth, Prefer: 'return=representation,tx=rollback' }),
        body: JSON.stringify({
          author_id: 1,
          title: 'Rolled Back',
          price: 3
        })
      },
      201
    )
    const rolled_id = rolled[0].id
    await sqlRollbackCheck(rolled_id)
    console.log('CRUD, upsert, Location and tx=rollback ok')
  },
  sqlRollbackCheck = async (id) => {
    const sql = sqlOpen()
    try {
      const row_li = await sql.unsafe('SELECT id FROM books WHERE id = $1', [id])
      assert.equal(row_li.length, 0)
    } finally {
      await sql.close()
    }
  },
  rpcPhase = async () => {
    const who = await httpJson('/rpc/whoami', {
      method: 'POST',
      headers: headers({}),
      body: '{}'
    })
    assert.equal(who, ANON_ROLE)
    const who_get = await httpJson('/rpc/whoami')
    assert.equal(who_get, ANON_ROLE)
    const echoed = await httpJson(
      '/rpc/echo_int',
      {
        method: 'POST',
        headers: headers({}),
        body: JSON.stringify({ p_value: 42 })
      },
      200
    )
    assert.equal(Number(echoed), 42)
    console.log('RPC ok')
  },
  jwtPhase = async (secret) => {
    const alice = roleToken(secret, API_ROLE, 'alice'),
      bob = roleToken(secret, API_ROLE, 'bob'),
      alice_li = await httpJson('/notes', { headers: bearer(alice) }),
      bob_li = await httpJson('/notes', { headers: bearer(bob) }),
      anon_li = await httpJson('/notes')
    assert.deepEqual(
      alice_li.map((row) => row.owner),
      ['alice']
    )
    assert.deepEqual(
      bob_li.map((row) => row.owner),
      ['bob']
    )
    assert.equal(anon_li.length, 0)
    // A second alice request must not inherit bob's transaction-local role.
    const again = await httpJson('/notes', { headers: bearer(alice) })
    assert.deepEqual(
      again.map((row) => row.owner),
      ['alice']
    )
    const who = await httpJson('/rpc/whoami', {
      method: 'POST',
      headers: headers(bearer(alice)),
      body: '{}'
    })
    assert.equal(who, API_ROLE)
    const inserted = await httpRaw(
      '/notes',
      {
        method: 'POST',
        headers: headers(bearer(alice)),
        body: JSON.stringify({ owner: 'alice', body: 'alice second' })
      },
      201
    )
    assert.equal(inserted.status, 201)
    const visible = await httpJson('/notes', { headers: bearer(alice) })
    assert.ok(visible.some((row) => row.body === 'alice second'))
    const hidden = await httpJson('/notes', { headers: bearer(bob) })
    assert.ok(!hidden.some((row) => row.body === 'alice second'))
    console.log('JWT role switching and RLS isolation ok')
  },
  reloadPhase = async () => {
    const admin = sqlOpen(),
      listen = sqlOpen()
    try {
      await admin.unsafe(
        'CREATE TABLE IF NOT EXISTS reload_probe (id int PRIMARY KEY)'
      )
      await admin.unsafe('GRANT SELECT ON reload_probe TO web_anon')
      const before = await httpRaw('/reload_probe')
      assert.equal(before.status, 404)
      let notified = false
      await listen.listen(DB_CHANNEL, (payload) => {
        if (payload === 'reload schema') notified = true
      })
      await admin.unsafe(`NOTIFY ${DB_CHANNEL}, 'reload schema'`)
      const deadline = Date.now() + READY_TIMEOUT_MS
      let loaded = false
      while (Date.now() < deadline) {
        const response = await httpRaw('/reload_probe')
        if (response.status === 200) {
          loaded = true
          break
        }
        await sleep(READY_STEP_MS)
      }
      assert.ok(loaded, 'NOTIFY reload did not publish reload_probe')
      assert.ok(notified, 'the pgrst notification was not observed')
      const spec = await httpJson('/')
      assert.ok(spec.paths['/reload_probe'], 'OpenAPI did not reload')
      await admin.unsafe('DROP TABLE reload_probe')
      await admin.unsafe(`NOTIFY ${DB_CHANNEL}, 'reload schema'`)
      console.log('LISTEN/NOTIFY schema reload ok')
    } finally {
      await listen.close()
      await admin.close()
    }
  }

const main = async () => {
  assert.ok(BIN, 'POSTGREST_BIN is missing')
  assert.ok(CONFIG, '--config is missing')
  assert.ok(Number.isInteger(SERVER_PORT), 'server port is invalid')
  assert.ok(Number.isInteger(ADMIN_PORT), 'admin port is invalid')
  assert.ok(SQL_URL, 'ANYDB_SQL_URL is missing')
  const admin = sqlOpen()
  try {
    if (!SKIP_FIXTURE) await fixtureRun(admin)
  } finally {
    await admin.close()
  }
  await configPhase()
  let child = null
  try {
    child = Bun.spawn([BIN, CONFIG], {
      stdout: 'inherit',
      stderr: 'inherit'
    })
    await readyWait(child)
    await openApiPhase()
    await queryPhase()
    await crudPhase()
    await rpcPhase()
    await jwtPhase(JWT_SECRET)
    await reloadPhase()
  } finally {
    if (child && child.exitCode === null) child.kill('SIGTERM')
  }
  console.log('postgrest e2e ok')
  return 0
}

if (import.meta.main) process.exit(await main())
