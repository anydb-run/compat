// SQL endpoints for the live E2E.
//
// Two transports are supported: `docker` runs psql through
// `docker compose exec` (the PostgreSQL 19 reference container), and `host`
// runs the local psql binary against `anydbd`. Both expose the same tiny
// exec/stream surface so the verifier never cares which side it is reading.

import { join } from 'node:path'

export const TOOL_DIR = import.meta.dirname,
  REPO_ROOT = join(TOOL_DIR, '..', '..'),
  DEFAULT_ENV_FILE = join(REPO_ROOT, 'docker', '.env'),
  DEFAULT_PG_COMPOSE = join(REPO_ROOT, 'docker', 'pg', 'docker-compose.yml'),
  FIELD_SEP = '\x1f',
  PSQL_BASE_LI = [
    '-X',
    '-q',
    '-w',
    '-tA',
    '-F',
    FIELD_SEP,
    '-v',
    'ON_ERROR_STOP=1',
    '-P',
    'pager=off'
  ]

/** Parses the simple KEY=VALUE file used by docker/.env. */
export const envParse = (text) => {
  const out = {}
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const at = line.indexOf('=')
    if (at <= 0) continue
    const key = line.slice(0, at).trim()
    let value = line.slice(at + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    )
      value = value.slice(1, -1)
    out[key] = value
  }
  return out
}

export const envLoad = async (file) => {
  const handle = Bun.file(file)
  if (!(await handle.exists())) return {}
  return envParse(await handle.text())
}

const envNumber = (value, fallback) => {
  if (value === undefined || value === null || String(value).trim() === '')
    return fallback
  const num = Number(value)
  return Number.isFinite(num) ? num : fallback
}

const DSN_DEFAULT = {
  host: '127.0.0.1',
  port: 5432,
  user: 'anydb',
  password: 'anydb',
  dbname: 'anydb',
  sslmode: 'prefer'
}

/** Splits a libpq keyword/value connection string into ordered pairs. */
export const dsnPairParse = (dsn) => {
  const pair_li = []
  let key = '',
    val = '',
    has_val = false,
    quoted = false
  for (let index = 0; index < dsn.length; ++index) {
    const ch = dsn[index]
    if (quoted) {
      if (ch === '\\' && index + 1 < dsn.length) val += dsn[++index]
      else if (ch === "'") quoted = false
      else val += ch
    } else if (ch === "'") {
      has_val = quoted = true
    } else if (ch === '=' && !has_val) {
      has_val = true
    } else if (/\s/.test(ch)) {
      if (key) pair_li.push([key, has_val ? val : ''])
      key = val = ''
      has_val = false
    } else if (has_val && ch === '\\' && index + 1 < dsn.length) {
      val += dsn[++index]
    } else if (has_val) {
      val += ch
    } else {
      key += ch
    }
  }
  if (key) pair_li.push([key, has_val ? val : ''])
  return pair_li
}

/**
 * Parses a libpq keyword/value string or PostgreSQL URI into endpoint fields.
 *
 * Only the fields the direct SQL suite needs are returned; unknown keywords
 * stay out of the result rather than leaking into a `psql` invocation.
 */
