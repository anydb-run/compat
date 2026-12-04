// Playwright E2E for pgAdmin 4 against `anydbd`.
//
// The flow mirrors a DBA session: log in, open the pre-registered `anydbd`
// server, switch the Mode A tenant, create a table with `vector` and `u64`
// columns through the Query Tool, expand the object tree, run the native
// Explain and the manual `EXPLAIN (ANALYZE, TIKV, FORMAT JSON)`, then assert
// the PG 19 catalog surfaces.
//
// `playwright` is imported lazily so `bun test tool/pgadmin_e2e/` never needs a
// browser or a live pgAdmin.

import { explainAnyCheck } from './explain.js'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { TOOL_DIR, dbTargetCreate } from './db.js'
import { VIEW_REQUIRED_COLUMNS } from './pg19.js'
import { pgLogErrorLi, pgLogOffset, pgLogSourceLi } from './repl_verify.js'
import { quoteIdent, quoteLiteral, viewColumnSql } from './sql.js'

export const TREE_ROOT = '#id-object-explorer',
  QUERY_EDITOR = '#id-query',
  QUERY_OUTPUT = '#id-dataoutput',
  QUERY_MESSAGES = '#id-messages',
  ARTIFACT_DIR = join(TOOL_DIR, 'artifacts'),
  CONSOLE_ALLOW_RE_LI = [
    /favicon\.ico/i,
    /net::ERR_ABORTED/i,
    /ResizeObserver loop/i,
    /WebSocket.*closed/i,
    /Failed to load resource: the server responded with a status of 401/i
  ],
  GUI_TABLE = 'e2e_gui',
  GUI_PUBLICATION = 'e2e_gui_pub',
  GUI_VIEW = 'e2e_gui_view',
  GUI_SEQUENCE = 'e2e_gui_seq',
  GUI_ENUM = 'e2e_gui_mood',
  GUI_TRIGGER = 'e2e_gui_trg',
  GUI_ROLE = 'e2e_gui_role',
  GUI_SUBSCRIPTION = 'e2e_gui_sub',
  GUI_TENANT_DB = 'e2e_tenant_db',
  // pgAdmin tree depths: group 1, server 2, Databases 3, database 4,
  // Schemas/Publications 5, schema 6, Tables/Views/Sequences/Types 7,
  // table/type 8, Columns/Indexes/Constraints/Triggers 9, trigger 10.
  // Login/Group Roles is a server-level group at 3 with roles at 4.
  TREE_DEPTH = {
    Databases: 3,
    'Login/Group Roles': 3,
    Schemas: 5,
    Publications: 5,
    Tables: 7,
    Views: 7,
    Sequences: 7,
    Types: 7,
    Columns: 9,
    Indexes: 9,
    Constraints: 9,
    Triggers: 9
  }

/** Splits console failures into ignorable noise and real page errors. */
export const consoleErrorSplit = (console_li, page_error_li) => {
  const ignored = [],
    fatal = []
  for (const text of console_li)
    (CONSOLE_ALLOW_RE_LI.some((re) => re.test(text)) ? ignored : fatal).push(
      text
    )
  return { fatal: [...fatal, ...page_error_li], ignored }
}

/** Renders the object-tree paths asserted by the GUI spec. */
export const treePathLi = (server, database, schema = 'public') => ({
  databases: [server, 'Databases'],
  schemas: [server, 'Databases', database, 'Schemas'],
  tables: [server, 'Databases', database, 'Schemas', schema, 'Tables'],
  columns: [
    server,
    'Databases',
    database,
    'Schemas',
    schema,
    'Tables',
    GUI_TABLE,
    'Columns'
  ],
  indexes: [
    server,
    'Databases',
    database,
    'Schemas',
    schema,
    'Tables',
    GUI_TABLE,
    'Indexes'
  ],
  constraints: [
    server,
    'Databases',
    database,
    'Schemas',
    schema,
    'Tables',
    GUI_TABLE,
    'Constraints'
  ],
  views: [server, 'Databases', database, 'Schemas', schema, 'Views'],
  sequences: [server, 'Databases', database, 'Schemas', schema, 'Sequences'],
  types: [server, 'Databases', database, 'Schemas', schema, 'Types'],
  triggers: [
    server,
    'Databases',
    database,
    'Schemas',
    schema,
    'Tables',
    GUI_TABLE,
    'Triggers'
  ],
  login_roles: ['Login/Group Roles'],
  publications: [server, 'Databases', database, 'Publications']
})

const nodeRow = (page, label, depth) =>
  (depth === undefined
    ? page.locator(TREE_ROOT)
    : page.locator(`${TREE_ROOT} div.file-entry[data-depth="${depth}"]`)
  )
    .getByText(label, { exact: true })
    .first()
    .locator('xpath=ancestor::div[contains(@class,"file-entry")]')

const hasTreeText = async (page, label, depth) => {
  const base =
    depth === undefined
      ? page.locator(TREE_ROOT)
      : page.locator(`${TREE_ROOT} div.file-entry[data-depth="${depth}"]`)
  return (await base.getByText(label, { exact: true }).count()) > 0
}

const waitTreeText = async (page, label, timeout = 30000) => {
  await page.waitForFunction(
    ({ root, text }) => {
      const el = document.querySelector(root)
      if (!el) return false
      return [...el.querySelectorAll('.file-name')].some(
        (item) => item.textContent.trim() === text
      )
    },
    { root: TREE_ROOT, text: label },
    { timeout }
  )
}

const waitSpinner = async (page) => {
  await page
    .waitForFunction(
      () =>
        !document.querySelector(
          '.pg-spinner, .pg-spinner-wrapper, #pg-spinner, div[data-label="loader"]'
        ),
      null,
      { timeout: 30000 }
    )
    .catch(() => {})
}

