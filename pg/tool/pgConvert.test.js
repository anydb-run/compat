import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import read from '@1-/read'
import {
  PG_ROOT,
  extract,
  inferSqlstate,
  listSqlSuites,
  metaSummary,
  pairUnits,
  parseExpectedResult,
  parseResultmap,
  pgbenchWorkloads,
  scanUnits,
  splitStatements,
  suiteTier
} from './pgConvert.js'

const SQL_DIR = join(PG_ROOT, 'src/test/regress/sql'),
  MANIFEST_PATH = join(import.meta.dirname, 'pg_manifest.json'),
  FIXTURE_DIR = join(import.meta.dirname, 'pg_fixture'),
  REQUIRED_EXCLUDED_LI = [
    'brin',
    'gin',
    'gist',
    'spgist',
    'vacuum',
    'tablespace',
    'publication',
    'subscription',
    'create_function_c',
    'numa',
    'psql'
  ],
  REQUIRED_TIER2_LI = [
    'plpgsql',
    'triggers',
    'matview',
    'tsearch',
    'rowsecurity',
    'async',
    'partition_join',
    'hash_part'
  ],
  REQUIRED_SUBSYSTEM_LI = [
    'plpgsql',
    'triggers',
    'declarative_partitioning',
    'materialized_view',
    'full_text_search',
    'row_security',
    'async_listen_notify'
  ]

let result = null

// Converting all 245 regress suites takes several seconds. Raise the hook
// budget above bun's 5s default so concurrent gate load cannot time it out.
beforeAll(async () => {
  result = await extract()
}, 30_000)

afterAll(() => {
  if (result?.out) rmSync(result.out, { recursive: true, force: true })
})

const manifestEntryLi = (manifest) => [
    ...manifest.tier1_li,
    ...manifest.tier2_li,
    ...manifest.excluded_li
  ],
  entryByName = (manifest, name) =>
    manifestEntryLi(manifest).find((item) => item.name === name)

describe('manifest coverage', () => {
  test('every SQL suite is classified exactly once', () => {
    const sql_name_li = listSqlSuites(),
      entry_li = manifestEntryLi(result.manifest),
      entry_name_li = entry_li.map((item) => item.name)
    expect(sql_name_li.length).toBe(245)
    expect(result.manifest.total_sql_count).toBe(sql_name_li.length)
    expect(entry_name_li.length).toBe(sql_name_li.length)
    expect(new Set(entry_name_li).size).toBe(sql_name_li.length)
    expect([...entry_name_li].sort()).toEqual(sql_name_li)
  })

  test('tier totals close over the SQL file census', () => {
    const { tier1, tier2, excluded } = result.manifest.tier_counts,
      case_free_total = tier1 + tier2 + excluded
    expect(case_free_total).toBe(result.manifest.total_sql_count)
    expect(result.manifest.coverage_complete).toBe(true)
    expect(tier1).toBe(result.manifest.tier1_li.length)
    expect(tier2).toBe(result.manifest.tier2_li.length)
    expect(excluded).toBe(result.manifest.excluded_li.length)
  })

  test('tier1 contains the core SQL suites', () => {
    const tier1_name_li = result.manifest.tier1_li.map((item) => item.name)
    for (const name of [
      'select',
      'join',
      'aggregates',
      'window',
      'with',
      'copy'
    ])
      expect(tier1_name_li).toContain(name)
    expect(new Set(tier1_name_li).size).toBe(tier1_name_li.length)
  })

  test('tier2 covers the advanced subsystems', () => {
    const tier2_li = result.manifest.tier2_li,
      name_li = tier2_li.map((item) => item.name),
      subsystem_li = [...new Set(tier2_li.map((item) => item.subsystem))]
    REQUIRED_TIER2_LI.forEach((name) => expect(name_li).toContain(name))
    REQUIRED_SUBSYSTEM_LI.forEach((subsystem) =>
      expect(subsystem_li).toContain(subsystem)
    )
  })

  test('every excluded suite carries a precise reason', () => {
    const excluded_li = result.manifest.excluded_li,
      name_li = excluded_li.map((item) => item.name),
      category_li = [...new Set(excluded_li.map((item) => item.category))]
    REQUIRED_EXCLUDED_LI.forEach((name) => expect(name_li).toContain(name))
    excluded_li.forEach((item) => {
      expect(item.reason.length).toBeGreaterThan(10)
      expect(item.category.length).toBeGreaterThan(0)
      expect(item.reason.toLowerCase()).not.toBe('excluded')
    })
    for (const category of [
      'index_internals',
      'physical_tuple',
      'toast',
      'maintenance',
      'physical_storage',
      'logical_replication',
      'c_extension',
      'client_frontend',
      'system_statistics'
    ])
      expect(category_li).toContain(category)
  })
})

