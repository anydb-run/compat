import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const TOOL_DIR = import.meta.dirname,
  COMPAT_DIR = join(TOOL_DIR, '..', '..'),
  ROOT_DIR = join(COMPAT_DIR, '..'),
  ANYDB_DIR = join(ROOT_DIR, 'anydb'),
  COMMAND_PATH = join(TOOL_DIR, 'valkey_commands.json'),
  run = async (arg_li, cwd) => {
    const child = Bun.spawn(arg_li, { cwd, stdout: 'pipe', stderr: 'pipe' }),
      [out, err] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text()
      ]),
      code = await child.exited
    return [code, out, err]
  }

test('exports the command catalogue and keeps the generated table clean', async () => {
  const [code, out, err] = await run(
    [process.execPath, join(TOOL_DIR, 'valkeyCmdSync.js')],
    COMPAT_DIR
  )
  expect(err).toBe('')
  expect(code).toBe(0)
  expect(out).toContain('valkey commands synchronized')
  const payload = JSON.parse(readFileSync(COMMAND_PATH, 'utf8')),
    command_map = new Map(payload.command_li.map((command) => [command.name, command]))
  expect(payload.command_li.length).toBeGreaterThan(400)
  expect(command_map.get('DEL').arity).toBe(-2)
  expect(command_map.get('DEL').key_spec_li[0].key_find.last_key).toBe(-1)
  expect(command_map.get('SUBSCRIBE').arity).toBe(-2)
  const [diff_code, diff_out] = await run(
    ['git', '-C', ANYDB_DIR, 'diff', '--exit-code', '--', 'db/valkey/proto/src/command_table'],
    ANYDB_DIR
  )
  expect(diff_out).toBe('')
  expect(diff_code).toBe(0)
})
