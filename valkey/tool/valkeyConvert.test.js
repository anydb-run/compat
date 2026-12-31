import { expect, test } from 'bun:test'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const TOOL_DIR = import.meta.dirname,
  COMPAT_DIR = join(TOOL_DIR, '..', '..'),
  ROOT_DIR = join(COMPAT_DIR, '..'),
  MANIFEST_PATH = join(TOOL_DIR, 'valkey_manifest.json'),
  CASE_DIR = join(TOOL_DIR, '..', 'regress', 'cases'),
  SUITE_PATH = join(TOOL_DIR, '..', 'regress', 'tests', 'suite.rs'),
  RUN_FILE_LI = [
    'type/incr.tcl',
    'type/string.tcl',
    'type/hash.tcl',
    'type/set.tcl',
    'type/zset.tcl',
    'type/list.tcl',
    'expire.tcl',
    'multi.tcl',
    'scan.tcl',
    'keyspace.tcl',
    'acl.tcl',
    'acl-role.tcl',
    'scripting.tcl',
    'functions.tcl',
    'protocol.tcl'
  ],
  run = async (arg_li, cwd) => {
    const child = Bun.spawn(arg_li, { cwd, stdout: 'pipe', stderr: 'pipe' }),
      [out, err] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text()
      ]),
      code = await child.exited
    return [code, out, err]
  },
  upstreamCensus = () => {
    const unit_dir = join(ROOT_DIR, 'ref', 'protocol', 'valkey', 'tests', 'unit'),
      file_li = []
    const walk = (rel_dir) => {
      for (const entry of readdirSync(join(unit_dir, rel_dir), { withFileTypes: true })) {
        const rel = rel_dir === '' ? entry.name : rel_dir + '/' + entry.name
        if (entry.isDirectory()) walk(rel)
        else if (entry.name.endsWith('.tcl')) file_li.push(rel)
      }
    }
    walk('')
    return file_li.sort()
  }

test('covers every upstream file and emits a runnable suite', async () => {
  const [code, , err] = await run(
    [process.execPath, join(TOOL_DIR, 'valkeyConvert.js')],
    COMPAT_DIR
  )
  expect(err).toBe('')
  expect(code).toBe(0)
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')),
    file_map = new Map(manifest.file_li.map((record) => [record.path, record])),
    census_li = upstreamCensus()
  expect(manifest.file_cnt).toBe(191)
  expect(manifest.file_cnt).toBe(census_li.length)
  expect(manifest.unlisted_file_cnt).toBe(0)
  expect(manifest.run_file_cnt).toBeGreaterThan(0)
  expect(manifest.run_case_cnt).toBeGreaterThan(0)
  expect(census_li.every((rel) => file_map.has(rel))).toBe(true)
  for (const rel of census_li) {
    const record = file_map.get(rel)
    expect(['run', 'skip']).toContain(record.status)
    if (record.status === 'skip') expect(record.reason.length).toBeGreaterThan(0)
    for (const case_item of record.case_li)
      if (case_item.status === 'skip') expect(case_item.reason.length).toBeGreaterThan(0)
  }
  for (const rel of census_li)
    if (rel.startsWith('cluster/')) expect(file_map.get(rel).reason).toBe('requires cluster mode')
    else if (rel.startsWith('moduleapi/'))
      expect(file_map.get(rel).reason).toBe('requires C module API')
  for (const rel of RUN_FILE_LI) expect(file_map.get(rel).status).toBe('run')
  const suite_text = readFileSync(SUITE_PATH, 'utf8'),
    case_file_li = readdirSync(CASE_DIR).filter((file) => file.endsWith('.json'))
  expect(case_file_li.length).toBe(manifest.run_file_cnt)
  for (const rel of RUN_FILE_LI) expect(suite_text).toContain(rel)
  for (const file of case_file_li) {
    const payload = JSON.parse(readFileSync(join(CASE_DIR, file), 'utf8'))
    expect(Array.isArray(payload.script)).toBe(true)
    expect(payload.case_li.length).toBeGreaterThan(0)
  }
})

test('keeps every generated and runtime Rust file within the line budget', () => {
  const regress_dir = join(TOOL_DIR, '..', 'regress'),
    file_li = [
      ...readdirSync(join(regress_dir, 'tests')).map((file) => join(regress_dir, 'tests', file)),
      ...readdirSync(join(regress_dir, 'src')).map((file) => join(regress_dir, 'src', file))
    ].filter((path) => path.endsWith('.rs'))
  for (const path of file_li) {
    const text = readFileSync(path, 'utf8'),
      line_cnt = text.split('\n').length - 1
    expect(line_cnt).toBeLessThanOrEqual(800)
    expect(text.includes('#[allow(')).toBe(false)
  }
  expect(existsSync(SUITE_PATH)).toBe(true)
})

test('is deterministic across repeated conversions', async () => {
  const before = readFileSync(MANIFEST_PATH, 'utf8'),
    [code] = await run([process.execPath, join(TOOL_DIR, 'valkeyConvert.js')], COMPAT_DIR)
  expect(code).toBe(0)
  expect(readFileSync(MANIFEST_PATH, 'utf8')).toBe(before)
})
