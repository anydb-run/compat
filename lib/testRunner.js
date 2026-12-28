#!/usr/bin/env -S bun
// Directory-discovery test runner shared by every compatibility engine.
//
// `bun lib/testRunner.js pg` runs the shared `lib/*.test.js` suites plus every
// `pg/**/*.test.js` file discovered in deterministic order. Adding a suite no
// longer edits `package.json`, so concurrent issues never collide there.
// Ignored subtrees are reported by name, and the discovered count is printed
// before Bun starts, so no suite is dropped silently.

import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const ROOT_DIR = join(import.meta.dirname, '..'),
  LIB_DIR = import.meta.dirname,
  ENGINE_LI = ['pg', 'mariadb', 'valkey', 'oracle', 's3'],
  IGNORE_DIR_LI = ['node_modules', '.venv', '.cache', 'docker', 'target'],
  IGNORE_PATH_LI = [join('pg', 'regress')],
  TEST_GLOB = '**/*.test.js'

// Discovers `*.test.js` files under one directory in sorted order.
export const testFileList = (dir) => {
  if (!existsSync(dir)) return []
  const ignore_prefix_li = IGNORE_PATH_LI.map(
    (rel) => join(ROOT_DIR, rel) + '/'
  )
  return [...new Bun.Glob(TEST_GLOB).scanSync({ cwd: dir, onlyFiles: true })]
    .map((rel) => join(dir, rel))
    .filter(
      (path) => !ignore_prefix_li.some((prefix) => path.startsWith(prefix))
    )
    .filter((path) => {
      const dir_li = path.split('/').slice(0, -1)
      return !dir_li.some((seg) => IGNORE_DIR_LI.includes(seg))
    })
    .sort()
}

// Resolves the requested engines (or every engine by default) into one
// deduplicated file list that always includes the shared lib suites.
export const suiteDiscover = (target_li = []) => {
  const engine_li = target_li.length ? target_li : ENGINE_LI,
    lib_file_li = testFileList(LIB_DIR),
    entry_li = engine_li.map((target) => {
      const dir = resolve(ROOT_DIR, target)
      return {
        target,
        dir,
        exists: existsSync(dir),
        file_li: testFileList(dir)
      }
    }),
    seen = new Set(),
    file_li = []
  for (const path of [
    ...lib_file_li,
    ...entry_li.flatMap((entry) => entry.file_li)
  ]) {
    if (seen.has(path)) continue
    seen.add(path)
    file_li.push(path)
  }
  return { lib_file_li, entry_li, file_li }
}

// Prints every discovered target and its file count before the run starts.
export const suiteReport = (discover) => {
  console.log(
    `compat test discovery: ${discover.file_li.length} files ` +
      `(${discover.lib_file_li.length} shared)`
  )
  for (const entry of discover.entry_li)
    console.log(
      `  ${entry.target}: ${entry.file_li.length} files` +
        (entry.exists ? '' : ' (missing directory)')
    )
  console.log('  ignore: ' + [...IGNORE_DIR_LI, ...IGNORE_PATH_LI].join(', '))
}

const main = async () => {
  const discover = suiteDiscover(Bun.argv.slice(2))
  suiteReport(discover)
  const missing_li = discover.entry_li.filter((entry) => !entry.exists)
  if (missing_li.length) {
    console.error(
      'missing test directories: ' +
        missing_li.map((entry) => entry.target).join(', ')
    )
    return 1
  }
  if (discover.file_li.length === 0) {
    console.error('no test files discovered')
    return 1
  }
  const child = Bun.spawn([process.execPath, 'test', ...discover.file_li], {
    cwd: ROOT_DIR,
    stdout: 'inherit',
    stderr: 'inherit'
  })
  return child.exited
}

if (import.meta.main) process.exit(await main())
