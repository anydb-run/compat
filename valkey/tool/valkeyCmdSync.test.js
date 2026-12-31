import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TOOL_DIR = import.meta.dirname,
  SYNC_SCRIPT = join(TOOL_DIR, 'valkeyCmdSync.js'),
  temp_dir_li = [],
  makeTempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'valkey-cmd-sync-'))
    temp_dir_li.push(dir)
    return dir
  },
  runSync = async (arg_li) => {
    const child = Bun.spawn([process.execPath, SYNC_SCRIPT, ...arg_li], {
        cwd: TOOL_DIR,
        stdout: 'pipe',
        stderr: 'pipe'
      }),
      [out, err] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text()
      ]),
      code = await child.exited
    return { code, out, err }
  },
  baseCommands = () => ({
    GET: {
      arity: 2,
      acl_categories: ['STRING', 'READ', 'FAST'],
      command_flags: ['READONLY', 'FAST'],
      command_tips: [],
      key_specs: [
        {
          flags: ['RO', 'ACCESS'],
          begin_search: { index: { pos: 1 } },
          find_keys: { range: { lastkey: 0, step: 1, limit: 0 } }
        }
      ],
      arguments: [
        {
          name: 'key',
          type: 'key',
          key_spec_index: 0
        }
      ]
    },
    DEL: {
      arity: -2,
      acl_categories: ['WRITE', 'KEYSPACE'],
      command_flags: ['WRITE'],
      command_tips: ['REQUEST_POLICY:MULTI_SHARD', 'RESPONSE_POLICY:AGG_SUM'],
      key_specs: [
        {
          flags: ['DELETE'],
          begin_search: { index: { pos: 1 } },
          find_keys: { range: { lastkey: -1, step: 1, limit: 0 } }
        }
      ],
      arguments: [
        {
          name: 'key',
          type: 'key',
          key_spec_index: 0,
          multiple: true
        }
      ]
    },
    SUBSCRIBE: {
      arity: -2,
      acl_categories: ['PUBSUB', 'SLOW'],
      command_flags: ['PUBSUB', 'NOSCRIPT', 'LOADING', 'STALE'],
      command_tips: [],
      key_specs: [],
      arguments: [
        {
          name: 'channel',
          type: 'string',
          multiple: true
        }
      ]
    }
  }),
  writeFixture = (root, commands, version_header = '#define VALKEY_VERSION "9.2.1"\n') => {
    const src_dir = join(root, 'src'),
      cmd_dir = join(src_dir, 'commands')
    mkdirSync(cmd_dir, { recursive: true })
    writeFileSync(join(cmd_dir, 'core.json'), JSON.stringify(commands, null, 2) + '\n')
    if (version_header !== null) {
      writeFileSync(join(src_dir, 'version.h'), version_header)
    }
    return root
  },
  rustFlagExpr = (type, flag_li) =>
    flag_li.length === 0
      ? type + '::EMPTY'
      : flag_li
          .map((flag) => type + '::' + flag)
          .reduce((left, right) => left + '.union(' + right + ')'),
  rustBeginExpr = (begin) =>
    begin.kind === 0
      ? 'KeyBeginSearch::Index { pos: ' + begin.pos + ' }'
      : begin.kind === 1
        ? 'KeyBeginSearch::Keyword { keyword: b"' +
          begin.keyword +
          '", start_from: ' +
          begin.start_from +
          ' }'
        : 'KeyBeginSearch::Unknown',
  rustFindExpr = (find) =>
    find.kind === 0
      ? 'KeyFind::Range { last_key: ' +
        find.last_key +
        ', step: ' +
        find.step +
        ', limit: ' +
        find.limit +
        ' }'
      : find.kind === 1
        ? 'KeyFind::KeyNum { key_num_idx: ' +
          find.key_num_idx +
          ', first_key: ' +
          find.first_key +
          ', step: ' +
          find.step +
          ' }'
        : 'KeyFind::Unknown',
  writeRustTableFixture = (root, catalogue_li, extra_module_li = []) => {
    const data_dir = join(root, 'data')
    mkdirSync(data_dir, { recursive: true })
    const all = [...catalogue_li, ...extra_module_li],
      block_li = all.map((entry) => {
        const key_spec_text =
            '&[' +
            entry.key_spec_li
              .map(
                (spec) =>
                  'KeySpec { flag: ' +
                  rustFlagExpr('KeySpecFlags', spec.flag_li) +
                  ', begin_search: ' +
                  rustBeginExpr(spec.begin_search) +
                  ', key_find: ' +
                  rustFindExpr(spec.key_find) +
                  ' }'
              )
              .join(', ') +
            ']',
          tip_text = '&[' + entry.tip_li.map((tip) => 'b"' + tip + '"').join(', ') + ']'
        return [
          '  // source: ' + entry.source,
          '  CommandSpec {',
          '    name: b"' + entry.name + '",',
          '    arity: ' + entry.arity + ',',
          '    command_flag: CmdFlags::EMPTY,',
          '    acl_cat: ' + rustFlagExpr('AclCatFlags', entry.acl_cat_li) + ',',
          '    key_spec_li: ' + key_spec_text + ',',
          '    channel_spec_li: &[],',
          '    db_id_arg: DbIdArgs::None,',
          '    tip_li: ' + tip_text + ',',
          '  },'
        ].join('\n')
      })
    writeFileSync(
      join(data_dir, 'a.rs'),
      'pub(super) const SPEC: &[CommandSpec] = &[\n' + block_li.join('\n') + '\n];\n'
    )
    return root
  }