const expandNode = async (page, label, depth) => {
  const row = nodeRow(page, label, depth)
  await row.waitFor({ state: 'visible', timeout: 30000 })
  const toggle = row.locator('i.directory-toggle').first()
  if ((await toggle.count()) > 0) {
    const className = (await toggle.getAttribute('class')) ?? ''
    if (!className.includes('open')) await toggle.click()
  } else await row.dblclick()
  await waitSpinner(page)
  await page.waitForTimeout(200)
}

const expandPath = async (page, label_li, depth_by_label = {}) => {
  for (const label of label_li)
    await expandNode(page, label, depth_by_label[label] ?? TREE_DEPTH[label])
}

const refreshNode = async (page, label, depth) => {
  await nodeRow(page, label, depth).click()
  const toolbar = page.locator('button[aria-label="Refresh"]:not(:disabled)')
  if ((await toolbar.count()) > 0) {
    await toolbar.first().click()
    await waitSpinner(page)
    await page.waitForTimeout(400)
    return
  }
  const row = nodeRow(page, label, depth)
  await row.click({ button: 'right' })
  await page.waitForTimeout(200)
  const item = page
    .locator(
      'li[data-label="Refresh..."], li[data-label="Refresh"], li:has-text("Refresh")'
    )
    .first()
  if ((await item.count()) > 0) {
    await item.click()
    await waitSpinner(page)
    await page.waitForTimeout(400)
  } else await page.keyboard.press('Escape')
}

// `docker/docker-compose.yml` runs pgAdmin with `PGADMIN_CONFIG_SERVER_MODE:
// 'False'` (Desktop Mode), which boots straight into the workspace with no
// login form. Server Mode instead renders `input[name="email"]`. Wait for
// either shell to settle; never assume one of them from `domcontentloaded`.
const loginApp = async (page, cfg) => {
  await page.goto(cfg.url, { waitUntil: 'domcontentloaded', timeout: 60000 })
  await page.waitForFunction(
    (root) =>
      Boolean(document.querySelector('input[name="email"]')) ||
      Boolean(document.querySelector(root)) ||
      Boolean(document.querySelector('button[data-test="loggedin-username"]')),
    TREE_ROOT,
    { timeout: 60000 }
  )
  // Only Server Mode renders the credential form; Desktop Mode skips it.
  // `:visible` guards against a hidden template node in the workspace shell.
  if ((await page.locator('input[name="email"]:visible').count()) > 0) {
    await page.fill('input[name="email"]', cfg.email)
    await page.fill('input[name="password"]', cfg.password)
    await page.click('button[value="Login"]')
  }
  // Both modes converge on the Object Explorer once the workspace is ready.
  await page.waitForSelector(TREE_ROOT, { timeout: 60000 })
  await waitSpinner(page)
}

const CONNECTION_ERROR_RE =
  /connection|password|failed|timeout|could not|refused|resolve|unreachable/i

/** Finds the server row, expanding collapsed group nodes on the way. */
const findServerRow = async (page, server, timeout = 5000) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const row = nodeRow(page, server)
    if ((await row.count()) > 0) return row
    // Servers live under group nodes at depth 1; expand those only.
    const toggle = page.locator(
      `${TREE_ROOT} div.file-entry[data-depth="1"] i.directory-toggle:not(.open)`
    )
    if ((await toggle.count()) === 0) break
    await toggle.first().click()
    await waitSpinner(page)
    await page.waitForTimeout(200)
  }
  const row = nodeRow(page, server)
  return (await row.count()) > 0 ? row : null
}

const serverConnectionInfo = (cfg) => ({
  name: cfg.pgadmin.server,
  host: cfg.pgadmin.host,
  port: String(cfg.pgadmin.port),
  maintenance_db: cfg.pgadmin.database,
  username: cfg.tikvd.user,
  password: cfg.pgadmin.password || cfg.tikvd.password
})

/**
 * Registers a server from the UI when `servers.json` did not include it.
 *
 * pgAdmin creates the entry through the Object Explorer's Register Server
 * dialog; failing to find that dialog is reported, never silently ignored.
 */
const registerServer = async (page, info) => {
  const toolbar = page
    .locator(
      `${TREE_ROOT} button[aria-label*="Register" i], ` +
        'button[data-test="add-server"], #id-add-server, ' +
        'button[aria-label*="Add New Server" i]'
    )
    .first()
  if ((await toolbar.count()) > 0) await toolbar.click()
  else {
    const object_menu = page.locator('button[data-label="Object"]').first()
    if ((await object_menu.count()) === 0)
      throw new Error(
        'pgAdmin Object Explorer has no Register Server entry point'
      )
    await object_menu.click()
    const register = page
      .locator(
        'li[data-label="Register"], li[data-label="Server..."], li:has-text("Register")'
      )
      .first()
    await register.waitFor({ state: 'visible', timeout: 10000 })
    await register.click()
  }
  const name_input = page.locator('#name')
  await name_input.waitFor({ state: 'visible', timeout: 30000 })
  await name_input.fill(info.name)
  const connection_tab = page
    .locator(
      'a:has-text("Connection"), button:has-text("Connection"), li:has-text("Connection")'
    )
    .first()
  if ((await connection_tab.count()) > 0) await connection_tab.click()
  const fill = async (selector, value) => {
    const field = page.locator(selector).first()
    if ((await field.count()) === 0)
      throw new Error(`Register Server dialog has no ${selector} field`)
    await field.fill(value)
  }
  await fill('#host', info.host)
  await fill('#port', info.port)
  await fill('#maintenance_db', info.maintenance_db)
  await fill('#username', info.username)
  // The password field is only rendered when "Save password?" is enabled;
  // otherwise the connect step below prompts for it.
  const password_field = page.locator('#password').first()
  if ((await password_field.count()) > 0)
    await password_field.fill(info.password)
  const save = page
    .locator('button[data-label="Save"], button:has-text("Save")')
    .first()
  await save.click()
  await waitSpinner(page)
  await waitTreeText(page, info.name, 60000)
}

