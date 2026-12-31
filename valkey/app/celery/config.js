// Pure configuration helpers shared by the Celery E2E runner and its suite.
//
// The upstream checkout is pinned so a stale source tree cannot silently drive
// another release, and every connection value is built here so the unit suite
// can verify it without a daemon or a Python environment.

import { join } from 'node:path'

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..')
export const REF_DIR = join(REPO_ROOT, 'ref', 'eco', 'app', 'celery'),
  CACHE_DIR = join(REPO_ROOT, 'compat', '.cache'),
  VENV_DIR = join(CACHE_DIR, 'celery_venv'),
  VENV_PYTHON = join(VENV_DIR, 'bin', 'python'),
  STAMP_PATH = join(VENV_DIR, '.stamp'),
  // The upstream tag and `celery/__init__.py` both carry this version.
  REF_TAG = '5.7.0',
  // `celery[redis]` pulls kombu[redis], which requires redis-py >= 6.4.
  DEPENDENCY_SPEC = 'celery[redis]==5.7.0',
  PYTHON_VERSION = '3.12',
  UV_BIN = 'uv'
const DEFAULT_HOST = '127.0.0.1'
export const DEFAULT_PORT = '6379'
const DEFAULT_PASSWORD = 'secret'
export const DEFAULT_TIMEOUT = '180'
const DEFAULT_DB = 0
// Environment keys the runner hands to the Python suite.
export const ENV_BROKER = 'ANYDB_CELERY_BROKER',
  ENV_BACKEND = 'ANYDB_CELERY_BACKEND'
const ENV_TIMEOUT = 'ANYDB_CELERY_TIMEOUT'
export const ENV_REF_DIR = 'ANYDB_CELERY_REF_DIR'

// Builds the Redis URL Celery uses for both the broker and the result backend.
export const redisUrl = (
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  password = DEFAULT_PASSWORD,
  db = DEFAULT_DB
) => `redis://:${encodeURIComponent(password)}@${host}:${port}/${db}`

// Serializes the exact dependency set so prepare can skip a redundant install.
export const dependencyStamp = () =>
  JSON.stringify({ ref: REF_TAG, spec: DEPENDENCY_SPEC, python: PYTHON_VERSION })

// Returns the import path that makes `celery` resolve to the pinned checkout.
export const pythonPath = (ref_dir = REF_DIR, existing = '') =>
  existing ? ref_dir + ':' + existing : ref_dir

// Builds the Python argument vector of the E2E suite.
export const suiteArgv = (suite_path) => [suite_path]

// Builds the ordered environment pairs of the Python suite.
export const suiteEnv = (
  broker,
  backend,
  ref_dir = REF_DIR,
  timeout = DEFAULT_TIMEOUT,
  existing_path = ''
) => [
  [ENV_BROKER, broker],
  [ENV_BACKEND, backend],
  [ENV_REF_DIR, ref_dir],
  [ENV_TIMEOUT, timeout],
  ['PYTHONPATH', pythonPath(ref_dir, existing_path)]
]
