#!/usr/bin/env -S bun
// Static capability analysis for one captured Valkey test case.
//
// The generated Rust suite must never fail and then turn a case into a skip.
// This module therefore decides up front whether every command a body can
// reach is implemented by the runtime and the daemon. A case that needs an
// unimplemented command, a server override or a DEBUG/CONFIG feature carries
// a precise reason string instead of being executed.

import { PART_CMD, PART_TEXT, PART_VAR, tclParse } from './tcl.js'
import { listParse } from './tclValue.js'

const SERVER_OK_SET = new Set([
    'APPEND',
    'AUTH',
    'BITCOUNT',
    'BITFIELD',
    'BITFIELD_RO',
    'BITOP',
    'BITPOS',
    'BLMOVE',
    'BLMPOP',
    'BLPOP',
    'BRPOP',
    'BZMPOP',
    'BZPOPMAX',
    'BZPOPMIN',
    'CLIENT',
    'COMMAND',
    'CONFIG',
    'COPY',
    'DBSIZE',
    'DECR',
    'DECRBY',
    'DEL',
    'DISCARD',
    'DUMP',
    'ECHO',
    'EVAL',
    'EVALSHA',
    'EVALSHA_RO',
    'EVAL_RO',
    'EXEC',
    'EXISTS',
    'EXPIRE',
    'EXPIREAT',
    'FCALL',
    'FCALL_RO',
    'FLUSHALL',
    'FLUSHDB',
    'FUNCTION',
    'GEOADD',
    'GEODIST',
    'GEOHASH',
    'GEOPOS',
    'GEOSEARCH',
    'GEOSEARCHSTORE',
    'GET',
    'GETBIT',
    'GETDEL',
    'GETEX',
    'GETRANGE',
    'GETSET',
    'HELLO',
    'HGET',
    'HGETALL',
    'HDEL',
    'HEXISTS',
    'HEXPIRE',
    'HEXPIREAT',
    'HEXPIRETIME',
    'HINCRBY',
    'HINCRBYFLOAT',
    'HKEYS',
    'HLEN',
    'HMGET',
    'HMSET',
    'HPERSIST',
    'HPEXPIRE',
    'HPEXPIREAT',
    'HPEXPIRETIME',
    'HRANDFIELD',
    'HSCAN',
    'HSET',
    'HSETNX',
    'HTTL',
    'HPTTL',
    'HVALS',
    'INCR',
    'INCRBY',
    'INCRBYFLOAT',
    'INFO',
    'KEYS',
    'LINDEX',
    'LINSERT',
    'LLEN',
    'LMOVE',
    'LMPOP',
    'LPOP',
    'LPOS',
    'LPUSH',
    'LPUSHX',
    'LRANGE',
    'LREM',
    'LSET',
    'LTRIM',
    'MEMORY',
    'MGET',
    'MOVE',
    'MSET',
    'MSETNX',
    'MULTI',
    'OBJECT',
    'PERSIST',
    'PEXPIRE',
    'PEXPIREAT',
    'PFADD',
    'PFCOUNT',
    'PFMERGE',
    'PING',
    'PSETEX',
    'PTTL',
    'PUBLISH',
    'PUBSUB',
    'PUNSUBSCRIBE',
    'PSUBSCRIBE',
    'QUIT',
    'RANDOMKEY',
    'RENAME',
    'RENAMENX',
    'RESET',
    'RESTORE',
    'RPOP',
    'RPUSH',
    'RPUSHX',
    'SADD',
    'SCAN',
    'SCARD',
    'SCRIPT',
    'SDIFF',
    'SDIFFSTORE',
    'SELECT',
    'SET',
    'SETBIT',
    'SETEX',
    'SETNX',
    'SETRANGE',
    'SHUTDOWN',
    'SINTER',
    'SINTERCARD',
    'SINTERSTORE',
    'SISMEMBER',
    'SLOWLOG',
    'SMEMBERS',
    'SMISMEMBER',
    'SMOVE',
    'SPOP',
    'SPUBLISH',
    'SRANDMEMBER',
    'SREM',
    'SSCAN',
    'SSUBSCRIBE',
    'STRLEN',
    'SUBSCRIBE',
    'SUBSTR',
    'SUNSUBSCRIBE',
    'SUNION',
    'SUNIONSTORE',
    'SWAPDB',
    'TIME',
    'TTL',
    'TYPE',
    'UNLINK',
    'UNSUBSCRIBE',
    'UNWATCH',
    'WATCH',
    'XACK',
    'XADD',
    'XAUTOCLAIM',
    'XCLAIM',
    'XDEL',
    'XGROUP',
    'XINFO',
    'XLEN',
    'XPENDING',
    'XRANGE',
    'XREAD',
    'XREADGROUP',
    'XREVRANGE',
    'XTRIM',
    'ZADD',
    'ZCARD',
    'ZCOUNT',
    'ZDIFF',
    'ZDIFFSTORE',
    'ZINCRBY',
    'ZINTER',
    'ZINTERCARD',
    'ZINTERSTORE',
    'ZLEXCOUNT',
    'ZMPOP',
    'ZMSCORE',
    'ZPOPMAX',
    'ZPOPMIN',
    'ZRANDMEMBER',
    'ZRANGE',
    'ZRANGEBYLEX',
    'ZRANGEBYSCORE',
    'ZRANGESTORE',
    'ZRANK',
    'ZREM',
    'ZREMRANGEBYLEX',
    'ZREMRANGEBYRANK',
    'ZREMRANGEBYSCORE',
    'ZREVRANGE',
    'ZREVRANGEBYLEX',
    'ZREVRANGEBYSCORE',
    'ZREVRANK',
    'ZSCAN',
    'ZSCORE',
    'ZUNION',
    'ZUNIONSTORE'
  ]),
  SERVER_BAD_MAP = new Map([
    ['ACL', null],
    ['BLMOVE', 'requires blocking client coordination'],
    ['BLMPOP', 'requires blocking client coordination'],
    ['BLPOP', 'requires blocking client coordination'],
    ['BRPOP', 'requires blocking client coordination'],
    ['BZMPOP', 'requires blocking client coordination'],
    ['BZPOPMAX', 'requires blocking client coordination'],
    ['BZPOPMIN', 'requires blocking client coordination'],
    ['PSUBSCRIBE', 'requires subscribed push-mode client'],
    ['SSUBSCRIBE', 'requires subscribed push-mode client'],
    ['SUBSCRIBE', 'requires subscribed push-mode client'],
    ['SUNSUBSCRIBE', 'requires subscribed push-mode client'],
    ['PUNSUBSCRIBE', 'requires subscribed push-mode client'],
    ['UNSUBSCRIBE', 'requires subscribed push-mode client'],
    ['XREAD', 'requires blocking stream reads'],
    ['XREADGROUP', 'requires blocking stream reads'],
    ['BGREWRITEAOF', 'requires BGREWRITEAOF'],
    ['BGSAVE', 'requires BGSAVE'],
    ['CLUSTER', 'requires cluster mode'],
    ['DEBUG', 'requires DEBUG'],
    ['FAILOVER', 'requires FAILOVER'],
    ['LATENCY', 'requires LATENCY'],
    ['LASTSAVE', 'requires LASTSAVE'],
    ['MIGRATE', 'requires MIGRATE'],
    ['MODULE', 'requires MODULE'],
    ['MONITOR', 'requires MONITOR streaming'],
    ['PSYNC', 'requires replication'],
    ['REPLCONF', 'requires replication'],
    ['REPLICAOF', 'requires replication'],
    ['ROLE', 'requires replication'],
    ['SAVE', 'requires SAVE'],
    ['SHUTDOWN', 'requires SHUTDOWN'],
    ['GETSET', 'requires GETSET'],
    ['HSTRLEN', 'requires HSTRLEN'],
    ['INCREX', 'requires INCREX'],
    ['SENTINEL', 'requires sentinel mode'],
    ['SLAVEOF', 'requires replication'],
    ['SORT', 'requires SORT'],
    ['SORT_RO', 'requires SORT'],
    ['WAIT', 'requires WAIT'],
    ['WAITAOF', 'requires WAITAOF']
  ]),
  CLIENT_METHOD_BAD_SET = new Set([
    'READ',
    'WRITE',
    'FLUSH',
    'READRAW',
    'DEFERRED',
    'BLOCKING',
    'RAWREAD',
    'CHANNEL'
  ]),
  SERVER_SUB_OK_MAP = new Map([
    ['CONFIG', new Set(['GET'])],
    ['CLIENT', new Set(['ID', 'INFO', 'SETINFO', 'GETNAME', 'SETNAME', 'LIST', 'KILL'])],
    ['OBJECT', new Set(['ENCODING', 'REFCOUNT', 'IDLETIME', 'FREQ'])],
    ['MEMORY', new Set(['USAGE'])],
    ['FUNCTION', new Set(['LOAD', 'DELETE', 'FLUSH', 'LIST', 'RESTORE', 'DUMP'])],
    ['SCRIPT', new Set(['LOAD', 'EXISTS', 'FLUSH'])],
    ['SLOWLOG', new Set(['LEN', 'GET', 'RESET'])],
    ['ACL', null],
    ['BLMOVE', 'requires blocking client coordination'],
    ['BLMPOP', 'requires blocking client coordination'],
    ['BLPOP', 'requires blocking client coordination'],
    ['BRPOP', 'requires blocking client coordination'],
    ['BZMPOP', 'requires blocking client coordination'],
    ['BZPOPMAX', 'requires blocking client coordination'],
    ['BZPOPMIN', 'requires blocking client coordination'],
    ['PSUBSCRIBE', 'requires subscribed push-mode client'],
    ['SSUBSCRIBE', 'requires subscribed push-mode client'],
    ['SUBSCRIBE', 'requires subscribed push-mode client'],
    ['SUNSUBSCRIBE', 'requires subscribed push-mode client'],
    ['PUNSUBSCRIBE', 'requires subscribed push-mode client'],
    ['UNSUBSCRIBE', 'requires subscribed push-mode client'],
    ['XREAD', 'requires blocking stream reads'],
    ['XREADGROUP', 'requires blocking stream reads'],
    ['PUBSUB', null]
  ]),
  HARNESS_OK_SET = new Set([
    'r',
    's',
    'R',
    'assert',
    'assert_equal',
    'assert_match',
    'assert_no_match',
    'assert_error',
    'assert_failed',
    'assert_not_equal',
    'assert_lessthan',
    'assert_lessthan_equal',
    'assert_morethan',
    'assert_morethan_equal',
    'assert_range',
    'assert_type',
    'fail',
    'skip',
    'wait_for_condition',
    'populate',
    'status',
    'getInfoProperty',
    'format_command',
    'valkey_client',
    'reconnect',
    'after',
    'clock',
    'randomInt',
    'randomRange',
    'randomValue',
    'randomKey',
    'randstring',
    'roundFloat'
  ]),
  BUILTIN_OK_SET = new Set([
    'append',
    'array',
    'break',
    'catch',
    'concat',
    'continue',
    'dict',
    'error',
    'eval',
    'expr',
    'for',
    'foreach',
    'format',
    'global',
    'if',
    'incr',
    'info',
    'join',
    'lappend',
    'lindex',
    'linsert',
    'list',
    'llength',
    'lrange',
    'lrepeat',
    'lsearch',
    'lset',
    'lsort',
    'proc',
    'puts',
    'regexp',
    'regsub',
    'return',
    'scan',
    'set',
    'split',
    'string',
    'subst',
    'switch',
    'unset',
    'uplevel',
    'variable',
    'while'
  ]),
  UNSUPPORTED_HARNESS_SET = new Set([
    'assert_encoding',
    'assert_refcount',
    'assert_refcount_morethan',
    'valkey_deferring_client',
    'valkey_deferring_client_by_addr',
    'valkey_client_by_addr',
    'attach_to_replication_stream',
    'read_from_replication_stream',
    'close_replication_stream',
    'assert_replication_stream',
    'wait_for_ofs_sync',
    'wait_for_sync',
    'wait_replica_online',
    'wait_done_loading',
    'wait_for_blocked_client',
    'wait_for_blocked_clients',
    'wait_for_value_to_propagate_to_replica',
    'csvdump',
    'debug_digest_value',
    'createComplexDataset',
    'start_write_load',
    'stop_write_load',
    'pause_process',
    'resume_process',
    'assert_aof_manifest_content',
    'socket',
    'fconfigure',
    'gets',
    'read',
    'puts',
    'flush'
  ]),
  HARNESS_REASON_MAP = new Map([
    ['assert_encoding', 'requires encoding introspection'],
    ['assert_refcount', 'requires object refcount introspection'],
    ['assert_refcount_morethan', 'requires object refcount introspection'],
    ['valkey_deferring_client', 'requires deferred client'],
    ['valkey_deferring_client_by_addr', 'requires deferred client'],
    ['valkey_client_by_addr', 'requires secondary client'],
    ['csvdump', 'requires keyspace dump helper'],
    ['debug_digest_value', 'requires DEBUG DIGEST'],
    ['createComplexDataset', 'requires complex dataset helper']
  ]),
  TAG_REASON_MAP = new Map([
    ['needs:debug', 'requires DEBUG'],
    ['slow', 'requires slow stress workload'],
    ['needs:repl', 'requires replication'],
    ['repl', 'requires replication'],
    ['needs:save', 'requires SAVE'],
    ['needs:config', 'requires CONFIG SET'],
    ['needs:config-maxmemory', 'requires CONFIG maxmemory'],
    ['needs:config-resetstat', 'requires CONFIG RESETSTAT'],
    ['large-memory', 'requires large memory'],
    ['cluster:skip', 'requires cluster mode'],
    ['cluster', 'requires cluster mode'],
    ['io-threads:skip', 'requires io-threads'],
    ['io-threads', 'requires io-threads'],
    ['tls:skip', 'requires TLS'],
    ['tls', 'requires TLS'],
    ['singledb:skip', 'requires singledb mode'],
    ['logreqres:skip', 'requires request/reply logging'],
    ['needs:other-server', 'requires a second server'],
    ['debug_defrag:skip', 'requires debug defrag'],
    ['aof', 'requires AOF persistence'],
    ['aofrw', 'requires AOF persistence'],
    ['rdb', 'requires RDB persistence'],
    ['needs:reset', null],
    ['needs:debug', 'requires DEBUG'],
    ['slow', 'requires slow stress workload'],
    ['external:skip', null]
  ]),
  HEAVY_LOOP_LIMIT = 5000,
  FUZZ_TEXT_RE = /\b(?:randomValue|randpath|randomSignedInt|lshuffle|createComplexDataset)\b/,
  BLOCKING_TEXT_RE =
    /\b(?:BLPOP|BRPOP|BLMOVE|BRPOPLPUSH|BZPOPMIN|BZPOPMAX|BZMPOP|WAIT|DEBUG|MONITOR|SUBSCRIBE)\b/i,
  CLIENT_HANDLE_RE = /^(?:r|s|R|client\d+)$/,
  LEVEL_RE = /^-?\d+$/,
  // Resolves one AST word against the captured scalar variables.
  wordResolve = (word, var_map) => {
    if (word.braced) return word.part_li[0].text
    if (word.part_li.length === 1) {
      const part = word.part_li[0]
      if (part.kind === PART_TEXT) return part.text
      if (part.kind === PART_VAR && part.index === null && var_map.has(part.name))
        return var_map.get(part.name)
      return null
    }
    return null
  },
  varMapBuild = (var_li = []) => {
    const var_map = new Map()
    for (const [name, value] of var_li) if (typeof value === 'string') var_map.set(name, value)
    return var_map
  },
  procMapBuild = (proc_li = []) => {
    const proc_map = new Map()
    for (const proc of proc_li) proc_map.set(proc.name, proc)
    return proc_map
  },
  // Collects every command reachable from one script.
  scriptWalk = (script, visit) => {
    for (const command of script) {
      visit(command)
      for (const word of command.word_li) {
        for (const part of word.part_li) {
          if (part.kind === PART_CMD) scriptWalk(part.script, visit)
          else if (part.kind === PART_VAR && part.index !== null)
            for (const inner of part.index)
              if (inner.kind === PART_CMD) scriptWalk(inner.script, visit)
        }
      }
    }
  },
  serverReason = (name, sub) => {
    if (name === undefined) return 'requires a dynamic server command'
    const upper = name.toUpperCase()
    if (SERVER_BAD_MAP.has(upper) && SERVER_BAD_MAP.get(upper) !== null)
      return SERVER_BAD_MAP.get(upper)
    const sub_ok = SERVER_SUB_OK_MAP.get(upper)
    if (sub_ok !== undefined) {
      if (sub_ok === null) return null
      if (sub === undefined) return 'requires ' + upper + ' subcommand'
      return sub_ok.has(sub.toUpperCase()) ? null : 'requires ' + upper + ' ' + sub.toUpperCase()
    }
    if (SERVER_OK_SET.has(upper)) return null
    if (upper.startsWith('JSON.') || upper.startsWith('FT.')) return null
    return 'requires command ' + upper
  },
  BODY_INDEX_MAP = new Map([
    ['assert_error', [1]],
    ['catch', [0]],
    ['eval', [0]],
    ['if', null],
    ['while', [1]],
    ['for', [0, 2, 3]],
    ['foreach', null],
    ['switch', null],
    ['proc', [2]],
    ['uplevel', null],
    ['subst', [0]]
  ]),
  bodyScriptLi = (name, word_li, var_map) => {
    const script_li = []
    if (name === 'eval' || name === 'uplevel') {
      const text_li = word_li.map((word) => wordResolve(word, var_map))
      if (text_li.every((text) => text !== null)) script_li.push(text_li.join(' '))
      return script_li
    }
    if (name === 'if') {
      for (const word of word_li) {
        const text = wordResolve(word, var_map)
        if (text !== null && /[;\n]/.test(text)) script_li.push(text)
      }
      return script_li
    }
    if (name === 'foreach') {
      const last = word_li[word_li.length - 1]
      const text = last === undefined ? null : wordResolve(last, var_map)
      if (text !== null) script_li.push(text)
      return script_li
    }
    if (name === 'switch') {
      const list_word = word_li[word_li.length - 1]
      const text = list_word === undefined ? null : wordResolve(list_word, var_map)
      if (text !== null) {
        const item_li = listParse(text)
        for (let idx = 1; idx < item_li.length; idx += 2) script_li.push(item_li[idx])
      }
      return script_li
    }
    for (const idx of BODY_INDEX_MAP.get(name) ?? []) {
      const word = word_li[idx]
      const text = word === undefined ? null : wordResolve(word, var_map)
      if (text !== null) script_li.push(text)
    }
    return script_li
  },
  EXPR_WORD_MAP = new Map([
    ['if', 'cond'],
    ['while', 'cond'],
    ['for', 'cond'],
    ['assert', 'all'],
    ['expr', 'all'],
    ['foreach', 'list']
  ]),
  bracketScriptLi = (text) => {
    const script_li = []
    let at = 0
    while (at < text.length) {
      if (text[at] !== '[') {
        ++at
        continue
      }
      let depth = 1,
        idx = at + 1,
        brace = 0,
        quote = false,
        escaped = false
      while (idx < text.length && depth > 0) {
        const ch = text[idx]
        if (escaped) {
          escaped = false
          ++idx
          continue
        }
        if (ch === '\\') {
          escaped = true
          ++idx
          continue
        }
        if (ch === '"' && brace === 0) {
          quote = !quote
          ++idx
          continue
        }
        if (!quote) {
          if (ch === '{') ++brace
          else if (ch === '}') --brace
          else if (brace === 0) {
            if (ch === '[') ++depth
            else if (ch === ']') --depth
          }
        }
        ++idx
      }
      if (depth === 0) script_li.push(text.slice(at + 1, idx - 1))
      at = idx
    }
    return script_li
  },
  exprWordLi = (name, word_li, var_map) => {
    const mode = EXPR_WORD_MAP.get(name)
    if (mode === undefined) return []
    const text_li = []
    if (mode === 'all') {
      for (const word of word_li) {
        const text = wordResolve(word, var_map)
        if (text !== null) text_li.push(text)
      }
      return text_li
    }
    if (mode === 'list') {
      for (let idx = 0; idx + 1 < word_li.length; idx += 2) {
        const text = wordResolve(word_li[idx + 1], var_map)
        if (text !== null) text_li.push(text)
      }
      return text_li
    }
    const cond_word = name === 'for' ? word_li[1] : word_li[0]
    const text = cond_word === undefined ? null : wordResolve(cond_word, var_map)
    if (text !== null) text_li.push(text)
    return text_li
  },
  commandReason = (command, var_map, proc_map, seen_set) => {
    const name = wordResolve(command.word_li[0] ?? { braced: false, part_li: [] }, var_map)
    if (name === null) return 'requires dynamic client dispatch'
    const handle = CLIENT_HANDLE_RE.test(name)
    if (handle) {
      let idx = 1
      const first = wordResolve(command.word_li[1] ?? { braced: false, part_li: [] }, var_map)
      if (first !== null && LEVEL_RE.test(first)) idx = 2
      const server = wordResolve(command.word_li[idx] ?? { braced: false, part_li: [] }, var_map)
      const sub =
        server === null
          ? null
          : wordResolve(command.word_li[idx + 1] ?? { braced: false, part_li: [] }, var_map)
      if (server !== null && CLIENT_METHOD_BAD_SET.has(server.toUpperCase()))
        return 'requires raw or deferred client'
      return serverReason(server, sub)
    }
    for (const expr_text of exprWordLi(name, command.word_li.slice(1), var_map))
      for (const inner of bracketScriptLi(expr_text))
        for (const nested of tclParse(inner)) {
          const reason = commandReason(nested, var_map, proc_map, seen_set)
          if (reason !== null) return reason
        }
    const body_li = bodyScriptLi(name, command.word_li.slice(1), var_map)
    for (const body of body_li) {
      for (const nested of tclParse(body)) {
        const reason = commandReason(nested, var_map, proc_map, seen_set)
        if (reason !== null) return reason
      }
    }
    if (UNSUPPORTED_HARNESS_SET.has(name)) return HARNESS_REASON_MAP.get(name) ?? 'requires ' + name
    if (HARNESS_OK_SET.has(name)) return null
    if (BUILTIN_OK_SET.has(name)) return null
    const proc = proc_map.get(name)
    if (proc !== undefined) {
      if (seen_set.has(name)) return null
      seen_set.add(name)
      for (const nested of proc.body) {
        const reason = commandReason(nested, var_map, proc_map, seen_set)
        if (reason !== null) return reason
      }
      return null
    }
    return 'requires Tcl command ' + name
  },
  blockingTextOf = (script) => {
    for (const command of script) {
      for (const word of command.word_li) {
        for (const part of word.part_li) {
          if (part.kind === PART_TEXT && BLOCKING_TEXT_RE.test(part.text)) return true
          if (part.kind === PART_TEXT && FUZZ_TEXT_RE.test(part.text)) return true
          if (part.kind === PART_CMD && blockingTextOf(part.script)) return true
        }
      }
      const name = wordResolve(command.word_li[0] ?? { braced: false, part_li: [] }, new Map())
      const body_li = bodyScriptLi(name, command.word_li.slice(1), new Map())
      for (const body of body_li) if (blockingTextOf(tclParse(body))) return true
    }
    return false
  },
  heavyWalk = (script, var_map) => {
    for (const command of script) {
      const name = wordResolve(command.word_li[0] ?? { braced: false, part_li: [] }, var_map)
      if (name === 'for' || name === 'while') {
        const cond_word = name === 'for' ? command.word_li[2] : command.word_li[1]
        const cond = cond_word === undefined ? null : wordResolve(cond_word, var_map)
        if (cond !== null) {
          const bound = /[<>]=?\s*(\d+)/.exec(cond)
          if (bound !== null && Number(bound[1]) > HEAVY_LOOP_LIMIT)
            return 'requires more than ' + HEAVY_LOOP_LIMIT + ' loop iterations'
        }
      }
      const body_li = bodyScriptLi(name, command.word_li.slice(1), var_map)
      for (const body of body_li) {
        const nested = tclParse(body)
        const reason = heavyWalk(nested, var_map)
        if (reason !== null) return reason
      }
      for (const word of command.word_li)
        for (const part of word.part_li) {
          if (part.kind === PART_CMD) {
            const reason = heavyWalk(part.script, var_map)
            if (reason !== null) return reason
          }
        }
    }
    return null
  }
export const caseReason = (case_item, proc_li = []) => {
  if (/fuzz/i.test(case_item.name)) return 'requires randomized fuzz corpus'
  for (const [, reason] of case_item.skip_li ?? [])
    if (typeof reason === 'string' && reason !== '') return reason
  for (const tag of case_item.tag_li ?? []) {
    const reason = TAG_REASON_MAP.get(tag)
    if (reason !== undefined && reason !== null) return reason
  }
  const var_map = varMapBuild(case_item.var_li),
    proc_map = procMapBuild(proc_li),
    seen_set = new Set()
  const heavy = heavyWalk(case_item.body, var_map)
  if (heavy !== null) return heavy
  let reason = null
  scriptWalk(case_item.body, (command) => {
    if (reason !== null) return
    reason = commandReason(command, var_map, proc_map, seen_set)
  })
  if (reason !== null) return reason
  if (blockingTextOf(case_item.body)) return 'requires non-blocking script command evaluation'
  return null
}