describe('parallel_schedule ordering', () => {
  test('setup runs first and group indexes stay ordered', () => {
    const schedule = result.manifest.schedule,
      index_li = schedule.group_li.map((group) => group.index)
    expect(schedule.setup_li).toEqual(['test_setup'])
    expect(schedule.group_li[0].suite_li).toContain('test_setup')
    expect(index_li).toEqual(index_li.map((_, index) => index))
    expect(schedule.late_group_requires_li).toEqual(['create_index'])
  })

  test('documented dependencies are preserved', () => {
    const dependency_li = result.manifest.schedule.dependency_li,
      geometry = dependency_li.find((item) => item.suite === 'geometry'),
      horology = dependency_li.find((item) => item.suite === 'horology'),
      with_dep = dependency_li.find((item) => item.suite === 'with')
    expect(geometry.requires_li).toContain('point')
    expect(geometry.requires_li).toContain('circle')
    expect(horology.requires_li).toContain('timestamp')
    expect(with_dep.requires_li).toContain('create_misc')
  })

  test('extra and unscheduled suites are tracked', () => {
    expect(result.manifest.schedule.extra_test_li).toContain('numeric_big')
    expect(entryByName(result.manifest, 'numeric_big').schedule.source).toBe(
      'extra_tests'
    )
    expect(
      entryByName(result.manifest, 'reindex_catalog').schedule.source
    ).toBe('unscheduled')
    expect(
      entryByName(result.manifest, 'plpgsql').schedule.requires_li
    ).toContain('test_setup')
  })

  test('resultmap platform overrides are parsed', () => {
    const resultmap_li = parseResultmap(
      'float4:out:.*-.*-cygwin.*=float4-misrounded-input.out\n'
    )
    expect(resultmap_li).toEqual([
      {
        test: 'float4',
        kind: 'out',
        platform: '.*-.*-cygwin.*',
        file: 'float4-misrounded-input.out'
      }
    ])
  })
})

