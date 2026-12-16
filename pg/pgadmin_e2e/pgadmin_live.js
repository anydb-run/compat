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
  DEFAULT_HOST,
  DEFAULT_PASSWORD,
  daemonEnsure,
  daemonStop,
  freePort
} from '../../lib/daemon.js'
import { cfgBuild } from './db.js'
import { pgadminRun } from './pgadmin_spec.js'

/** Runs the live suite on a fresh or reused daemon. */
export const liveRun = async ({
  host = DEFAULT_HOST,
  port = freePort(host),
  password =
    process.env.ANYDB_POSTGRESQL_PASSWORD ??
    process.env.ANYDB_PASSWORD ??
    DEFAULT_PASSWORD,
  build = !existsSync(DEFAULT_BIN)
} = {}) => {
  const log_path = join(
      tmpdir(),
      `anydb-pgadmin-live-${process.pid}-${port}.log`
    ),
    ensured = await daemonEnsure({
      pd_endpoint_li: process.env.ANYDB_PD_ENDPOINT_LI,
      config: process.env.ANYDB_CONFIG,
      host,
      port,
      build,
      start: true,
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
      ANYDBD_USER: 'anydb',
      ANYDBD_PASSWORD: password,
      ANYDBD_DB: 'anydb'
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
  console.log(
    `pgadmin live: ${report.checks.length} checks passed (${report.elapsed_ms} ms)`
  )
  return 0
}

if (import.meta.main) process.exit(await main())
