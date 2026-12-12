// Prepares the isolated Python environment used by the Celery E2E suite.
//
// The upstream checkout stays read-only: a uv virtual environment in
// `compat/.cache/celery_venv` owns the runtime dependencies, while `PYTHONPATH`
// keeps `celery` itself resolving to `ref/eco/app/celery`. The stamp file makes
// a repeated run skip the install and keeps the dependency set reproducible.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import {
  CACHE_DIR,
  DEPENDENCY_SPEC,
  PYTHON_VERSION,
  STAMP_PATH,
  UV_BIN,
  VENV_DIR,
  VENV_PYTHON,
  dependencyStamp
} from './config.js'

// Runs one child process and rejects on a non-zero exit.
const childRun = async (arg_li, env = process.env) => {
  const child = Bun.spawn(arg_li, {
      env,
      stdout: 'inherit',
      stderr: 'inherit'
    }),
    code = await child.exited
  if (code !== 0) throw new Error(`${arg_li.join(' ')} exited with ${code}`)
}

// Creates the virtual environment only when the stamp or interpreter is absent.
export const cachePrepare = async () => {
  const stamp = dependencyStamp(),
    current = existsSync(STAMP_PATH) ? readFileSync(STAMP_PATH, 'utf8') : ''
  if (current === stamp && existsSync(VENV_PYTHON)) return VENV_PYTHON
  mkdirSync(CACHE_DIR, { recursive: true })
  console.log(`creating celery venv: ${VENV_DIR}`)
  await childRun([
    UV_BIN,
    'venv',
    '--python',
    PYTHON_VERSION,
    '--clear',
    VENV_DIR
  ])
  await childRun([
    UV_BIN,
    'pip',
    'install',
    '--python',
    VENV_PYTHON,
    DEPENDENCY_SPEC
  ])
  writeFileSync(STAMP_PATH, stamp)
  return VENV_PYTHON
}
