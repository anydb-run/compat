// Binary discovery and local-mode validation for the cluster chaos runner.

import { existsSync } from 'node:fs'
import { defaultWhich, resolveDefaultBin as resolveSharedDefaultBin } from '../lib/daemon.js'

// Resolves default binary path across ANYDB_BIN_DIR, workspace debug targets,
// CARGO_TARGET_DIR, workspace/repo targets, and PATH without silent fallback hacks.
export const resolveDefaultBin = (
  name,
  existsFn = existsSync,
  env = process.env,
  whichFn = defaultWhich
) => resolveSharedDefaultBin(name, existsFn, env, whichFn)

// Resolves default anydbd binary path, preferring explicit overrides and workspace outputs.
export const resolveDefaultAnydbdBin = (existsFn = existsSync, env = process.env, whichFn) =>
  resolveDefaultBin('anydbd', existsFn, env, whichFn)

// Resolves default anydb-compactd binary path, preferring explicit overrides and workspace outputs.
export const resolveDefaultCompactBin = (existsFn = existsSync, env = process.env, whichFn) =>
  resolveDefaultBin('anydb-compactd', existsFn, env, whichFn)

// Resolves default anydb CLI binary path, preferring explicit overrides and workspace outputs.
export const resolveDefaultCliBin = (existsFn = existsSync, env = process.env, whichFn) =>
  resolveDefaultBin('anydb', existsFn, env, whichFn)

// Verifies a local-mode binary path or PATH command exists before spawning nodes.
export const assertLocalBinExists = (
  binPath,
  label,
  envVarHint,
  existsFn = existsSync,
  env = process.env,
  whichFn = defaultWhich
) => {
  const flag = label === 'anydbd' ? 'bin' : 'compact-bin'
  if (binPath.includes('/') || binPath.includes('\\')) {
    if (!existsFn(binPath)) {
      throw new Error(
        `missing ${label} binary at ${binPath} (set --${flag}, ${envVarHint}, ANYDB_BIN_DIR, or CARGO_TARGET_DIR)`
      )
    }
    return
  }
  const resolved = whichFn?.(binPath, env)
  if (!resolved || !existsFn(resolved)) {
    throw new Error(
      `missing ${label} binary ${JSON.stringify(binPath)} on PATH (set --${flag}, ${envVarHint}, ANYDB_BIN_DIR, or CARGO_TARGET_DIR)`
    )
  }
}
