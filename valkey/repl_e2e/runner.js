#!/usr/bin/env -S bun --no-env-file
// Headless bidirectional PSYNC2 replication E2E.
//
// The suite starts a standalone `anydbd` and a stock
// `valkey/valkey:9.2.2` container, then drives both directions:
//
//   outbound: anydbd primary -> valkey-server replica
//   inbound : valkey-server primary -> anydbd replica (REPLICAOF)
//
// A missing Docker daemon, missing image or rejected handshake fails the run;
// nothing is skipped. Every container is removed on exit, including on a signal.

import { parseArgs } from 'node:util'
import { daemonEnsure, daemonSignalBind, daemonStop, freePort, sleep } from '../../lib/daemon.js'
import {
  CFG_ANNOUNCE_HOST,
  CFG_ANYDB_PORT,
  CFG_BUILD,
  CFG_CONFIG,
  CFG_DSN,
  CFG_EXTERNAL,
  CFG_HOST,
  CFG_JSON,
  CFG_PASSWORD,
  CFG_REPLICA_PEER_HOST,
  CFG_VALKEY_PORT,
  CONTAINER_PRIMARY,
  CONTAINER_REPLICA,
  VALKEY_IMAGE,
  cfgResolve
} from './config.js'
import {
  containerCleanup,
  containerLog,
  containerRemove,
  containerStart,
  prerequisiteCheck,
  waitTcp
} from './docker.js'
import { respConnect, infoMap, respText } from './resp.js'

const CONTAINER_LI = [CONTAINER_PRIMARY, CONTAINER_REPLICA],
  BIN_KEY = Buffer.from([0x00, 0xff, 0x10]),
  BIN_VALUE = Buffer.from([0x00, 0xff, 0x7f, 0x00]),
  LINK_TIMEOUT_MS = 30_000,
  CATCHUP_TIMEOUT_MS = 20_000,
  POLL_STEP_MS = 100,
  ZERO_REPL_ID = /^0{40}$/,
  REPL_ID_RE = /^[0-9a-f]{40}$/,
  HELP = `anydb bidirectional PSYNC2 replication E2E

Options:
  --host <host>               anydbd host (default 127.0.0.1)
  --port <port>               anydbd valkey listener port (default a free port)
  --repl-port <port>          valkey-server port (default a free port)
  --announce-host <host>      host/IP remote anydbd uses to reach valkey-server (default --host)
  --replica-peer-host <host>  host/IP valkey-server replica uses to reach anydbd (default --host)
  --config <dir>              anydbd directory containing node.nt (or ANYDB_CONFIG)
  --dsn <dsn>                 external anydbd; skips build and start
  --password <pass>           anydbd valkey password
  --bin <path>                anydbd binary
  --no-build                  reuse the existing anydbd binary
  --json                      print the report as JSON
  --help                      show this text
`

// Parses the command line before any Docker probe runs.
export const optionParse = (arg_li = Bun.argv.slice(2)) => {
  const { values } = parseArgs({
    args: arg_li,
    options: {
      host: { type: 'string' },
      port: { type: 'string' },
      'repl-port': { type: 'string' },
      'announce-host': { type: 'string' },
      'replica-peer-host': { type: 'string' },
      config: { type: 'string' },
      dsn: { type: 'string' },
      password: { type: 'string' },
      bin: { type: 'string' },
      'no-build': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false }
    },
    strict: true
  })
  return values
}

// Emits a step trace only when the operator asks for it.
const debugLog = process.env.REPL_E2E_DEBUG === undefined ? () => {} : console.log

// Appends one check and returns its verdict.
const checkAdd = (check_li, id, ok, detail = '') => {
  check_li.push([id, ok, detail])
  return ok
}

// Polls `probe` until it returns true or the deadline expires.
const waitUntil = async (probe, timeout_ms = CATCHUP_TIMEOUT_MS) => {
  const deadline = Date.now() + timeout_ms
  for (;;) {
    if (await probe()) return true
    if (Date.now() >= deadline) return false
    await sleep(POLL_STEP_MS)
  }
}

