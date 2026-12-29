#!/usr/bin/env -S bun --no-env-file
// Multi-process / Docker / SSH chaos & handoff runner for P05 and UL1_05.

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { FAULT_SCENARIO_LI, runChaosDrill } from './chaos.js'
import { ClusterDriver, MODE_LI } from './driver.js'
import { hexToBytes, keyToHex, sha256Hex } from './ledger.js'
import { createClusterTopology, validateTopologySafety } from './topology.js'

const REPO_ANYDB_DIR = join(import.meta.dirname, '..', '..', 'anydb'),
  DEFAULT_ANYDBD_BIN = join(REPO_ANYDB_DIR, 'target', 'debug', 'anydbd'),
  DEFAULT_COMPACT_BIN = join(
    REPO_ANYDB_DIR,
    'compact',
    'target',
    'debug',
    'anydb-compactd'
  ),
  FALLBACK_COMPACT_BIN = join(
    REPO_ANYDB_DIR,
    'target',
    'debug',
    'anydb-compactd'
  ),
  DEFAULT_CLI_BIN = join(REPO_ANYDB_DIR, 'target', 'debug', 'anydb')

// Resolves default anydb-compactd binary path, preferring the independent compact workspace output.
export const resolveDefaultCompactBin = (existsFn = existsSync) =>
  !existsFn(DEFAULT_COMPACT_BIN) && existsFn(FALLBACK_COMPACT_BIN)
    ? FALLBACK_COMPACT_BIN
    : DEFAULT_COMPACT_BIN

const parsePositiveInt = (name, raw) => {
  const num = Number(raw)
  if (!Number.isInteger(num) || num < 1) {
    throw new Error(`--${name} must be a positive integer, got ${raw}`)
  }
  return num
}

const parseNonNegativeInt = (name, raw) => {
  const num = Number(raw)
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`--${name} must be a non-negative integer, got ${raw}`)
  }
  return num
}

// Parses CLI flags and environment defaults without side effects.
export const parseCliArgs = (
  argv = Bun.argv.slice(2),
  env = process.env,
  existsFn = existsSync
) => {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      mode: { type: 'string', default: 'local' },
      nodes: { type: 'string', default: '3' },
      compactors: { type: 'string', default: '1' },
      rounds: { type: 'string', default: '100' },
      seed: { type: 'string', default: String(0x51a7_c0de) },
      bin: { type: 'string', default: env.ANYDBD_BIN ?? DEFAULT_ANYDBD_BIN },
      'compact-bin': {
        type: 'string',
        default: env.ANYDB_COMPACTD_BIN ?? resolveDefaultCompactBin(existsFn)
      },
      'cli-bin': {
        type: 'string',
        default: env.ANYDB_CLI_BIN ?? DEFAULT_CLI_BIN
      },
      'admin-token': {
        type: 'string',
        default: env.ANYDB_ADMIN_TOKEN ?? 'cluster-chaos-admin-token'
      },
      'docker-image': {
        type: 'string',
        default: env.ANYDB_CHAOS_IMAGE ?? 'anydb/chaos:latest'
      },
      'require-independent-domains': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false }
    }
  })

  if (!MODE_LI.includes(values.mode)) {
    throw new Error(
      `--mode must be one of ${MODE_LI.join(', ')}, got ${values.mode}`
    )
  }

  return {
    mode: values.mode,
    nodes: parsePositiveInt('nodes', values.nodes),
    compactors: parseNonNegativeInt('compactors', values.compactors),
    rounds: parsePositiveInt('rounds', values.rounds),
    seed: Number(values.seed) >>> 0,
    bin: values.bin,
    compactBin: values['compact-bin'],
    cliBin: values['cli-bin'],
    adminToken: values['admin-token'],
    dockerImage: values['docker-image'],
    requireIndependentDomains: values['require-independent-domains'],
    json: values.json,
    help: values.help
  }
}