afterEach(() => {
  while (temp_dir_li.length > 0) {
    rmSync(temp_dir_li.pop(), { recursive: true, force: true })
  }
})

describe('valkeyCmdSync offline CLI', () => {
  test('generates byte-identical output across repeated runs', async () => {
    const dir = makeTempDir(),
      source_dir = writeFixture(join(dir, 'upstream'), baseCommands()),
      out_path = join(dir, 'valkey_commands.json'),
      first = await runSync(['--source', source_dir, '--out', out_path])
    expect(first.code).toBe(0)
    expect(first.err).toBe('')
    const first_bytes = readFileSync(out_path, 'utf8'),
      second = await runSync(['--source', source_dir, '--out', out_path])
    expect(second.code).toBe(0)
    expect(second.err).toBe('')
    const second_bytes = readFileSync(out_path, 'utf8')
    expect(second_bytes).toBe(first_bytes)

    const payload = JSON.parse(second_bytes),
      command_map = new Map(payload.command_li.map((entry) => [entry.name, entry]))
    expect(payload.version).toBe('9.2.1')
    expect(command_map.get('GET').source).toBe('core')
    expect(command_map.get('GET').arguments).toEqual([
      { key_spec_index: 0, name: 'key', type: 'key' }
    ])
    expect(command_map.get('DEL').arity).toBe(-2)
    expect(command_map.get('DEL').key_spec_li[0].key_find.last_key).toBe(-1)
    expect(command_map.get('DEL').tip_li).toEqual([
      'REQUEST_POLICY:MULTI_SHARD',
      'RESPONSE_POLICY:AGG_SUM'
    ])
    expect(command_map.get('SUBSCRIBE').arity).toBe(-2)
    expect(command_map.get('JSON.GET').source).toBe('module')
    expect(command_map.get('FT.SEARCH').source).toBe('module')

    const check = await runSync(['--check', '--source', source_dir, '--out', out_path])
    expect(check.code).toBe(0)
    expect(check.out).toContain('valkey commands check ok')
  })

  test('supports optional missing src/version.h', async () => {
    const dir = makeTempDir(),
      source_dir = writeFixture(join(dir, 'upstream'), baseCommands(), null),
      out_path = join(dir, 'valkey_commands.json'),
      gen = await runSync(['--source', source_dir, '--out', out_path])
    expect(gen.code).toBe(0)
    expect(JSON.parse(readFileSync(out_path, 'utf8')).version).toBe('unknown')
    const check = await runSync(['--check', '--source', source_dir, '--out', out_path])
    expect(check.code).toBe(0)
  })

  test('rejects arguments mutation in --check and names the diff field', async () => {
    const dir = makeTempDir(),
      commands = baseCommands(),
      source_dir = writeFixture(join(dir, 'upstream'), commands),
      out_path = join(dir, 'valkey_commands.json')
    expect((await runSync(['--source', source_dir, '--out', out_path])).code).toBe(0)

    commands.GET.arguments = [
      {
        name: 'key',
        type: 'string',
        key_spec_index: 0,
        optional: true
      }
    ]
    writeFixture(source_dir, commands)
    const check = await runSync(['--check', '--source', source_dir, '--out', out_path])
    expect(check.code).not.toBe(0)
    expect(check.err).toContain('GET')
    expect(check.err).toContain('arguments')
  })

  test('rejects duplicate command flags in upstream and catalogue during --check', async () => {
    const dir = makeTempDir(),
      commands = baseCommands(),
      source_dir = writeFixture(join(dir, 'upstream'), commands),
      out_path = join(dir, 'valkey_commands.json')
    expect((await runSync(['--source', source_dir, '--out', out_path])).code).toBe(0)

    const upstream_dup = baseCommands()
    upstream_dup.GET.command_flags = ['FAST', 'READONLY', 'FAST']
    const dup_source_dir = writeFixture(join(dir, 'upstream-dup'), upstream_dup),
      upstream_check = await runSync(['--check', '--source', dup_source_dir, '--out', out_path])
    expect(upstream_check.code).not.toBe(0)
    expect(upstream_check.err).toContain('command_flag_li')
    expect(upstream_check.err).toContain('duplicate')

    const payload = JSON.parse(readFileSync(out_path, 'utf8'))
    const get_entry = payload.command_li.find((entry) => entry.name === 'GET')
    get_entry.command_flag_li.push('FAST')
    writeFileSync(out_path, JSON.stringify(payload, null, 2) + '\n')
    const cat_check = await runSync(['--check', '--source', source_dir, '--out', out_path])
    expect(cat_check.code).not.toBe(0)
    expect(cat_check.err).toContain('command_flag_li')
    expect(cat_check.err).toContain('duplicate')
  })

  test('rejects begin_search and find_keys mutations in --check and names the diff field', async () => {
    const dir = makeTempDir(),
      source_dir = writeFixture(join(dir, 'upstream'), baseCommands()),
      out_path = join(dir, 'valkey_commands.json')
    expect((await runSync(['--source', source_dir, '--out', out_path])).code).toBe(0)

    const begin_mut = baseCommands()
    begin_mut.GET.key_specs[0].begin_search = { index: { pos: 2 } }
    const begin_dir = writeFixture(join(dir, 'upstream-begin'), begin_mut),
      begin_check = await runSync(['--check', '--source', begin_dir, '--out', out_path])
    expect(begin_check.code).not.toBe(0)
    expect(begin_check.err).toContain('key_spec_li')
    expect(begin_check.err).toContain('begin_search')

    const find_mut = baseCommands()
    find_mut.DEL.key_specs[0].find_keys = { range: { lastkey: 0, step: 2, limit: 0 } }
    const find_dir = writeFixture(join(dir, 'upstream-find'), find_mut),
      find_check = await runSync(['--check', '--source', find_dir, '--out', out_path])
    expect(find_check.code).not.toBe(0)
    expect(find_check.err).toContain('key_spec_li')
    expect(find_check.err).toContain('find_keys')
  })

  test('preserves unsynced module commands across regeneration and --check', async () => {
    const dir = makeTempDir(),
      source_dir = writeFixture(join(dir, 'upstream'), baseCommands()),
      out_path = join(dir, 'valkey_commands.json')
    expect((await runSync(['--source', source_dir, '--out', out_path])).code).toBe(0)

    const unsynced = {
        name: 'CUSTOM.PING',
        source: 'module',
        arity: 1,
        acl_cat_li: ['FAST'],
        command_flag_li: ['FAST', 'READONLY'],
        key_spec_li: [],
        tip_li: [],
        arguments: [{ name: 'msg', optional: true, type: 'string' }],
        container: null
      },
      payload = JSON.parse(readFileSync(out_path, 'utf8'))
    payload.command_li.push(unsynced)
    writeFileSync(out_path, JSON.stringify(payload, null, 2) + '\n')

    const regen = await runSync(['--source', source_dir, '--out', out_path])
    expect(regen.code).toBe(0)
    expect(regen.out).toContain('1 unsynced module preserved')
    const after = JSON.parse(readFileSync(out_path, 'utf8')),
      found = after.command_li.find((entry) => entry.name === 'CUSTOM.PING')
    expect(found).toEqual(unsynced)

    const rust_dir = writeRustTableFixture(
        join(dir, 'rust_table'),
        after.command_li.filter((entry) => entry.name !== 'CUSTOM.PING'),
        [unsynced]
      ),
      check = await runSync([
        '--check',
        '--source',
        source_dir,
        '--out',
        out_path,
        '--table-dir',
        rust_dir
      ])
    expect(check.code).toBe(0)
    expect(check.out).toContain('1 unsynced module preserved')
  })

  test('upgrades legacy v1 catalogue on sync while rejecting it in --check', async () => {
    const dir = makeTempDir(),
      commands = {
        ...baseCommands(),
        ADDSLOTS: {
          arity: -3,
          container: 'CLUSTER',
          command_flags: ['NO_ASYNC_LOADING', 'ADMIN', 'STALE'],
          acl_categories: ['ADMIN', 'DANGEROUS', 'SLOW'],
          arguments: [{ name: 'slot', type: 'integer', multiple: true }]
        }
      },
      source_dir = writeFixture(join(dir, 'upstream'), commands),
      out_path = join(dir, 'valkey_commands.json')
    writeFileSync(
      out_path,
      JSON.stringify(
        {
          version: 1,
          command_li: [
            {
              name: 'CLUSTER|ADDSLOTS',
              arity: -3,
              acl_cat_li: ['ADMIN', 'DANGEROUS', 'SLOW'],
              command_flag_li: ['ADMIN', 'NO_ASYNC_LOADING', 'STALE'],
              key_spec_li: [],
              tip_li: [],
              container: 'CLUSTER'
            }
          ]
        },
        null,
        2
      ) + '\n'
    )

    const stale_check = await runSync(['--check', '--source', source_dir, '--out', out_path])
    expect(stale_check.code).not.toBe(0)
    expect(stale_check.err).toContain('source')

    const sync = await runSync(['--source', source_dir, '--out', out_path])
    expect(sync.code).toBe(0)
    const upgraded = JSON.parse(readFileSync(out_path, 'utf8')),
      addslots = upgraded.command_li.find((entry) => entry.name === 'CLUSTER|ADDSLOTS')
    expect(upgraded.catalog_version).toBe(2)
    expect(addslots.source).toBe('core')
    expect(addslots.acl_cat_li).toEqual(['ADMIN', 'DANGEROUS', 'SLOW'])

    const bad_rust_dir = writeRustTableFixture(
        join(dir, 'rust_table_bad'),
        upgraded.command_li.map((entry) =>
          entry.name === 'CLUSTER|ADDSLOTS'
            ? { ...entry, acl_cat_li: [...entry.acl_cat_li, 'WRITE'] }
            : entry
        )
      ),
      mismatch = await runSync([
        '--check',
        '--source',
        source_dir,
        '--out',
        out_path,
        '--table-dir',
        bad_rust_dir
      ])
    expect(mismatch.code).not.toBe(0)
    expect(mismatch.err).toContain('CLUSTER|ADDSLOTS')
    expect(mismatch.err).toContain('acl_cat_li')
  })
})