// Connects with a bounded retry, because the daemon may accept the TCP port
// slightly before its org bootstrap can verify the first AUTH.
const connectRetry = async (host, port, password, timeout_ms = 10_000) => {
  const deadline = Date.now() + timeout_ms
  for (;;) {
    try {
      return await respConnect(host, port, password)
    } catch (error) {
      if (Date.now() >= deadline) throw error
      await sleep(POLL_STEP_MS)
    }
  }
}

// Issues one command through a connected command function.
const call = (command, arg_li) => command(arg_li)

// Reads one `INFO` field of one section.
const infoField = async (command, section, field) => {
  const map = infoMap(await call(command, ['INFO', section]))
  return map.get(field)
}

// Returns the logical key count.
const dbSize = async (command) => Number(await call(command, ['DBSIZE']))

// Compares two decoded bulk values, treating a missing key as null.
const valueEq = (left, right) =>
  left === null || right === null
    ? left === right
    : Buffer.isBuffer(left) && Buffer.isBuffer(right)
      ? left.equals(right)
      : left === right

// Seeds a representative value set, including a binary key and payload.
const seedData = async (client) => {
  await call(client, ['FLUSHALL'])
  await call(client, ['SET', 'repl:str', 'hello'])
  await call(client, ['SET', BIN_KEY, BIN_VALUE])
  await call(client, ['HSET', 'repl:hash', 'f1', 'v1', 'f2', 'v2'])
  await call(client, ['RPUSH', 'repl:list', 'a', 'b', 'c'])
  await call(client, ['SADD', 'repl:set', 'm1', 'm2'])
  await call(client, ['ZADD', 'repl:zset', '1', 'one', '2', 'two'])
  await call(client, ['XADD', 'repl:stream', '*', 'f', 'v'])
}

// Verifies that the replica exposes the same sampled values as the primary.
const sampleCheck = async (primary, replica, check_li, label) => {
  const pair_li = [
    ['string', ['GET', 'repl:str']],
    ['binary', ['GET', BIN_KEY]],
    ['hash', ['HGET', 'repl:hash', 'f2']],
    ['list', ['LRANGE', 'repl:list', '0', '-1']],
    ['set', ['SISMEMBER', 'repl:set', 'm2']],
    ['zset', ['ZSCORE', 'repl:zset', 'two']],
    ['stream', ['XLEN', 'repl:stream']]
  ]
  for (const [name, arg_li] of pair_li) {
    const expected = await call(primary, arg_li),
      actual = await call(replica, arg_li)
    checkAdd(
      check_li,
      `${label}:${name}`,
      valueEq(expected, actual),
      `${respText(expected)} vs ${respText(actual)}`
    )
  }
}

// Verifies the replica reached the primary key count and every sampled value.
const consistencyCheck = async (primary, replica, check_li, label) => {
  const expected = await dbSize(primary)
  const reached = await waitUntil(async () => (await dbSize(replica)) === expected)
  checkAdd(
    check_li,
    `${label}:dbsize`,
    reached,
    `expected ${expected}, got ${await dbSize(replica)}`
  )
  await sampleCheck(primary, replica, check_li, label)
}

// Reads one replica line of `INFO replication` from the primary side.
const replicaLine = async (primary) => {
  const map = infoMap(await call(primary, ['INFO', 'replication']))
  return [Number(map.get('connected_slaves') ?? 0), map.get('slave0') ?? '']
}

// Extracts the `offset=` field of a `slave0:` line.
const ackOffset = (line) => {
  const match = /(?:^|,)offset=(\d+)/.exec(line)
  return match === null ? 0 : Number(match[1])
}

// Returns the last non-empty log lines of one container for failure detail.
const containerLogTail = (name, line_cnt = 3) =>
  containerLog(name).split('\n').filter(Boolean).slice(-line_cnt).join(' | ')

// Starts one valkey-server container with host networking and no persistence.
const valkeyStart = (name, bind_host, port, extra_arg_li) =>
  containerStart(name, VALKEY_IMAGE, [
    '--port',
    String(port),
    '--bind',
    bind_host,
    '--protected-mode',
    'no',
    '--save',
    '',
    '--appendonly',
    'no',
    '--dir',
    '/tmp',
    ...extra_arg_li
  ])

