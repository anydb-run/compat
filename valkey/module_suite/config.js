// Pure configuration of the upstream valkey-json / valkey-search suites.
//
// Everything here is side-effect free so `config.test.js` can validate the
// manifest and the pytest argument space without a venv, a daemon or a
// network. The runner injects the free-port allocator and the environment.

import { join } from 'node:path'

export const REPO_ROOT = join(import.meta.dirname, '..', '..', '..'),
  SUITE_DIR = join(import.meta.dirname),
  MANIFEST_PATH = join(SUITE_DIR, 'valkey_manifest.json'),
  VENV_DIR = join(REPO_ROOT, 'compat', '.cache', 'valkey_module_venv'),
  VENV_PYTHON = join(VENV_DIR, 'bin', 'python'),
  VENDOR_DIR = join(SUITE_DIR, 'py'),
  LOG_DIR = join(REPO_ROOT, 'compat', '.cache', 'valkey_module_suite_logs'),
  TEST_RESULT_DIR = join(REPO_ROOT, 'compat', '.cache', 'valkey_module_suite_result'),
  PYTEST_TIMEOUT_S = 30,
  FRAMEWORK_COMMIT = '33cc62660ea94d49bd6ab27cb8c09b345fc5d577',
  FRAMEWORK_URL = 'https://github.com/valkey-io/valkey-test-framework',
  JSON_SUITE = 'json',
  SEARCH_SUITE = 'search',
  SUITE_LI = [JSON_SUITE, SEARCH_SUITE],
  // One row per upstream suite drives cwd, manifest section and plugin mode.
  SUITE_META = {
    [JSON_SUITE]: {
      label: 'valkey-json 1.1.0',
      root: join(REPO_ROOT, 'ref', 'suite', 'valkey_json'),
      integration: join(REPO_ROOT, 'ref', 'suite', 'valkey_json', 'tst', 'integration')
    },
    [SEARCH_SUITE]: {
      label: 'valkey-search 1.3.0',
      root: join(REPO_ROOT, 'ref', 'suite', 'valkey_search'),
      integration: join(REPO_ROOT, 'ref', 'suite', 'valkey_search', 'integration')
    }
  },
  RUN_ACTION = 'run',
  SKIP_ACTION = 'skip',
  ACTION_LI = [RUN_ACTION, SKIP_ACTION],
  // The suite-local pytest plugin module loaded with `-p`.
  PLUGIN_NAME = 'pytest_plugin',
  COLLECT_ONLY_FLAG = '--collect-only'

// Returns one suite row and rejects unknown names loudly.
export const suiteMeta = (name) => {
  if (!Object.hasOwn(SUITE_META, name))
    throw new Error(
      `unknown suite "${name}"; expected ${SUITE_LI.join(', ')}`
    )
  return SUITE_META[name]
}

// Parses one test node id into its file and the suffix after `::`.
export const nodeParse = (nodeid) => {
  const at = nodeid.indexOf('::')
  return at < 0 ? [nodeid, ''] : [nodeid.slice(0, at), nodeid.slice(at + 2)]
}

// Normalizes one manifest test selector so a bare method name also works.
const selectorMatch = (suffix, selector) =>
  suffix === selector || suffix.endsWith('::' + selector)

// Validates the manifest shape before any test is collected.
export const manifestCheck = (manifest) => {
  const error_li = []
  for (const suite of SUITE_LI) {
    const section = manifest[suite]
    if (section === undefined || typeof section !== 'object')
      error_li.push(`manifest is missing suite "${suite}"`)
  }
  for (const [suite, section] of Object.entries(manifest)) {
    if (!SUITE_LI.includes(suite)) {
      error_li.push(`manifest has unknown suite "${suite}"`)
      continue
    }
    for (const [file, entry] of Object.entries(section)) {
      const seg_li = file.split('/')
      if (file.startsWith('/') || seg_li.includes('..') || !file.endsWith('.py'))
        error_li.push(`${suite}:${file} is not a relative python test file`)
      if (!ACTION_LI.includes(entry.action))
        error_li.push(`${suite}:${file} has action ${entry.action}`)
      if (entry.action === SKIP_ACTION && !entry.reason)
        error_li.push(`${suite}:${file} skip has no reason`)
      for (const key of ['run_test_li', 'skip_test_li']) {
        const list = entry[key] ?? []
        if (!Array.isArray(list)) error_li.push(`${suite}:${file}.${key} is not a list`)
        for (const item of list) {
          const name = typeof item === 'string' ? item : item.name
          const reason = typeof item === 'string' ? '' : item.reason
          if (!name) error_li.push(`${suite}:${file}.${key} has an empty selector`)
          if (!reason) error_li.push(`${suite}:${file}.${key} "${name}" has no reason`)
        }
      }
    }
  }
  return error_li
}

