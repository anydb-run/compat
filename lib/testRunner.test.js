import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ENGINE_LI,
  IGNORE_DIR_LI,
  LIB_DIR,
  ROOT_DIR,
  suiteDiscover,
  testFileList
} from './testRunner.js'

describe('test file discovery', () => {
  test('finds the shared suites in deterministic order', () => {
    const file_li = testFileList(LIB_DIR)
    expect(file_li).toContain(join(LIB_DIR, 'daemon.test.js'))
    expect(file_li).toContain(join(LIB_DIR, 'testRunner.test.js'))
    expect([...file_li].sort()).toEqual(file_li)
  })

  test('ignores dependency, cache, docker and target subtrees', () => {
    const root = mkdtempSync(join(tmpdir(), 'anydb-test-runner-'))
    try {
      const keep_dir = join(root, 'suite')
      mkdirSync(keep_dir, { recursive: true })
      writeFileSync(join(keep_dir, 'keep.test.js'), '')
      for (const name of IGNORE_DIR_LI) {
        const dir = join(root, name)
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'skip.test.js'), '')
      }
      const file_li = testFileList(root)
      expect(file_li).toEqual([join(keep_dir, 'keep.test.js')])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('missing directories yield no files instead of throwing', () => {
    expect(testFileList(join(tmpdir(), 'anydb-test-runner-missing'))).toEqual(
      []
    )
  })
})

describe('suite discovery', () => {
  test('merges shared suites with every requested engine', () => {
    const discover = suiteDiscover(['pg'])
    expect(discover.lib_file_li.length).toBeGreaterThanOrEqual(2)
    expect(discover.entry_li.map((entry) => entry.target)).toEqual(['pg'])
    expect(discover.entry_li[0].file_li.length).toBeGreaterThan(0)
    expect(discover.file_li).toEqual([
      ...new Set([...discover.lib_file_li, ...discover.entry_li[0].file_li])
    ])
  })

  test('no target selects every engine directory', () => {
    expect(ENGINE_LI).toContain('s3')
    expect(suiteDiscover([]).entry_li.map((entry) => entry.target)).toEqual(
      ENGINE_LI
    )
    expect(suiteDiscover(['s3']).entry_li[0].file_li.length).toBeGreaterThanOrEqual(
      3
    )
  })

  test('an unknown target is reported as missing', () => {
    const discover = suiteDiscover(['missing-engine'])
    expect(discover.entry_li[0].exists).toBe(false)
    expect(discover.file_li).toEqual(discover.lib_file_li)
  })

  test('the pg regression crate is excluded', () => {
    const regress = join(ROOT_DIR, 'pg', 'regress'),
      file_li = suiteDiscover(['pg']).file_li
    expect(file_li.some((path) => path.startsWith(regress + '/'))).toBe(false)
  })
})