// Resolves local bind vs remote peer addresses for single-host and cross-host runs.
const peerHosts = (cfg) => {
  const host = cfg[CFG_HOST],
    announce_host = cfg[CFG_ANNOUNCE_HOST] ?? host,
    replica_peer_host = cfg[CFG_REPLICA_PEER_HOST] ?? host,
    cross_host = announce_host !== host || replica_peer_host !== host
  return {
    host,
    announce_host,
    replica_peer_host,
    cross_host,
    valkey_bind: cross_host ? '0.0.0.0' : host,
    valkey_connect: cross_host ? announce_host : host
  }
}

// Direction one: anydbd primary -> stock valkey-server replica.
const directionOutbound = async (cfg, check_li) => {
  const anydb_port = cfg[CFG_ANYDB_PORT],
    valkey_port = cfg[CFG_VALKEY_PORT],
    password = cfg[CFG_PASSWORD],
    { host, announce_host, replica_peer_host, cross_host, valkey_bind, valkey_connect } =
      peerHosts(cfg)
  const [primary_cmd, primary_close] = await connectRetry(host, anydb_port, password)
  debugLog('outbound: connected anydbd')
  let replica = null
  try {
    debugLog('outbound: seed anydbd')
    await seedData(primary_cmd)
    const seeded = await dbSize(primary_cmd)
    checkAdd(check_li, 'outbound:seed', seeded > 0, `DBSIZE=${seeded}`)

    debugLog('outbound: start valkey replica')
    valkeyStart(CONTAINER_REPLICA, valkey_bind, valkey_port, [
      '--replicaof',
      replica_peer_host,
      String(anydb_port),
      '--primaryauth',
      password,
      ...(cross_host
        ? ['--replica-announce-ip', announce_host, '--replica-announce-port', String(valkey_port)]
        : [])
    ])
    if (!(await waitTcp(valkey_connect, valkey_port)))
      throw new Error(`valkey replica on ${valkey_connect}:${valkey_port} did not start`)
    replica = await connectRetry(valkey_connect, valkey_port, undefined)
    const [replica_cmd, replica_close] = replica

    const linked = await waitUntil(
      async () => (await infoField(replica_cmd, 'replication', 'master_link_status')) === 'up',
      LINK_TIMEOUT_MS
    )
    checkAdd(check_li, 'outbound:link', linked, linked ? '' : containerLogTail(CONTAINER_REPLICA))
    // Every later check needs an online link; a down link is the root cause and
    // the remaining probes would only restate it.
    if (!linked) return
    const repl_id = await infoField(replica_cmd, 'replication', 'master_replid')
    checkAdd(
      check_li,
      'outbound:fullresync-id',
      repl_id !== undefined && REPL_ID_RE.test(repl_id) && !ZERO_REPL_ID.test(repl_id),
      repl_id
    )
    checkAdd(
      check_li,
      'outbound:sync-done',
      (await infoField(replica_cmd, 'replication', 'master_sync_in_progress')) === '0'
    )
    checkAdd(
      check_li,
      'outbound:snapshot-log',
      containerLog(CONTAINER_REPLICA).includes('Full resync')
    )
    await consistencyCheck(primary_cmd, replica_cmd, check_li, 'outbound')

    // Incremental stream after the snapshot completed.
    await call(primary_cmd, ['SET', 'repl:inc', '1'])
    const inc_reached = await waitUntil(async () =>
      valueEq(await call(replica_cmd, ['GET', 'repl:inc']), Buffer.from('1'))
    )
    checkAdd(check_li, 'outbound:incremental', inc_reached)

    // REPLCONF ACK: the primary must observe the replica acknowledgement.
    const [slave_cnt, slave_line] = await replicaLine(primary_cmd)
    checkAdd(
      check_li,
      'outbound:ack',
      slave_cnt >= 1 && ackOffset(slave_line) > 0,
      `connected_slaves=${slave_cnt} ${slave_line}`
    )

    // A write pause followed by a burst must catch up.
    for (let index = 0; index < 40; ++index)
      await call(primary_cmd, ['SET', `repl:pause:${index}`, String(index)])
    await sleep(300)
    for (let index = 40; index < 80; ++index)
      await call(primary_cmd, ['SET', `repl:pause:${index}`, String(index)])
    const caught_up = await waitUntil(
      async () => (await dbSize(replica_cmd)) === (await dbSize(primary_cmd))
    )
    checkAdd(check_li, 'outbound:catch-up', caught_up)

    // Reconnect: a partial resync resumes from the cached offset.
    await call(replica_cmd, ['REPLICAOF', 'NO', 'ONE'])
    await call(primary_cmd, ['SET', 'repl:after-drop', '1'])
    await call(replica_cmd, ['REPLICAOF', replica_peer_host, String(anydb_port)])
    const resumed = await waitUntil(
      async () => (await infoField(replica_cmd, 'replication', 'master_link_status')) === 'up'
    )
    checkAdd(check_li, 'outbound:reconnect', resumed)
    checkAdd(
      check_li,
      'outbound:partial-resync',
      containerLog(CONTAINER_REPLICA).includes('Successful partial resynchronization with primary')
    )
    await consistencyCheck(primary_cmd, replica_cmd, check_li, 'outbound:resume')
    replica_close()
    replica = null
  } finally {
    if (replica !== null) replica[1]()
    primary_close()
    // The inbound direction reuses the same host port, so the replica must be
    // fully removed before the next container binds it.
    containerRemove(CONTAINER_REPLICA)
  }
}