describe('statement splitting', () => {
  const SAMPLE = `-- leading comment
select 1; select 2;
select ';' as semi;
DO $$ BEGIN PERFORM 1; END $$;
\\set flag 1
COPY t FROM stdin;
1\t2
\\.
`

  test('splits batches, quoted semicolons and dollar blocks', () => {
    const unit_li = scanUnits(SAMPLE),
      first_li = splitStatements(unit_li[0].sql)
    expect(unit_li.length).toBe(5)
    expect(unit_li[0].type).toBe('sql')
    expect(unit_li[0].statement_count).toBe(2)
    expect(first_li.length).toBe(2)
    expect(first_li[0]).toBe('select 1;')
    expect(first_li[1]).toBe('select 2;')
    expect(splitStatements(unit_li[1].sql)).toEqual(["select ';' as semi;"])
    expect(unit_li[2].sql).toContain('DO $$')
    expect(splitStatements(unit_li[2].sql).length).toBe(1)
    expect(unit_li[3].type).toBe('meta')
    expect(unit_li[4].type).toBe('copy_stdin')
    expect(unit_li[4].data_li).toEqual(['1\t2'])
  })

  test('keeps U& literals and strips psql backslash separators', () => {
    const unicode_li = splitStatements(
        "SELECT U&' \\' UESCAPE '!' AS x;\nSELECT 2;\n"
      ),
      escape_li = splitStatements("SELECT E'a\\'b';\nSELECT 2;\n"),
      batch_li = splitStatements('SELECT 1\\; SELECT 2\\;')
    expect(unicode_li.length).toBe(2)
    expect(unicode_li[0]).toContain("UESCAPE '!'")
    expect(escape_li.length).toBe(2)
    expect(batch_li).toEqual(['SELECT 1;', 'SELECT 2;'])
  })

  test('keeps rule bodies together and ignores $-bearing identifiers', () => {
    const rule_li = splitStatements(
        'create rule r as on insert to t do instead ' +
          '(delete from t; insert into t values (1));\nselect 1;\n'
      ),
      dollar_ident_li = splitStatements('select col$a$ from t;\nselect 2;\n')
    expect(rule_li.length).toBe(2)
    expect(rule_li[0]).toContain('delete from t; insert into t')
    expect(dollar_ident_li.length).toBe(2)
    expect(dollar_ident_li[0]).toBe('select col$a$ from t;')
  })

  test('COPY stdio detection ignores literals, comments and identifiers', () => {
    const text =
        "select 'copy t from stdin';\n" +
        'select 1 /* copy t from stdin */;\n' +
        'copy t from stdout;\n1\t2\n\\.\nselect 2;\n',
      unit_li = scanUnits(text),
      copy_li = unit_li.filter((unit) => unit.type === 'copy_stdin')
    expect(copy_li.length).toBe(1)
    expect(copy_li[0].sql.toLowerCase()).toContain('copy t from stdout')
    expect(copy_li[0].data_li).toEqual(['1\t2'])
    expect(unit_li.filter((unit) => unit.type === 'sql').length).toBe(3)
  })

  test('captures COPY stdin data for SQL and psql \\copy', () => {
    const sql_text =
        'select 0\\; copy test3 from stdin\\; copy test3 from stdin\\; select 1; -- tail\n' +
        '1\n\\.\n2\n\\.\n',
      copy_unit_li = scanUnits(sql_text),
      meta_text = '\\copy t from stdin\n1\t2\n\\.\nselect 1;\n',
      meta_unit_li = scanUnits(meta_text)
    expect(copy_unit_li.length).toBe(1)
    expect(copy_unit_li[0].type).toBe('copy_stdin')
    expect(copy_unit_li[0].data_block_li).toEqual([['1'], ['2']])
    expect(copy_unit_li[0].data_li).toEqual(['1', '2'])
    expect(splitStatements(copy_unit_li[0].sql).length).toBe(4)
    expect(meta_unit_li[0].type).toBe('meta')
    expect(meta_unit_li[0].meta.command).toBe('copy')
    expect(meta_unit_li[0].data_li).toEqual(['1\t2'])
    expect(meta_unit_li[1].type).toBe('sql')
  })

  test('psql meta commands get structured summaries', () => {
    const set = metaSummary('\\set aid random(1, 100000 * :scale)'),
      copy = metaSummary('\\copy t from stdin'),
      describe = metaSummary('\\d+ public.t'),
      connect = metaSummary('\\c regression'),
      gset = metaSummary('\\gset prefix_')
    expect(set.command).toBe('set')
    expect(set.var).toBe('aid')
    expect(set.expr).toContain('random(1')
    expect(copy.client_side).toBe(true)
    expect(copy.direction).toBe('from')
    expect(copy.transport).toBe('stdio')
    expect(describe.command).toBe('describe')
    expect(describe.modifier).toBe('')
    expect(describe.verbose).toBe(true)
    expect(describe.target).toBe('public.t')
    expect(connect.command).toBe('connect')
    expect(gset.command).toBe('gset')
  })
})