/**
 * Races the password modal against the `Databases` node appearing.
 *
 * `dblclick()` returns before pgAdmin has decided whether it needs a password,
 * so neither `.count()` nor `.isVisible()` is a valid immediate answer.
 */
const waitConnection = async (page, timeout = 60000) => {
  const deadline = Date.now() + timeout,
    password = page.locator('#password:visible').first(),
    databases = page
      .locator(
        `${TREE_ROOT} div.file-entry[data-depth="${TREE_DEPTH.Databases}"]`
      )
      .getByText('Databases', { exact: true })
      .first()
  let settled = false
  const result = await Promise.race([
    password
      .waitFor({ state: 'visible', timeout })
      .then(() => ({ kind: 'password' }))
      .catch(() => ({ kind: 'timeout' })),
    databases
      .waitFor({ state: 'visible', timeout })
      .then(() => ({ kind: 'databases' }))
      .catch(() => ({ kind: 'timeout' })),
    (async () => {
      // Watch connection alerts so a rejected login fails fast instead of
      // waiting out the whole timeout.
      while (!settled && Date.now() < deadline) {
        const text_li = await page
          .locator('.alert-text')
          .allTextContents()
          .catch(() => [])
        const hit = text_li.find((text) => CONNECTION_ERROR_RE.test(text))
        if (hit) return { kind: 'alert', detail: hit }
        await page.waitForTimeout(250)
      }
      return { kind: 'timeout' }
    })()
  ])
  settled = true
  return result
}

const connectServer = async (page, cfg) => {
  const server = cfg.pgadmin.server
  let row = await findServerRow(page, server)
  if (!row) {
    // The configured server is missing from servers.json; add it through the
    // UI instead of failing blindly.
    await registerServer(page, serverConnectionInfo(cfg))
    row = await findServerRow(page, server, 15000)
    if (!row)
      throw new Error(
        `pgAdmin has no server "${server}" and registration did not create it`
      )
  }
  await row.waitFor({ state: 'visible', timeout: 60000 })
  await row.dblclick()

  const outcome = await waitConnection(page)
  if (outcome.kind === 'alert')
    throw new Error(`pgAdmin could not connect ${server}: ${outcome.detail}`)
  if (outcome.kind === 'password') {
    await page.locator('#password:visible').first().fill(cfg.pgadmin.password)
    await page
      .locator(
        'button[data-label="OK"], .ajs-button.btn-primary, button:has-text("OK")'
      )
      .first()
      .click()
    const after = await waitConnection(page)
    if (after.kind === 'alert')
      throw new Error(`pgAdmin could not connect ${server}: ${after.detail}`)
    if (after.kind !== 'databases')
      throw new Error(
        `pgAdmin did not connect ${server}: Databases node never appeared`
      )
  } else if (outcome.kind !== 'databases')
    throw new Error(
      `pgAdmin did not connect ${server}: Databases node never appeared`
    )
  await waitTreeText(page, 'Databases', 60000)
  await waitSpinner(page)
  for (const error of await page.locator('.alert-text').allTextContents())
    if (CONNECTION_ERROR_RE.test(error))
      throw new Error(`pgAdmin could not connect ${server}: ${error}`)
}

// pgAdmin renders the Query Tool inside an iframe. Wait until one of the child
// frames contains the editor, then drive that frame for SQL operations.
const queryFrame = async (page, timeout = 60000) => {
  const deadline = Date.now() + timeout,
    started = Date.now()
  while (Date.now() < deadline) {
    const frame_li = []
    for (const frame of page.frames()) {
      if (frame === page.mainFrame()) continue
      if ((await frame.locator(QUERY_EDITOR).count()) > 0) frame_li.push(frame)
    }
    // A second Query Tool tab keeps its (hidden) iframe in the DOM, so prefer
    // the visible one and only fall back after a short grace period.
    for (const frame of frame_li) {
      const element = await frame.frameElement().catch(() => null)
      if (element && (await element.isVisible().catch(() => false)))
        return frame
    }
    if (frame_li.length > 0 && Date.now() - started > 5000)
      return frame_li.at(-1)
    await page.waitForTimeout(200)
  }
  throw new Error('Query Tool iframe did not appear')
}

const openQueryTool = async (page, database) => {
  await expandNode(page, 'Databases', TREE_DEPTH.Databases)
  await waitTreeText(page, database, 60000)
  await nodeRow(page, database, 4).click()
  const toolbar = page
    .locator("button[aria-label='Query Tool']:not(:disabled)")
    .first()
  try {
    await toolbar.waitFor({ state: 'visible', timeout: 5000 })
    await toolbar.click()
  } catch {
    try {
      await page.locator('button[data-label="Tools"]').click({ timeout: 5000 })
      const item = page.locator('li[data-label="Query Tool"]')
      await item.hover()
      await item.click({ timeout: 5000 })
    } catch {
      await page.keyboard.press('Alt+Shift+Q')
    }
  }
  return queryFrame(page)
}

const setQuery = async (ctx, sql) => {
  const cm = ctx.locator(`${QUERY_EDITOR} .cm-content`).first(),
    editor =
      (await cm.count()) > 0
        ? cm
        : ctx.locator(`${QUERY_EDITOR} textarea`).first()
  await editor.waitFor({ state: 'visible', timeout: 30000 })
  await editor.click()
  const keyboard = ctx.page().keyboard
  await keyboard.press('Control+A')
  await keyboard.insertText(sql)
}

const dataText = async (ctx) =>
  ctx
    .locator(QUERY_OUTPUT)
    .innerText()
    .catch(() => '')

/**
 * Flattens pgAdmin DataGrid cells while dropping the row-number gutter.
 *
 * react-data-grid renders the leading row counter as a cell too, so a
 * `count(*)` result of `0` shows the cell texts `['1', '0']`. Returning the
 * gutter would make every scalar read the row index; when the header has fewer
 * cells than the data rows the leading difference is the gutter as well.
 */
