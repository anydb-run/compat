// Prepares the isolated Prisma project used by the Umami runner.
//
// The upstream checkout stays read-only: this module copies `schema.prisma`
// and `migrations` into `compat/.cache/umami/prisma` and rewrites only the
// generator output path. The Prisma CLI and its dependency closure are
// materialized from Bun's install cache when no `node_modules` exists, so the
// suite also runs offline; a prior online `bun install` is reused as-is.

import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import {
  CACHE_DIR,
  CONFIG_WRITE_PATH,
  GENERATOR_OUTPUT,
  NODE_MODULES_DIR,
  PRISMA_CLI_PATH,
  PRISMA_CONFIG_TEXT,
  PRISMA_DIR,
  PRISMA_VERSION,
  REF_PRISMA_DIR,
  SCHEMA_PATH
} from './config.js'

const STAMP_PATH = join(CACHE_DIR, 'prisma.stamp'),
  PACKAGE_PATH = join(CACHE_DIR, 'package.json')

// Copies the read-only upstream Prisma project into the cache.
export const projectCopy = () => {
  rmSync(PRISMA_DIR, { recursive: true, force: true })
  mkdirSync(join(PRISMA_DIR, 'migrations'), { recursive: true })
  cpSync(join(REF_PRISMA_DIR, 'migrations'), join(PRISMA_DIR, 'migrations'), {
    recursive: true
  })
  const schema = readFileSync(join(REF_PRISMA_DIR, 'schema.prisma'), 'utf8')
  // Guard the contract: the copy may differ from upstream only at the output.
  const rewritten = schema.replace(
    /(generator\s+client\s*\{[^}]*?output\s*=\s*)"[^"]*"/,
    `$1"${GENERATOR_OUTPUT}"`
  )
  if (rewritten === schema)
    throw new Error('schema.prisma has no generator client output line')
  writeFileSync(SCHEMA_PATH, rewritten)
  writeFileSync(CONFIG_WRITE_PATH, PRISMA_CONFIG_TEXT)
  return PRISMA_CLI_PATH
}

// Bun's global package cache, honouring the documented override.
const bunCacheDir = () => {
  if (process.env.BUN_INSTALL_CACHE_DIR)
    return process.env.BUN_INSTALL_CACHE_DIR
  const child = Bun.spawnSync([process.execPath, 'pm', 'cache'], {
    stdout: 'pipe',
    stderr: 'ignore'
  })
  if (child.exitCode !== 0) return ''
  return new TextDecoder().decode(child.stdout).trim()
}

// Parses a cached package version into comparable numeric fields.
const versionParse = (text) => {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(text)
  return match
    ? [Number(match[1]), Number(match[2]), Number(match[3])]
    : null
}

const versionCompare = (left, right) => {
  for (let index = 0; index < 3; ++index) {
    if (left[index] !== right[index]) return left[index] - right[index]
  }
  return 0
}

// Candidate directories of one package in the Bun install cache.
const packageDirList = (cache_dir, name) => {
  const dir_li = []
  if (name.startsWith('@')) {
    const [scope, rest] = name.slice(1).split('/', 2)
    dir_li.push(join(cache_dir, '@' + scope), join(cache_dir, name))
    for (const base of dir_li) {
      if (!existsSync(base)) continue
      for (const entry of readdirSync(base)) {
        if (entry.startsWith(rest + '@')) dir_li.push(join(base, entry))
      }
    }
  } else {
    for (const entry of readdirSync(cache_dir)) {
      if (entry === name || entry.startsWith(name + '@'))
        dir_li.push(join(cache_dir, entry))
    }
  }
  return dir_li
    .map((path) => (existsSync(path) ? realpathSync(path) : ''))
    .filter(
      (path) => path && existsSync(join(path, 'package.json'))
    )
}