// Direction two: stock valkey-server primary -> anydbd REPLICAOF replica.
const directionInbound = async (cfg, check_li) => {
  const anydb_port = cfg[CFG_ANYDB_PORT],
    valkey_port = cfg[CFG_VALKEY_PORT],
    password = cfg[CFG_PASSWORD],
    { host, announce_host, valkey_bind, valkey_connect } = peerHosts(cfg)
  valkeyStart(CONTAINER_PRIMARY, valkey_bind, valkey_port, [])
  if (!(await waitTcp(valkey_connect, valkey_port)))
    throw new Error(`valkey primary on ${valkey_connect}:${valkey_port} did not start`)
  const [primary_cmd, primary_close] = await connectRetry(valkey_connect, valkey_port, undefined)
  try {
    const [replica_cmd, replica_close] = await connectRetry(host, anydb_port, password)
    try {
      await seedData(primary_cmd)
      // Reset the local org before attaching the upstream link.
      await call(replica_cmd, ['FLUSHALL'])
      const accepted = await call(replica_cmd, ['REPLICAOF', announce_host, String(valkey_port)])
      checkAdd(check_li, 'inbound:fullresync', respText(accepted) === 'OK')
      const linked = await waitUntil(
        async () => (await infoField(replica_cmd, 'replication', 'master_link_status')) === 'up',
        LINK_TIMEOUT_MS
      )
      checkAdd(check_li, 'inbound:link', linked, linked ? '' : containerLogTail(CONTAINER_PRIMARY))
      if (!linked) return
      checkAdd(
        check_li,
        'inbound:snapshot-log',
        containerLog(CONTAINER_PRIMARY).includes('Full resync requested')
      )
      await consistencyCheck(primary_cmd, replica_cmd, check_li, 'inbound')

      await call(primary_cmd, ['SET', 'repl:inc', '2'])
      const inc_reached = await waitUntil(async () =>
        valueEq(await call(replica_cmd, ['GET', 'repl:inc']), Buffer.from('2'))
      )
      checkAdd(check_li, 'inbound:incremental', inc_reached)

      // REPLCONF ACK: WAIT turns into GETACK and must be answered.
      const waited = await call(primary_cmd, ['WAIT', '1', '5000'])
      checkAdd(check_li, 'inbound:ack', Number(waited) >= 1, `WAIT=${waited}`)

      // Reconnect: the cached checkpoint drives a partial resync.
      await call(replica_cmd, ['REPLICAOF', 'NO', 'ONE'])
      await call(primary_cmd, ['SET', 'repl:after-drop', '2'])
      await call(replica_cmd, ['REPLICAOF', announce_host, String(valkey_port)])
      const resumed = await waitUntil(
        async () => (await infoField(replica_cmd, 'replication', 'master_link_status')) === 'up'
      )
      checkAdd(check_li, 'inbound:reconnect', resumed)
      checkAdd(
        check_li,
        'inbound:partial-resync',
        containerLog(CONTAINER_PRIMARY).includes('Partial resynchronization request')
      )
      await consistencyCheck(primary_cmd, replica_cmd, check_li, 'inbound:resume')

      // Anti-loop: the applied replica rows must not echo a second key.
      const primary_size = await dbSize(primary_cmd)
      checkAdd(
        check_li,
        'inbound:no-echo',
        (await dbSize(replica_cmd)) === primary_size &&
          (await dbSize(primary_cmd)) === primary_size,
        `primary=${primary_size}`
      )
      await call(replica_cmd, ['REPLICAOF', 'NO', 'ONE'])
    } finally {
      replica_close()
    }
  } finally {
    primary_close()
    containerRemove(CONTAINER_PRIMARY)
  }
}

