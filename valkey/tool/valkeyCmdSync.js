#!/usr/bin/env -S bun
// Offline synchronization and verification entry point for the Valkey command
// catalogue.
//
// `arguments` trees stay exclusively in `valkey_commands.json` and are checked
// in `--check` mode rather than being compiled into Rust `data/*.rs`.
//
// Supported CLI flags:
//   --source <dir>     Offline upstream checkout with `src/commands/*.json`
//                      and optional `src/version.h`.
//   --out <file>       Catalogue JSON path (defaults to `valkey_commands.json`).
//   --table-dir <dir>  Generated Rust command table directory for checks.
//   --check            Verify without modifying any file; returns non-zero on
//                      version, core/module set, `arguments`, duplicate flag,
//                      key position (`begin_search`/`find_keys`), or tip diffs.
//   --sync-table       Also regenerate `anydb/db/valkey/proto/src/command_table`
//                      and require a clean git diff.
//
// `-1` is a real arity sentinel (`SUBSCRIBE`) and `lastkey: -1` names the last
// key (`DEL`); both stay verbatim in the export.

import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MODULE_COMMAND_LI } from '../../../anydb/db/valkey/proto/tool/command_table_gen.js'

export const ROOT_DIR = join(import.meta.dirname, '..', '..', '..'),
  TOOL_DIR = import.meta.dirname,
  COMMAND_JSON = join(TOOL_DIR, 'valkey_commands.json'),
  DEFAULT_SOURCE = join(ROOT_DIR, 'ref', 'protocol', 'valkey'),
  GENERATOR = join(ROOT_DIR, 'anydb', 'db', 'valkey', 'proto', 'tool', 'command_table_gen.js'),
  TABLE_DIR = join(ROOT_DIR, 'anydb', 'db', 'valkey', 'proto', 'src', 'command_table'),
  GIT_PATH = 'db/valkey/proto/src/command_table',
  ANYDB_DIR = join(ROOT_DIR, 'anydb'),
  CATALOG_VERSION = 2,
  SOURCE_CORE = 'core',
  SOURCE_MODULE = 'module',
  EMPTY = 'EMPTY',
  // Every key specification field is validated against the upstream shape.
  BEGIN_KIND_INDEX = 0,
  BEGIN_KIND_KEYWORD = 1,
  BEGIN_KIND_UNKNOWN = 2,
  FIND_KIND_RANGE = 0,
  FIND_KIND_KEYNUM = 1,
  FIND_KIND_UNKNOWN = 2,
  fail = (msg) => {
    throw new Error('valkeyCmdSync: ' + msg)
  },
  cmpText = (left, right) => (left < right ? -1 : left > right ? 1 : 0),
  // Rejects duplicate entries explicitly rather than deduplicating silently.
  checkedSorted = (name, field, item_li = []) => {
    if (!Array.isArray(item_li)) fail(name + ' ' + field + ' must be an array')
    const seen = new Set()
    for (const item of item_li) {
      if (typeof item !== 'string')
        fail(name + ' ' + field + ' has non-string entry ' + String(item))
      if (seen.has(item)) fail(name + ' ' + field + ' has duplicate flag ' + item)
      seen.add(item)
    }
    return [...seen].sort(cmpText)
  },
  // Sorts object keys recursively while preserving argument array order.
  canonicalValue = (value) => {
    if (value === null || typeof value !== 'object') return value
    if (Array.isArray(value)) return value.map(canonicalValue)
    const out = {}
    for (const key of Object.keys(value).sort(cmpText)) {
      if (value[key] !== undefined) out[key] = canonicalValue(value[key])
    }
    return out
  },
  argumentsNorm = (name, raw) => {
    if (raw === undefined) return []
    if (!Array.isArray(raw)) fail(name + ' arguments must be an array')
    return canonicalValue(raw)
  },
  // Reads one upstream checkout directory, preferring CLI override then env.
  sourceDir = (override) => {
    if (override !== null && override !== undefined && override.trim() !== '') return override
    const dir = process.env.VALKEY_SOURCE ?? process.env.UPSTREAM_SOURCE
    return dir === undefined || dir.trim() === '' ? DEFAULT_SOURCE : dir
  },
  versionLoad = async (source_dir) => {
    const version_path = join(source_dir, 'src', 'version.h')
    if (!existsSync(version_path)) return 'unknown'
    const text = await readFile(version_path, 'utf8'),
      match =
        /#define\s+VALKEY_VERSION\s+"([^"]+)"/.exec(text) ??
        /#define\s+REDIS_VERSION\s+"([^"]+)"/.exec(text)
    if (match === null) fail('missing version macro in ' + version_path)
    return match[1]
  },
  rustText = (text) => {
    let out = ''
    let idx = 0
    while (idx < text.length) {
      const ch = text[idx]
      if (ch !== '\\') {
        out += ch
        ++idx
        continue
      }
      const next = text[idx + 1]
      if (next === 'n') out += '\n'
      else if (next === 'r') out += '\r'
      else if (next === 't') out += '\t'
      else if (next === '0') out += '\0'
      else out += next
      idx += 2
    }
    return out
  },
  // Decodes one generated `b"..."` byte string.
  byteStrDecode = (text) => {
    const match = /^b"(.*)"$/s.exec(text.trim())
    if (match === null) fail('invalid Rust byte string ' + text)
    return rustText(match[1])
  },
  beginSearchNorm = (begin) => {
    if (begin === undefined || begin === null) fail('key spec without begin_search')
    if (begin.index !== undefined) return { kind: BEGIN_KIND_INDEX, pos: begin.index.pos }
    if (begin.keyword !== undefined)
      return {
        kind: BEGIN_KIND_KEYWORD,
        keyword: begin.keyword.keyword,
        start_from: begin.keyword.startfrom
      }
    if ('unknown' in begin) return { kind: BEGIN_KIND_UNKNOWN }
    fail('unknown begin_search ' + JSON.stringify(begin))
  },
  keyFindNorm = (find) => {
    if (find === undefined || find === null) fail('key spec without find_keys')
    if (find.range !== undefined)
      return {
        kind: FIND_KIND_RANGE,
        last_key: find.range.lastkey,
        step: find.range.step,
        limit: find.range.limit
      }
    if (find.keynum !== undefined)
      return {
        kind: FIND_KIND_KEYNUM,
        key_num_idx: find.keynum.keynumidx,
        first_key: find.keynum.firstkey,
        step: find.keynum.step
      }
    if ('unknown' in find) return { kind: FIND_KIND_UNKNOWN }
    fail('unknown find_keys ' + JSON.stringify(find))
  },
  keySpecNorm = (name, key_spec_li = []) => {
    if (!Array.isArray(key_spec_li)) fail(name + ' key_spec_li must be an array')
    return key_spec_li.map((key_spec, idx) => ({
      flag_li: checkedSorted(name, 'key_spec_li[' + idx + '].flag_li', key_spec.flags ?? []),
      begin_search: canonicalValue(beginSearchNorm(key_spec.begin_search)),
      key_find: canonicalValue(keyFindNorm(key_spec.find_keys))
    }))
  },
  // Validates a key_spec_li already stored in catalogue JSON form.
  catalogueKeySpecNorm = (name, key_spec_li = []) => {
    if (!Array.isArray(key_spec_li)) fail(name + ' key_spec_li must be an array')
    return key_spec_li.map((key_spec, idx) => {
      if (key_spec.begin_search === undefined || key_spec.begin_search === null)
        fail(name + ' key_spec_li[' + idx + '] missing begin_search')
      if (key_spec.key_find === undefined || key_spec.key_find === null)
        fail(name + ' key_spec_li[' + idx + '] missing find_keys')
      return {
        flag_li: checkedSorted(name, 'key_spec_li[' + idx + '].flag_li', key_spec.flag_li ?? []),
        begin_search: canonicalValue(key_spec.begin_search),
        key_find: canonicalValue(key_spec.key_find)
      }
    })
  },
  // Full canonical form of one upstream or module command entry.
  commandNorm = (name, desc, source = SOURCE_CORE) => {
    if (source !== SOURCE_CORE && source !== SOURCE_MODULE)
      fail(name + ' has invalid source ' + String(source))
    if (!Number.isInteger(desc.arity)) fail(name + ' has a non-integer arity ' + desc.arity)
    return {
      name,
      source,
      arity: desc.arity,
      acl_cat_li: checkedSorted(name, 'acl_cat_li', desc.acl_categories ?? []),
      command_flag_li: checkedSorted(name, 'command_flag_li', desc.command_flags ?? []),
      key_spec_li: keySpecNorm(name, desc.key_specs),
      tip_li: checkedSorted(name, 'tip_li', desc.command_tips ?? []),
      arguments: argumentsNorm(name, desc.arguments),
      container: desc.container ?? null
    }
  },
  // Validates and normalizes one command entry read from catalogue JSON.
  catalogueCommandNorm = (entry) => {
    if (!entry || typeof entry.name !== 'string' || entry.name === '')
      fail('catalogue entry missing name')
    const { name } = entry
    if (entry.source !== SOURCE_CORE && entry.source !== SOURCE_MODULE)
      fail(name + ' has missing or invalid source ' + JSON.stringify(entry.source ?? null))
    if (!Number.isInteger(entry.arity)) fail(name + ' has a non-integer arity ' + entry.arity)
    return {
      name,
      source: entry.source,
      arity: entry.arity,
      acl_cat_li: checkedSorted(name, 'acl_cat_li', entry.acl_cat_li ?? []),
      command_flag_li: checkedSorted(name, 'command_flag_li', entry.command_flag_li ?? []),
      key_spec_li: catalogueKeySpecNorm(name, entry.key_spec_li ?? []),
      tip_li: checkedSorted(name, 'tip_li', entry.tip_li ?? []),
      arguments: argumentsNorm(name, entry.arguments),
      container: entry.container ?? null
    }
  },
  upstreamLoad = async (source_dir) => {
    const dir = join(source_dir, 'src', 'commands')
    if (!existsSync(dir)) fail('missing upstream command directory ' + dir)
    const file_li = (await readdir(dir)).filter((file) => file.endsWith('.json')).sort(cmpText),
      command_li = [],
      seen = new Set()
    for (const file of file_li) {
      const raw = await readFile(join(dir, file), 'utf8'),
        cmd_map = JSON.parse(raw)
      for (const [name, desc] of Object.entries(cmd_map)) {
        const full_name = desc.container
          ? desc.container.toUpperCase() + '|' + name.toUpperCase()
          : name.toUpperCase()
        if (seen.has(full_name)) fail('duplicate core command ' + full_name)
        seen.add(full_name)
        command_li.push(commandNorm(full_name, desc, SOURCE_CORE))
      }
    }
    command_li.sort((left, right) => cmpText(left.name, right.name))
    if (command_li.length === 0) fail('no upstream commands found in ' + dir)
    return command_li
  },
  moduleLoad = (core_name_set) => {
    const module_li = [],
      seen = new Set()
    for (const [name, desc] of MODULE_COMMAND_LI) {
      if (core_name_set.has(name)) fail('core/module command conflict: ' + name)
      if (seen.has(name)) fail('duplicate module command ' + name)
      seen.add(name)
      module_li.push(commandNorm(name, desc, SOURCE_MODULE))
    }
    module_li.sort((left, right) => cmpText(left.name, right.name))
    return module_li
  },
  catalogueLoad = async (out_path) => {
    if (!existsSync(out_path)) fail('missing catalogue file ' + out_path)
    const payload = JSON.parse(await readFile(out_path, 'utf8'))
    if (!payload || !Array.isArray(payload.command_li))
      fail('invalid catalogue payload in ' + out_path)
    const core_map = new Map(),
      module_map = new Map()
    for (const raw_entry of payload.command_li) {
      const entry = catalogueCommandNorm(raw_entry)
      if (core_map.has(entry.name) || module_map.has(entry.name))
        fail('duplicate catalogue command ' + entry.name)
      if (entry.source === SOURCE_CORE) core_map.set(entry.name, entry)
      else module_map.set(entry.name, entry)
    }
    return {
      version: payload.version ?? 'unknown',
      catalog_version: payload.catalog_version ?? null,
      core_map,
      module_map
    }
  },
  keySpecDiffDetail = (left_li, right_li) => {
    if (left_li.length !== right_li.length)
      return 'count ' + left_li.length + ' vs ' + right_li.length
    for (let idx = 0; idx < left_li.length; ++idx) {
      const left = left_li[idx],
        right = right_li[idx]
      if (JSON.stringify(left.flag_li) !== JSON.stringify(right.flag_li))
        return 'spec[' + idx + '].flag_li'
      if (JSON.stringify(left.begin_search) !== JSON.stringify(right.begin_search))
        return 'spec[' + idx + '].begin_search'
      if (JSON.stringify(left.key_find) !== JSON.stringify(right.key_find))
        return 'spec[' + idx + '].find_keys'
    }
    return null
  },
  entryCompare = (expected, actual, field_li) => {
    for (const field of field_li) {
      if (field === 'key_spec_li') {
        const detail = keySpecDiffDetail(expected.key_spec_li, actual.key_spec_li)
        if (detail !== null)
          fail(
            expected.name +
              ' key_spec_li (' +
              detail +
              ') mismatch: expected ' +
              JSON.stringify(expected.key_spec_li) +
              ', actual ' +
              JSON.stringify(actual.key_spec_li)
          )
        continue
      }
      if (JSON.stringify(expected[field]) !== JSON.stringify(actual[field]))
        fail(
          expected.name +
            ' ' +
            field +
            ' mismatch: expected ' +
            JSON.stringify(expected[field]) +
            ', actual ' +
            JSON.stringify(actual[field])
        )
    }
  },
  CATALOGUE_FIELDS = [
    'source',
    'arity',
    'acl_cat_li',
    'command_flag_li',
    'key_spec_li',
    'tip_li',
    'arguments',
    'container'
  ],
  catalogueCompare = (expected_version, expected_core_li, expected_module_li, actual) => {
    if (expected_version !== actual.version)
      fail('version mismatch: expected ' + expected_version + ', catalogue ' + actual.version)
    const expected_core_map = new Map(expected_core_li.map((entry) => [entry.name, entry])),
      expected_module_map = new Map(expected_module_li.map((entry) => [entry.name, entry]))
    for (const [name, expected] of expected_core_map) {
      if (actual.module_map.has(name))
        fail('core/module source mismatch for ' + name + ': expected core')
      const found = actual.core_map.get(name)
      if (found === undefined) fail('missing core command in catalogue: ' + name)
      entryCompare(expected, found, CATALOGUE_FIELDS)
    }
    for (const name of actual.core_map.keys()) {
      if (!expected_core_map.has(name)) fail('unexpected core command in catalogue: ' + name)
    }
    for (const [name, expected] of expected_module_map) {
      if (actual.core_map.has(name))
        fail('core/module source mismatch for ' + name + ': expected module')
      const found = actual.module_map.get(name)
      if (found === undefined) fail('missing module command in catalogue: ' + name)
      entryCompare(expected, found, CATALOGUE_FIELDS)
    }
    // Preserve unsynced module commands instead of flagging them as stale.
    let unsynced_cnt = 0
    for (const name of actual.module_map.keys()) {
      if (expected_core_map.has(name)) fail('core/module command conflict in catalogue: ' + name)
      if (!expected_module_map.has(name)) ++unsynced_cnt
    }
    return unsynced_cnt
  },
  rustFlagLi = (raw, type) =>
    [...raw.matchAll(new RegExp(type + '::([A-Z0-9_]+)', 'g'))]
      .map((match) => match[1])
      .filter((flag) => flag !== EMPTY)
      .sort(cmpText),
  rustByteStrLi = (raw) =>
    [...raw.matchAll(/b"(?:[^"\\]|\\.)*"/g)].map((match) => byteStrDecode(match[0])).sort(cmpText),
  // Splits `&[A { ... }, A { ... }]` into the braces of each element.
  braceItemLi = (text) => {
    const begin = text.indexOf('&[')
    if (begin < 0) fail('invalid list expression ' + text)
    const body = text.slice(begin + 2, text.lastIndexOf(']')),
      item_li = []
    let depth = 0,
      start = -1
    for (let idx = 0; idx < body.length; ++idx) {
      const ch = body[idx]
      if (ch === '{') {
        if (depth === 0) start = idx
        ++depth
      } else if (ch === '}') {
        --depth
        if (depth === 0 && start >= 0) {
          item_li.push(body.slice(start, idx + 1))
          start = -1
        }
      }
    }
    if (depth !== 0) fail('unbalanced key spec list ' + text)
    return item_li
  },
  braceInner = (text) => {
    const begin = text.indexOf('{'),
      end = text.lastIndexOf('}')
    if (begin < 0 || end < begin) fail('missing braces in ' + text)
    return text.slice(begin + 1, end)
  },
  // Splits one `{ field: value, field: value }` body on top-level commas.
  fieldMapParse = (text) => {
    const body = braceInner(text),
      field_map = new Map()
    let depth = 0,
      start = 0
    for (let idx = 0; idx <= body.length; ++idx) {
      const ch = body[idx]
      if (idx === body.length || (ch === ',' && depth === 0)) {
        const part = body.slice(start, idx).trim()
        start = idx + 1
        if (part === '') continue
        const colon = part.indexOf(':')
        if (colon < 0) fail('invalid field ' + part)
        field_map.set(part.slice(0, colon).trim(), part.slice(colon + 1).trim())
        continue
      }
      if (ch === '{') ++depth
      else if (ch === '}') --depth
    }
    return field_map
  },
  fieldBody = (item, field) => {
    const value = fieldMapParse(item).get(field)
    if (value === undefined) fail('missing ' + field + ' in ' + item)
    return value
  },
  rustBeginNorm = (raw) => {
    if (raw.startsWith('KeyBeginSearch::Index'))
      return {
        kind: BEGIN_KIND_INDEX,
        pos: Number(fieldMapParse(raw).get('pos'))
      }
    if (raw.startsWith('KeyBeginSearch::Keyword')) {
      const keyword = /keyword:\s*(b"(?:[^"\\]|\\.)*")/.exec(raw),
        start_from = /start_from:\s*(-?\d+)/.exec(raw)
      if (keyword === null || start_from === null) fail('invalid keyword begin_search ' + raw)
      return {
        kind: BEGIN_KIND_KEYWORD,
        keyword: byteStrDecode(keyword[1]),
        start_from: Number(start_from[1])
      }
    }
    if (raw.startsWith('KeyBeginSearch::Unknown')) return { kind: BEGIN_KIND_UNKNOWN }
    fail('unknown Rust begin_search ' + raw)
  },
  rustFindNorm = (raw) => {
    if (raw.startsWith('KeyFind::Range')) {
      const last_key = /last_key:\s*(-?\d+)/.exec(raw),
        step = /step:\s*(-?\d+)/.exec(raw),
        limit = /limit:\s*(-?\d+)/.exec(raw)
      if (last_key === null || step === null || limit === null)
        fail('invalid range key_find ' + raw)
      return {
        kind: FIND_KIND_RANGE,
        last_key: Number(last_key[1]),
        step: Number(step[1]),
        limit: Number(limit[1])
      }
    }
    if (raw.startsWith('KeyFind::KeyNum')) {
      const key_num_idx = /key_num_idx:\s*(-?\d+)/.exec(raw),
        first_key = /first_key:\s*(-?\d+)/.exec(raw),
        step = /step:\s*(-?\d+)/.exec(raw)
      if (key_num_idx === null || first_key === null || step === null)
        fail('invalid keynum key_find ' + raw)
      return {
        kind: FIND_KIND_KEYNUM,
        key_num_idx: Number(key_num_idx[1]),
        first_key: Number(first_key[1]),
        step: Number(step[1])
      }
    }
    if (raw.startsWith('KeyFind::Unknown')) return { kind: FIND_KIND_UNKNOWN }
    fail('unknown Rust key_find ' + raw)
  },
  rustKeySpecNorm = (raw) => {
    const item_li = braceItemLi(raw)
    return item_li.map((item) => ({
      flag_li: rustFlagLi(fieldBody(item, 'flag'), 'KeySpecFlags'),
      begin_search: canonicalValue(rustBeginNorm(fieldBody(item, 'begin_search'))),
      key_find: canonicalValue(rustFindNorm(fieldBody(item, 'key_find')))
    }))
  },
  commandBlockLi = (text) => {
    const block_li = []
    let at = 0
    for (;;) {
      const begin = text.indexOf('CommandSpec {', at)
      if (begin < 0) break
      const prev_line_end = text.lastIndexOf('\n', begin - 1),
        prev_line_start = prev_line_end < 0 ? 0 : text.lastIndexOf('\n', prev_line_end - 1) + 1,
        prev_line = prev_line_end < 0 ? '' : text.slice(prev_line_start, prev_line_end).trim(),
        source_match = /^\/\/\s*source:\s*(core|module)$/.exec(prev_line)
      let depth = 0,
        idx = begin + 'CommandSpec '.length
      for (; idx < text.length; ++idx) {
        if (text[idx] === '{') ++depth
        else if (text[idx] === '}') {
          --depth
          if (depth === 0) break
        }
      }
      block_li.push({
        source: source_match === null ? null : source_match[1],
        block: text.slice(begin, idx + 1)
      })
      at = idx + 1
    }
    return block_li
  },
  rustFieldText = (block, field) => {
    const match = new RegExp('^\\s{4}' + field + ':\\s*(.*),$', 'm').exec(block)
    if (match === null) fail('missing Rust field ' + field)
    return match[1]
  },
  rustCommandNorm = (block, source) => ({
    name: byteStrDecode(rustFieldText(block, 'name')),
    source,
    arity: Number(rustFieldText(block, 'arity')),
    acl_cat_li: rustFlagLi(rustFieldText(block, 'acl_cat'), 'AclCatFlags'),
    key_spec_li: rustKeySpecNorm(rustFieldText(block, 'key_spec_li')),
    tip_li: rustByteStrLi(rustFieldText(block, 'tip_li'))
  }),
  rustTableLoad = async (table_dir) => {
    const dir = join(table_dir, 'data')
    if (!existsSync(dir)) fail('missing generated command table ' + dir)
    const file_li = (await readdir(dir))
        .filter((file) => file.endsWith('.rs') && file !== 'mod.rs')
        .sort(cmpText),
      command_li = [],
      seen = new Set()
    for (const file of file_li) {
      const text = await readFile(join(dir, file), 'utf8')
      for (const { block, source } of commandBlockLi(text)) {
        const command = rustCommandNorm(block, source)
        if (seen.has(command.name)) fail('duplicate generated command ' + command.name)
        seen.add(command.name)
        command_li.push(command)
      }
    }
    command_li.sort((left, right) => cmpText(left.name, right.name))
    return command_li
  },
  RUST_FIELDS = ['arity', 'acl_cat_li', 'key_spec_li', 'tip_li'],
  // Compares core and module sets separately; extra module entries stay intact.
  rustTableCompare = (expected_core_li, expected_module_li, rust_li) => {
    const expected_core_map = new Map(expected_core_li.map((entry) => [entry.name, entry])),
      expected_module_map = new Map(expected_module_li.map((entry) => [entry.name, entry])),
      rust_core_map = new Map(),
      rust_module_map = new Map()
    for (const entry of rust_li) {
      const is_core =
        entry.source === SOURCE_CORE || (entry.source === null && expected_core_map.has(entry.name))
      if (is_core) rust_core_map.set(entry.name, entry)
      else rust_module_map.set(entry.name, entry)
    }
    for (const [name, expected] of expected_core_map) {
      const found = rust_core_map.get(name)
      if (found === undefined) fail('missing core command in generated Rust table: ' + name)
      entryCompare(expected, found, RUST_FIELDS)
    }
    for (const name of rust_core_map.keys()) {
      if (!expected_core_map.has(name))
        fail('unexpected core command in generated Rust table: ' + name)
    }
    for (const [name, expected] of expected_module_map) {
      const found = rust_module_map.get(name)
      if (found === undefined) fail('missing module command in generated Rust table: ' + name)
      entryCompare(expected, found, RUST_FIELDS)
    }
    let unsynced_cnt = 0
    for (const name of rust_module_map.keys()) {
      if (!expected_module_map.has(name)) ++unsynced_cnt
    }
    return unsynced_cnt
  },
  spawnCheck = async (arg_li, cwd) => {
    const child = Bun.spawn(arg_li, {
        cwd,
        env: process.env,
        stdout: 'pipe',
        stderr: 'pipe'
      }),
      [out, err] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text()
      ]),
      code = await child.exited
    return [code, out.trim(), err.trim()]
  },
  generateTable = async (source_dir) => {
    const env = { ...process.env, VALKEY_SOURCE: source_dir },
      child = Bun.spawn([process.execPath, GENERATOR], {
        cwd: ROOT_DIR,
        env,
        stdout: 'pipe',
        stderr: 'pipe'
      }),
      [out, err] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text()
      ]),
      code = await child.exited
    if (code !== 0) fail('command table generator failed: ' + (err.trim() || out.trim()))
    return out.trim()
  },
  gitDiffCheck = async () => {
    const [code, out, err] = await spawnCheck(
      ['git', '-C', ANYDB_DIR, 'diff', '--exit-code', '--', GIT_PATH],
      ANYDB_DIR
    )
    if (code !== 0)
      fail('generated command table is not committed:\n' + (out || err || '(no diff output)'))
  },
  existingModuleMapLoad = async (out_path) => {
    if (!existsSync(out_path)) return null
    const raw = JSON.parse(await readFile(out_path, 'utf8'))
    if (raw && raw.catalog_version === undefined && raw.version === 1) return null
    return (await catalogueLoad(out_path)).module_map
  },
  // Builds the sorted catalogue while preserving unsynced module commands.
  mergeCatalogue = (core_li, module_li, existing_module_map) => {
    const core_name_set = new Set(core_li.map((entry) => entry.name)),
      module_name_set = new Set(module_li.map((entry) => entry.name)),
      preserved_li = []
    if (existing_module_map !== null) {
      for (const [name, entry] of existing_module_map) {
        if (core_name_set.has(name))
          fail('unsynced module command conflicts with core command: ' + name)
        if (!module_name_set.has(name)) preserved_li.push(entry)
      }
    }
    const merged = [...core_li, ...module_li, ...preserved_li].sort((left, right) =>
      cmpText(left.name, right.name)
    )
    return { command_li: merged, preserved_cnt: preserved_li.length }
  },
  // Writes the canonical catalogue for the converter and tool tests.
  writeCatalogue = async (out_path, version, command_li) => {
    const payload = {
        catalog_version: CATALOG_VERSION,
        version,
        command_li
      },
      text = JSON.stringify(payload, null, 2) + '\n'
    await Bun.write(out_path, text)
    return text
  },
  argsParse = (argv) => {
    const opts = {
      check: false,
      sync_table: false,
      source_dir: null,
      out_path: null,
      table_dir: null
    }
    for (let idx = 0; idx < argv.length; ++idx) {
      const arg = argv[idx]
      if (arg === '--check') opts.check = true
      else if (arg === '--sync-table') opts.sync_table = true
      else if (arg === '--source') {
        if (idx + 1 >= argv.length) fail('--source requires a directory path')
        opts.source_dir = argv[++idx]
      } else if (arg.startsWith('--source=')) {
        opts.source_dir = arg.slice('--source='.length)
      } else if (arg === '--out') {
        if (idx + 1 >= argv.length) fail('--out requires a file path')
        opts.out_path = argv[++idx]
      } else if (arg.startsWith('--out=')) {
        opts.out_path = arg.slice('--out='.length)
      } else if (arg === '--table-dir') {
        if (idx + 1 >= argv.length) fail('--table-dir requires a directory path')
        opts.table_dir = argv[++idx]
      } else if (arg.startsWith('--table-dir=')) {
        opts.table_dir = arg.slice('--table-dir='.length)
      } else {
        fail('unknown option: ' + arg)
      }
    }
    return opts
  },
  main = async (argv = process.argv.slice(2)) => {
    const opts = argsParse(argv),
      source_dir = sourceDir(opts.source_dir),
      out_path = opts.out_path ?? COMMAND_JSON,
      has_isolated_out = opts.out_path !== null || opts.source_dir !== null,
      should_sync_table = opts.sync_table || (!opts.check && !has_isolated_out),
      should_check_table = opts.table_dir !== null || opts.sync_table || !has_isolated_out,
      table_dir = opts.table_dir ?? TABLE_DIR,
      version = await versionLoad(source_dir),
      core_li = await upstreamLoad(source_dir),
      core_name_set = new Set(core_li.map((entry) => entry.name)),
      module_li = moduleLoad(core_name_set)

    if (opts.check) {
      const actual = await catalogueLoad(out_path),
        cat_unsynced = catalogueCompare(version, core_li, module_li, actual)
      let rust_unsynced = 0
      if (should_check_table) {
        const rust_li = await rustTableLoad(table_dir)
        rust_unsynced = rustTableCompare(core_li, module_li, rust_li)
      }
      console.log(
        'valkey commands check ok: ' +
          core_li.length +
          ' core, ' +
          module_li.length +
          ' module, ' +
          Math.max(cat_unsynced, rust_unsynced) +
          ' unsynced module preserved (version ' +
          version +
          ')'
      )
      return
    }

    if (should_sync_table) {
      await generateTable(source_dir)
      await gitDiffCheck()
    }
    if (should_check_table) {
      const rust_li = await rustTableLoad(table_dir)
      rustTableCompare(core_li, module_li, rust_li)
    }
    const existing_module_map = await existingModuleMapLoad(out_path),
      { command_li, preserved_cnt } = mergeCatalogue(core_li, module_li, existing_module_map)
    await writeCatalogue(out_path, version, command_li)
    console.log(
      'valkey commands synchronized: ' +
        command_li.length +
        ' entries (' +
        core_li.length +
        ' core, ' +
        module_li.length +
        ' module, ' +
        preserved_cnt +
        ' unsynced module preserved, version ' +
        version +
        ') from ' +
        source_dir
    )
  }

if (import.meta.main) await main()