export const gridCellLi = (row_li, header_len = 0) => {
  const out = []
  for (const row of row_li) {
    const cell_li = row.cell_li
    let start = 0
    if (header_len > 0 && cell_li.length > header_len)
      start = cell_li.length - header_len
    for (let index = start; index < cell_li.length; ++index)
      if (!cell_li[index].gutter) out.push(cell_li[index].text)
  }
  return out
}

const dataGridState = async (ctx) =>
  ctx
    .evaluate((output) => {
      const root = document.querySelector(output)
      if (!root) return { header_len: 0, row_li: [] }
      const gutter =
        '.rdg-row-index, .rdg-row-header, .row-index, .row-header, ' +
        '.row-number, [role="rowheader"], [data-row-index], ' +
        '[data-test="row-index"]'
      const header_len = root.querySelectorAll(
        '.rdg-header-row .rdg-cell'
      ).length
      const row_li = [
        ...root.querySelectorAll('.rdg-row:not(.rdg-header-row)')
      ].map((row) => ({
        cell_li: [...row.querySelectorAll('.rdg-cell')].map((cell) => ({
          text: cell.textContent ?? '',
          gutter:
            /(^|\s)(rdg-row-index|rdg-row-header|row-index|row-header|row-number)(\s|$)/.test(
              cell.className
            ) ||
            cell.getAttribute('role') === 'rowheader' ||
            Boolean(cell.closest(gutter))
        }))
      }))
      return { header_len, row_li }
    }, QUERY_OUTPUT)
    .catch(() => ({ header_len: 0, row_li: [] }))

const dataCells = async (ctx) => {
  const state = await dataGridState(ctx)
  return gridCellLi(state.row_li, state.header_len)
}

const messagesText = async (ctx) =>
  ctx
    .locator(QUERY_MESSAGES)
    .innerText()
    .catch(() => '')

const outputText = async (ctx) =>
  (await dataText(ctx)) + '\n' + (await messagesText(ctx))

const runSql = async (ctx, sql) => {
  await setQuery(ctx, sql)
  await ctx
    .locator('button[data-label="Execute script"]:not([disabled])')
    .click()
  await ctx.page().waitForTimeout(100)
  await waitSpinner(ctx)
  await ctx
    .locator('button[data-label="Execute script"]:not([disabled])')
    .waitFor({ timeout: 60000 })
  const messages = await messagesText(ctx)
  if (/\b(ERROR|FATAL):/.test(messages))
    throw new Error(`Query Tool error: ${messages.slice(0, 400)}`)
  await ctx.page().waitForTimeout(200)
  return outputText(ctx)
}

const runSqlCells = async (ctx, sql) => {
  await runSql(ctx, sql)
  const cells = await dataCells(ctx)
  return cells.length ? cells : [await dataText(ctx)]
}

