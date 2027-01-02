#!/usr/bin/env -S bun --no-env-file
// Multi-process / Docker / SSH chaos & handoff runner for P05 and UL1_05.

import { existsSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { defaultWhich } from '../lib/daemon.js'
import {
  assertLocalBinExists,
  resolveDefaultAnydbdBin,
  resolveDefaultBin,
  resolveDefaultCliBin,
  resolveDefaultCompactBin
} from './binResolve.js'
import { FAULT_SCENARIO_LI, runChaosDrill } from './chaos.js'
import { createPgCliDataPlane } from './dataPlane.js'
import { ClusterDriver, MODE_LI } from './driver.js'
import { createClusterTopology, validateTopologySafety } from './topology.js'

export {
  assertLocalBinExists,
  createPgCliDataPlane,
  resolveDefaultAnydbdBin,
  resolveDefaultBin,
  resolveDefaultCliBin,
  resolveDefaultCompactBin
}

const parsePositiveInt = (name, raw) => {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(`--${name} must be a positive integer, got ${JSON.stringify(raw)}`)
  }
  const num = Number(raw)
  if (!Number.isInteger(num) || num < 1) {
    throw new Error(`--${name} must be a positive integer, got ${raw}`)
  }
  return num
}

const parseNonNegativeInt = (name, raw) => {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(`--${name} must be a non-negative integer, got ${JSON.stringify(raw)}`)
  }
  const num = Number(raw)
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`--${name} must be a non-negative integer, got ${raw}`)
  }
  return num
}

const parseCsvItems = (name, raw) => {
  const text = String(raw).trim()
  if (!text) {
    throw new Error(`--${name} must be a non-empty comma-separated list`)
  }
  const items = String(raw)
    .split(',')
    .map((item) => item.trim())
  if (items.some((item) => item.length === 0)) {
    throw new Error(`--${name} contains an empty entry`)
  }
  return items
}

const parseHostsArg = (raw, count, { flagName = 'hosts', countFlagName = 'nodes' } = {}) => {
  if (raw === undefined) return null
  if (count === 0) {
    throw new Error(`--${flagName} cannot be set when --${countFlagName} is 0`)
  }
  const items = parseCsvItems(flagName, raw)
  if (items.length !== count) {
    throw new Error(
      `--${flagName} count (${items.length}) must match --${countFlagName} (${count})`
    )
  }
  return items.map((item) => {
    const eq = item.indexOf('=')
    if (eq < 0) return { bindIp: item, hostId: null }
    const hostId = item.slice(0, eq).trim(),
      bindIp = item.slice(eq + 1).trim()
    if (!hostId || !bindIp) {
      throw new Error(`--${flagName} entry ${JSON.stringify(item)} must be hostId=bindIp`)
    }
    return { hostId, bindIp }
  })
}

const parseSshTargetsArg = (
  raw,
  hosts,
  count,
  { flagName = 'ssh-targets', hostsFlagName = 'hosts', countFlagName = 'nodes' } = {}
) => {
  if (raw === undefined) return {}
  const items = parseCsvItems(flagName, raw),
    has_keyed = items.some((item) => item.includes('=')),
    has_positional = items.some((item) => !item.includes('='))
  if (has_keyed && has_positional) {
    throw new Error(`--${flagName} cannot mix key=target entries with positional targets`)
  }
  const out = {}
  if (has_keyed) {
    for (const item of items) {
      const eq = item.indexOf('='),
        key = item.slice(0, eq).trim(),
        target = item.slice(eq + 1).trim()
      if (!key || !target) {
        throw new Error(`--${flagName} entry ${JSON.stringify(item)} must be host=user@target`)
      }
      out[key] = target
    }
    return out
  }
  if (hosts) {
    if (items.length !== count) {
      throw new Error(
        `--${flagName} count (${items.length}) must match --${countFlagName} (${count})`
      )
    }
    for (let idx = 0; idx < items.length; ++idx) {
      const spec = hosts[idx]
      out[spec.hostId ?? spec.bindIp] = items[idx]
    }
    return out
  }
  if (count === 1 && items.length === 1) {
    out['127.0.0.1'] = items[0]
    return out
  }
  throw new Error(
    `--${flagName} positional list requires --${hostsFlagName} (or use host=user@target mapping)`
  )
}

