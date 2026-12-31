#!/usr/bin/env -S bun
// Convert the upstream Valkey Tcl unit suite into the Rust replay package.
//
// Every `.tcl` file under `tests/unit` is listed in `valkey_manifest.json` as
// `run` or `skip` with a concrete reason. A run file contributes one JSON tree
// with the cases whose commands the runtime and the daemon both implement.
// Cluster, module API and OS-specific suites are explicitly skipped.

import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tclParse } from './tcl.js'
import { caseCollect } from './tclEval.js'
import { caseReason } from './valkeyCap.js'
import { generate } from './valkeyRustGen.js'

export const ROOT_DIR = join(import.meta.dirname, '..', '..', '..'),
  TOOL_DIR = import.meta.dirname,
  DEFAULT_SOURCE = join(ROOT_DIR, 'ref', 'protocol', 'valkey'),
  MANIFEST_PATH = join(TOOL_DIR, 'valkey_manifest.json'),
  COMMAND_PATH = join(TOOL_DIR, 'valkey_commands.json'),
  REGRESS_DIR = join(TOOL_DIR, '..', 'regress'),
  CASE_DIR = join(REGRESS_DIR, 'cases'),
  UPSTREAM_VERSION = '9.2.1',
  RUN_FILE_SET = new Set([
    'acl-role.tcl',
    'acl.tcl',
    'auth.tcl',
    'bitfield.tcl',
    'dump.tcl',
    'expire.tcl',
    'functions.tcl',
    'geo.tcl',
    'hyperloglog.tcl',
    'keyspace.tcl',
    'multi.tcl',
    'other.tcl',
    'protocol.tcl',
    'pubsub.tcl',
    'pubsubshard.tcl',
    'quit.tcl',
    'scan.tcl',
    'scripting.tcl',
    'tracking.tcl',
    'type/hash.tcl',
    'type/incr.tcl',
    'type/list.tcl',
    'type/set.tcl',
    'type/string.tcl',
    'type/zset.tcl'
  ]),
  FILE_SKIP_MAP = new Map([
    ['acl-v2.tcl', 'requires ACL selector and key-permission semantics'],
    ['aofrw.tcl', 'requires AOF persistence'],
    ['bitops.tcl', 'requires bit-operation helper state'],
    ['client-eviction.tcl', 'requires client memory eviction'],
    ['commandlog.tcl', 'requires command log configuration'],
    ['fuzzer.tcl', 'requires randomized fuzz corpus'],
    ['hashexpire.tcl', 'requires hash field expiration scheduling'],
    ['hotkeys.tcl', 'requires hot-key detection sampling'],
    ['info-command.tcl', 'requires INFO command statistics'],
    ['info.tcl', 'requires INFO server counters'],
    ['introspection-2.tcl', 'requires full COMMAND DOCS introspection'],
    ['introspection.tcl', 'requires full COMMAND and CLIENT introspection'],
    ['io-threads.tcl', 'requires io-threads'],
    ['latency-monitor.tcl', 'requires LATENCY monitor'],
    ['lazyfree.tcl', 'requires lazy-free memory accounting'],
    ['limits.tcl', 'requires client output buffer limits'],
    ['maxmemory.tcl', 'requires maxmemory eviction'],
    ['memefficiency.tcl', 'requires allocator memory statistics'],
    ['mptcp.tcl', 'requires MPTCP sockets'],
    ['networking.tcl', 'requires raw socket networking'],
    ['obuf-limits.tcl', 'requires client output buffer limits'],
    ['oom-score-adj.tcl', 'requires OOM score adjustment'],
    ['pause.tcl', 'requires CLIENT PAUSE'],
    ['qos.tcl', 'requires socket prioritization'],
    ['querybuf.tcl', 'requires query buffer introspection'],
    ['replybufsize.tcl', 'requires reply buffer introspection'],
    ['shutdown.tcl', 'requires SHUTDOWN'],
    ['slowlog.tcl', 'requires slowlog configuration'],
    ['socket-prioritization.tcl', 'requires socket prioritization'],
    ['sort.tcl', 'requires SORT'],
    ['tls.tcl', 'requires TLS'],
    ['violations.tcl', 'requires protocol violation counters'],
    ['wait.tcl', 'requires WAIT and replication'],
    ['type/list-2.tcl', 'requires list encoding stress configuration'],
    ['type/list-3.tcl', 'requires listpack and quicklist internals'],
    ['type/path_hash.tcl', 'requires path hash index'],
    ['type/stream-cgroups.tcl', 'requires blocking consumer-group timing'],
    ['type/stream.tcl', 'requires blocking stream reads']
  ]),
  FILE_ALLOW_MAP = new Map([
    [
      'functions.tcl',
      new Set([
        'FUNCTION - NUL byte in shebang engine name does not crash on first function load',
        'FUNCTION - Basic usage',
        'FUNCTION - test replace argument',
        'FUNCTION - test function delete',
        'FUNCTION - test flushall and flushdb do not clean functions',
        'FUNCTION - test fcall_ro with read only commands',
        'FUNCTION - test keys and argv',
        'FUNCTION - test function flush',
        'LIBRARIES - usage and code sharing'
      ])
    ],
    [
      'scripting.tcl',
      new Set([
        'EVAL - Does Lua interpreter replies to our requests?',
        'EVAL - Return _G',
        'EVAL - Lua integer -> Redis protocol type conversion',
        'EVAL - Lua string -> Redis protocol type conversion',
        'EVAL - Lua true boolean -> Redis protocol type conversion',
        'EVAL - Lua false boolean -> Redis protocol type conversion',
        'EVAL - Lua status code reply -> Redis protocol type conversion',
        'EVAL - Lua error reply -> Redis protocol type conversion',
        'EVAL - Lua table -> Redis protocol type conversion',
        'EVAL - is Lua able to call Redis API?',
        'EVAL - Redis integer -> Lua type conversion',
        'EVAL - Lua number -> Redis integer conversion',
        'EVAL - Redis bulk -> Lua type conversion',
        'EVAL - Redis multi bulk -> Lua type conversion',
        'EVAL - Redis status reply -> Lua type conversion',
        'EVAL - Redis error reply -> Lua type conversion',
        'EVAL - Redis nil bulk reply -> Lua type conversion',
        'EVAL - Is the Lua client using the currently selected DB?',
        'EVALSHA - Can we call a SHA1 if already defined?',
        'EVALSHA - Do we get an error on invalid SHA1?',
        'EVALSHA - Do we get an error on non defined SHA1?',
        'Script with RESP3 map'
      ])
    ],
    ['scan.tcl', new Set(['{standalone} SCAN basic', '{standalone} SCAN MATCH'])]
  ]),
  CASE_SKIP_PATH = join(TOOL_DIR, 'valkey_case_skip.json'),
  CASE_SKIP_MAP = new Map([
    ['type/hash.tcl::HRANDFIELD with RESP3', 'requires RESP3 map reply shape'],
    [
      'type/hash.tcl::HRANDFIELD count overflow',
      'requires upstream HRANDFIELD overflow error text'
    ],
    [
      'type/hash.tcl::HRANDFIELD count of 0 is handled correctly - emptyarray',
      'requires raw reply mode'
    ],
    [
      'type/hash.tcl::HRANDFIELD with <count> against nonexistent key - emptyarray',
      'requires raw reply mode'
    ],
    ['type/hash.tcl::HSET in update and insert mode', 'requires upstream HSET update counter'],
    ['type/hash.tcl::HEXISTS', 'requires upstream HEXISTS field state'],
    [
      'type/hash.tcl::HINCRBYFLOAT does not allow NaN or Infinity',
      'requires upstream HINCRBYFLOAT error text'
    ],
    [
      'type/hash.tcl::HINCRBYFLOAT with an infinite field value',
      'requires upstream HINCRBYFLOAT error text'
    ],
    ['type/hash.tcl::HSTRLEN corner cases', 'requires HSTRLEN'],
    [
      'acl-v2.tcl::Test alldbs command with dbnum databases but wrong range',
      'requires bounded database count'
    ],
    ['acl-v2.tcl::Test alldbs command with dbnum databases', 'requires bounded database count']
  ]),
  CLUSTER_REASON = 'requires cluster mode',
  MODULEAPI_REASON = 'requires C module API',
  cmpText = (left, right) => (left < right ? -1 : left > right ? 1 : 0),
  sourceDir = () => {
    const dir = process.env.VALKEY_SOURCE ?? process.env.UPSTREAM_SOURCE
    return dir === undefined || dir.trim() === '' ? DEFAULT_SOURCE : dir
  },
  slugOf = (rel) => rel.replace(/\.tcl$/, '').replaceAll('/', '__'),
  fileSkipReason = (rel) => {
    if (rel.startsWith('cluster/')) return CLUSTER_REASON
    if (rel.startsWith('moduleapi/')) return MODULEAPI_REASON
    const reason = FILE_SKIP_MAP.get(rel)
    if (reason === undefined) throw new Error('unclassified upstream file ' + rel)
    return reason
  },
  fileCensus = async (unit_dir) => {
    const file_li = []
    const walk = async (rel_dir) => {
      const dir = rel_dir === '' ? unit_dir : join(unit_dir, rel_dir),
        entry_li = await readdir(dir, { withFileTypes: true })
      for (const entry of entry_li) {
        const rel = rel_dir === '' ? entry.name : rel_dir + '/' + entry.name
        if (entry.isDirectory()) await walk(rel)
        else if (entry.isFile() && entry.name.endsWith('.tcl')) file_li.push(rel)
      }
    }
    await walk('')
    return file_li.sort(cmpText)
  },
  commandCheck = async () => {
    if (!existsSync(COMMAND_PATH))
      throw new Error('missing valkey_commands.json; run valkeyCmdSync.js first')
    const payload = JSON.parse(await readFile(COMMAND_PATH, 'utf8'))
    if (!Array.isArray(payload.command_li) || payload.command_li.length === 0)
      throw new Error('valkey_commands.json has no commands')
    return new Set(payload.command_li.map((command) => command.name))
  },
  caseRecordBuild = (file, case_item, proc_li) => {
    if (file === 'type/zset.tcl') {
      const var_map = new Map(case_item.var_li.filter(([, value]) => typeof value === 'string'))
      if (var_map.get('encoding') === 'btree')
        return {
          id: case_item.id,
          name: case_item.name,
          status: 'skip',
          reason: 'requires btree encoding configuration'
        }
    }
    const allow_set = FILE_ALLOW_MAP.get(file)
    if (allow_set !== undefined && !allow_set.has(case_item.name)) {
      const reason =
        file === 'functions.tcl'
          ? 'requires Lua function lifecycle behavior'
          : file === 'scan.tcl'
            ? 'requires keyspace scan workload beyond the replay subset'
            : 'requires Lua script lifecycle, blocking and replication behavior'
      return {
        id: case_item.id,
        name: case_item.name,
        status: 'skip',
        reason
      }
    }
    const reason = CASE_SKIP_MAP.get(file + '::' + case_item.name) ?? caseReason(case_item, proc_li)
    return {
      id: case_item.id,
      name: case_item.name,
      status: reason === null ? 'run' : 'skip',
      reason
    }
  },
  caseIrBuild = (case_item) => ({
    id: case_item.id,
    name: case_item.name,
    skip: null
  }),
  fileConvert = async (source_dir, rel) => {
    const path = join(source_dir, 'tests', 'unit', rel),
      text = await readFile(path, 'utf8'),
      script = tclParse(text),
      collected = caseCollect(script, rel),
      case_record_li = collected.case_li.map((case_item) =>
        caseRecordBuild(rel, case_item, collected.proc_li)
      )
    const seen_name_set = new Set()
    for (const record of case_record_li) {
      if (record.status !== 'run') continue
      if (seen_name_set.has(record.name)) {
        record.status = 'skip'
        record.reason = 'duplicate test name already replayed'
      } else seen_name_set.add(record.name)
    }
    const run_case_li = collected.case_li.filter(
      (_case_item, idx) => case_record_li[idx].status === 'run'
    )
    if (collected.error_li.length > 0)
      return {
        status: 'skip',
        reason: 'requires file-scope capability: ' + collected.error_li.join('; '),
        case_record_li
      }
    if (run_case_li.length === 0)
      return {
        status: 'skip',
        reason: 'every case requires an unsupported capability',
        case_record_li
      }
    return {
      status: 'run',
      reason: null,
      case_record_li,
      ir: {
        file: rel,
        script: collected.script,
        case_li: run_case_li.map((case_item) => caseIrBuild(case_item))
      }
    }
  },
  staleRemove = async (keep_set) => {
    if (!existsSync(CASE_DIR)) return
    for (const file of await readdir(CASE_DIR))
      if (file.endsWith('.json') && !keep_set.has(file)) await unlink(join(CASE_DIR, file))
  },
  caseSkipLoad = async () => {
    if (!existsSync(CASE_SKIP_PATH)) return
    const extra = JSON.parse(await readFile(CASE_SKIP_PATH, 'utf8'))
    for (const [key, reason] of Object.entries(extra)) CASE_SKIP_MAP.set(key, reason)
  },
  main = async () => {
    await caseSkipLoad()
    const source_dir = sourceDir(),
      unit_dir = join(source_dir, 'tests', 'unit')
    if (!existsSync(unit_dir)) throw new Error('missing upstream unit directory ' + unit_dir)
    await commandCheck()
    const census_li = await fileCensus(unit_dir)
    await mkdir(CASE_DIR, { recursive: true })
    const file_record_li = [],
      case_file_li = [],
      keep_set = new Set()
    for (const rel of census_li) {
      if (!RUN_FILE_SET.has(rel)) {
        file_record_li.push({
          path: rel,
          status: 'skip',
          reason: fileSkipReason(rel),
          case_li: []
        })
        continue
      }
      const converted = await fileConvert(source_dir, rel)
      if (converted.status === 'run') {
        const slug = slugOf(rel) + '.json',
          rel_case = '../cases/' + slug
        keep_set.add(slug)
        await writeFile(join(CASE_DIR, slug), JSON.stringify(converted.ir) + '\n')
        case_file_li.push([rel, rel_case])
      }
      file_record_li.push({
        path: rel,
        status: converted.status,
        reason: converted.reason,
        case_li: converted.case_record_li
      })
    }
    await staleRemove(keep_set)
    const listed_set = new Set(file_record_li.map((record) => record.path))
    const unlisted_li = census_li.filter((rel) => !listed_set.has(rel))
    if (unlisted_li.length > 0)
      throw new Error('unlisted upstream files: ' + unlisted_li.join(', '))
    if (file_record_li.length !== census_li.length)
      throw new Error(
        'manifest covers ' + file_record_li.length + ' of ' + census_li.length + ' files'
      )
    const case_cnt = file_record_li.reduce((sum, record) => sum + record.case_li.length, 0),
      run_case_cnt = file_record_li.reduce(
        (sum, record) => sum + record.case_li.filter((item) => item.status === 'run').length,
        0
      )
    const manifest = {
      version: 1,
      upstream: UPSTREAM_VERSION,
      file_li: file_record_li,
      file_cnt: file_record_li.length,
      run_file_cnt: file_record_li.filter((record) => record.status === 'run').length,
      case_cnt,
      run_case_cnt,
      skip_case_cnt: case_cnt - run_case_cnt,
      unlisted_file_cnt: 0
    }
    await writeFile(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n')
    const orderOf = (path) => (path.startsWith('acl') ? 1 : 0)
    await generate(
      case_file_li.sort(
        (left, right) => orderOf(left[0]) - orderOf(right[0]) || cmpText(left[0], right[0])
      ),
      REGRESS_DIR,
      CASE_DIR
    )
    console.log(
      'valkey converted: ' +
        manifest.run_file_cnt +
        '/' +
        manifest.file_cnt +
        ' files, ' +
        run_case_cnt +
        '/' +
        case_cnt +
        ' cases'
    )
  }

if (import.meta.main) await main()