// Picks the cached version satisfying a dependency range.
const packageSelect = (cache_dir, name, range) => {
  const candidate_li = packageDirList(cache_dir, name)
    .map((path) => {
      const info = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8')),
        version = versionParse(info.version ?? '')
      return version ? { path, version, raw: info.version } : null
    })
    .filter(Boolean)
    .sort((left, right) => versionCompare(left.version, right.version))
  if (candidate_li.length === 0) return null
  const match = /^([\^~]|>=|>|=|<|<=)?\s*v?(\d+)\.(\d+)\.(\d+)/.exec(
    range.trim()
  )
  if (!match) return candidate_li.at(-1)
  const op = match[1] ?? '=',
    want = [Number(match[2]), Number(match[3]), Number(match[4])],
    accept = (item) => {
      const cmp = versionCompare(item.version, want)
      if (op === '^') {
        if (want[0] > 0) return item.version[0] === want[0] && cmp >= 0
        if (want[1] > 0)
          return (
            item.version[0] === 0 &&
            item.version[1] === want[1] &&
            cmp >= 0
          )
        return cmp === 0
      }
      if (op === '~') {
        return (
          item.version[0] === want[0] &&
          item.version[1] === want[1] &&
          cmp >= 0
        )
      }
      if (op === '>=') return cmp >= 0
      if (op === '>') return cmp > 0
      if (op === '<=') return cmp <= 0
      if (op === '<') return cmp < 0
      return cmp === 0
    },
    hit_li = candidate_li.filter(accept)
  // A range with no exact cached match falls back to the newest cached
  // release, which is what a resolver would install when the pinned patch is
  // absent from an older cache.
  return hit_li.at(-1) ?? candidate_li.at(-1)
}

// Materializes the Prisma closure from Bun's cache into the local node_modules.
const nodeModulesBuild = () => {
  const cache_dir = bunCacheDir()
  if (!cache_dir || !existsSync(cache_dir)) {
    throw new Error(
      'Prisma is not installed and Bun has no package cache; run ' +
        '`bun install` in compat/.cache/umami once or pass --prisma-cli'
    )
  }
  rmSync(NODE_MODULES_DIR, { recursive: true, force: true })
  mkdirSync(NODE_MODULES_DIR, { recursive: true })
  const seen = new Set(),
    pending_li = [['prisma', PRISMA_VERSION, false]]
  while (pending_li.length) {
    const [name, range, optional] = pending_li.pop()
    if (seen.has(name)) continue
    const chosen = packageSelect(cache_dir, name, range)
    if (!chosen) {
      if (optional) {
        // Platform-specific optional dependencies may be absent from the
        // cache; they are not needed on the current platform.
        continue
      }
      throw new Error(`cached package ${name}@${range} is missing`)
    }
    seen.add(name)
    const target = join(NODE_MODULES_DIR, name)
    mkdirSync(join(target, '..'), { recursive: true })
    cpSync(chosen.path, target, { recursive: true, symlinks: true })
    const info = JSON.parse(
      readFileSync(join(chosen.path, 'package.json'), 'utf8')
    )
    for (const [dep_name, dep_range] of Object.entries(
      info.dependencies ?? {}
    )) {
      pending_li.push([dep_name, dep_range, false])
    }
    for (const [dep_name, dep_range] of Object.entries(
      info.optionalDependencies ?? {}
    )) {
      pending_li.push([dep_name, dep_range, true])
    }
  }
  writeFileSync(STAMP_PATH, PRISMA_VERSION + '\n' + cache_dir + '\n')
}

// Ensures the Prisma CLI is executable from the cache project.
export const prismaEnsure = (cli = PRISMA_CLI_PATH) => {
  if (cli !== PRISMA_CLI_PATH) {
    if (!existsSync(cli)) throw new Error(`Prisma CLI is missing: ${cli}`)
    return cli
  }
  const stamp = existsSync(STAMP_PATH)
    ? readFileSync(STAMP_PATH, 'utf8')
    : ''
  if (existsSync(PRISMA_CLI_PATH) && stamp.startsWith(PRISMA_VERSION + '\n'))
    return PRISMA_CLI_PATH
  if (!existsSync(SCHEMA_PATH)) projectCopy()
  writeFileSync(
    PACKAGE_PATH,
    JSON.stringify(
      {
        name: '@anydb/compat-pg-umami',
        private: true,
        type: 'module',
        dependencies: { prisma: PRISMA_VERSION }
      },
      null,
      2
    ) + '\n'
  )
  nodeModulesBuild()
  if (!existsSync(PRISMA_CLI_PATH)) {
    throw new Error(`Prisma CLI was not materialized at ${PRISMA_CLI_PATH}`)
  }
  return PRISMA_CLI_PATH
}

// Copies the upstream project and makes the CLI available.
export const prismaPrepare = (cli) => {
  mkdirSync(CACHE_DIR, { recursive: true })
  projectCopy()
  return prismaEnsure(cli)
}
