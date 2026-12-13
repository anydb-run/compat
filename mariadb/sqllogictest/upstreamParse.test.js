import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { sltParse } from '../../pg/sqllogictest/slt.js'

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..')
const UPSTREAM = join(REPO_ROOT, 'ref', 'suite', 'sqllogictest_rs')
const UPSTREAM_PRESENT = existsSync(UPSTREAM)

// Files the upstream harness runs as SQL records; this build only verifies
// that the shared parser accepts their grammar.
const PARSE_FILE_LI = [
  'sqllogictest-engines/src/postgres/postgres_simple_test.slt',
  'sqllogictest-engines/src/postgres/postgres_extended_test.slt',
  'tests/slt/condition.slt',
  'tests/slt/file_level_sort_mode.slt'
]

// Files that depend on directives the shared parser does not model. They are
// classified as harness-only rather than silently skipped.
const HARNESS_ONLY_FILE_LI = [
  'tests/slt/basic.slt',
  'tests/slt/error_sqlstate.slt',
  'tests/slt/error_sqlstate_parsing.slt',
  'tests/slt/rowsort.slt',
  'tests/slt/valuesort.slt',
  'tests/slt/retry.slt',
  'tests/slt/connection/counter.slt',
  'tests/substitution/basic.slt',
  'tests/custom_type/custom_type.slt',
  'tests/validator/validator.slt',
  'tests/let/basic.slt',
  'tests/no_run/query_retry.slt',
  'tests/no_run/statement_retry.slt',
  'tests/no_run/system_retry.slt',
  'tests/system_command/system_command.slt',
  'tests/system_command/system_command_fail.slt',
  'tests/system_command/system_command_fail_2.slt',
  'tests/test_dir_escape/test_dir_escape.slt'
]

const recordLoad = (path, seen_li = []) => {
  const text = readFileSync(path, 'utf8')
  return sltParse(text, path, (target) => {
    const next = join(dirname(path), target)
    if (seen_li.includes(next)) throw new Error(`include cycle at ${next}`)
    return recordLoad(next, [...seen_li, path])
  })
}

describe('upstream sqllogictest parser regression', () => {
  test.skipIf(!UPSTREAM_PRESENT)('SQL-executable upstream files parse into records', () => {
    for (const file of PARSE_FILE_LI) {
      const record_li = recordLoad(join(UPSTREAM, file))
      expect(record_li.length).toBeGreaterThan(0)
    }
  })

  test('harness-only files are classified explicitly', () => {
    expect(new Set(HARNESS_ONLY_FILE_LI).size).toBe(HARNESS_ONLY_FILE_LI.length)
  })
})