describe('expected output parsing', () => {
  test('aligned rows, zero columns and command tags', () => {
    const rows = parseExpectedResult([' one ', '-----', '   1', '(1 row)']),
      zero = parseExpectedResult(['--', '(1 row)']),
      command = parseExpectedResult(['CREATE TABLE'])
    expect(rows.kind).toBe('rows')
    expect(rows.columns).toEqual(['one'])
    expect(rows.row_li).toEqual([['1']])
    expect(rows.complete).toBe(true)
    expect(zero.kind).toBe('rows')
    expect(zero.columns).toEqual([])
    expect(zero.row_count).toBe(1)
    expect(command.kind).toBe('command')
    expect(command.tag).toBe('CREATE TABLE')
  })

  test('errors, notices and expanded output', () => {
    const err = parseExpectedResult([
        'ERROR:  relation "nonesuch" does not exist',
        'LINE 1: select * from nonesuch;',
        '                      ^'
      ]),
      notice = parseExpectedResult(['NOTICE:  hello', 'DETAIL:  world']),
      expanded = parseExpectedResult([
        '-[ RECORD 1 ]---+---',
        'a | 1',
        'b | 2',
        '-[ RECORD 2 ]---+---',
        'a | 3',
        'b | 4'
      ]),
      empty = parseExpectedResult([])
    expect(err.kind).toBe('error')
    expect(err.sqlstate).toBe('42P01')
    expect(err.severity).toBe('ERROR')
    expect(notice.kind).toBe('notice')
    expect(notice.notice_li.length).toBe(2)
    expect(expanded.kind).toBe('expanded_rows')
    expect(expanded.columns).toEqual(['a', 'b'])
    expect(expanded.row_count).toBe(2)
    expect(expanded.row_li[1]).toEqual(['3', '4'])
    expect(empty.kind).toBe('empty')
  })

  test('notice continuations and multi-line raw output', () => {
    const notice = parseExpectedResult([
        'NOTICE:  drop cascades to 2 other objects',
        'DETAIL:  drop cascades to table a',
        'drop cascades to table b'
      ]),
      raw = parseExpectedResult([
        'DROP FOREIGN DATA WRAPPER x CASCADE;',
        'DROP LANGUAGE y;'
      ])
    expect(notice.kind).toBe('notice')
    expect(notice.line_li).toContain('drop cascades to table b')
    expect(raw.kind).toBe('raw')
  })

  test('SQLSTATE inference handles common object errors', () => {
    expect(
      inferSqlstate(
        'ERROR:  duplicate key value violates unique constraint "x"'
      )
    ).toBe('23505')
    expect(inferSqlstate('ERROR:  permission denied for table t')).toBe('42501')
    expect(inferSqlstate('ERROR:  syntax error at or near "from"')).toBe(
      '42601'
    )
    expect(inferSqlstate('ERROR:  role "x" does not exist')).toBe('42704')
    expect(inferSqlstate('ERROR:  relation "x" already exists')).toBe('42P07')
  })
})

describe('expected-output pairing', () => {
  test('attaches each result slice to its echoed statement', () => {
    const sql_text = 'select 1;\nselect 2;\n',
      out_text =
        'select 1;\n ?column? \n----------\n        1\n(1 row)\n\n' +
        'select 2;\n ?column? \n----------\n        2\n(1 row)\n\n',
      unit_li = pairUnits(scanUnits(sql_text), out_text)
    expect(unit_li.length).toBe(2)
    expect(unit_li[0].echo_matched).toBe(true)
    expect(unit_li[1].echo_matched).toBe(true)
    expect(unit_li[0].result_li).toContain('(1 row)')
    expect(unit_li[1].result_li.join('\n')).toContain('2')
  })

  test('matches repeated short statements with trailing comments', () => {
    const sql_text = 'RESET x; -- first\nRESET x; -- second\n',
      out_text =
        'RESET x; -- first\nERROR:  first error\n' +
        'RESET x; -- second\nERROR:  second error\n',
      unit_li = pairUnits(scanUnits(sql_text), out_text)
    expect(unit_li.map((unit) => unit.echo_matched)).toEqual([true, true])
    expect(unit_li[0].result_li.join('\n')).toContain('first error')
    expect(unit_li[1].result_li.join('\n')).toContain('second error')
  })
})

