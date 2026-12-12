#!/usr/bin/env -S bun
// Synchronize the Valkey command catalogue with the upstream JSON files.
//
// The script regenerates `anydb/db/valkey/proto/src/command_table/` through the
// repository generator, rejects a non-empty git diff, exports the canonical
// catalogue to `valkey_commands.json` and compares every exported `arity`,
// `key_spec_li` and `acl_cat` field with the generated Rust table.
//
// `-1` is a real arity sentinel (`SUBSCRIBE`) and `lastkey: -1` names the last
// key (`DEL`); both stay verbatim in the export.

import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

export const ROOT_DIR = join(import.meta.dirname, '..', '..', '..'),
  TOOL_DIR = import.meta.dirname,
  COMMAND_JSON = join(TOOL_DIR, 'valkey_commands.json'),
  DEFAULT_SOURCE = join(ROOT_DIR, 'ref', 'protocol', 'valkey'),
  GENERATOR = join(
    ROOT_DIR,
    'anydb',
    'db',
    'valkey',
    'proto',
    'tool',
    'command_table_gen.js'
  ),
  TABLE_DIR = join(
    ROOT_DIR,
    'anydb',
    'db',
    'valkey',
    'proto',
    'src',
    'command_table'
  ),
  GIT_PATH = 'db/valkey/proto/src/command_table',
  ANYDB_DIR = join(ROOT_DIR, 'anydb'),
  CATALOG_VERSION = 1,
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
  uniqueSorted = (text_li) => [...new Set(text_li)].sort(cmpText),
  // Reads one upstream checkout directory, preferring the driver override.
  sourceDir = () => {
    const dir = process.env.VALKEY_SOURCE ?? process.env.UPSTREAM_SOURCE
    return dir === undefined || dir.trim() === '' ? DEFAULT_SOURCE : dir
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
    if (begin === undefined) fail('key spec without begin_search')
    if (begin.index !== undefined)
      return { kind: BEGIN_KIND_INDEX, pos: begin.index.pos }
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
    if (find === undefined) fail('key spec without find_keys')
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
  keySpecNorm = (key_spec_li = []) =>
    key_spec_li.map((key_spec) => ({
      flag_li: uniqueSorted(key_spec.flags ?? []),
      begin_search: beginSearchNorm(key_spec.begin_search),
      key_find: keyFindNorm(key_spec.find_keys)
    })),
  // Full canonical form of one upstream command entry.
  commandNorm = (name, desc) => {
    if (!Number.isInteger(desc.arity))
      fail(name + ' has a non-integer arity ' + desc.arity)
    return {
      name,
      arity: desc.arity,
      acl_cat_li: uniqueSorted(desc.acl_categories ?? []),
      command_flag_li: uniqueSorted(desc.command_flags ?? []),
      key_spec_li: keySpecNorm(desc.key_specs),
      tip_li: uniqueSorted(desc.command_tips ?? []),
      container: desc.container ?? null
    }
  },
  upstreamLoad = async (source_dir) => {
    const dir = join(source_dir, 'src', 'commands')
    if (!existsSync(dir)) fail('missing upstream command directory ' + dir)
    const file_li = (await readdir(dir))
        .filter((file) => file.endsWith('.json'))
        .sort(cmpText),
      command_li = [],
      seen = new Set()
    for (const file of file_li) {
      const raw = await readFile(join(dir, file), 'utf8'),
        cmd_map = JSON.parse(raw)
      for (const [name, desc] of Object.entries(cmd_map)) {
        const full_name = desc.container
          ? desc.container.toUpperCase() + '|' + name.toUpperCase()
          : name.toUpperCase()
        if (seen.has(full_name)) fail('duplicate command ' + full_name)
        seen.add(full_name)
        command_li.push(commandNorm(full_name, desc))
      }
    }
    command_li.sort((left, right) => cmpText(left.name, right.name))
    if (command_li.length === 0) fail('no upstream commands found in ' + dir)
    return command_li
  },
  rustFlagLi = (raw, type) =>
    [...raw.matchAll(new RegExp(type + '::([A-Z0-9_]+)', 'g'))]
      .map((match) => match[1])
      .filter((flag) => flag !== EMPTY)
      .sort(cmpText),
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
      if (keyword === null || start_from === null)
        fail('invalid keyword begin_search ' + raw)
      return {
        kind: BEGIN_KIND_KEYWORD,
        keyword: byteStrDecode(keyword[1]),
        start_from: Number(start_from[1])
      }
    }
    if (raw.startsWith('KeyBeginSearch::Unknown'))
      return { kind: BEGIN_KIND_UNKNOWN }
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
      begin_search: rustBeginNorm(fieldBody(item, 'begin_search')),
      key_find: rustFindNorm(fieldBody(item, 'key_find'))
    }))
  },
  commandBlockLi = (text) => {
    const block_li = []
    let at = 0
    for (;;) {
      const begin = text.indexOf('CommandSpec {', at)
      if (begin < 0) break
      let depth = 0,
        idx = begin + 'CommandSpec '.length
      for (; idx < text.length; ++idx) {
        if (text[idx] === '{') ++depth
        else if (text[idx] === '}') {
          --depth
          if (depth === 0) break
        }
      }
      block_li.push(text.slice(begin, idx + 1))
      at = idx + 1
    }
    return block_li
  },
  rustFieldText = (block, field) => {
    const match = new RegExp('^\\s{4}' + field + ':\\s*(.*),$', 'm').exec(block)
    if (match === null) fail('missing Rust field ' + field)
    return match[1]
  },
  rustCommandNorm = (block) => ({
    name: byteStrDecode(rustFieldText(block, 'name')),
    arity: Number(rustFieldText(block, 'arity')),
    acl_cat_li: rustFlagLi(rustFieldText(block, 'acl_cat'), 'AclCatFlags'),
    key_spec_li: rustKeySpecNorm(rustFieldText(block, 'key_spec_li'))
  }),
  rustTableLoad = async (table_dir) => {
    const dir = join(table_dir, 'data')
    if (!existsSync(dir)) fail('missing generated command table ' + dir)
    const file_li = (await readdir(dir))
        .filter((file) => file.endsWith('.rs'))
        .sort(cmpText),
      command_li = [],
      seen = new Set()
    for (const file of file_li) {
      const text = await readFile(join(dir, file), 'utf8')
      for (const block of commandBlockLi(text)) {
        const command = rustCommandNorm(block)
        if (seen.has(command.name))
          fail('duplicate generated command ' + command.name)
        seen.add(command.name)
        command_li.push(command)
      }
    }
    command_li.sort((left, right) => cmpText(left.name, right.name))
    return command_li
  },
  commandCompare = (upstream_li, rust_li) => {
    if (upstream_li.length !== rust_li.length)
      fail(
        'command count mismatch: upstream ' +
          upstream_li.length +
          ', generated ' +
          rust_li.length
      )
    for (let idx = 0; idx < upstream_li.length; ++idx) {
      const left = upstream_li[idx],
        right = rust_li[idx]
      if (left.name !== right.name)
        fail('command name mismatch: ' + left.name + ' vs ' + right.name)
      for (const field of ['arity', 'acl_cat_li', 'key_spec_li']) {
        if (JSON.stringify(left[field]) !== JSON.stringify(right[field]))
          fail(
            left.name +
              ' ' +
              field +
              ' mismatch: upstream ' +
              JSON.stringify(left[field]) +
              ', generated ' +
              JSON.stringify(right[field])
          )
      }
    }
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
    if (code !== 0)
      fail('command table generator failed: ' + (err.trim() || out.trim()))
    return out.trim()
  },
  gitDiffCheck = async () => {
    const [code, out, err] = await spawnCheck(
      ['git', '-C', ANYDB_DIR, 'diff', '--exit-code', '--', GIT_PATH],
      ANYDB_DIR
    )
    if (code !== 0)
      fail(
        'generated command table is not committed:\n' + (out || err || '(no diff output)')
      )
  },
  // Writes the canonical catalogue for the converter and tool tests.
  writeCatalogue = async (command_li) => {
    const payload = {
        version: CATALOG_VERSION,
        command_li
      },
      text = JSON.stringify(payload, null, 2) + '\n'
    await Bun.write(COMMAND_JSON, text)
    return text
  },
  main = async () => {
    const source_dir = sourceDir(),
      upstream_li = await upstreamLoad(source_dir)
    await generateTable(source_dir)
    await gitDiffCheck()
    const rust_li = await rustTableLoad(TABLE_DIR)
    commandCompare(upstream_li, rust_li)
    await writeCatalogue(upstream_li)
    console.log(
      'valkey commands synchronized: ' +
        upstream_li.length +
        ' entries from ' +
        source_dir
    )
  }

if (import.meta.main) await main()