const runSqlCapture = async (page, ctx, sql) => {
  const text_li = []
  const handler = async (response) => {
    if (!/\/sqleditor\//.test(response.url())) return
    try {
      const text = await response.text()
      if (/Node Type|"Plan"|explain_plan/.test(text)) text_li.push(text)
    } catch {
      // Poll bodies can close before they are read.
    }
  }
  page.on('response', handler)
  const output = await runSql(ctx, sql)
  await page.waitForTimeout(800)
  page.off('response', handler)
  // Return each captured body separately: joining two JSON documents with a
  // newline produces a blob that is not itself parseable.
  return { output, network_li: text_li }
}

const sqlScalar = (value) => {
  const text = Array.isArray(value) ? value.join(' ') : value
  const match = /(-?\d+(?:\.\d+)?|NaN|Infinity|-Infinity)/.exec(text)
  return match ? match[1] : ''
}

const setupGuiObjects = async (ctx) => {
  const stmt_li = [
    `DROP SUBSCRIPTION IF EXISTS ${GUI_SUBSCRIPTION}`,
    'DROP VIEW IF EXISTS public.e2e_gui_view',
    'DROP TABLE IF EXISTS public.e2e_gui CASCADE',
    'DROP SEQUENCE IF EXISTS public.e2e_gui_seq',
    `DROP FUNCTION IF EXISTS public.e2e_gui_trg_fn()`,
    'DROP TYPE IF EXISTS public.e2e_gui_mood',
    `DROP ROLE IF EXISTS ${GUI_ROLE}`,
    'DROP PUBLICATION IF EXISTS e2e_gui_pub',
    `CREATE TYPE public.${GUI_ENUM} AS ENUM ('low', 'high')`,
    `CREATE TABLE public.e2e_gui (
       id bigint PRIMARY KEY,
       vec vector,
       big u64,
       amount numeric(12,4) NOT NULL,
       label text NOT NULL,
       gen bigint GENERATED ALWAYS AS (id + 1) STORED,
       created timestamptz DEFAULT '2024-01-01 00:00:00+00'
     )`,
    `INSERT INTO public.e2e_gui (id, vec, big, amount, label) VALUES
       (1, '[1.5,2,3.25]'::vector, '18446744073709551615'::u64, 1.5000, 'a'),
       (2, '[0,1,2]'::vector, '0'::u64, -0.0000, 'b'),
       (3, '[3,2,1]'::vector, '42'::u64, 100.2500, 'c')`,
    'CREATE SEQUENCE IF NOT EXISTS public.e2e_gui_seq',
    'CREATE OR REPLACE VIEW public.e2e_gui_view AS ' +
      'SELECT id, amount FROM public.e2e_gui',
    `CREATE PUBLICATION ${GUI_PUBLICATION} FOR TABLE public.e2e_gui`,
    `CREATE FUNCTION public.e2e_gui_trg_fn() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         NEW.label := coalesce(NEW.label, 'x');
         RETURN NEW;
       END
     $$`,
    `CREATE TRIGGER ${GUI_TRIGGER} BEFORE INSERT ON public.e2e_gui
       FOR EACH ROW EXECUTE FUNCTION public.e2e_gui_trg_fn()`,
    `CREATE ROLE ${GUI_ROLE} LOGIN`,
    // `connect = false` keeps the catalog row inspectable without a worker or
    // publisher connection; `enabled = false` matches PostgreSQL's disabled
    // subscription state.
    `CREATE SUBSCRIPTION ${GUI_SUBSCRIPTION}
       CONNECTION 'host=127.0.0.1 port=1 dbname=unreachable'
       PUBLICATION ${GUI_PUBLICATION}
       WITH (connect = false, create_slot = false, enabled = false)`,
    'ANALYZE public.e2e_gui'
  ]
  // Every statement runs strictly: a failed CREATE/INSERT must fail the suite
  // with pgAdmin's message instead of leaving later checks to discover a
  // half-built fixture. Only the pre-cleanup DROPs and CREATE ... IF NOT EXISTS
  // are idempotent.
  const out_li = []
  for (const sql of stmt_li) out_li.push(await runSql(ctx, sql))
  return out_li
}

// Mode A tenants are normally selected at login (`user@tenant`, an `options
// -c anydb.tenant=...` startup parameter or TLS SNI). If the server also
// implements `SET anydb.tenant`, use the open Query Tool; otherwise prove the
// routing with a login-level connection.
const tenantLoginProbe = async (cfg) => {
  const user = `${cfg.tikvd.user}@${cfg.pgadmin.tenant}`,
    target = dbTargetCreate({ ...cfg.tikvd, user }, `tenant:${user}`),
    tenant_db = quoteIdent(GUI_TENANT_DB)
  try {
    // Idempotent pre-cleanup; an error here is a real failure, not "already
    // gone", because a leftover database would make CREATE DATABASE fail.
    await target.exec(`DROP DATABASE IF EXISTS ${tenant_db}`)
    await target.exec(`CREATE DATABASE ${tenant_db}`)
    const current = (await target.execOne('SELECT current_user')) ?? '',
      visible =
        (await target.execOne(
          `SELECT count(*) FROM pg_database WHERE datname = ${quoteLiteral(
            GUI_TENANT_DB
          )}`
        )) ?? ''
    return {
      ok: current.includes(cfg.tikvd.user) && visible === '1',
      route: 'user@tenant',
      detail:
        `login ${user} -> current_user=${JSON.stringify(current)}, ` +
        `${GUI_TENANT_DB} visible=${JSON.stringify(visible)}`
    }
  } catch (error) {
    return {
      ok: false,
      route: 'user@tenant',
      detail: `${user}: ${error.message}`
    }
  }
}

/** Opens the tenant database in pgAdmin and proves the active database. */
const tenantGuiProbe = async (page) => {
  // The database was created after the tree was loaded, so refresh and expand
  // Databases before opening a Query Tool on it.
  await refreshNode(page, 'Databases', TREE_DEPTH.Databases)
  const tenant_ctx = await openQueryTool(page, GUI_TENANT_DB),
    cells = await runSqlCells(tenant_ctx, 'SELECT current_database()'),
    value = cells.join(' ').trim()
  return {
    ok: value.includes(GUI_TENANT_DB),
    detail: `pgAdmin current_database()=${JSON.stringify(value)}`
  }
}

const verifyTenant = async (page, cfg) => {
  const probe = await tenantLoginProbe(cfg)
  if (!probe.ok)
    return {
      switched: false,
      database: false,
      route: probe.route,
      detail: probe.detail
    }
  let gui
  try {
    gui = await tenantGuiProbe(page)
  } catch (error) {
    gui = { ok: false, detail: error.message }
  }
  return {
    switched: probe.ok && gui.ok,
    database: gui.ok,
    route: probe.route,
    detail: `${probe.detail}; ${gui.detail}`
  }
}

/**
 * Drops the probe database; the DROP error is surfaced, never swallowed.
 *
 * pgAdmin's tenant Query Tool keeps a connection open, so terminate the
 * tenant sessions first. A failure to terminate is recorded in the detail but
 * does not hide the DROP result.
 */
const tenantDatabaseDrop = async (cfg) => {
  const target = dbTargetCreate(cfg.tikvd, 'anydbd-cleanup'),
    notes = []
  try {
    await target.exec(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity ' +
        `WHERE datname = ${quoteLiteral(GUI_TENANT_DB)} ` +
        'AND pid <> pg_backend_pid()'
    )
  } catch (error) {
    notes.push(`could not terminate tenant sessions: ${error.message}`)
  }
  await target.exec(`DROP DATABASE IF EXISTS ${quoteIdent(GUI_TENANT_DB)}`)
  return notes
}

const nativeExplain = async (page, ctx) => {
  const capture_li = []
  const handler = async (response) => {
    const url = response.url()
    if (!/\/sqleditor\//.test(url)) return
    try {
      const text = await response.text()
      if (/Node Type|"Plan"|explain_plan/.test(text))
        capture_li.push({ url, text })
    } catch {
      // Streaming responses are closed after the body is consumed; ignore.
    }
  }
  page.on('response', handler)
  await setQuery(ctx, 'SELECT * FROM public.e2e_gui ORDER BY id')
  await ctx
    .locator('button[data-label="Explain Analyze"]:not([disabled])')
    .click()
  await ctx.waitForSelector('#id-explain', { timeout: 60000 })
  await waitSpinner(ctx)
  await page.waitForTimeout(1500)
  page.off('response', handler)
  const text = capture_li.map((item) => item.text).join('\n'),
    dom = await ctx.locator('#id-explain').innerText()
  const result = explainAnyCheck(
    capture_li.length ? capture_li.map((item) => item.text) : [dom],
    true,
    false
  )
  return {
    ...result,
    text,
    source: capture_li.length ? 'network' : 'dom',
    response_count: capture_li.length
  }
}

const manualTikvExplain = async (page, ctx) => {
  const capture = await runSqlCapture(
    page,
    ctx,
    'EXPLAIN (ANALYZE, TIKV, FORMAT JSON) SELECT * FROM public.e2e_gui ORDER BY id'
  )
  const result = explainAnyCheck(
    [capture.output, ...capture.network_li],
    true,
    true
  )
  return {
    ...result,
    source: capture.network_li.length ? 'network' : 'query-tool',
    response_count: capture.network_li.length,
    tikv_marker: result.tikvMarker
  }
}

const metadataChecks = async (ctx, cfg) => {
  const table = cfg.pgadmin.table,
    dot = table.lastIndexOf('.'),
    schema = dot > 0 ? table.slice(0, dot) : 'public',
    name = dot > 0 ? table.slice(dot + 1) : table,
    relation = `${quoteLiteral(table)}::regclass`,
    sequence = `${schema}.${GUI_SEQUENCE}`,
    statio_spec_li = [
      {
        id: 'gui-pg_statio_all_tables',
        sql: `SELECT count(*) FROM pg_statio_all_tables WHERE relid = ${relation}`,
        required: VIEW_REQUIRED_COLUMNS.pg_statio_all_tables,
        view: 'pg_statio_all_tables'
      },
      {
        id: 'gui-pg_statio_all_indexes',
        sql: `SELECT count(*) FROM pg_statio_all_indexes WHERE relid = ${relation}`,
        required: VIEW_REQUIRED_COLUMNS.pg_statio_all_indexes,
        view: 'pg_statio_all_indexes'
      },
      {
        id: 'gui-pg_statio_all_sequences',
        sql:
          'SELECT count(*) FROM pg_statio_all_sequences WHERE relid = ' +
          `${quoteLiteral(sequence)}::regclass`,
        required: VIEW_REQUIRED_COLUMNS.pg_statio_all_sequences,
        view: 'pg_statio_all_sequences'
      }
    ],
    version = await runSqlCells(ctx, 'SHOW server_version'),
    version_num = await runSqlCells(ctx, 'SHOW server_version_num'),
    gssapi = await runSqlCells(ctx, 'SELECT count(*) FROM pg_stat_gssapi'),
    user = await runSqlCells(ctx, 'SELECT count(*) FROM pg_user'),
    tables = await runSqlCells(ctx, 'SELECT count(*) FROM pg_stat_all_tables'),
    not_null = await runSqlCells(
      ctx,
      "SELECT count(*) FROM pg_constraint WHERE contype = 'n' " +
        `AND conrelid = ${relation}`
    ),
    generated = await runSqlCells(
      ctx,
      'SELECT count(*) FROM pg_attribute ' +
        `WHERE attrelid = ${relation} AND attgenerated IN ('s','v') ` +
        'AND NOT attisdropped'
    ),
    frozen = await runSqlCells(
      ctx,
      'SELECT count(*) FROM pg_class WHERE relname = ' +
        `${quoteLiteral(name)} AND relallfrozen >= 0`
    ),
    checks = [
      {
        id: 'gui-server_version',
        // anydbd reports the bare version; the packaged PostgreSQL suffix
        // belongs to the reference container, not this endpoint.
        ok: sqlScalar(version) === '19.0',
        detail: sqlScalar(version)
      },
      {
        id: 'gui-server_version_num',
        ok: sqlScalar(version_num) === '190000',
        detail: sqlScalar(version_num)
      },
      {
        id: 'gui-pg_stat_gssapi',
        ok: sqlScalar(gssapi) !== '',
        detail: sqlScalar(gssapi)
      },
      {
        id: 'gui-pg_user',
        ok: Number(sqlScalar(user)) > 0,
        detail: sqlScalar(user)
      },
      {
        id: 'gui-pg_stat_all_tables',
        ok: Number(sqlScalar(tables)) > 0,
        detail: sqlScalar(tables)
      },
      {
        id: 'gui-pg_constraint.contype=n',
        ok: Number(sqlScalar(not_null)) > 0,
        detail: sqlScalar(not_null)
      },
      {
        id: 'gui-pg_attribute.attgenerated',
        ok: Number(sqlScalar(generated)) > 0,
        detail: sqlScalar(generated)
      },
      {
        id: 'gui-pg_class.relallfrozen',
        ok: Number(sqlScalar(frozen)) > 0,
        detail: sqlScalar(frozen)
      }
    ]
  for (const spec of statio_spec_li) {
    const row_cells = await runSqlCells(ctx, spec.sql),
      column_cells = await runSqlCells(ctx, viewColumnSql(spec.view)),
      found = new Set(
        column_cells.map((value) => value.trim()).filter(Boolean)
      ),
      missing_li = spec.required.filter((column) => !found.has(column))
    checks.push({
      id: spec.id,
      ok: Number(sqlScalar(row_cells)) > 0,
      detail: `rows=${sqlScalar(row_cells)}`
    })
    checks.push({
      id: `${spec.id}-columns`,
      ok: missing_li.length === 0,
      detail: missing_li.length
        ? `missing columns: ${missing_li.join(', ')}`
        : `${found.size} columns`
    })
  }
  const enum_label_cnt = await runSqlCells(
      ctx,
      'SELECT count(*) FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid ' +
        `WHERE t.typname = ${quoteLiteral(GUI_ENUM)}`
    ),
    trigger_cnt = await runSqlCells(
      ctx,
      'SELECT count(*) FROM pg_trigger ' +
        `WHERE tgname = ${quoteLiteral(GUI_TRIGGER)} AND NOT tgisinternal`
    ),
    trigger_def = await runSqlCells(
      ctx,
      'SELECT pg_get_triggerdef(oid) FROM pg_trigger ' +
        `WHERE tgname = ${quoteLiteral(GUI_TRIGGER)} AND NOT tgisinternal`
    ),
    role_cnt = await runSqlCells(
      ctx,
      `SELECT count(*) FROM pg_roles WHERE rolname = ${quoteLiteral(GUI_ROLE)}`
    ),
    publication_cnt = await runSqlCells(
      ctx,
      'SELECT count(*) FROM pg_publication ' +
        `WHERE pubname = ${quoteLiteral(GUI_PUBLICATION)}`
    ),
    publication_table_cnt = await runSqlCells(
      ctx,
      'SELECT count(*) FROM pg_publication_tables ' +
        `WHERE pubname = ${quoteLiteral(GUI_PUBLICATION)} ` +
        `AND schemaname = 'public' AND tablename = ${quoteLiteral(GUI_TABLE)}`
    ),
    subscription_cells = await runSqlCells(
      ctx,
      'SELECT subname, subenabled, subslotname, subpublications ' +
        `FROM pg_subscription WHERE subname = ${quoteLiteral(GUI_SUBSCRIPTION)}`
    ),
    slot_cnt = await runSqlCells(
      ctx,
      'SELECT count(*) FROM pg_replication_slots'
    ),
    stat_subscription_cnt = await runSqlCells(
      ctx,
      'SELECT count(*) FROM pg_stat_subscription'
    ),
    subscription = subscription_cells.join(' ')
  checks.push({
    id: 'gui-pg_enum-label',
    ok: Number(sqlScalar(enum_label_cnt)) === 2,
    detail: `${GUI_ENUM} label count=${sqlScalar(enum_label_cnt)}`
  })
  checks.push({
    id: 'gui-pg_trigger-user',
    ok: Number(sqlScalar(trigger_cnt)) === 1,
    detail: `${GUI_TRIGGER} rows=${sqlScalar(trigger_cnt)}`
  })
  checks.push({
    id: 'gui-pg_get_triggerdef',
    ok: trigger_def.join(' ').includes('CREATE TRIGGER'),
    detail: trigger_def.join(' ')
  })
  checks.push({
    id: 'gui-pg_roles',
    ok: Number(sqlScalar(role_cnt)) === 1,
    detail: `${GUI_ROLE} rows=${sqlScalar(role_cnt)}`
  })
  checks.push({
    id: 'gui-pg_publication',
    ok: Number(sqlScalar(publication_cnt)) === 1,
    detail: `${GUI_PUBLICATION} rows=${sqlScalar(publication_cnt)}`
  })
  checks.push({
    id: 'gui-pg_publication_tables',
    ok: Number(sqlScalar(publication_table_cnt)) === 1,
    detail: `${GUI_TABLE} published rows=${sqlScalar(publication_table_cnt)}`
  })
  checks.push({
    id: 'gui-pg_subscription-status',
    ok:
      subscription.includes(GUI_SUBSCRIPTION) &&
      subscription.includes('"') &&
      subscription.includes(GUI_PUBLICATION),
    detail: subscription
  })
  checks.push({
    id: 'gui-pg_replication_slots',
    ok: sqlScalar(slot_cnt) !== '',
    detail: `slots=${sqlScalar(slot_cnt)}`
  })
  checks.push({
    id: 'gui-pg_stat_subscription',
    ok: sqlScalar(stat_subscription_cnt) !== '',
    detail: `rows=${sqlScalar(stat_subscription_cnt)}`
  })
  return checks
}

const childCount = async (page, label) =>
  page.evaluate(
    ({ root, label }) => {
      const rows = [...document.querySelectorAll(`${root} div.file-entry`)],
        at = rows.findIndex(
          (row) => row.querySelector('.file-name')?.textContent.trim() === label
        )
      if (at < 0) return 0
      const depth = Number(rows[at].getAttribute('data-depth') ?? 0)
      let count = 0
      for (let i = at + 1; i < rows.length; ++i) {
        const next = Number(rows[i].getAttribute('data-depth') ?? 0)
        if (next <= depth) break
        if (next === depth + 1) ++count
      }
      return count
    },
    { root: TREE_ROOT, label }
  )

const treeChecks = async (page, cfg) => {
  const path = treePathLi(cfg.server, cfg.database),
    depth_by_label = {
      [cfg.database]: 4,
      public: 6,
      [GUI_TABLE]: 8,
      [GUI_VIEW]: 8,
      [GUI_SEQUENCE]: 8,
      [GUI_ENUM]: 8,
      Triggers: 9,
      [GUI_TRIGGER]: 10,
      [GUI_ROLE]: 4,
      [GUI_PUBLICATION]: 6,
      [`${GUI_TABLE}_pkey`]: 10,
      vec: 10,
      big: 10
    },
    checks = []
  const expect = async (id, path_li, child) => {
    // Expand first so the last node exists, refresh it, then expand the
    // (possibly repopulated) children and look for the expected leaf.
    await expandPath(page, path_li, depth_by_label)
    const last = path_li.at(-1)
    try {
      await refreshNode(page, last, depth_by_label[last] ?? TREE_DEPTH[last])
    } catch {
      // Refresh is best effort; the node may already be current.
    }
    await expandPath(page, path_li, depth_by_label)
    const ok = await hasTreeText(page, child, depth_by_label[child])
    checks.push({ id, ok, detail: ok ? child : `missing ${child}` })
  }
  await expect('gui-tree-databases', path.databases, cfg.database)
  await expect('gui-tree-schemas', path.schemas, 'public')
  await expect('gui-tree-tables', path.tables, GUI_TABLE)
  await expect('gui-tree-columns', path.columns, 'vec')
  await expect('gui-tree-columns-u64', path.columns, 'big')
  await expect('gui-tree-indexes', path.indexes, `${GUI_TABLE}_pkey`)
  await expect('gui-tree-views', path.views, GUI_VIEW)
  await expect('gui-tree-sequences', path.sequences, GUI_SEQUENCE)
  await expect('gui-tree-types', path.types, GUI_ENUM)
  await expect('gui-tree-triggers', path.triggers, GUI_TRIGGER)
  await expect('gui-tree-login-roles', path.login_roles, GUI_ROLE)
  await expect('gui-tree-publications', path.publications, GUI_PUBLICATION)
  await refreshNode(page, 'e2e_gui', depth_by_label[GUI_TABLE]).catch(() => {})
  await expandPath(page, path.constraints, depth_by_label)
  const constraint_count = await childCount(page, 'Constraints')
  checks.push({
    id: 'gui-tree-constraints',
    ok: constraint_count > 0,
    detail: `${constraint_count} constraint node(s)`
  })
  return checks
}

const screenshot = async (page) => {
  await mkdir(ARTIFACT_DIR, { recursive: true })
  await page.screenshot({
    path: join(ARTIFACT_DIR, 'pgadmin-failure.png'),
    fullPage: true
  })
}

/**
 * Runs the pgAdmin GUI E2E and returns a report.
 *
 * `cfg` is the `cfgBuild()` object; the caller is responsible for a reachable
 * pgAdmin and `anydbd`.
 */
export const pgadminRun = async (cfg) => {
  let playwright
  try {
    playwright = await import('playwright')
  } catch (error) {
    throw new Error(
      'playwright is not installed: run `bun install --cwd tool/pgadmin_e2e`\n' +
        error.message
    )
  }
  const started = Date.now(),
    browser = await playwright.chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage']
    }),
    context = await browser.newContext({
      viewport: { width: 1680, height: 1050 }
    }),
    page = await context.newPage(),
    console_li = [],
    page_error_li = []
  page.on('console', (message) => {
    if (message.type() === 'error') console_li.push(message.text())
  })
  page.on('pageerror', (error) => page_error_li.push(error.message))
  const report = { ok: false, checks: [], elapsed_ms: 0 },
    // Capture the log window before any GUI interaction so anydbd errors
    // raised by this suite are included in the zero-ERROR scan.
    log_start = new Date(),
    log_offset = await pgLogOffset()
  try {
    await loginApp(page, cfg.pgadmin)
    await connectServer(page, cfg)
    const query_ctx = await openQueryTool(page, cfg.pgadmin.database)
    await setupGuiObjects(query_ctx)
    report.checks.push(...(await treeChecks(page, cfg.pgadmin)))
    try {
      report.native_explain = await nativeExplain(page, query_ctx)
    } catch (error) {
      report.native_explain = {
        ok: false,
        nodeCount: 0,
        response_count: 0,
        source: 'none',
        error: error.message
      }
    }
    report.checks.push({
      id: 'gui-native-explain-json',
      ok: report.native_explain.ok,
      detail:
        report.native_explain.error ??
        `${report.native_explain.nodeCount} plan node(s), ` +
          `${report.native_explain.response_count} explain response(s), ` +
          `source=${report.native_explain.source}`
    })
    try {
      report.manual_explain = await manualTikvExplain(page, query_ctx)
    } catch (error) {
      report.manual_explain = {
        ok: false,
        nodeCount: 0,
        tikv_marker: false,
        error: error.message
      }
    }
    report.checks.push({
      id: 'gui-manual-tikv-explain',
      // A parsed plan is not enough: the TIKV output must actually carry the
      // coprocessor marker somewhere in its Plan tree.
      ok:
        report.manual_explain.ok === true &&
        report.manual_explain.tikv_marker === true,
      detail:
        report.manual_explain.error ??
        `${report.manual_explain.nodeCount} plan node(s), ` +
          `${report.manual_explain.response_count} explain response(s), ` +
          `tikv marker=${report.manual_explain.tikv_marker}`
    })
    report.checks.push(...(await metadataChecks(query_ctx, cfg)))
    // The tenant probe opens its own Query Tool on the tenant database, so it
    // runs after every check that uses the primary connection.
    const tenant = await verifyTenant(page, cfg)
    report.tenant = tenant
    report.checks.push({
      id: 'gui-tenant-switch',
      ok: tenant.switched,
      detail: `${tenant.route}: ${tenant.detail}`
    })
    report.checks.push({
      id: 'gui-tenant-database',
      ok: tenant.database,
      detail: `database ${GUI_TENANT_DB} visible=${tenant.database}`
    })
    try {
      const cleanup_note_li = await tenantDatabaseDrop(cfg)
      report.checks.push({
        id: 'gui-tenant-database-cleanup',
        ok: true,
        detail: [`${GUI_TENANT_DB} dropped`, ...cleanup_note_li].join('; ')
      })
    } catch (error) {
      report.checks.push({
        id: 'gui-tenant-database-cleanup',
        ok: false,
        detail: error.message
      })
    }
  } catch (error) {
    report.error = error.message
    await screenshot(page).catch(() => {})
  } finally {
    const log_source_li = pgLogSourceLi(cfg),
      has_tikvd_source = log_source_li.some(
        (source) => source.label !== cfg.pg_container
      ),
      log_error_li = await pgLogErrorLi(
        cfg,
        log_start.toISOString(),
        log_offset
      ).catch((error) => [error.message])
    report.pg_log_error_li = log_error_li
    report.checks.push({
      id: 'gui-pg-log-source',
      ok: has_tikvd_source,
      detail: has_tikvd_source
        ? log_source_li.map((source) => source.label).join(', ')
        : 'set ANYDBD_LOG_FILE (host) or ANYDBD_CONTAINER (docker)'
    })
    report.checks.push({
      id: 'gui-pg-log-zero-errors',
      ok: log_error_li.length === 0,
      detail: log_error_li.slice(0, 3).join(' | ')
    })
    const split = consoleErrorSplit(console_li, page_error_li)
    report.console_error_li = split.fatal
    report.console_ignored_li = split.ignored
    report.checks.push({
      id: 'gui-zero-js-errors',
      ok: split.fatal.length === 0,
      detail: split.fatal.slice(0, 5).join(' | ')
    })
    await browser.close()
  }
  report.elapsed_ms = Date.now() - started
  report.ok = !report.error && report.checks.every((item) => item.ok)
  return report
}
