// Prepares the isolated BullMQ build used by the E2E suite.
//
// The upstream checkout is read-only: it keeps no `node_modules`, no generated
// `rawScripts` and no `src/scripts` module, because those are build products of
// its own TypeScript toolchain. This module copies the sources into
// `compat/.cache/bullmq`, installs only the runtime dependencies there and
// regenerates the same `src/scripts/*.ts` modules the upstream build emits, so
// `ref/` stays byte-for-byte untouched.

import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  CACHE_DIR,
  CACHE_SRC,
  DEPENDENCY,
  PACKAGE_NAME,
  REF_DIR
} from './config.js'

const STAMP_PATH = join(CACHE_DIR, 'deps.stamp'),
  PACKAGE_PATH = join(CACHE_DIR, 'package.json'),
  SCRIPT_DIR = join(CACHE_SRC, 'scripts'),
  COMMAND_DIR = join(CACHE_SRC, 'commands')

// Runs one child process and rejects on a non-zero exit.
const childRun = async (argv, cwd) => {
  const child = Bun.spawn(argv, { cwd, stdout: 'inherit', stderr: 'inherit' }),
    code = await child.exited
  if (code !== 0) throw new Error(`${argv.join(' ')} exited with ${code}`)
}

// Writes the dependency manifest that mirrors the upstream runtime set.
const packageWrite = () => {
  writeFileSync(
    PACKAGE_PATH,
    JSON.stringify(
      {
        name: PACKAGE_NAME,
        private: true,
        type: 'module',
        dependencies: DEPENDENCY
      },
      null,
      2
    ) + '\n'
  )
}

// Installs dependencies only when the declared set changed.
const installEnsure = async () => {
  const stamp = JSON.stringify(DEPENDENCY),
    current = existsSync(STAMP_PATH) ? readFileSync(STAMP_PATH, 'utf8') : ''
  if (current === stamp && existsSync(join(CACHE_DIR, 'node_modules'))) return
  packageWrite()
  await childRun([process.execPath, 'install'], CACHE_DIR)
  writeFileSync(STAMP_PATH, stamp)
}

// Renders one generated script module exactly like the upstream transform.
const scriptModule = (name, numberOfKeys, lua) =>
  `const content = \`${lua}\`;\n` +
  `export const ${name} = {\n` +
  `  name: '${name}',\n` +
  `  content,\n` +
  (numberOfKeys ? `  keys: ${numberOfKeys},\n` : '') +
  '};\n'

// Expands the upstream Lua includes and writes `src/scripts`.
const scriptsGenerate = async () => {
  // The loader probes CommonJS `module.paths`; Bun ESM leaves it undefined.
  globalThis.module = { paths: [] }
  const { ScriptLoader } = await import(
      pathToFileURL(join(COMMAND_DIR, 'script-loader.ts')).href
    ),
    loader = new ScriptLoader(),
    command_li = await loader.loadScripts(COMMAND_DIR)
  rmSync(SCRIPT_DIR, { recursive: true, force: true })
  mkdirSync(SCRIPT_DIR, { recursive: true })
  let index = ''
  for (const { name, options } of command_li) {
    const file = `${name}-${options.numberOfKeys}`
    index += `export * from './${file}';\n`
    writeFileSync(
      join(SCRIPT_DIR, `${file}.ts`),
      scriptModule(name, options.numberOfKeys, options.lua)
    )
  }
  writeFileSync(join(SCRIPT_DIR, 'index.ts'), index)
}

// Copies the upstream sources into the cache and rebuilds every product.
export const cachePrepare = async () => {
  mkdirSync(CACHE_DIR, { recursive: true })
  rmSync(CACHE_SRC, { recursive: true, force: true })
  cpSync(join(REF_DIR, 'src'), CACHE_SRC, { recursive: true })
  await installEnsure()
  await scriptsGenerate()
  return CACHE_DIR
}