describe('pgbench extraction', () => {
  test('constants, scale and DDL match pgbench.c', async () => {
    const workloads = await pgbenchWorkloads('19.0')
    expect(workloads.constants).toEqual({
      nbranches: 1,
      ntellers: 10,
      naccounts: 100000,
      scale_default: 1,
      scale_32bit_threshold: 20000,
      fillfactor_default: 100
    })
    expect(workloads.scale.formula.accounts).toBe('100000 * :scale')
    expect(workloads.ddl.order_li).toContain('pgbench_accounts')
    expect(workloads.ddl.primary_key_sql_li.length).toBe(3)
    expect(workloads.ddl.foreign_key_sql_li.length).toBe(5)
    expect(workloads.ddl.partition.method_li).toEqual(['none', 'range', 'hash'])
    expect(workloads.data.vacuum_analyze_sql_li).toEqual([
      'vacuum analyze pgbench_branches',
      'vacuum analyze pgbench_tellers',
      'vacuum analyze pgbench_accounts',
      'vacuum analyze pgbench_history'
    ])
    const account_sql = workloads.data.server_side_sql_li.find(
        (item) => item.table === 'pgbench_accounts'
      ),
      account_ddl = workloads.ddl.create_li.find(
        (item) => item.table === 'pgbench_accounts'
      )
    expect(account_sql.sql_template).toContain('generate_series(1, {count})')
    expect(account_sql.count_expr).toBe('100000 * :scale')
    expect(account_ddl.small_sql).toContain('with (fillfactor=100)')
    expect(account_ddl.big_sql).toContain('aid bigint')
  })

  test('built-in scripts keep SQL and random distributions', async () => {
    const workloads = await pgbenchWorkloads('19.0'),
      script_li = workloads.builtin_script_li,
      name_li = script_li.map((item) => item.name),
      tpcb = script_li.find((item) => item.name === 'tpcb-like'),
      simple = script_li.find((item) => item.name === 'simple-update'),
      select_only = script_li.find((item) => item.name === 'select-only'),
      aid = tpcb.step_li.find((step) => step.var === 'aid'),
      delta = tpcb.step_li.find((step) => step.var === 'delta'),
      sql_tag_li = tpcb.step_li
        .filter((step) => step.type === 'sql')
        .map((step) => step.tag)
    expect(name_li).toEqual(['tpcb-like', 'simple-update', 'select-only'])
    expect(tpcb.transaction).toBe(true)
    expect(simple.transaction).toBe(true)
    expect(select_only.transaction).toBe(false)
    expect(tpcb.script).toContain('UPDATE pgbench_accounts')
    expect(tpcb.script).toContain('INSERT INTO pgbench_history')
    expect(aid.distribution).toBe('uniform')
    expect(aid.min).toBe(1)
    expect(aid.max).toBe('100000 * :scale')
    expect(delta.min).toBe(-5000)
    expect(delta.max).toBe('5000')
    expect(sql_tag_li[0]).toBe('begin')
    expect(sql_tag_li.at(-1)).toBe('commit')
    expect(select_only.script).toContain('SELECT abalance')
    expect(select_only.script).not.toContain('UPDATE')
  })
})

describe('generated fixtures', () => {
  test('manifest on disk matches the in-memory result', async () => {
    const disk = JSON.parse(await read(MANIFEST_PATH))
    // The tracked baseline is formatter-stable, so compare parsed content.
    expect(disk).toEqual(result.manifest)
    expect(result.manifest.pg_version.startsWith('19')).toBe(true)
  })

  test('one fixture file exists per suite', () => {
    const index = result.index,
      sql_name_li = listSqlSuites()
    expect(index.total_sql_count).toBe(sql_name_li.length)
    expect(index.suite_li.length).toBe(sql_name_li.length)
    index.suite_li.forEach((suite) => {
      expect(existsSync(join(FIXTURE_DIR, suite.file))).toBe(true)
      expect(existsSync(join(result.out, suite.file))).toBe(true)
      expect(suite.totals.cases).toBeGreaterThan(0)
    })
    expect(existsSync(join(FIXTURE_DIR, 'pgbench_workloads.json'))).toBe(true)
    expect(existsSync(join(result.out, 'pgbench_workloads.json'))).toBe(true)
  })

  test('generated layout matches the read-only baseline', async () => {
    for (const name of ['index.json', 'pgbench_workloads.json'])
      expect(JSON.parse(await read(join(result.out, name)))).toEqual(
        JSON.parse(await read(join(FIXTURE_DIR, name)))
      )
    for (const suite of result.suite_li) {
      const file = join('regress', `${suite.name}.json`)
      expect(JSON.parse(await read(join(result.out, file)))).toEqual(
        JSON.parse(await read(join(FIXTURE_DIR, file)))
      )
    }
  })

  test('case totals equal the per-suite sums', () => {
    const index = result.index,
      case_total = result.suite_li.reduce(
        (sum, suite) => sum + suite.totals.cases,
        0
      ),
      statement_total = result.suite_li.reduce(
        (sum, suite) => sum + suite.totals.statements,
        0
      )
    expect(index.case_totals.cases).toBe(case_total)
    expect(index.case_totals.statements).toBe(statement_total)
    expect(index.case_totals.cases).toBeGreaterThan(0)
  })

  test('suite tier helper classifies representative files', () => {
    expect(suiteTier('boolean')).toMatchObject({ tier: 'tier1' })
    expect(suiteTier('plpgsql')).toMatchObject({ tier: 'tier2' })
    expect(suiteTier('gin').tier).toBe('excluded')
    expect(suiteTier('gin').reason).toContain('GIN')
    expect(suiteTier('numa')).toMatchObject({
      tier: 'excluded',
      category: 'system_statistics'
    })
  })
})