// Registers synchronous container cleanup for signals and the exit hook.
const containerSignalBind = (name_li) => {
  const cleanup = () => containerCleanup(name_li),
    handler_li = [
      ['exit', cleanup],
      [
        'SIGINT',
        () => {
          cleanup()
          process.exit(130)
        }
      ],
      [
        'SIGTERM',
        () => {
          cleanup()
          process.exit(143)
        }
      ]
    ]
  for (const [event, handler] of handler_li) process.once(event, handler)
  return () => {
    for (const [event, handler] of handler_li) process.off(event, handler)
  }
}

// Prints every check in a stable order.
const checkPrint = (check_li) => {
  for (const [id, ok, detail] of check_li)
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${detail === '' ? '' : ': ' + detail}`)
}

const main = async () => {
  let value
  try {
    value = optionParse()
  } catch (error) {
    console.error(`repl_e2e: ${error.message}`)
    return 1
  }
  if (value.help) {
    console.log(HELP)
    return 0
  }
  let cfg
  try {
    cfg = cfgResolve(value, process.env, freePort)
  } catch (error) {
    console.error(`repl_e2e: ${error.message}`)
    return 1
  }
  const host = cfg[CFG_HOST],
    anydb_port = cfg[CFG_ANYDB_PORT],
    valkey_port = cfg[CFG_VALKEY_PORT],
    config = cfg[CFG_CONFIG],
    password = cfg[CFG_PASSWORD],
    build = cfg[CFG_BUILD],
    json = cfg[CFG_JSON],
    external = cfg[CFG_EXTERNAL],
    dsn = cfg[CFG_DSN]
  try {
    prerequisiteCheck(VALKEY_IMAGE)
  } catch (error) {
    console.error(`repl_e2e: ${error.message}`)
    return 1
  }
  // A stale container from an interrupted run is removed before anything binds.
  containerCleanup(CONTAINER_LI)
  let daemon = null,
    failed = false
  const check_li = [],
    unbind_signal = containerSignalBind(CONTAINER_LI),
    unbind_daemon = daemonSignalBind(() => daemon)
  const cleanup = async () => {
    containerCleanup(CONTAINER_LI)
    await daemonStop(daemon)
    daemon = null
  }
  try {
    if (external) {
      if (!(await waitTcp(host, anydb_port)))
        throw new Error(`no anydbd listening on ${host}:${anydb_port} (${dsn})`)
    } else {
      const ensured = await daemonEnsure({
        host,
        port: anydb_port,
        bin: value.bin,
        build,
        start: true,
        password,
        engine: 'valkey',
        config
      })
      daemon = ensured.daemon
    }
    console.log(`anydbd   : ${host}:${anydb_port}`)
    console.log(
      `valkey   : ${peerHosts(cfg).valkey_connect}:${valkey_port} (${VALKEY_IMAGE}, announce=${cfg[CFG_ANNOUNCE_HOST]})`
    )
    for (const [label, direction] of [
      ['outbound', directionOutbound],
      ['inbound', directionInbound]
    ]) {
      try {
        await direction(cfg, check_li)
      } catch (error) {
        checkAdd(check_li, `${label}:error`, false, error.message)
      }
    }
    failed = check_li.some(([, ok]) => !ok)
    console.log('\nreplication checks:')
    checkPrint(check_li)
  } catch (error) {
    console.error(`repl_e2e: ${error.message}`)
    failed = true
  } finally {
    unbind_signal()
    unbind_daemon()
    await cleanup()
  }
  if (json) console.log(JSON.stringify([failed ? 1 : 0, check_li]))
  else console.log(`\nresult: ${failed ? 'FAILED' : 'passed'}`)
  return failed ? 1 : 0
}

if (import.meta.main) process.exit(await main())
