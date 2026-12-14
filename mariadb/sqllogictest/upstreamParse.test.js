import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileRecordLoad } from './sltRun.js'

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..'),
  UPSTREAM =
    process.env.MARIADB_SLT_UPSTREAM ??
    join(REPO_ROOT, 'ref', 'suite', 'sqllogictest_rs'),
  UPSTREAM_PRESENT = existsSync(join(UPSTREAM, 'tests'))

// The upstream `harness!` macro only owns `slt/**/*.slt`; every other
// directory has its own Rust entry point. This manifest classifies all 21
// `tests/**/*.slt` files so a new upstream file cannot slip through unhandled.
//
// Files expressible in the shared record grammar are parsed for real. Files
// that need a harness-only directive (`system`, `echo`, `let`, `copy`,
// substitution) must fail the parser instead of being silently skipped.
const PARSE_FILE_LI = [
  'tests/custom_type/custom_type.slt',
  'tests/slt/condition.slt',
  'tests/slt/connection/counter.slt',
  'tests/slt/file_level_sort_mode.slt',
  'tests/slt/include/include_1.slt',
  'tests/validator/validator.slt'
]

const HARNESS_ONLY = {
  'tests/let/basic.slt': 'let',
  'tests/no_run/query_retry.slt': 'query error result block',
  'tests/no_run/statement_retry.slt': 'retry/backoff modifiers',
  'tests/no_run/system_retry.slt': 'system/echo',
  'tests/slt/basic.slt': 'multiline error with blank lines',
  'tests/slt/error_sqlstate.slt': 'multiline error with blank lines',
  'tests/slt/error_sqlstate_parsing.slt': 'multiline error with blank lines',
  'tests/slt/retry.slt': 'system/echo',
  'tests/slt/rowsort.slt': 'control resultmode',
  'tests/slt/valuesort.slt': 'control resultmode',
  'tests/substitution/basic.slt': 'system/echo/substitution',
  'tests/system_command/system_command.slt': 'system',
  'tests/system_command/system_command_fail.slt': 'system',
  'tests/system_command/system_command_fail_2.slt': 'system',
  'tests/test_dir_escape/test_dir_escape.slt': 'copy/control substitution'
}

// Engine-level samples live outside `tests/`; they exercise the same grammar
// but are not part of the 21-file corpus.
const ENGINE_FILE_LI = [
  'sqllogictest-engines/src/postgres/postgres_simple_test.slt',
  'sqllogictest-engines/src/postgres/postgres_extended_test.slt'
]

const upstreamFileLi = () =>
  [...new Bun.Glob('tests/**/*.slt').scanSync({ cwd: UPSTREAM })].sort()

describe('upstream sqllogictest parser regression', () => {
  test.skipIf(!UPSTREAM_PRESENT)(
    'every upstream corpus file is classified exactly once',
    () => {
      const seen_li = [...PARSE_FILE_LI, ...Object.keys(HARNESS_ONLY)]
      expect(new Set(seen_li).size).toBe(seen_li.length)
      expect(seen_li.sort()).toEqual(upstreamFileLi())
    }
  )

  test.skipIf(!UPSTREAM_PRESENT)(
    'grammar-compatible upstream files parse into records',
    () => {
      for (const file of PARSE_FILE_LI) {
        const record_li = fileRecordLoad(join(UPSTREAM, file))
        expect(record_li.length).toBeGreaterThan(0)
      }
    }
  )

  test.skipIf(!UPSTREAM_PRESENT)(
    'harness-only files are rejected by the shared grammar',
    () => {
      for (const file of Object.keys(HARNESS_ONLY))
        expect(() => fileRecordLoad(join(UPSTREAM, file))).toThrow()
    }
  )

  test.skipIf(!UPSTREAM_PRESENT)('engine samples parse into records', () => {
    for (const file of ENGINE_FILE_LI) {
      const path = join(UPSTREAM, file)
      if (!existsSync(path)) continue
      expect(fileRecordLoad(path).length).toBeGreaterThan(0)
    }
  })
})
