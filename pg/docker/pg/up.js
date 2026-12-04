#!/usr/bin/env -S bun --no-env-file
import { chmod, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import { $, sleep } from 'zx'
import { die, envLoad, log, warn } from '../lib.js'

$.verbose = 1
$.cwd = import.meta.dirname

const DIR = import.meta.dirname,
  ENV_FILE = join(DIR, '..', '.env'),
  COMPOSE = join(DIR, 'docker-compose.yml'),
  SOCKET_DIR = join(DIR, '..', 'data', 'pg', 'socket'),
  SOCKET_FILE = join(SOCKET_DIR, '.s.PGSQL.5432'),
  PG_USER = 'anydb',
  PG_DB = 'anydb',
  PG_PASSWORD = 'anydb',
  WAIT_SEC = 120,
  psql_li = [
    'docker',
    'compose',
    '--env-file',
    ENV_FILE,
    '-f',
    COMPOSE,
    'exec',
    '-T',
    '-e',
    `PGPASSWORD=${PG_PASSWORD}`,
    'postgres',
    'psql',
    '-v',
    'ON_ERROR_STOP=1',
    '-h',
    '127.0.0.1',
    '-p',
    '5432',
    '-U',
    PG_USER,
    '-d',
    PG_DB
  ],
  // Check over TCP: the official entrypoint's temporary init server only
  // listens on the Unix socket, so a socket probe can succeed too early.
  ready = async () =>
    (
      await $`docker compose --env-file ${ENV_FILE} -f ${COMPOSE} exec -T postgres pg_isready -h 127.0.0.1 -p 5432 -U ${PG_USER} -d ${PG_DB}`
        .nothrow()
        .quiet()
    ).exitCode === 0,
  query = async (sql) => {
    const result = await $`${psql_li} -tAc ${sql}`.nothrow().quiet()
    return [result.exitCode, result.stdout.trim(), result.stderr.trim()]
  },
  argv = yargs(hideBin(process.argv))
    .scriptName('up.js')
    .usage(
      'Build and start the PostgreSQL 19 reference instance.\n\nUsage: $0 [--no-build]'
    )
    .option('build', {
      type: 'boolean',
      default: true,
      describe: 'rebuild the image; use --no-build to reuse it'
    })
    .version(false)
    .strict()
    .help()
    .parseSync()

process.chdir(DIR)

await envLoad(ENV_FILE)

const PORT = process.env.PG_PORT

if (!PORT) die(`PG_PORT is not set; define it in ${ENV_FILE}`)

if ((await $`command -v docker`.nothrow().quiet()).exitCode !== 0)
  die('docker is not installed')
if ((await $`docker compose version`.nothrow().quiet()).exitCode !== 0)
  die('the docker compose plugin is not installed')

await mkdir(SOCKET_DIR, { recursive: true })
// The container runs as the postgres user; make the bind mount writable.
await chmod(SOCKET_DIR, 0o777)

if (argv.build)
  await $`docker compose --env-file ${ENV_FILE} -f ${COMPOSE} build`

log(`starting PostgreSQL 19 on 127.0.0.1:${PORT}`)
await $`docker compose --env-file ${ENV_FILE} -f ${COMPOSE} up -d --no-build`

let last_error = 'postgres did not report readiness'
for (let i = 0; i < WAIT_SEC; ++i) {
  if (await ready()) {
    const [code, out, err] = await query('SELECT 1')
    if (code === 0 && out === '1') {
      const [ext_code, ext_out, ext_err] = await query(
        "SELECT extversion FROM pg_extension WHERE extname = 'anydb_pgext'"
      )
      if (ext_code !== 0 || ext_out === '')
        die(`anydb_pgext is not installed: ${ext_err || 'no row'}`)
      if (!(await Bun.file(SOCKET_FILE).exists()))
        warn(`Unix socket ${SOCKET_FILE} is not visible on the host`)
      log(`PostgreSQL is ready with anydb_pgext ${ext_out}`)
      console.log(
        `  tcp         : postgres://${PG_USER}:${PG_PASSWORD}@127.0.0.1:${PORT}/${PG_DB}`
      )
      console.log(`  unix socket : ${SOCKET_FILE}`)
      process.exit(0)
    }
    last_error = err || `unexpected query result: ${out}`
  }
  await sleep(1000)
}

die(`postgres readiness check failed: ${last_error}`)
