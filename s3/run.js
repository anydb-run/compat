#!/usr/bin/env -S bun --no-env-file
// Builds anydbd when needed, then runs the S3 compatibility suite.
//
// Two deployment modes:
//
// - Local node: `bun s3/run.js` rebuilds `anydb_srv` and starts `anydbd` on
//   `--host:--port` with `--s3-enabled true`.
// - External instance: pass `--dsn` (or set `ANYDB_DSN`) for an already
//   running `anydbd` S3 endpoint (`http://...` or `s3://AK:SK@host:port`).
// - Manifest check only: `bun s3/run.js --scope manifest` verifies upstream
//   manifest coverage without starting a daemon.

import {
  DEFAULT_HOST,
  daemonCrashIn,
  daemonEnsure,
  daemonLogErrorLi,
  daemonLogOffset,
  daemonLogText,
  daemonSignalBind,
  daemonStop
} from '../lib/daemon.js'
import {
  DEFAULT_PORT,
  DEFAULT_REGION,
  SCOPE_LI,
  S3_ENGINE,
  configResolve,
  encodeRootS3AccessKey,
  extractS3AccessKeyFromLog,
  parse
} from './config.js'
import { runSuite } from './suite.js'

const help = () => {
  console.log(`S3 protocol compatibility suite

Local node: rebuilds anydbd and starts \`anydbd --s3-enabled true\`.
External instance: pass --dsn (http:// or s3://) for an already running S3 gateway.

Options:
  --dsn <dsn>         S3 endpoint URI (default: local anydbd on ${DEFAULT_HOST}:${DEFAULT_PORT})
  --host <host>       local listener host (default: ${DEFAULT_HOST})
  --port <port>       local listener port (default: ${DEFAULT_PORT})
  --access-key <ak>   S3 access key (also AWS_ACCESS_KEY_ID)
  --secret-key <sk>   S3 secret key (also AWS_SECRET_ACCESS_KEY / ANYDB_PASSWORD)
  --region <region>   SigV4 signing region (default: ${DEFAULT_REGION})
  --scope <name>      one of: ${SCOPE_LI.join(', ')} (default: all)
  --json              emit structured JSON report
  --bin <path>        anydbd binary (default: anydb/target/debug/anydbd)
  --config <dir>      anydbd directory containing node.nt (or ANYDB_CONFIG)
  --no-build          skip \`cargo build -p anydb_srv\`
  --no-start          connect to an already running local anydbd
  --help              show this help
`)
}

const main = async () => {
  const argv = parse()
  if (argv.help) {
    help()
    return 0
  }
  const cfg = configResolve(argv)
  if (cfg.scope === 'manifest') {
    await runSuite({
      endpoint: cfg.endpoint,
      access_key: cfg.access_key,
      secret_key: cfg.secret_key,
      region: cfg.region,
      scope: cfg.scope,
      json: cfg.json
    })
    return 0
  }

  let daemon = null
  const unbind = daemonSignalBind(() => daemon)
  try {
    const ensured = await daemonEnsure({
      engine: S3_ENGINE,
      config: cfg.config,
      host: cfg.host,
      port: cfg.port,
      bin: cfg.bin,
      build: cfg.build,
      start: cfg.start,
      password: cfg.password
    })
    daemon = ensured.daemon
    const log_offset = daemon ? daemonLogOffset(daemon.log_path) : 0
    let access_key = cfg.access_key
    if (!access_key && daemon?.log_path) {
      const log_text = await daemonLogText(daemon.log_path)
      access_key =
        extractS3AccessKeyFromLog(log_text) ?? encodeRootS3AccessKey(1n, 5)
    } else if (!access_key && !cfg.external) {
      access_key = encodeRootS3AccessKey(1n, 5)
    }

    const summary = await runSuite({
      endpoint: cfg.endpoint,
      access_key,
      secret_key: cfg.secret_key,
      region: cfg.region,
      scope: cfg.scope,
      json: cfg.json
    })

    if (daemon?.log_path) {
      const log_text = await daemonLogText(daemon.log_path, log_offset),
        crash = daemonCrashIn(log_text),
        error_li = await daemonLogErrorLi(daemon.log_path, log_offset)
      if (crash || error_li.length > 0) {
        const detail = crash
          ? [`panic/crash signature: ${crash}`, ...error_li]
          : error_li
        console.error('anydbd errors logged during S3 run:\n' + detail.join('\n'))
        return 1
      }
    }
    return summary.failed === 0 ? 0 : 1
  } catch (error) {
    console.error(error.message)
    return 1
  } finally {
    unbind()
    await daemonStop(daemon)
  }
}

if (import.meta.main) process.exit(await main())