// Parses CLI flags and environment defaults without side effects.
export const parseCliArgs = (
  argv = Bun.argv.slice(2),
  env = process.env,
  existsFn = existsSync,
  whichFn = defaultWhich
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
      bin: {
        type: 'string',
        default: env.ANYDBD_BIN ?? resolveDefaultAnydbdBin(existsFn, env, whichFn)
      },
      'compact-bin': {
        type: 'string',
        default: env.ANYDB_COMPACTD_BIN ?? resolveDefaultCompactBin(existsFn, env, whichFn)
      },
      'cli-bin': {
        type: 'string',
        default: env.ANYDB_CLI_BIN ?? resolveDefaultCliBin(existsFn, env, whichFn)
      },
      'admin-token': { type: 'string' },
      'docker-image': {
        type: 'string',
        default: env.ANYDB_CHAOS_IMAGE ?? 'anydb/chaos:latest'
      },
      hosts: { type: 'string' },
      'ssh-targets': { type: 'string' },
      'compactor-hosts': { type: 'string' },
      'compactor-ssh-targets': { type: 'string' },
      'require-independent-domains': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false }
    }
  })

  if (!MODE_LI.includes(values.mode)) {
    throw new Error(`--mode must be one of ${MODE_LI.join(', ')}, got ${values.mode}`)
  }
  if (values['admin-token'] !== undefined && !values['admin-token'].startsWith('adb1.')) {
    throw new Error('--admin-token must be a pre-minted adb1.* token')
  }

  const nodes = parsePositiveInt('nodes', values.nodes),
    compactors = parseNonNegativeInt('compactors', values.compactors),
    rounds = parsePositiveInt('rounds', values.rounds),
    seed = parseNonNegativeInt('seed', values.seed) >>> 0,
    hosts = parseHostsArg(values.hosts ?? env.ANYDB_CLUSTER_HOSTS, nodes),
    sshTargets = parseSshTargetsArg(values['ssh-targets'] ?? env.ANYDB_SSH_TARGETS, hosts, nodes),
    compactorHosts = parseHostsArg(
      values['compactor-hosts'] ?? env.ANYDB_COMPACTOR_HOSTS,
      compactors,
      { flagName: 'compactor-hosts', countFlagName: 'compactors' }
    ),
    compactorSshTargets = parseSshTargetsArg(
      values['compactor-ssh-targets'] ?? env.ANYDB_COMPACTOR_SSH_TARGETS,
      compactorHosts,
      compactors,
      {
        flagName: 'compactor-ssh-targets',
        hostsFlagName: 'compactor-hosts',
        countFlagName: 'compactors'
      }
    )

  return {
    mode: values.mode,
    nodes,
    compactors,
    rounds,
    seed,
    bin: values.bin,
    compactBin: values['compact-bin'],
    cliBin: values['cli-bin'],
    adminToken: values['admin-token'] ?? null,
    dockerImage: values['docker-image'],
    hosts,
    sshTargets,
    compactorHosts,
    compactorSshTargets,
    requireIndependentDomains: values['require-independent-domains'],
    json: values.json,
    help: values.help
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
  --admin-token <token>              optional pre-minted adb1.* Bearer token for /api/v1/witness/*
  --docker-image <image>             chaos image in docker mode
  --hosts <h1,h2,...>                node bind hosts (bindIp or hostId=bindIp; count must match --nodes)
  --ssh-targets <t1,t2,...>          SSH targets in ssh mode (positional matching --hosts, or host=user@target)
  --compactor-hosts <h1,...>         compactor bind hosts (bindIp or hostId=bindIp; count must match --compactors)
  --compactor-ssh-targets <t1,...>   compactor SSH targets in ssh mode (positional matching --compactor-hosts, or host=user@target)
  --require-independent-domains      fail if nodes share a physical host
  --json                             emit JSON report
  --help                             show this help

Fault scenarios: ${FAULT_SCENARIO_LI.join(', ')}`)
}

// Runs the CLI workflow and guarantees temporary topology/process cleanup on any failure.
export const runCli = async (argv = Bun.argv.slice(2), deps = {}) => {
  const env = deps.env ?? process.env,
    existsFn = deps.existsFn ?? existsSync,
    whichFn = deps.whichFn ?? defaultWhich,
    cfg = parseCliArgs(argv, env, existsFn, whichFn)
  if (cfg.help) {
    printHelp()
    return 0
  }

  const topology = (deps.createTopology ?? createClusterTopology)({
    nodeCount: cfg.nodes,
    compactorCount: cfg.compactors,
    ...(cfg.hosts ? { hosts: cfg.hosts } : {}),
    ...(cfg.compactorHosts?.length ? { compactorHosts: cfg.compactorHosts } : {}),
    writeFiles: true
  })
  deps.onTopology?.(topology)

  let driver = null
  try {
    validateTopologySafety(topology, {
      requireIndependentDomains: cfg.requireIndependentDomains
    })
    if (cfg.mode === 'local' && !deps.driverOptions?.spawnFn) {
      assertLocalBinExists(cfg.bin, 'anydbd', 'ANYDBD_BIN', existsFn, env, whichFn)
      if (cfg.compactors > 0) {
        assertLocalBinExists(
          cfg.compactBin,
          'anydb-compactd',
          'ANYDB_COMPACTD_BIN',
          existsFn,
          env,
          whichFn
        )
      }
    }

    driver = new ClusterDriver({
      topology,
      mode: cfg.mode,
      bin: cfg.bin,
      compactBin: cfg.compactBin,
      anydbCliBin: cfg.cliBin,
      adminToken: cfg.adminToken,
      dockerImage: cfg.dockerImage,
      sshTargets: cfg.sshTargets,
      compactorSshTargets: cfg.compactorSshTargets,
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
