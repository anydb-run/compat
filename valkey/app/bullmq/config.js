// Pure configuration helpers shared by the BullMQ E2E runner and its suite.
//
// The runner pins the upstream checkout so a stale cache cannot silently run
// another BullMQ release, and builds every connection value here so the unit
// suite can verify them without a daemon.

import { join } from 'node:path'

export const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..'),
  REF_DIR = join(REPO_ROOT, 'ref', 'eco', 'app', 'bullmq'),
  CACHE_DIR = join(REPO_ROOT, 'compat', '.cache', 'bullmq'),
  CACHE_SRC = join(CACHE_DIR, 'src'),
  CACHE_ENTRY = join(CACHE_SRC, 'classes', 'index.ts'),
  // The checkout is a git tag without a built `dist`, so the suite runs the
  // TypeScript sources after preparing the generated script modules.
  REF_TAG = 'v6.7.13',
  DEFAULT_HOST = '127.0.0.1',
  DEFAULT_PORT = '6379',
  DEFAULT_PASSWORD = 'secret',
  DEFAULT_PD_ENDPOINT = '127.0.0.1:12379',
  DEFAULT_PREFIX = 'bullmq-e2e',
  // BullMQ's Lua batch limit: `moveStalledJobsToWait` and legacy `resume` pass
  // up to 7,000 arguments to `unpack`, so the fixture below must exceed it.
  BATCH_ARG_CNT = 7_000,
  // Runtime dependencies of the upstream source plus the ioredis peer driver.
  // The Lua loader imports minimatch and fast-glob dynamically.
  DEPENDENCY = {
    'cron-parser': '5.10.7',
    'fast-glob': '3.3.3',
    ioredis: '5.7.0',
    minimatch: '11.0.9',
    msgpackr: '2.1.4',
    'node-abort-controller': '3.1.1',
    semver: '7.8.6',
    tslib: '2.9.1'
  },
  PACKAGE_NAME = '@anydb/compat-valkey-bullmq'

// Builds the Redis URI used by raw fixture clients.
export const redisUrl = (
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  password = DEFAULT_PASSWORD
) => `redis://:${encodeURIComponent(password)}@${host}:${port}`

// Builds the ioredis option object BullMQ accepts as a connection.
export const connectionOf = (
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  password = DEFAULT_PASSWORD
) => ({
  host,
  port: Number(port),
  password,
  maxRetriesPerRequest: null
})

// Names one queue for one scenario and one process, keeping concurrent runs
// isolated while leaving the prefix stable enough to scan during cleanup.
export const queueNameOf = (scenario, pid = process.pid) =>
  `${DEFAULT_PREFIX}-${scenario}-${pid}`

// Key prefix BullMQ prepends to every queue key.
export const keyPrefixOf = (scenario) => `${DEFAULT_PREFIX}-${scenario}`

// Whether a scenario name is part of the declared run surface.
export const scenarioIncluded = (selected_li, name) =>
  selected_li.length === 0 || selected_li.includes(name)

// Serializes the exact dependency set so prepare can skip a redundant install.
export const dependencyStamp = () => JSON.stringify(DEPENDENCY)
