#!/usr/bin/env -S bun --no-env-file
// Live direct pgAdmin suite.
//
// Kept out of `bun test`: this script builds and starts a real anydbd on an
// ephemeral port, then runs the catalog, explain and subscription checks.

import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_BIN,
  DEFAULT_DB,
  DEFAULT_HOST,
  DEFAULT_PASSWORD,
  DEFAULT_USER,
  cleanEnvText,
  daemonEnsure,
  daemonStop,
  freePort,
  resolveDefaultBin
} from '../../lib/daemon.js'
import { cfgBuild } from './db.js'
import { pgadminRun } from './pgadmin_spec.js'

/** Runs the live suite on a fresh or reused daemon. */
export const liveRun = async ({
  host = DEFAULT_HOST,
  port = freePort(host),
  user = process.env.ANYDB_INIT_USER ?? DEFAULT_USER,
  password = process.env.ANYDB_PG_PASSWORD ??
    process.env.ANYDB_POSTGRESQL_PASSWORD ??
    process.env.ANYDB_INIT_PASSWORD ??
    process.env.ANYDB_PASSWORD ??
    DEFAULT_PASSWORD,
  database = process.env.ANYDBD_DB ?? DEFAULT_DB,
  bin = cleanEnvText(process.env.ANYDBD_BIN) ??
    resolveDefaultBin('anydbd', existsSync, process.env, undefined, { fallback: DEFAULT_BIN }),
  build = !existsSync(bin)
} = {}) => {
  const log_path = join(tmpdir(), `anydb-pgadmin-live-${process.pid}-${port}.log`),
    ensured = await daemonEnsure({
      config: cleanEnvText(process.env.ANYDB_CONFIG) ?? cleanEnvText(process.env.ANYDB_CONF_DIR),
      host,
      port,
      bin,
      build,
      start: true,
      user,
      password,
      log_path
    })
  try {
    const cfg = cfgBuild({
      ...process.env,
      ANYDB_DSN: '',
      ANYDBD_KIND: 'host',
      ANYDBD_HOST: host,
      ANYDBD_PORT: String(port),
      ANYDBD_USER: user,
      ANYDBD_PASSWORD: password,
      ANYDBD_DB: database
    })
    cfg.admin.log_file = ensured.log_path
    cfg.admin.log_offset = 0
    return await pgadminRun(cfg)
  } finally {
    await daemonStop(ensured.daemon)
  }
}

const main = async () => {
  const report = await liveRun()
  if (!report.ok) {
    console.error(
      report.error ??
        report.checks
          .filter((item) => !item.ok)
          .map((item) => `${item.id}: ${item.detail}`)
          .join('\n')
    )
    return 1
  }
  console.log(`pgadmin live: ${report.checks.length} checks passed (${report.elapsed_ms} ms)`)
  return 0
}

if (import.meta.main) process.exit(await main())
