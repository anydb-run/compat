#!/usr/bin/env -S bun
// Structural Tcl evaluator used to enumerate Valkey test cases.
//
// It evaluates everything a test file does at file scope: `start_server`,
// `tags`, `foreach`, `if`, user `proc` calls and helper expressions. A `test`
// body is captured as an AST instead of being executed, because the generated
// Rust suite executes it against the live daemon later.

import { PART_TEXT, PART_VAR, tclParse } from './tcl.js'
import { exprEval } from './tclExpr.js'
import {
  formatText,
  globMatch,
  listFormat,
  listParse,
  numParse,
  substText,
  truthy,
  valueText
} from './tclValue.js'

export const SKIP_UNSUPPORTED = 0,
  SKIP_TAG = 1,
  SKIP_SERVER = 2,
  SKIP_COMMAND = 3,
  MAX_LOOP = 10_000,
  ARG_LIST = 'args',
  FLOW_ERROR = 0,
  FLOW_RETURN = 1,
  FLOW_BREAK = 2,
  FLOW_CONTINUE = 3,
  FLOW_OK = 4,
  // Harness-only commands are valid inside test bodies but never at file
  // scope; the converter records the enclosing block as unsupported.
  DEFAULT_VAR_MAP = new Map([
    ['singledb', '0'],
    ['force_resp3', '0'],
    ['ignoreencoding', '0'],
    ['denytags', ''],
    ['allowtags', ''],
    ['skiptests', ''],
    ['only_tests', ''],
    ['large_memory', '0'],
    ['force_failure', '0'],
    ['tls', '0'],
    ['io_threads', '0'],
    ['cluster_mode', '0'],
    ['external', '1'],
    ['verbose', '0'],
    ['durable', '0'],
    ['traceleaks', '0'],
    ['log_req_res', '0'],
    ['other_server_path', ''],
    ['debug_defrag', '0'],
    ['accurate', '0']
  ]),
  HARMLESS_OVERRIDE_SET = new Set([
    'save',
    'appendonly',
    'appendfsync',
    'appendfilename',
    'set-max-intset-entries',
    'set-max-listpack-entries',
    'set-max-listpack-value',
    'hash-max-listpack-entries',
    'hash-max-listpack-value',
    'hash-max-ziplist-entries',
    'hash-max-ziplist-value',
    'zset-max-listpack-entries',
    'zset-max-listpack-value',
    'zset-max-ziplist-entries',
    'zset-max-ziplist-value',
    'list-max-listpack-size',
    'list-max-ziplist-size',
    'list-compress-depth'
  ]),
  HARNESS_NAME_SET = new Set([
    'r',
    's',
    'debug',
    'wait_for_condition',
    'wait_for_ofs_sync',
    'wait_for_blocked_client',
    'wait_for_blocked_clients',
    'wait_replica_online',
    'assert',
    'assert_equal',
    'assert_match',
    'assert_no_match',
    'assert_error',
    'assert_type',
    'assert_encoding',
    'assert_refcount',
    'assert_refcount_morethan',
    'assert_lessthan',
    'assert_lessthan_equal',
    'assert_morethan',
    'assert_morethan_equal',
    'assert_range',
    'assert_failed',
    'assert_not_equal',
    'fail',
    'skip',
    'populate',
    'csvdump',
    'attach_to_replication_stream',
    'read_from_replication_stream',
    'close_replication_stream',
    'assert_replication_stream',
    'wait_for_sync',
    'wait_done_loading',
    'wait_for_value_to_propagate_to_replica'
  ]),
  evalError = (flow, value) => {
    const error = { flow, value }
    if (process.env.TCL_DEBUG !== undefined) {
      error.stack = new Error().stack
      console.error('EVAL-ERROR', flow, JSON.stringify(value))
    }
    return error
  },
  unsupported = (reason) => {
    const error = new Error('unsupported: ' + reason)
    error.unsupported = reason
    return error
  },
  envNew = (file, case_li = []) => ({
    file,
    scope_li: [
      new Map(DEFAULT_VAR_MAP)
    ],
    global_set: new Set(),
    proc_map: new Map(),
    case_li,
    tag_li: [],
    skip_li: [],
    server_level: 0,
    block_id: -1,
    block_seq: 0,
    loop_cnt: 0
  }),
  scopeCur = (env) => env.scope_li[env.scope_li.length - 1],
  scopeOf = (env, name) => {
    if (name.startsWith('::') || env.scope_li.length === 1) return env.scope_li[0]
    const bare = name.replace(/^::/, '')
    if (env.global_set.has(bare)) return env.scope_li[0]
    return scopeCur(env)
  },
  varNameSplit = (name) => {
    const open = name.indexOf('(')
    if (open < 0 || !name.endsWith(')')) return [name, null]
    return [name.slice(0, open), name.slice(open + 1, -1)]
  },
  varGet = (env, raw_name, index) => {
    const [raw_bare, array_index] = varNameSplit(raw_name),
      name = raw_bare.replace(/^::/, ''),
      scope = scopeOf(env, raw_name),
      value = scope.get(name)
    if (value === undefined) {
      if (index !== null || array_index !== null) return ''
      throw evalError(FLOW_ERROR, 'can\'t read "' + raw_name + '": no such variable')
    }
    const key = index ?? array_index
    if (value instanceof Map) {
      if (key === null) throw evalError(FLOW_ERROR, 'can\'t read "' + raw_name + '": variable is array')
      return value.get(key) ?? ''
    }
    if (key !== null) throw evalError(FLOW_ERROR, 'can\'t read "' + raw_name + '": variable isn\'t array')
    return value
  },
  varSet = (env, raw_name, value) => {
    const [raw_bare, array_index] = varNameSplit(raw_name),
      name = raw_bare.replace(/^::/, ''),
      scope = scopeOf(env, raw_name)
    if (array_index === null) {
      scope.set(name, value)
      return value
    }
    let array = scope.get(name)
    if (!(array instanceof Map)) {
      array = new Map()
      scope.set(name, array)
    }
    array.set(array_index, value)
    return value
  },
  varUnset = (env, raw_name) => {
    const [raw_bare, array_index] = varNameSplit(raw_name),
      name = raw_bare.replace(/^::/, ''),
      scope = scopeOf(env, raw_name)
    if (array_index === null) scope.delete(name)
    else {
      const array = scope.get(name)
      if (array instanceof Map) array.delete(array_index)
    }
  },
  partValue = (part, env) => {
    if (part.kind === PART_TEXT) return part.text
    if (part.kind === PART_VAR) {
      const index =
        part.index === null
          ? null
          : part.index.map((inner) => partValue(inner, env)).join('')
      return varGet(env, part.name, index)
    }
    return evalScript(part.script, env)
  },
  wordValue = (word, env) =>
    word.braced
      ? word.part_li[0].text
      : word.part_li.map((part) => partValue(part, env)).join(''),
  wordScript = (word, env) => tclParse(wordValue(word, env)),
  // Evaluates one script and flattens control-flow markers into its result.
  evalScript = (script, env) => {
    let result = ''
    for (const command of script) {
      try {
        result = evalCommand(command, env)
      } catch (error) {
        if (error.line === undefined) error.line = command.line
        throw error
      }
    }
    return result
  },
  evalBody = (body, env) => {
    try {
      return [FLOW_OK, evalScript(body, env)]
    } catch (error) {
      if (error.flow !== undefined) {
        if (
          process.env.TCL_DEBUG !== undefined &&
          error.flow === FLOW_ERROR &&
          error.value === ''
        )
          console.error('EMPTY-FLOW', error.stack)
        return [error.flow, error.value, error.line]
      }
      throw error
    }
  },
  condEval = (word, env) => {
    const text = wordValue(word, env)
    return exprEval(text, envCallbacks(env))
  },
  envCallbacks = (env) => ({
    var: (name, index) => varGet(env, name, index),
    cmd: (text) => evalScript(tclParse(text), env)
  }),
  procBind = (proc, arg_li, _env) => {
    const scope = new Map()
    for (const arg of proc.arg_li) {
      if (arg.name === ARG_LIST) {
        scope.set(ARG_LIST, listFormat(arg_li.slice(arg.pos)))
        continue
      }
      const value = arg_li[arg.pos]
      if (value === undefined) {
        if (arg.def === null)
          throw unsupported('missing required argument ' + arg.name + ' of ' + proc.name)
        scope.set(arg.name, arg.def)
      } else scope.set(arg.name, value)
    }
    return scope
  },
  procCall = (proc, arg_li, env) => {
    const outer = env.scope_li,
      global_set = env.global_set,
      tag_li = env.tag_li,
      skip_li = env.skip_li,
      server_level = env.server_level,
      block_id = env.block_id,
      block_seq = env.block_seq
    env.scope_li = [outer[0], procBind(proc, arg_li, env)]
    env.global_set = new Set()
    try {
      const outcome = evalBody(proc.body, env)
      if (outcome[0] === FLOW_ERROR)
        throw evalError(
          FLOW_ERROR,
          'proc ' + proc.name + ' line ' + outcome[2] + ': ' + outcome[1]
        )
      return outcome[0] === FLOW_RETURN ? outcome[1] : outcome[1]
    } finally {
      env.scope_li = outer
      env.global_set = global_set
      env.tag_li = tag_li
      env.skip_li = skip_li
      env.server_level = server_level
      env.block_id = block_id
      env.block_seq = block_seq
    }
  },
  procDefine = (env, name, arg_word, body_word) => {
    const arg_text = wordValue(arg_word, env),
      arg_li = listParse(arg_text).map((item, pos) => {
        const part_li = listParse(item),
          head = part_li[0] ?? '',
          def = part_li.length > 1 ? part_li.slice(1).join(' ') : null
        return { name: head, def, pos }
      })
    env.proc_map.set(name, {
      name,
      arg_li,
      body: wordScript(body_word, env)
    })
  },
  intParse = (value) => {
    const parsed = numParse(value)
    if (parsed === null || parsed.kind !== 0)
      throw evalError(FLOW_ERROR, 'expected integer, got ' + JSON.stringify(value))
    return parsed.value
  },
  indexParse = (value, len) => {
    const text = String(value)
    if (text === 'end') return len - 1
    const match = /^end(?:-(\d+))?$/.exec(text)
    if (match !== null) return len - 1 - Number(match[1] ?? 0)
    return intParse(text)
  },
  listValue = (value) => listParse(valueText(value)),
  optionParse = (arg_li, known_li) => {
    const opt_li = [],
      rest_li = []
    let at = 0
    while (at < arg_li.length) {
      const text = arg_li[at]
      if (!text.startsWith('-') || text === '--') {
        if (text === '--') ++at
        break
      }
      opt_li.push(text)
      ++at
      if (known_li.includes(text) && at < arg_li.length && !arg_li[at].startsWith('-')) {
        opt_li.push(arg_li[at])
        ++at
      }
    }
    while (at < arg_li.length) rest_li.push(arg_li[at++])
    return [opt_li, rest_li]
  },
  // ---- Built-in commands -------------------------------------------------
  cmdSet = (env, arg_li) => {
    if (arg_li.length === 1) return varGet(env, arg_li[0], null)
    if (arg_li.length !== 2) throw evalError(FLOW_ERROR, 'wrong # args: set')
    return varSet(env, arg_li[0], arg_li[1])
  },
  cmdUnset = (env, arg_li) => {
    for (const name of arg_li) if (name !== '-nocomplain') varUnset(env, name)
    return ''
  },
  cmdIncr = (env, arg_li) => {
    const step = arg_li[1] === undefined ? 1 : intParse(arg_li[1]),
      value = intParse(varGet(env, arg_li[0], null)) + step
    varSet(env, arg_li[0], String(value))
    return String(value)
  },
  cmdAppend = (env, arg_li) => {
    const value = varGet(env, arg_li[0], null) + arg_li.slice(1).join('')
    varSet(env, arg_li[0], value)
    return value
  },
  cmdLappend = (env, arg_li) => {
    const value = arg_li.length === 1 ? varGet(env, arg_li[0], null) : listFormat([...listValue(varGet(env, arg_li[0], null)), ...arg_li.slice(1)])
    varSet(env, arg_li[0], value)
    return value
  },
  cmdLindex = (env, arg_li) => {
    let item_li = listValue(arg_li[0])
    for (let idx = 1; idx < arg_li.length; ++idx) {
      const pos = indexParse(arg_li[idx], item_li.length)
      const value = item_li[pos]
      if (value === undefined) return ''
      if (idx === arg_li.length - 1) return value
      item_li = listValue(value)
    }
    return ''
  },
  cmdLrange = (env, arg_li) => {
    const item_li = listValue(arg_li[0]),
      first = Math.max(0, indexParse(arg_li[1], item_li.length)),
      last = indexParse(arg_li[2], item_li.length)
    return listFormat(item_li.slice(first, last + 1))
  },
  cmdLinsert = (env, arg_li) => {
    const item_li = listValue(arg_li[0]),
      pos = Math.max(0, Math.min(item_li.length, indexParse(arg_li[1], item_li.length)))
    return listFormat([...item_li.slice(0, pos), ...arg_li.slice(2), ...item_li.slice(pos)])
  },
  cmdLsearch = (env, arg_li) => {
    const [opt_li, rest_li] = optionParse(arg_li, ['-index']),
      item_li = listValue(rest_li[0]),
      pattern = rest_li[1],
      exact = opt_li.includes('-exact'),
      nocase = opt_li.includes('-nocase'),
      all = opt_li.includes('-all'),
      negate = opt_li.includes('-not'),
      inline = opt_li.includes('-inline'),
      matchOf = (item) => {
        const left = nocase ? item.toLowerCase() : item,
          right = nocase ? pattern.toLowerCase() : pattern
        return exact ? left === right : globMatch(right, left)
      },
      found_li = []
    for (let idx = 0; idx < item_li.length; ++idx) {
      const hit = matchOf(item_li[idx]) !== negate
      if (hit) found_li.push(inline ? [idx, item_li[idx]] : [idx])
    }
    if (all) return listFormat(found_li.map((pair) => pair[inline ? 1 : 0]))
    if (found_li.length === 0) return '-1'
    return found_li[0][inline ? 1 : 0]
  },
  cmdLsort = (env, arg_li) => {
    const [opt_li, rest_li] = optionParse(arg_li, ['-index']),
      item_li = [...listValue(rest_li[0])],
      nocase = opt_li.includes('-nocase'),
      integer = opt_li.includes('-integer'),
      real = opt_li.includes('-real'),
      decreasing = opt_li.includes('-decreasing'),
      unique = opt_li.includes('-unique'),
      index_at = opt_li.indexOf('-index'),
      index = index_at < 0 ? null : opt_li[index_at + 1],
      keyOf = (item) =>
        index === null ? item : listValue(item)[indexParse(index, listValue(item).length)] ?? '',
      compare = (left, right) => {
        const left_key = keyOf(left),
          right_key = keyOf(right)
        if (integer) return intParse(left_key) - intParse(right_key)
        if (real) {
          const left_num = numParse(left_key),
            right_num = numParse(right_key)
          return (left_num?.value ?? 0) - (right_num?.value ?? 0)
        }
        const left_text = nocase ? left_key.toLowerCase() : left_key,
          right_text = nocase ? right_key.toLowerCase() : right_key
        return left_text < right_text ? -1 : left_text > right_text ? 1 : 0
      }
    item_li.sort(compare)
    const sorted_li = decreasing ? item_li.reverse() : item_li
    return listFormat(unique ? sorted_li.filter((item, pos) => pos === 0 || compare(sorted_li[pos - 1], item) !== 0) : sorted_li)
  },
  cmdString = (env, arg_li) => {
    const sub = arg_li[0]
    if (sub === 'length') return String(valueText(arg_li[1]).length)
    if (sub === 'range') {
      const text = valueText(arg_li[1]),
        first = Math.max(0, indexParse(arg_li[2], text.length)),
        last = indexParse(arg_li[3], text.length)
      return text.slice(first, last + 1)
    }
    if (sub === 'index') return valueText(arg_li[1])[indexParse(arg_li[2], valueText(arg_li[1]).length)] ?? ''
    if (sub === 'tolower') return valueText(arg_li[1]).toLowerCase()
    if (sub === 'toupper') return valueText(arg_li[1]).toUpperCase()
    if (sub === 'repeat') return valueText(arg_li[1]).repeat(intParse(arg_li[2]))
    if (sub === 'reverse') return [...valueText(arg_li[1])].reverse().join('')
    if (sub === 'trim') return valueText(arg_li[1]).replace(/^[\s]+|[\s]+$/g, '')
    if (sub === 'trimleft') return valueText(arg_li[1]).replace(/^[\s]+/, '')
    if (sub === 'trimright') return valueText(arg_li[1]).replace(/[\s]+$/, '')
    if (sub === 'compare') {
      const nocase = arg_li.includes('-nocase'),
        left = valueText(arg_li[arg_li.length - 2]),
        right = valueText(arg_li[arg_li.length - 1]),
        left_text = nocase ? left.toLowerCase() : left,
        right_text = nocase ? right.toLowerCase() : right
      return left_text < right_text ? '-1' : left_text > right_text ? '1' : '0'
    }
    if (sub === 'equal') {
      const nocase = arg_li.includes('-nocase'),
        left = valueText(arg_li[arg_li.length - 2]),
        right = valueText(arg_li[arg_li.length - 1])
      return (nocase ? left.toLowerCase() === right.toLowerCase() : left === right) ? '1' : '0'
    }
    if (sub === 'match') {
      const nocase = arg_li.includes('-nocase'),
        pattern = valueText(arg_li[arg_li.length - 2]),
        value = valueText(arg_li[arg_li.length - 1])
      return globMatch(nocase ? pattern.toLowerCase() : pattern, nocase ? value.toLowerCase() : value) ? '1' : '0'
    }
    if (sub === 'first') return String(valueText(arg_li[2]).indexOf(valueText(arg_li[1])))
    if (sub === 'last') return String(valueText(arg_li[2]).lastIndexOf(valueText(arg_li[1])))
    if (sub === 'map') {
      const mapping = listValue(arg_li[1])
      let out = valueText(arg_li[2])
      for (let idx = 0; idx + 1 < mapping.length; idx += 2) out = out.replaceAll(mapping[idx], mapping[idx + 1])
      return out
    }
    if (sub === 'is') {
      const kind = arg_li[1],
        value = valueText(arg_li[2])
      if (kind === 'integer') return /^[+-]?\d+$/.test(value) ? '1' : '0'
      if (kind === 'double') return numParse(value) !== null ? '1' : '0'
      if (kind === 'alpha') return /^[A-Za-z]+$/.test(value) ? '1' : '0'
      if (kind === 'digit') return /^\d+$/.test(value) ? '1' : '0'
      if (kind === 'boolean') return /^(0|1|true|false|yes|no)$/i.test(value) ? '1' : '0'
    }
    throw unsupported('string ' + sub)
  },
  cmdArray = (env, arg_li) => {
    const sub = arg_li[0],
      name = arg_li[1]
    if (sub === 'set') {
      const pair_li = listValue(arg_li[2])
      for (let idx = 0; idx + 1 < pair_li.length; idx += 2) varSet(env, name + '(' + pair_li[idx] + ')', pair_li[idx + 1])
      return ''
    }
    if (sub === 'get') {
      const value = scopeOf(env, name).get(name.replace(/^::/, ''))
      if (!(value instanceof Map)) return ''
      const flat_li = []
      for (const [key, item] of value) flat_li.push(key, item)
      return listFormat(flat_li)
    }
    if (sub === 'names') {
      const value = scopeOf(env, name).get(name.replace(/^::/, ''))
      return value instanceof Map ? listFormat([...value.keys()]) : ''
    }
    if (sub === 'exists') {
      return scopeOf(env, name).get(name.replace(/^::/, '')) instanceof Map ? '1' : '0'
    }
    if (sub === 'size') {
      const value = scopeOf(env, name).get(name.replace(/^::/, ''))
      return value instanceof Map ? String(value.size) : '0'
    }
    if (sub === 'unset') {
      varUnset(env, name)
      return ''
    }
    throw unsupported('array ' + sub)
  },
  cmdDict = (env, arg_li) => {
    const sub = arg_li[0],
      flatOf = (value) => listValue(value)
    if (sub === 'create') return listFormat(arg_li.slice(1))
    if (sub === 'get') {
      let flat_li = flatOf(arg_li[1])
      for (const key of arg_li.slice(2)) {
        const pos = flat_li.indexOf(key)
        if (pos < 0) return ''
        flat_li = flatOf(flat_li[pos + 1])
      }
      return flat_li.join(' ')
    }
    if (sub === 'exists') {
      let flat_li = flatOf(arg_li[1])
      for (const key of arg_li.slice(2)) {
        const pos = flat_li.indexOf(key)
        if (pos < 0) return '0'
        flat_li = flatOf(flat_li[pos + 1])
      }
      return '1'
    }
    if (sub === 'keys') {
      const flat_li = flatOf(arg_li[1]),
        key_li = []
      for (let idx = 0; idx + 1 < flat_li.length; idx += 2) key_li.push(flat_li[idx])
      return listFormat(key_li)
    }
    if (sub === 'values') {
      const flat_li = flatOf(arg_li[1]),
        value_li = []
      for (let idx = 0; idx + 1 < flat_li.length; idx += 2) value_li.push(flat_li[idx + 1])
      return listFormat(value_li)
    }
    if (sub === 'size') return String(Math.floor(flatOf(arg_li[1]).length / 2))
    if (sub === 'merge') {
      const merged = []
      for (const value of arg_li.slice(1)) merged.push(...flatOf(value))
      return listFormat(merged)
    }
    throw unsupported('dict ' + sub)
  },
  cmdInfo = (env, arg_li) => {
    const sub = arg_li[0]
    if (sub === 'exists') return scopeOf(env, arg_li[1]).has(arg_li[1].replace(/^::/, '')) ? '1' : '0'
    if (sub === 'commands') return listFormat([...BUILTIN_MAP.keys(), ...env.proc_map.keys()].sort())
    if (sub === 'procs') return listFormat([...env.proc_map.keys()].sort())
    if (sub === 'args') {
      const proc = env.proc_map.get(arg_li[1])
      return proc === undefined ? '' : listFormat(proc.arg_li.map((arg) => arg.name))
    }
    if (sub === 'body') {
      const proc = env.proc_map.get(arg_li[1])
      return proc === undefined ? '' : JSON.stringify(proc.body)
    }
    if (sub === 'level') return '0'
    if (sub === 'patchlevel') return '8.6.16'
    if (sub === 'hostname') return 'localhost'
    if (sub === 'script') return env.file
    throw unsupported('info ' + sub)
  },
  cmdIf = (env, arg_li, word_li) => {
    let at = 0
    while (at < word_li.length) {
      const cond_word = word_li[at],
        body_word = word_li[at + 1]
      if (body_word === undefined) throw evalError(FLOW_ERROR, 'wrong # args: if')
      if (truthy(exprEval(wordValue(cond_word, env), envCallbacks(env))))
        return evalScript(wordScript(body_word, env), env)
      at += 2
      if (wordValue(word_li[at] ?? tclParseValue(''), env) === 'then') ++at
      if (at >= word_li.length) return ''
      const marker = wordValue(word_li[at], env)
      if (marker === 'elseif') {
        ++at
        continue
      }
      if (marker === 'else') return evalScript(wordScript(word_li[at + 1], env), env)
      return ''
    }
    return ''
  },
  cmdWhile = (env, arg_li, word_li) => {
    const body = wordScript(word_li[1], env)
    let result = ''
    for (let cnt = 0; cnt < MAX_LOOP; ++cnt) {
      if (!truthy(exprEval(wordValue(word_li[0], env), envCallbacks(env)))) return result
      const outcome = evalBody(body, env)
      if (outcome[0] === FLOW_BREAK) return result
      if (outcome[0] === FLOW_CONTINUE) continue
      if (outcome[0] === FLOW_RETURN) throw evalError(FLOW_RETURN, outcome[1])
      result = outcome[1]
    }
    throw unsupported('while loop exceeds ' + MAX_LOOP + ' iterations')
  },
  cmdFor = (env, arg_li, word_li) => {
    evalScript(wordScript(word_li[0], env), env)
    const cond = wordValue(word_li[1], env),
      next = wordScript(word_li[2], env),
      body = wordScript(word_li[3], env)
    let result = ''
    for (let cnt = 0; cnt < MAX_LOOP; ++cnt) {
      if (!truthy(exprEval(cond, envCallbacks(env)))) return result
      const outcome = evalBody(body, env)
      if (outcome[0] === FLOW_BREAK) return result
      if (outcome[0] === FLOW_RETURN) throw evalError(FLOW_RETURN, outcome[1])
      result = outcome[1]
      evalScript(next, env)
    }
    throw unsupported('for loop exceeds ' + MAX_LOOP + ' iterations')
  },
  cmdForeach = (env, arg_li, word_li) => {
    const body = wordScript(word_li[word_li.length - 1], env)
    let result = ''
    for (let pair_at = 0; pair_at + 1 < word_li.length - 1; pair_at += 2) {
      const name_li = listParse(wordValue(word_li[pair_at], env)),
        value_li = listParse(wordValue(word_li[pair_at + 1], env))
      for (let at = 0; at < value_li.length; at += name_li.length) {
        for (let idx = 0; idx < name_li.length; ++idx)
          varSet(env, name_li[idx], value_li[at + idx] ?? '')
        const outcome = evalBody(body, env)
        if (outcome[0] === FLOW_BREAK) return result
        if (outcome[0] === FLOW_RETURN) throw evalError(FLOW_RETURN, outcome[1])
        result = outcome[1]
      }
    }
    return result
  },
  cmdSwitch = (env, arg_li, word_li) => {
    let at = 0,
      mode = 'exact'
    while (at < arg_li.length && arg_li[at].startsWith('-')) {
      if (arg_li[at] === '-exact') mode = 'exact'
      else if (arg_li[at] === '-glob') mode = 'glob'
      else if (arg_li[at] === '-regexp') mode = 'regexp'
      else if (arg_li[at] === '--') ++at
      ++at
    }
    const value = wordValue(word_li[at], env),
      pattern_li = listParse(wordValue(word_li[at + 1], env))
    for (let idx = 0; idx + 1 < pattern_li.length; idx += 2) {
      const pattern = pattern_li[idx]
      if (pattern === 'default' || (mode === 'exact' ? pattern === value : globMatch(pattern, value)))
        return evalScript(tclParse(pattern_li[idx + 1]), env)
    }
    return ''
  },
  tclParseValue = (text) => ({ braced: true, part_li: [{ kind: PART_TEXT, text }] }),
  cmdCatch = (env, arg_li, word_li) => {
    try {
      evalScript(wordScript(word_li[0], env), env)
      if (arg_li[1] !== undefined) varSet(env, arg_li[1], '')
      return '0'
    } catch (error) {
      if (error.flow === FLOW_RETURN) return evalError(FLOW_RETURN, error.value)
      const message = error.flow === FLOW_ERROR ? error.value : error.message
      if (arg_li[1] !== undefined) varSet(env, arg_li[1], message)
      return '1'
    }
  },
  cmdReturn = (env, arg_li) => {
    let at = 0,
      value = ''
    while (at < arg_li.length && arg_li[at].startsWith('-')) {
      if (arg_li[at] === '-code') {
        at += 2
        continue
      }
      if (arg_li[at] === '-errorinfo' || arg_li[at] === '-level') {
        at += 2
        continue
      }
      ++at
    }
    value = arg_li[at] ?? ''
    if (value === '' && arg_li.length === 0) value = ''
    throw evalError(FLOW_RETURN, value)
  },
  cmdEval = (env, arg_li) => evalScript(tclParse(arg_li.join(' ')), env),
  cmdUplevel = (env, arg_li) => {
    let at = 0
    if (/^\d+$/.test(arg_li[0] ?? '')) ++at
    const saved = env.scope_li
    if (env.scope_li.length > 1) env.scope_li = env.scope_li.slice(0, -1)
    try {
      return evalScript(tclParse(arg_li.slice(at).join(' ')), env)
    } finally {
      env.scope_li = saved
    }
  },
  cmdGlobal = (env, arg_li) => {
    for (const name of arg_li) env.global_set.add(name.replace(/^::/, ''))
    return ''
  },
  cmdVariable = (env, arg_li) => {
    for (let idx = 0; idx < arg_li.length; idx += 2) {
      env.global_set.add(arg_li[idx].replace(/^::/, ''))
      if (arg_li[idx + 1] !== undefined && varGet(env, arg_li[idx], null) === '')
        varSet(env, arg_li[idx], arg_li[idx + 1])
    }
    return ''
  },
  cmdFormat = (env, arg_li) => formatText(arg_li[0], arg_li.slice(1)),
  cmdExpr = (env, arg_li) => valueText(exprEval(arg_li.join(' '), envCallbacks(env))),
  cmdSubst = (env, arg_li) => {
    const text = arg_li[arg_li.length - 1] ?? ''
    if (
      arg_li.includes('-nobackslashes') ||
      arg_li.includes('-nocommands') ||
      arg_li.includes('-novariables')
    )
      throw unsupported('subst with options')
    return substText(text, envCallbacks(env))
  },
  cmdProc = (env, arg_li, word_li) => {
    procDefine(env, arg_li[0], word_li[1], word_li[2])
    return ''
  },
  cmdBreak = () => {
    throw evalError(FLOW_BREAK, '')
  },
  cmdContinue = () => {
    throw evalError(FLOW_CONTINUE, '')
  },
  cmdError = (env, arg_li) => {
    throw evalError(FLOW_ERROR, arg_li[0] ?? '')
  },
  varSnapshot = (env) => {
    const name_map = new Map()
    for (const scope of env.scope_li)
      for (const [name, value] of scope) name_map.set(name, value)
    const item_li = []
    for (const [name, value] of name_map) {
      if (typeof value === 'string' && DEFAULT_VAR_MAP.get(name) === value) continue
      if (value instanceof Map) {
        const pair_li = []
        for (const [key, item] of value) pair_li.push([key, item])
        item_li.push([name, { array: pair_li }])
      } else item_li.push([name, value])
    }
    return item_li
  },
  cmdTest = (env, arg_li, word_li) => {
    const name = arg_li[0],
      body_word = word_li[1]
    if (body_word === undefined) throw unsupported('test without body: ' + name)
    const
      expected = arg_li[2] === undefined ? null : arg_li[2],
      tag_li = arg_li[3] === undefined ? [] : listParse(arg_li[3]),
      body = body_word === undefined ? [] : wordScript(body_word, env)
    env.case_li.push({
      name,
      expected,
      tag_li: [...env.tag_li, ...tag_li],
      skip_li: [...env.skip_li],
      block_id: env.block_id,
      var_li: varSnapshot(env),
      body
    })
    return ''
  },
  cmdTags = (env, arg_li, word_li) => {
    const tag_li = listParse(arg_li[0]),
      saved = env.tag_li
    env.tag_li = [...env.tag_li, ...tag_li]
    try {
      return evalScript(wordScript(word_li[1], env), env)
    } finally {
      env.tag_li = saved
    }
  },
  cmdStartServer = (env, arg_li, word_li) => {
    const options = arg_li[0] ?? '',
      pair_li = listParse(options),
      opt_map = new Map()
    for (let idx = 0; idx + 1 < pair_li.length; idx += 2) opt_map.set(pair_li[idx], pair_li[idx + 1])
    const tag_li = opt_map.has('tags') ? listParse(opt_map.get('tags')) : [],
      override_li = opt_map.has('overrides') ? listParse(opt_map.get('overrides')) : [],
      saved_tag = env.tag_li,
      saved_skip = env.skip_li,
      body = word_li[1]
    env.tag_li = [...env.tag_li, ...tag_li]
    env.skip_li = [...env.skip_li]
    if (env.server_level > 0) env.skip_li.push([SKIP_SERVER, 'requires nested server'])
    if (opt_map.has('config') || opt_map.has('config_lines'))
      env.skip_li.push([SKIP_SERVER, 'requires custom server configuration'])
    if (override_li.length > 0) {
      const bad_li = []
      for (let idx = 0; idx + 1 < override_li.length; idx += 2)
        if (!HARMLESS_OVERRIDE_SET.has(override_li[idx])) bad_li.push(override_li[idx])
      if (bad_li.length > 0)
        env.skip_li.push([SKIP_SERVER, 'requires server overrides ' + bad_li.join(',')])
    }
    ++env.server_level
    const saved_block = env.block_id
    env.block_id = ++env.block_seq
    try {
      return body === undefined ? '' : evalScript(wordScript(body, env), env)
    } finally {
      --env.server_level
      env.block_id = saved_block
      env.tag_li = saved_tag
      env.skip_li = saved_skip
    }
  },
  cmdStartCluster = (env, arg_li, word_li) => {
    const body = word_li[word_li.length - 1],
      saved = env.skip_li
    env.skip_li = [...env.skip_li, [SKIP_SERVER, 'requires cluster mode']]
    const saved_block = env.block_id
    env.block_id = ++env.block_seq
    try {
      return body === undefined ? '' : evalScript(wordScript(body, env), env)
    } finally {
      env.skip_li = saved
      env.block_id = saved_block
    }
  },
  cmdRunSolo = (env, arg_li, word_li) => {
    const body = word_li[1],
      saved = env.skip_li
    env.skip_li = [...env.skip_li, [SKIP_SERVER, 'requires run_solo isolation']]
    const saved_block = env.block_id
    env.block_id = ++env.block_seq
    try {
      return body === undefined ? '' : evalScript(wordScript(body, env), env)
    } finally {
      env.skip_li = saved
      env.block_id = saved_block
    }
  },
  cmdR = (env, arg_li) => {
    if ((arg_li[0] ?? '').toLowerCase() === 'config' && (arg_li[1] ?? '').toLowerCase() === 'get')
      return listFormat([arg_li[2] ?? '', '0'])
    return ''
  },
  cmdSrv = (env, arg_li) => {
    if (arg_li[arg_li.length - 1] === 'host') return '127.0.0.1'
    if (arg_li[arg_li.length - 1] === 'port') return '6379'
    return ''
  },
  cmdConfigGetSet = (env, arg_li) => {
    env.skip_li.push([SKIP_COMMAND, 'requires CONFIG SET ' + (arg_li[0] ?? '')])
    return ''
  },
  cmdConfigSet = (env, _arg_li) => {
    env.skip_li.pop()
    return ''
  },
  cmdS = () => '',
  cmdSource = () => '',
  cmdPuts = () => '',
  cmdAfter = () => '',
  cmdPid = () => '1',
  cmdClock = (env, arg_li) => {
    const sub = arg_li[0] ?? 'seconds'
    if (sub === 'milliseconds') return String(Date.now())
    if (sub === 'seconds') return String(Math.floor(Date.now() / 1000))
    if (sub === 'microseconds') return String(Date.now() * 1000)
    if (sub === 'format') return new Date().toString()
    throw unsupported('clock ' + sub)
  },
  cmdFile = (env, arg_li) => {
    const sub = arg_li[0]
    if (sub === 'join') return arg_li.slice(1).join('/').replaceAll(/\/+/g, '/')
    if (sub === 'dirname') return arg_li[1].replace(/\/[^/]*$/, '')
    if (sub === 'tail') return arg_li[1].replace(/^.*\//, '')
    if (sub === 'extension') {
      const match = /\.[^./]*$/.exec(arg_li[1])
      return match === null ? '' : match[0]
    }
    if (sub === 'rootname') return arg_li[1].replace(/\.[^./]*$/, '')
    if (sub === 'exists') return '0'
    if (sub === 'isdirectory') return '0'
    if (sub === 'mkdir' || sub === 'delete') return ''
    if (sub === 'attributes') return ''
    throw unsupported('file ' + sub)
  },
  cmdRandomInt = (env, arg_li) => String(Math.floor(Math.random() * intParse(arg_li[0]))),
  cmdRandomRange = (env, arg_li) => String(intParse(arg_li[0]) + Math.floor(Math.random() * (intParse(arg_li[1]) - intParse(arg_li[0]) + 1))),
  cmdRoundFloat = (env, arg_li) => formatText('%.10g', arg_li),
  cmdTmpdir = (env, arg_li) => '/tmp/anydb-valkey-' + (arg_li[0] ?? 'tmp'),
  cmdTmpfile = (env, arg_li) => '/tmp/anydb-valkey-' + (arg_li[0] ?? 'tmp'),
  cmdGenerateLarge = () => listFormat(['listpack', 'hello', 'quicklist', 'x'.repeat(8192)]),
  cmdUnsupported = (name) => (_env, _arg_li) => {
    throw unsupported('requires ' + name.toUpperCase())
  },
  builtinLi = [
    ['set', cmdSet],
    ['unset', cmdUnset],
    ['incr', cmdIncr],
    ['append', cmdAppend],
    ['lappend', cmdLappend],
    ['lindex', cmdLindex],
    ['lrange', cmdLrange],
    ['linsert', cmdLinsert],
    ['lsearch', cmdLsearch],
    ['lsort', cmdLsort],
    ['llength', (env, arg_li) => String(listValue(arg_li[0]).length)],
    ['list', (env, arg_li) => listFormat(arg_li)],
    ['lrepeat', (env, arg_li) => listFormat(Array.from({ length: intParse(arg_li[0]) }, () => arg_li.slice(1)).flat())],
    ['concat', (env, arg_li) => listFormat(arg_li.flatMap((item) => listValue(item)))],
    ['split', (env, arg_li) => listFormat(arg_li[1] === undefined ? [...arg_li[0]] : splitText(arg_li[0], arg_li[1]))],
    ['join', (env, arg_li) => listValue(arg_li[0]).join(arg_li[1] ?? ' ')],
    ['string', cmdString],
    ['format', cmdFormat],
    ['array', cmdArray],
    ['dict', cmdDict],
    ['info', cmdInfo],
    ['expr', cmdExpr],
    ['if', cmdIf],
    ['while', cmdWhile],
    ['for', cmdFor],
    ['foreach', cmdForeach],
    ['switch', cmdSwitch],
    ['catch', cmdCatch],
    ['return', cmdReturn],
    ['break', cmdBreak],
    ['continue', cmdContinue],
    ['error', cmdError],
    ['eval', cmdEval],
    ['uplevel', cmdUplevel],
    ['global', cmdGlobal],
    ['variable', cmdVariable],
    ['proc', cmdProc],
    ['subst', cmdSubst],
    ['test', cmdTest],
    ['tags', cmdTags],
    ['start_server', cmdStartServer],
    ['start_cluster', cmdStartCluster],
    ['start_multiple_servers', cmdStartCluster],
    ['run_solo', cmdRunSolo],
    ['source', cmdSource],
    ['puts', cmdPuts],
    ['after', cmdAfter],
    ['pid', cmdPid],
    ['pwd', () => '/tmp'],
    ['clock', cmdClock],
    ['file', cmdFile],
    ['randomInt', cmdRandomInt],
    ['randomRange', cmdRandomRange],
    ['roundFloat', cmdRoundFloat],
    ['memory_usage', () => '0'],
    ['debug_digest_value', () => ''],
    ['cmdrstat', () => ''],
    ['tmpdir', cmdTmpdir],
    ['tmpfile', cmdTmpfile],
    ['generate_largevalue_test_array', cmdGenerateLarge],
    ['srv', cmdSrv],
    ['s', cmdS],
    ['config_get_set', cmdConfigGetSet],
    ['config_set', cmdConfigSet],
    ['randstring', (env, arg_li) => {
      const min = intParse(arg_li[0] ?? '0'),
        max = intParse(arg_li[1] ?? String(min)),
        len = min + Math.floor(Math.random() * (max - min + 1))
      return 'x'.repeat(len)
    }],
    // File-scope setup commands never change a captured case body; the case
    // capability analysis marks the blocks that truly need them.
    ['r', cmdR],
    ['debug', () => ''],
    ['reconnect', () => ''],
    ['valkey_client', () => 'r'],
    ['valkey_deferring_client', () => 'r'],
    ['exec', () => ''],
    ['open', () => ''],
    ['close', () => ''],
    ['read', () => ''],
    ['gets', () => ''],
    ['fconfigure', () => ''],
    ['flush', () => ''],
    ['eof', () => '0'],
    ['glob', () => ''],
    ['socket', () => ''],
    ['exit', () => {
      throw unsupported('requires process exit')
    }]
  ],
  splitText = (text, split_chars) => {
    if (split_chars === '') return [...text]
    const item_li = []
    let item = ''
    for (const ch of text) {
      if (split_chars.includes(ch)) {
        item_li.push(item)
        item = ''
      } else item += ch
    }
    item_li.push(item)
    return item_li
  },
  BUILTIN_MAP = new Map(builtinLi),
  evalCommand = (command, env) => {
    const word_li = command.word_li
    if (word_li.length === 0) return ''
    const name = wordValue(word_li[0], env),
      arg_word_li = word_li.slice(1)
    if (process.env.TCL_DEBUG !== undefined)
      console.error('tcl-cmd', command.line, name)
    const arg_li = []
    for (let idx = 0; idx < arg_word_li.length; ++idx) {
      const word = arg_word_li[idx]
      const literal = word.braced ? word.part_li[0].text : null
      if (literal === '*' && idx + 1 < arg_word_li.length) {
        arg_li.push(...listParse(wordValue(arg_word_li[idx + 1], env)))
        ++idx
        continue
      }
      arg_li.push(wordValue(word, env))
    }
    const
      proc = env.proc_map.get(name)
    if (proc !== undefined) return procCall(proc, arg_li, env)
    const builtin = BUILTIN_MAP.get(name)
    if (builtin !== undefined) return builtin(env, arg_li, arg_word_li)
    // File-scope harness calls and setup commands only inspect live state; the
    // captured case bodies never run here, so their result does not matter.
    if (env.skip_li.length > 0 || HARNESS_NAME_SET.has(name)) return ''
    throw unsupported('requires command ' + name)
  }

export const evalScriptTree = evalScript,
  evalCommandTree = evalCommand,
  envNewEval = envNew,
  varGetEval = varGet,
  varSetEval = varSet,
  wordValueEval = wordValue

// Collects every case from one parsed file and annotates server/tag skips.
export const caseCollect = (script, file) => {
  const env = envNew(file),
    error_li = []
  try {
    evalScript(script, env)
  } catch (error) {
    if (process.env.TCL_DEBUG !== undefined && error.stack !== undefined) console.error(error.stack)
    if (process.env.TCL_DEBUG !== undefined && error.flow !== undefined) console.error('flow', error.flow, JSON.stringify(error.value))
    const line = error.line === undefined ? '' : 'line ' + error.line + ': '
    if (error.unsupported !== undefined) error_li.push(line + error.unsupported)
    else if (error.flow === FLOW_ERROR) error_li.push(line + error.value)
    else error_li.push(line + error.message)
  }
  const proc_li = []
  for (const proc of env.proc_map.values())
    proc_li.push({
      name: proc.name,
      arg_li: proc.arg_li.map((arg) => ({ name: arg.name, def: arg.def })),
      body: proc.body
    })
  return {
    case_li: env.case_li.map((item, idx) => ({ ...item, id: idx, file })),
    error_li,
    proc_li,
    script
  }
}