// SQL-over-PG-wire data plane backed by `anydb` CLI inside an isolated table,
// preserving binary/NUL keys via canonical lowercase hex encoding.
export const createPgCliDataPlane = (driver) => {
  const table = `chaos_ledger_${driver.topology.keyspacePrefix}`,
    applied = []
  let active_gen = 1

  const execSql = (nodeId, sql) => {
    const spec = driver.getSpec(nodeId),
      res = driver.execSyncFn(
        [
          driver.anydbCliBin,
          '--host',
          spec.bindIp,
          '--port',
          String(spec.pgPort),
          '--no-tls',
          '--user',
          'anydb',
          '--database',
          'anydb',
          '--format',
          'csv',
          'shell',
          '-c',
          sql
        ],
        {
          env: {
            ...process.env,
            PGPASSWORD:
              driver.pgPassword ??
              process.env.ANYDB_POSTGRESQL_PASSWORD ??
              'secret'
          }
        }
      )
    if (res.exitCode !== 0) {
      throw new Error(
        `anydb CLI failed on node ${nodeId}: ${res.stderr?.toString() ?? ''}`
      )
    }
    return (res.stdout?.toString() ?? '').trim()
  }

  return {
    async init() {
      const node = driver.topology.nodes[0]
      execSql(
        node.nodeId,
        `CREATE TABLE IF NOT EXISTS ${table} (k TEXT PRIMARY KEY, v TEXT NOT NULL, gen BIGINT NOT NULL)`
      )
    },
    async advanceOwner({ generation }) {
      active_gen = generation
    },
    async write({ entryNodeId, op, key, value, expected, hasExpected, generation, seq }) {
      if (generation < active_gen) {
        return { ok: false, fenced: true, reason: 'fenced_stale_generation' }
      }
      const k_hex = keyToHex(key),
        v_hex = value === null ? '' : keyToHex(value)
      if (op === 'cas') {
        if (!hasExpected || expected === null) {
          const out = execSql(
            entryNodeId,
            `INSERT INTO ${table}(k, v, gen) VALUES ('${k_hex}', '${v_hex}', ${generation}) ON CONFLICT (k) DO NOTHING RETURNING k`
          )
          if (!out.includes(k_hex)) {
            return { ok: false, fenced: false, reason: 'cas_mismatch' }
          }
        } else {
          const e_hex = keyToHex(expected),
            out = execSql(
              entryNodeId,
              `UPDATE ${table} SET v='${v_hex}', gen=${generation} WHERE k='${k_hex}' AND v='${e_hex}' RETURNING k`
            )
          if (!out.includes(k_hex)) {
            return { ok: false, fenced: false, reason: 'cas_mismatch' }
          }
        }
      } else {
        execSql(
          entryNodeId,
          `INSERT INTO ${table}(k, v, gen) VALUES ('${k_hex}', '${v_hex}', ${generation}) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v, gen=EXCLUDED.gen`
        )
      }
      applied.push(seq)
      return { ok: true, generation, commitWatermark: seq, ackPosition: seq }
    },
    async readPoint({ entryNodeId, key }) {
      const k_hex = keyToHex(key),
        out = execSql(
          entryNodeId,
          `SELECT v FROM ${table} WHERE k='${k_hex}'`
        ),
        lines = out.split('\n').filter(Boolean)
      if (lines.length <= 1) return { present: false, value: null }
      return { present: true, value: hexToBytes(lines[lines.length - 1]) }
    },
    async scanPrefix({ entryNodeId, prefix }) {
      const p_hex = keyToHex(prefix),
        out = execSql(
          entryNodeId,
          `SELECT k, v FROM ${table} WHERE k LIKE '${p_hex}%' ORDER BY k ASC`
        ),
        lines = out.split('\n').filter(Boolean).slice(1)
      return lines.map((line) => {
        const [k_hex, v_hex] = line.split(',')
        return { key: hexToBytes(k_hex), value: hexToBytes(v_hex) }
      })
    },
    async putObject({ entryNodeId, id, payload }) {
      const k_hex = `obj_${id}`,
        v_hex = keyToHex(payload)
      execSql(
        entryNodeId,
        `INSERT INTO ${table}(k, v, gen) VALUES ('${k_hex}', '${v_hex}', ${active_gen}) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v`
      )
    },
    async readObjectDigest({ entryNodeId, id }) {
      const k_hex = `obj_${id}`,
        out = execSql(
          entryNodeId,
          `SELECT v FROM ${table} WHERE k='${k_hex}'`
        ),
        lines = out.split('\n').filter(Boolean)
      if (lines.length <= 1) return null
      const bytes = hexToBytes(lines[lines.length - 1])
      return { sha256: sha256Hex(bytes), size: bytes.length }
    },
    appliedSeqs: () => [...applied]
  }
}

const printHelp = () => {
  console.log(`AnyDB multi-node chaos and handoff drill (P05 / UL1_05)

Options:
  --mode <local|docker|ssh>          execution mode (default: local)
  --nodes <count>                    anydbd voter/data node count (default: 3)
  --compactors <count>               anydb-compactd count (default: 1)
  --rounds <count>                   rounds per fault scenario (default: 100)
  --seed <int>                       PRNG seed
  --bin <path>                       anydbd binary path
  --compact-bin <path>               anydb-compactd binary path
  --cli-bin <path>                   anydb CLI binary path
  --admin-token <token>              Bearer token for /api/v1/witness/*
  --docker-image <image>             chaos image in docker mode
  --require-independent-domains      fail if nodes share a physical host
  --json                             emit JSON report
  --help                             show this help

Fault scenarios: ${FAULT_SCENARIO_LI.join(', ')}`)
}

// Runs the CLI workflow and guarantees temporary topology/process cleanup on any failure.
export const runCli = async (argv = Bun.argv.slice(2), deps = {}) => {
  const cfg = parseCliArgs(argv, deps.env ?? process.env)
  if (cfg.help) {
    printHelp()
    return 0
  }

  const topology = (deps.createTopology ?? createClusterTopology)({
    nodeCount: cfg.nodes,
    compactorCount: cfg.compactors,
    writeFiles: true
  })
  deps.onTopology?.(topology)

  let driver = null
  try {
    validateTopologySafety(topology, {
      requireIndependentDomains: cfg.requireIndependentDomains
    })

    driver = new ClusterDriver({
      topology,
      mode: cfg.mode,
      bin: cfg.bin,
      compactBin: cfg.compactBin,
      anydbCliBin: cfg.cliBin,
      adminToken: cfg.adminToken,
      dockerImage: cfg.dockerImage,
      ...deps.driverOptions
    })
    const dp = (deps.createDataPlane ?? createPgCliDataPlane)(driver)
    driver.dataPlane = dp

    await driver.startAll({ waitReady: true })
    await dp.init()
    const outcome = await runChaosDrill({
      driver,
      roundsPerFault: cfg.rounds,
      seed: cfg.seed
    })
    if (cfg.json) {
      console.log(JSON.stringify(outcome.report, null, 2))
    } else {
      console.log(
        `chaos drill passed: ${outcome.report.ledger.stats.acked_ops} acked ops, ` +
          `${outcome.report.rejoins.length} rejoins, ` +
          `p99=${outcome.report.ledger.stats.latency_ns.p99}ns`
      )
    }
    return 0
  } finally {
    if (driver) await driver.cleanup()
    else topology.cleanup()
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await runCli()
  } catch (err) {
    console.error(err?.message ?? err)
    process.exitCode = 1
  }
}