// Returns [uncovered_li, unknown_li] for the collected node ids of one suite.
export const manifestCover = (manifest, suite, node_li) => {
  const section = manifest[suite] ?? {},
    suffix_map = new Map(),
    uncovered_li = []
  for (const nodeid of node_li) {
    const [file, suffix] = nodeParse(nodeid),
      entry = section[file]
    if (entry === undefined) {
      uncovered_li.push(nodeid)
      continue
    }
    if (!suffix_map.has(file)) suffix_map.set(file, [])
    suffix_map.get(file).push(suffix)
    if (entry.action === SKIP_ACTION) continue
    const run_li = entry.run_test_li ?? [],
      skip_li = entry.skip_test_li ?? []
    if (run_li.length > 0) {
      const hit =
        run_li.some((item) => selectorMatch(suffix, item.name ?? item)) ||
        skip_li.some((item) => selectorMatch(suffix, item.name ?? item))
      if (!hit) uncovered_li.push(nodeid)
    }
  }
  // Every manifest file and selector must match a collected node id.
  const unknown_li = []
  for (const [file, entry] of Object.entries(section)) {
    const suffix_li = suffix_map.get(file)
    if (suffix_li === undefined) {
      unknown_li.push(`${file} (not collected)`)
      continue
    }
    for (const key of ['run_test_li', 'skip_test_li'])
      for (const item of entry[key] ?? []) {
        const name = item.name ?? item
        if (!suffix_li.some((suffix) => selectorMatch(suffix, name)))
          unknown_li.push(`${file}::${name}`)
      }
  }
  return [uncovered_li, unknown_li]
}

// Returns the node ids of one file the run must deselect.
export const manifestDeselect = (entry, node_li, file) => {
  if (entry.action === SKIP_ACTION)
    return node_li.filter((nodeid) => nodeParse(nodeid)[0] === file)
  const run_li = entry.run_test_li ?? [],
    skip_li = entry.skip_test_li ?? []
  return node_li.filter((nodeid) => {
    const [node_file, suffix] = nodeParse(nodeid)
    if (node_file !== file) return false
    const skipped = skip_li.some((item) => selectorMatch(suffix, item.name ?? item)),
      listed = run_li.some((item) => selectorMatch(suffix, item.name ?? item))
    return skipped || (run_li.length > 0 && !listed)
  })
}

// Builds the environment one pytest run inherits.
export const pytestEnv = (base_env, cfg, suite, deselect_li = []) => ({
  ...base_env,
  MODULE_SUITE_DESELECT: JSON.stringify(deselect_li),
  PYTHONPATH: [VENDOR_DIR, SUITE_DIR].join(':'),
  PYTHONDONTWRITEBYTECODE: '1',
  VALKEY_EXTERNAL_SERVER: 'true',
  VALKEY_HOST: cfg.host,
  VALKEY_PORT: String(cfg.port),
  VALKEY_PASSWORD: cfg.password,
  LOGS_DIR: join(LOG_DIR, suite),
  MODULE_SUITE_KIND: suite,
  MODULE_SUITE_SEARCH_DIR: SUITE_META[SEARCH_SUITE].integration
})

// Builds the pytest command for one manifest file.
export const pytestArgv = (cfg) => [
  VENV_PYTHON,
  '-m',
  'pytest',
  cfg.file,
  '-p',
  PLUGIN_NAME,
  '-q',
  '--no-header',
  '--timeout',
  String(cfg.timeout_s ?? PYTEST_TIMEOUT_S)
]

// Builds the collect-only command of one suite; the caller sets its cwd to
// the integration directory, so `.` keeps every node id relative and stable.
export const collectArgv = () => [
  VENV_PYTHON,
  '-m',
  'pytest',
  '.',
  COLLECT_ONLY_FLAG,
  '-q',
  '-p',
  PLUGIN_NAME
]

// Extracts collected node ids from pytest `--collect-only -q` output.
export const collectParse = (text) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.includes('::') && !line.startsWith('='))
    .map((line) => line.replace(/\s+\[\s*\d+%\]$/, ''))

// Builds the absolute integration directory and relative test file of one row.
export const suiteFile = (suite, file) => {
  const meta = suiteMeta(suite)
  return [meta.integration, join(meta.integration, file)]
}