export const dsnParse = (dsn) => {
  if (!dsn) return { ...DSN_DEFAULT }
  if (/^postgres(ql)?:\/\//.test(dsn)) {
    const rest = dsn.slice(dsn.indexOf('://') + 3),
      authority = rest.split(/[/?#]/, 1)[0],
      first = authority.split(',', 1)[0],
      at = first.lastIndexOf('@'),
      target = at < 0 ? first : first.slice(at + 1),
      credential = at < 0 ? '' : first.slice(0, at)
    let host = target,
      port = String(DSN_DEFAULT.port)
    if (target.startsWith('[')) {
      const end = target.indexOf(']')
      host = target.slice(1, end)
      port = target.slice(end + 1).replace(/^:/, '') || port
    } else {
      const colon = target.lastIndexOf(':')
      if (colon >= 0) {
        host = target.slice(0, colon)
        port = target.slice(colon + 1)
      }
    }
    const [user, password] = credential
        ? credential.split(':', 2)
        : [undefined, undefined],
      path = rest.slice(authority.length).replace(/^\/+/, '').split(/[?#]/, 1)[0]
    return {
      ...DSN_DEFAULT,
      host: host || DSN_DEFAULT.host,
      port: envNumber(port, DSN_DEFAULT.port),
      user: decodeURIComponent(user ?? DSN_DEFAULT.user),
      password: decodeURIComponent(password ?? DSN_DEFAULT.password),
      dbname: path ? decodeURIComponent(path) : DSN_DEFAULT.dbname
    }
  }
  const field = Object.fromEntries(dsnPairParse(dsn)),
    out = { ...DSN_DEFAULT }
  for (const key of ['host', 'user', 'password', 'dbname', 'sslmode'])
    if (field[key] !== undefined) out[key] = field[key]
  out.port = envNumber(field.port, DSN_DEFAULT.port)
  return out
}

/** Builds the process environment for every endpoint and scenario. */
export const cfgBuild = (env = process.env) => {
  const env_file = env.ENV_FILE ?? DEFAULT_ENV_FILE,
    pg_compose_file = env.PG_COMPOSE_FILE ?? DEFAULT_PG_COMPOSE,
    pg_port = envNumber(env.PG19_PORT ?? env.PG_PORT, 15432),
    dsn_cfg = dsnParse(env.ANYDB_DSN),
    tikvd_kind = env.ANYDBD_KIND ?? 'host',
    tikvd = {
      kind: tikvd_kind,
      host: env.ANYDBD_HOST ?? dsn_cfg.host,
      port: envNumber(env.ANYDBD_PORT, dsn_cfg.port),
      user: env.ANYDBD_USER ?? dsn_cfg.user,
      password: env.ANYDBD_PASSWORD ?? dsn_cfg.password,
      dbname: env.ANYDBD_DB ?? dsn_cfg.dbname,
      container: env.ANYDBD_CONTAINER ?? '',
      compose_file: env.ANYDBD_COMPOSE_FILE ?? '',
      service: env.ANYDBD_SERVICE ?? 'anydbd',
      pgoptions: env.ANYDBD_PGOPTIONS ?? ''
    },
    pg_container = env.ANYDB_PG_CONTAINER ?? 'anydb-pg',
    pg19 = {
      kind: 'docker',
      host: env.PG19_HOST ?? '127.0.0.1',
      port: pg_port,
      user: env.PG19_USER ?? 'anydb',
      password: env.PG19_PASSWORD ?? 'anydb',
      dbname: env.PG19_DB ?? 'anydb',
      container: pg_container,
      service: env.PG19_SERVICE ?? 'postgres',
      compose_file: pg_compose_file,
      env_file,
      // anydbd is UTC by construction; the stock reference accepts an
      // explicit startup option so both sides agree on timestamp rendering.
      pgoptions: env.PG19_PGOPTIONS ?? '-c TimeZone=UTC -c DateStyle=ISO,MDY'
    }
  return {
    env_file,
    pg_compose_file,
    pg_container,
    pg19,
    tikvd,
    admin: {
      dsn: env.ANYDB_DSN ?? '',
      log_file: env.ANYDBD_LOG_FILE ?? ''
    },
    repl: {
      sslmode: env.PG_REPL_SSLMODE ?? 'disable',
      chunk: envNumber(env.PG_REPL_CHUNK, 2000),
      dml: envNumber(env.PG_REPL_DML, 50000),
      timeout: envNumber(env.PG_REPL_TIMEOUT, 180),
      reconnect: (env.PG_REPL_RECONNECT ?? '1') !== '0',
      // Host names as seen from the *other* container / process.
      tikvd_from_pg19_host: env.ANYDBD_SUB_HOST ?? 'anydbd',
      tikvd_from_pg19_port: envNumber(env.ANYDBD_SUB_PORT, 5432),
      pg19_from_tikvd_host:
        env.PG19_SUB_HOST ??
        (tikvd_kind === 'docker' ? pg_container : '127.0.0.1'),
      pg19_from_tikvd_port: envNumber(
        env.PG19_SUB_PORT,
        tikvd_kind === 'docker' ? 5432 : pg_port
      )
    }
  }
}

const DEFAULT_CMD_TIMEOUT_MS = 120000,
  collect = async (cmd, env, timeoutMs = DEFAULT_CMD_TIMEOUT_MS) => {
    let timedOut = false
    const proc = Bun.spawn({
        cmd,
        env: { ...process.env, ...env },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe'
      }),
      timer = setTimeout(() => {
        timedOut = true
        proc.kill()
      }, timeoutMs),
      [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text()
      ]),
      code = await proc.exited
    clearTimeout(timer)
    if (timedOut)
      return { code, stdout, stderr: `command timed out after ${timeoutMs} ms` }
    return { code, stdout, stderr }
  }

/** Runs a detached host command and returns its exit status and output. */
export const hostRun = (cmd, env = {}) => collect(cmd, env)

const dockerBaseLi = (cfg) => {
  if (!cfg.compose_file)
    throw new Error(
      `${cfg.label}: docker transport needs a compose file (set ANYDBD_COMPOSE_FILE)`
    )
  return [
    'docker',
    'compose',
    '--env-file',
    cfg.env_file,
    '-f',
    cfg.compose_file,
    'exec',
    '-T'
  ]
}

/** Environment libpq reads for one endpoint. */
export const psqlEnv = (cfg) => ({
  PGPASSWORD: cfg.password,
  ...(cfg.pgoptions ? { PGOPTIONS: cfg.pgoptions } : {})
})

/**
 * Command prefix up to and including `psql`.
 *
 * `docker compose exec` parses options until the service name, so `-e` must
 * come before the service and the command starts after it.
 */
export const psqlPrefixLi = (cfg, label = cfg.kind) =>
  cfg.kind === 'docker'
    ? [
        ...dockerBaseLi({ ...cfg, label }),
        '-e',
        `PGPASSWORD=${cfg.password}`,
        ...(cfg.pgoptions ? ['-e', `PGOPTIONS=${cfg.pgoptions}`] : []),
        cfg.service,
        'psql'
      ]
    : ['psql']

/**
 * Creates a SQL endpoint.
 *
 * The returned object exposes `exec`, `execRows`, `execOne`, `stream` and
 * `label`. `stream` yields raw stdout chunks from one psql invocation.
 */
export const dbTargetCreate = (cfg, label = cfg.kind) => {
  const env = psqlEnv(cfg),
    docker = cfg.kind === 'docker',
    connect_li = docker
      ? ['-h', '127.0.0.1', '-p', '5432']
      : ['-h', cfg.host, '-p', String(cfg.port)],
    psqlPrefix = psqlPrefixLi(cfg, label),
    cmdOf = (sql) => [
      ...psqlPrefix,
      ...PSQL_BASE_LI,
      ...connect_li,
      '-U',
      cfg.user,
      '-d',
      cfg.dbname,
      '-c',
      sql
    ],
    exec = async (sql) => {
      const { code, stdout, stderr } = await collect(cmdOf(sql), env)
      if (code !== 0)
        throw new Error(
          `${label} SQL failed (${code}): ${sql}\n${stderr.trim()}`
        )
      return stdout
    },
    execRows = async (sql) => {
      const text = await exec(sql),
        trimmed = text.replace(/\n$/, '')
      if (trimmed === '') return []
      return trimmed.split('\n').map((line) => line.split(FIELD_SEP))
    },
    execOne = async (sql) => (await execRows(sql))[0]?.[0],
    stream = async function* (sql) {
      const proc = Bun.spawn({
        cmd: cmdOf(sql),
        env: { ...process.env, ...env },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe'
      })
      const stderr_promise = new Response(proc.stderr).text()
      let done = false,
        timedOut = false,
        exit_code = 0,
        exit_stderr = ''
      const timer = setTimeout(() => {
        timedOut = true
        proc.kill()
      }, DEFAULT_CMD_TIMEOUT_MS)
      try {
        for await (const chunk of proc.stdout) yield chunk
        done = true
      } finally {
        // An early consumer break must not leave psql blocked on a full pipe.
        if (!done) proc.kill()
        exit_code = await proc.exited
        exit_stderr = await stderr_promise
        clearTimeout(timer)
      }
      if (timedOut) throw new Error(`${label} stream timed out: ${sql}`)
      if (exit_code !== 0)
        throw new Error(
          `${label} stream failed (${exit_code}): ${sql}\n${exit_stderr.trim()}`
        )
    }
  return { ...cfg, label, exec, execRows, execOne, stream }
}

/** Polls `SELECT 1` until the endpoint answers or the deadline expires. */
export const dbWaitReady = async (target, timeoutMs = 60000) => {
  const deadline = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < deadline) {
    try {
      if ((await target.execOne('SELECT 1')) === '1') return true
    } catch (error) {
      last = error.message
    }
    await Bun.sleep(500)
  }
  throw new Error(`${target.label} not ready: ${last}`)
}
