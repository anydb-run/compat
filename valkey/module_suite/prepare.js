#!/usr/bin/env -S bun
// Prepares the isolated Python environment of the module suites.
//
// The venv lives under compat/.cache and is created once; the pinned
// requirements are installed from the committed lock file. The test framework
// source is vendored under `py/` at a fixed commit, so the runner never clones
// or downloads anything while a suite is executing.

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { VENV_DIR, VENV_PYTHON, VENDOR_DIR } from './config.js'

const REQUIREMENT_PATH = join(import.meta.dirname, 'requirements.lock'),
  UV_ARGV = ['uv']

const run = async (arg_li) => {
    console.log(arg_li.join(' '))
    const child = Bun.spawn(arg_li, { stdout: 'inherit', stderr: 'inherit' }),
      code = await child.exited
    if (code !== 0) throw new Error(`${arg_li.join(' ')} failed with ${code}`)
  },
  main = async () => {
    if (!existsSync(join(VENDOR_DIR, 'valkeytests', 'valkey_test_case.py')))
      throw new Error(`vendored framework is missing under ${VENDOR_DIR}`)
    if (!existsSync(VENV_PYTHON))
      await run([...UV_ARGV, 'venv', VENV_DIR, '--python', '3.12'])
    await run([
      ...UV_ARGV,
      'pip',
      'install',
      '--python',
      VENV_PYTHON,
      '-r',
      REQUIREMENT_PATH
    ])
    console.log(`module suite venv ready: ${VENV_DIR}`)
    return 0
  }

if (import.meta.main) process.exit(await main())