describe('fixture sanity', () => {
  test('boolean cases pair SQL with rows and errors', () => {
    const suite = result.suite_li.find((item) => item.name === 'boolean'),
      row_case = suite.case_li.find((item) => item.expected.kind === 'rows'),
      error_case = suite.case_li.find((item) => item.expected.kind === 'error')
    expect(row_case.expected.columns.length).toBeGreaterThan(0)
    expect(row_case.statement_li.length).toBe(1)
    expect(error_case.expected.sqlstate.length).toBe(5)
  })

  test('copy.stdin payloads are preserved as data rows', () => {
    const suite = result.suite_li.find((item) => item.name === 'copy'),
      copy_case = suite.case_li.find((item) => item.kind === 'copy_stdin')
    expect(copy_case).toBeTruthy()
    expect(copy_case.data_li.length).toBeGreaterThan(0)
    expect(copy_case.statement_li[0].toLowerCase()).toContain('copy')
  })

  test('excluded suites still emit fixture cases with reasons', () => {
    const suite = result.suite_li.find((item) => item.name === 'gin')
    expect(suite.tier).toBe('excluded')
    expect(suite.case_li.length).toBeGreaterThan(0)
    expect(
      suite.case_li.every(
        (item) => item.supported === false && item.skip_reason === suite.reason
      )
    ).toBe(true)
  })

  test('multi-statement batches preserve raw result blocks', () => {
    const suite = result.suite_li.find((item) => item.name === 'triggers'),
      raw_case = suite.case_li.find((item) => item.raw_result_li?.length)
    expect(raw_case).toBeTruthy()
    expect(raw_case.statement_li.length).toBeGreaterThan(1)
  })

  test('U& literals do not swallow following statements', () => {
    const suite = result.suite_li.find((item) => item.name === 'strings'),
      tricky = suite.case_li.find(
        (item) => item.sql.includes("U&' \\'") && item.sql.includes('UESCAPE')
      )
    expect(tricky).toBeTruthy()
    expect(tricky.statement_li.length).toBe(1)
  })

  test('copyselect keeps one data block per COPY command', () => {
    const suite = result.suite_li.find((item) => item.name === 'copyselect'),
      copy_case = suite.case_li.find((item) => item.data_block_li?.length > 1)
    expect(copy_case).toBeTruthy()
    expect(copy_case.data_block_li).toEqual([['1'], ['2']])
  })

  test('psql \\copy stdin data is preserved', () => {
    const suite = result.suite_li.find((item) => item.name === 'tsearch'),
      copy_case = suite.case_li.find(
        (item) => item.kind === 'meta' && item.data_li?.length
      )
    expect(copy_case.meta.command).toBe('copy')
    expect(copy_case.data_li.length).toBe(6)
  })

  test('expected pairing covers nearly all non-meta units', () => {
    let unit_count = 0,
      unmatched_count = 0
    result.suite_li.forEach((suite) =>
      suite.case_li.forEach((item) => {
        if (item.kind === 'meta') return
        ++unit_count
        if (!item.echo_matched) ++unmatched_count
      })
    )
    expect(unmatched_count / unit_count).toBeLessThan(0.01)
  })

  test('the fixture census matches the SQL directory', () => {
    const expected_li = readdirSync(SQL_DIR).filter((file) =>
        file.endsWith('.sql')
      ),
      nameFrom = (dir, ext) =>
        readdirSync(dir)
          .filter((file) => file.endsWith(ext))
          .map((file) => file.slice(0, -ext.length))
          .sort(),
      expected_name_li = expected_li
        .map((file) => file.slice(0, -'.sql'.length))
        .sort()
    expect(nameFrom(join(FIXTURE_DIR, 'regress'), '.json')).toEqual(
      expected_name_li
    )
    expect(nameFrom(join(result.out, 'regress'), '.json')).toEqual(
      expected_name_li
    )
  })
})
