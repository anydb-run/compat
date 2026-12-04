#!/usr/bin/env -S bun
// Scan the PostgreSQL 19 regression suite and pgbench built-in workloads.
//
// The command line rewrites the tracked baseline:
//   tool/pg_manifest.json             explicit tier1 / tier2 / excluded census
//   tool/pg_fixture/index.json        suite index and coverage counters
//   tool/pg_fixture/regress/*.json    per-suite statement / expected fixtures
//   tool/pg_fixture/pgbench_workloads.json
// `extract()` defaults to a fresh os.tmpdir() directory, so tests can compare
// the generated layout with the read-only baseline without dirtying the
// working tree.
//
// Every SQL file under src/test/regress/sql is assigned to exactly one tier.
// Excluded suites always carry a precise physical-storage / client-dependency
// reason. The converter never touches the PostgreSQL source tree.

import read from '@1-/read'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

const WORKTREE_ROOT = join(import.meta.dirname, '..'),
  PG_CANDIDATE_LI = [
    process.env.PG_SOURCE,
    join(WORKTREE_ROOT, '..', '..', 'ref', 'protocol', 'postgres'),
    join(WORKTREE_ROOT, '..', '..', '..', 'db', 'pg'),
    join(WORKTREE_ROOT, 'pg')
  ].filter(Boolean),
  PG_ROOT_ = PG_CANDIDATE_LI.find((dir) =>
    existsSync(join(dir, 'src/test/regress/sql'))
  )
if (!PG_ROOT_)
  throw new Error('cannot locate PostgreSQL source (set PG_SOURCE)')

const REGRESS_DIR = join(PG_ROOT_, 'src/test/regress'),
  SQL_DIR = join(REGRESS_DIR, 'sql'),
  EXPECTED_DIR = join(REGRESS_DIR, 'expected'),
  SCHEDULE_PATH = join(REGRESS_DIR, 'parallel_schedule'),
  RESULTMAP_PATH = join(REGRESS_DIR, 'resultmap'),
  GNUMAKEFILE_PATH = join(REGRESS_DIR, 'GNUmakefile'),
  PGBENCH_C = join(PG_ROOT_, 'src/bin/pgbench/pgbench.c'),
  MANIFEST_PATH = join(import.meta.dirname, 'pg_manifest.json'),
  ERRCODE_CATALOGUE_PATH = join(import.meta.dirname, 'pg_errcodes.json'),
  FIXTURE_DIR = join(import.meta.dirname, 'pg_fixture'),
  DEFAULT_SQLSTATE = '42000',
  TIER1 = 'tier1',
  TIER2 = 'tier2',
  EXCLUDED = 'excluded',
  UNIT_META = 'meta',
  UNIT_SQL = 'sql',
  UNIT_COPY_STDIN = 'copy_stdin',
  EXPECT_EMPTY = 'empty',
  EXPECT_NOTICE = 'notice',
  EXPECT_ERROR = 'error',
  EXPECT_ROWS = 'rows',
  EXPECT_EXPANDED = 'expanded_rows',
  EXPECT_COMMAND = 'command',
  EXPECT_RAW = 'raw',
  SCHEDULE_PARALLEL = 'parallel_schedule',
  SCHEDULE_EXTRA = 'extra_tests',
  SCHEDULE_NONE = 'unscheduled',
  STEP_SET = 'set',
  STEP_SQL = 'sql',
  DIST_UNIFORM = 'uniform',
  DIST_EXPRESSION = 'expression',
  TAG_BEGIN = 'begin',
  TAG_COMMIT = 'commit',
  TAG_ROLLBACK = 'rollback',
  TAG_STATEMENT = 'statement',
  COMMAND_TAG_LI = [
    'ABORT',
    'ALTER',
    'ANALYZE',
    'BEGIN',
    'CALL',
    'CHECKPOINT',
    'CLOSE',
    'CLUSTER',
    'COMMENT',
    'COMMIT',
    'COPY',
    'CREATE',
    'DEALLOCATE',
    'DECLARE',
    'DELETE',
    'DISCARD',
    'DO',
    'DROP',
    'END',
    'EXECUTE',
    'EXPLAIN',
    'FETCH',
    'GRANT',
    'IMPORT',
    'INSERT',
    'LISTEN',
    'LOAD',
    'LOCK',
    'MOVE',
    'NOTIFY',
    'PREPARE',
    'REASSIGN',
    'REFRESH',
    'REINDEX',
    'RELEASE',
    'RESET',
    'REVOKE',
    'ROLLBACK',
    'SAVEPOINT',
    'SECURITY',
    'SELECT',
    'SET',
    'SHOW',
    'START',
    'TRUNCATE',
    'UNLISTEN',
    'UPDATE',
    'VACUUM',
    'VALUES'
  ],
  META_DESCRIBE_LI = [
    'd',
    'da',
    'dc',
    'dd',
    'dD',
    'df',
    'dg',
    'di',
    'dl',
    'dL',
    'dm',
    'dn',
    'do',
    'dp',
    'ds',
    'dt',
    'du',
    'dv',
    'dx',
    'dy',
    'dE',
    'dT'
  ],
  SQLSTATE_RULE_LI = [
    ['invalid input syntax for type', '22P02'],
    ['invalid input syntax', '22P02'],
    ['division by zero', '22012'],
    ['numeric field overflow', '22003'],
    ['out of range', '22003'],
    ['value too long', '22001'],
    ['duplicate key value violates unique constraint', '23505'],
    ['violates foreign key constraint', '23503'],
    ['violates exclusion constraint', '23P01'],
    ['violates not-null constraint', '23502'],
    ['violates check constraint', '23514'],
    ['violates partition constraint', '23514'],
    ['no partition of relation', '23514'],
    ['null value in column', '23502'],
    ['permission denied', '42501'],
    ['must be superuser', '42501'],
    ['must be owner', '42501'],
    ['must have CREATEROLE', '42501'],
    ['cannot affect row a second time', '21000'],
    ['more than one row returned by a subquery', '21000'],
    ['cannot cast', '42846'],
    ['cannot be cast', '42846'],
    ['cannot be matched', '42804'],
    ['invalid regular expression', '2201B'],
    ['invalid byte sequence', '22021'],
    ['syntax error', '42601'],
    ['unterminated', '42601'],
    ['cannot insert multiple commands into a prepared statement', '42601'],
    ['too few arguments for format', '22023'],
    ['too many arguments for format', '22023'],
    ['invalid parameter value', '22023'],
    ['cannot use column reference in DEFAULT expression', '0A000'],
    ['cannot use column reference in partition bound expression', '0A000'],
    ['is not supported', '0A000'],
    ['are not supported', '0A000'],
    ['is not allowed', '0A000'],
    ['cannot be executed from a function', '0A000'],
    ['cannot run inside a transaction block', '25001'],
    ['CONCURRENTLY cannot run inside a transaction block', '25001'],
    ['cannot be dropped because some objects depend on it', '2BP01'],
    ['dependent privileges exist', '2BP01'],
    ['cannot be dropped because', '2BP01'],
    ['cannot have explicit members', '55006'],
    ['is being used by active queries', '55006'],
    ['argument of LIMIT must not be negative', '2201W'],
    ['LIMIT must not be negative', '2201W'],
    ['OFFSET must not be negative', '2201X'],
    ['invalid reference to FROM-clause entry', '42P01'],
    ['invalid schema name', '3F000'],
    ['schema does not exist', '3F000'],
    ['CREATE specifies a schema', '42P06'],
    ['no unique or exclusion constraint matching the ON CONFLICT', '42P10'],
    ['aggregate function calls cannot be nested', '42803'],
    ['must appear in the GROUP BY clause', '42803'],
    ['in an aggregate with DISTINCT', '42803'],
    ['index creation on system columns', '0A000'],
    ['cannot alter type of a column used by a view or rule', '0A000']
  ],
  // Suites that exercise an advanced subsystem and are scheduled for later
  // waves (plpgsql, triggers, partitioning, materialized views, FTS, RLS,
  // LISTEN/NOTIFY).
  TIER2_LI = [
    { name: 'plpgsql', subsystem: 'plpgsql' },
    { name: 'triggers', subsystem: 'triggers' },
    { name: 'event_trigger', subsystem: 'triggers' },
    { name: 'event_trigger_login', subsystem: 'triggers' },
    { name: 'matview', subsystem: 'materialized_view' },
    { name: 'tsearch', subsystem: 'full_text_search' },
    { name: 'tsdicts', subsystem: 'full_text_search' },
    { name: 'rowsecurity', subsystem: 'row_security' },
    { name: 'async', subsystem: 'async_listen_notify' },
    { name: 'partition_aggregate', subsystem: 'declarative_partitioning' },
    { name: 'partition_info', subsystem: 'declarative_partitioning' },
    { name: 'partition_join', subsystem: 'declarative_partitioning' },
    { name: 'partition_prune', subsystem: 'declarative_partitioning' },
    { name: 'hash_part', subsystem: 'declarative_partitioning' }
  ],
  // Every excluded suite names the physical-storage / client dependency that
  // makes it unsuitable for the portable SQL engine.
  EXCLUDED_LI = [
    {
      name: 'brin',
      category: 'index_internals',
      reason: 'BRIN index low-level page layout and range summarization'
    },
    {
      name: 'brin_bloom',
      category: 'index_internals',
      reason: 'BRIN bloom-filter index physical summary pages'
    },
    {
      name: 'brin_multi',
      category: 'index_internals',
      reason: 'BRIN minmax-multi index physical summary pages'
    },
    {
      name: 'btree_index',
      category: 'index_internals',
      reason: 'btree physical page split and deduplication internals'
    },
    {
      name: 'gin',
      category: 'index_internals',
      reason: 'GIN low-level page and posting-list internals'
    },
    {
      name: 'gist',
      category: 'index_internals',
      reason: 'GiST low-level page and opclass internals'
    },
    {
      name: 'spgist',
      category: 'index_internals',
      reason: 'SP-GiST low-level page and quadtree internals'
    },
    {
      name: 'create_index_spgist',
      category: 'index_internals',
      reason: 'SP-GiST index DDL and physical layout'
    },
    {
      name: 'index_including_gist',
      category: 'index_internals',
      reason: 'GiST covering-index (INCLUDE) physical internals'
    },
    {
      name: 'hash_index',
      category: 'index_internals',
      reason: 'hash index physical bucket and overflow-page internals'
    },
    {
      name: 'bitmapops',
      category: 'index_internals',
      reason: 'bitmap lossy-page thresholds tied to physical heap layout'
    },
    {
      name: 'amutils',
      category: 'c_access_method',
      reason: 'index AM property functions requiring C access methods'
    },
    {
      name: 'create_am',
      category: 'c_access_method',
      reason: 'custom C-language access method implementation'
    },
    {
      name: 'combocid',
      category: 'physical_tuple',
      reason: 'combo command ID tuple visibility (physical tuple identity)'
    },
    {
      name: 'tid',
      category: 'physical_tuple',
      reason: 'TID/CTID physical row addressing'
    },
    {
      name: 'tidscan',
      category: 'physical_tuple',
      reason: 'TID scan physical row addressing'
    },
    {
      name: 'tidrangescan',
      category: 'physical_tuple',
      reason: 'TID range scan physical row addressing'
    },
    {
      name: 'attribute_version',
      category: 'physical_tuple',
      reason: 'on-disk composite attribute version layout'
    },
    {
      name: 'mvcc',
      category: 'physical_tuple',
      reason: 'kill_prior_tuple heap-page optimization internals'
    },
    {
      name: 'indirect_toast',
      category: 'toast',
      reason: 'TOAST indirection-pointer internals'
    },
    {
      name: 'compression',
      category: 'toast',
      reason: 'TOAST compression internals'
    },
    {
      name: 'compression_lz4',
      category: 'toast',
      reason: 'LZ4 TOAST compression internals'
    },
    {
      name: 'compression_pglz',
      category: 'toast',
      reason: 'PGLZ TOAST compression internals'
    },
    {
      name: 'vacuum',
      category: 'maintenance',
      reason: 'VACUUM / FSM / visibility-map maintenance'
    },
    {
      name: 'vacuum_parallel',
      category: 'maintenance',
      reason: 'parallel VACUUM physical maintenance'
    },
    {
      name: 'maintain_every',
      category: 'maintenance',
      reason: 'autovacuum/ANALYZE maintenance thresholds'
    },
    {
      name: 'reindex_catalog',
      category: 'maintenance',
      reason: 'REINDEX catalog maintenance (deliberately unscheduled)'
    },
    {
      name: 'cluster',
      category: 'maintenance',
      reason: 'CLUSTER physical heap rewrite'
    },
    {
      name: 'sanity_check',
      category: 'maintenance',
      reason: 'VACUUM-driven catalog sanity check ordering'
    },
    {
      name: 'dbsize',
      category: 'physical_storage',
      reason: 'relation file size / relfilenode inspection'
    },
    {
      name: 'tablespace',
      category: 'physical_storage',
      reason: 'tablespace directory management'
    },
    {
      name: 'publication',
      category: 'logical_replication',
      reason: 'logical replication publication (WAL decoding / slots)'
    },
    {
      name: 'subscription',
      category: 'logical_replication',
      reason: 'logical replication subscription (WAL decoding / slots)'
    },
    {
      name: 'create_function_c',
      category: 'c_extension',
      reason: 'C-language UDF (server SPI) extension'
    },
    {
      name: 'foreign_data',
      category: 'c_extension',
      reason: 'foreign-data wrapper test requiring a C FDW handler'
    },
    {
      name: 'largeobject',
      category: 'large_object',
      reason: 'large object API (lo_* / pg_largeobject storage)'
    },
    {
      name: 'psql',
      category: 'client_frontend',
      reason: 'psql client frontend test (requires the psql binary)'
    },
    {
      name: 'psql_crosstab',
      category: 'client_frontend',
      reason: 'psql \\crosstabview frontend test'
    },
    {
      name: 'psql_pipeline',
      category: 'client_frontend',
      reason: 'psql pipeline-mode frontend test'
    },
    {
      name: 'copy2',
      category: 'server_filesystem',
      reason: 'COPY FROM file/PROGRAM server-side filesystem transport'
    },
    {
      name: 'nls',
      category: 'localization',
      reason: 'server message NLS catalogs with locale-dependent output'
    },
    {
      name: 'numa',
      category: 'system_statistics',
      reason: 'shared-memory NUMA views with psql \\if scaffolding'
    },
    {
      name: 'sysviews',
      category: 'system_statistics',
      reason: 'server/system statistics views with environment-dependent output'
    }
  ],
  TIER2_MAP = new Map(TIER2_LI.map((item) => [item.name, item])),
  EXCLUDED_MAP = new Map(EXCLUDED_LI.map((item) => [item.name, item]))

// ---------------------------------------------------------------------------
// PostgreSQL 19 error catalogue
// ---------------------------------------------------------------------------
//
// `tool/pgErrSync.js` emits every backend `errcode(ERRCODE_...)` +
// `errmsg("...")` pair. These rules are checked before the static table so a
// future PostgreSQL release resolves its own new messages without a code edit.

const SYNCED_RULE_LI = [],
  SYNCED_ANCHOR_MAP = new Map(),
  SYNCED_FALLBACK_LI = [],
  cmpStr_ = (left, right) => (left < right ? -1 : left > right ? 1 : 0),
  levelRank_ = (level) =>
    ({
      ERROR: 0,
      FATAL: 1,
      PANIC: 2,
      WARNING: 3,
      NOTICE: 4,
      INFO: 5,
      LOG: 6
    })[level] ?? 9,
  ruleCmp_ = (left, right) =>
    right.literal_len - left.literal_len ||
    left.placeholder_cnt - right.placeholder_cnt ||
    right.hits - left.hits ||
    cmpStr_(left.template, right.template) ||
    cmpStr_(left.sqlstate, right.sqlstate) ||
    cmpStr_(left.macro, right.macro),
  // The longest literal word must occur in any message the rule can match, so
  // it safely narrows the candidate set before running the anchored regex.
  ruleAnchor_ = (rule) => {
    let best = ''
    for (const match of (rule.template ?? '')
      .toLowerCase()
      .matchAll(/[a-z][a-z0-9_]{3,}/g))
      if (match[0].length > best.length) best = match[0]
    return best
  },
  bodyWordSet_ = (body) => {
    const word_set = new Set()
    for (const match of body.toLowerCase().matchAll(/[a-z][a-z0-9_]{3,}/g))
      word_set.add(match[0])
    return word_set
  },
  loadSyncedRule_ = () => {
    if (!existsSync(ERRCODE_CATALOGUE_PATH)) return
    try {
      const catalogue = JSON.parse(
          readFileSync(ERRCODE_CATALOGUE_PATH, 'utf8')
        ),
        raw_li = Array.isArray(catalogue.errmsg_rules)
          ? catalogue.errmsg_rules
          : []
      for (const raw of raw_li) {
        if (!raw || typeof raw.regex !== 'string') continue
        if (typeof raw.sqlstate !== 'string' || raw.sqlstate.length !== 5)
          continue
        const literal_len = Number(raw.literal_len ?? 0)
        if (literal_len < 4) continue
        let regex
        try {
          regex = new RegExp(raw.regex, 'u')
        } catch {
          continue
        }
        const rule = {
            regex,
            sqlstate: raw.sqlstate,
            literal_len,
            placeholder_cnt: Number(raw.placeholder_cnt ?? 0),
            hits: Number(raw.hits ?? 0),
            template: String(raw.template ?? ''),
            macro: String(raw.macro ?? ''),
            level: String(raw.level ?? '')
          },
          anchor = ruleAnchor_(rule),
          anchor_li = anchor ? SYNCED_ANCHOR_MAP.get(anchor) : null
        SYNCED_RULE_LI.push(rule)
        if (anchor_li) anchor_li.push(rule)
        else if (anchor) SYNCED_ANCHOR_MAP.set(anchor, [rule])
        else SYNCED_FALLBACK_LI.push(rule)
      }
      SYNCED_RULE_LI.sort(ruleCmp_)
      for (const li of SYNCED_ANCHOR_MAP.values()) li.sort(ruleCmp_)
      SYNCED_FALLBACK_LI.sort(ruleCmp_)
    } catch {
      // A missing or malformed snapshot simply falls back to SQLSTATE_RULE_LI.
    }
  },
  syncedSqlstate_ = (body, prefix_level = '') => {
    if (!SYNCED_RULE_LI.length) return null
    const seen = new Set(SYNCED_FALLBACK_LI),
      candidate_li = [...SYNCED_FALLBACK_LI],
      relevance = (rule) =>
        rule.level === prefix_level ? 0 : levelRank_(rule.level) + 1
    for (const word of bodyWordSet_(body)) {
      const li = SYNCED_ANCHOR_MAP.get(word)
      if (!li) continue
      for (const rule of li)
        if (!seen.has(rule)) {
          seen.add(rule)
          candidate_li.push(rule)
        }
    }
    candidate_li.sort(
      (left, right) =>
        relevance(left) - relevance(right) || ruleCmp_(left, right)
    )
    for (const rule of candidate_li)
      if (rule.regex.test(body)) return rule.sqlstate
    return null
  }

loadSyncedRule_()

// ---------------------------------------------------------------------------
// Character level SQL scanning
// ---------------------------------------------------------------------------

const isSpace = (c) => c === ' ' || c === '\t' || c === '\r' || c === '\n',
  isWordChar = (c) =>
    (c >= 'a' && c <= 'z') ||
    (c >= 'A' && c <= 'Z') ||
    (c >= '0' && c <= '9') ||
    c === '_' ||
    c === '$' ||
    c.charCodeAt(0) >= 0x80,
  // Unquoted identifiers may contain `$`, so the scanner must consume them
  // whole before probing for a dollar-quote delimiter.
  isIdentStart = (c) =>
    (c >= 'a' && c <= 'z') ||
    (c >= 'A' && c <= 'Z') ||
    c === '_' ||
    c.charCodeAt(0) >= 0x80,
  skipToLineEnd = (text, i) => {
    const at = text.indexOf('\n', i)
    return at < 0 ? text.length : at
  },
  // PostgreSQL only interprets backslash escapes in E'...' literals; ordinary
  // and U&'...' literals end at the next unescaped quote.
  isEscapeStringPrefix = (text, i) => {
    const prev = text[i - 1]
    if (prev !== 'E' && prev !== 'e') return false
    const before = text[i - 2]
    return before === undefined || !isWordChar(before)
  },
  readSingleQuoted = (text, i, escape = false) => {
    const len = text.length
    let j = i + 1
    while (j < len) {
      const c = text[j]
      if (escape && c === '\\') {
        j += 2
        continue
      }
      if (c === "'") {
        if (text[j + 1] === "'") {
          j += 2
          continue
        }
        return j + 1
      }
      ++j
    }
    return len
  },
  readDoubleQuoted = (text, i) => {
    const len = text.length
    let j = i + 1
    while (j < len) {
      if (text[j] === '"') {
        if (text[j + 1] === '"') {
          j += 2
          continue
        }
        return j + 1
      }
      ++j
    }
    return len
  },
  readBlockComment = (text, i) => {
    const len = text.length
    let depth = 0,
      j = i
    while (j < len) {
      if (text[j] === '/' && text[j + 1] === '*') {
        ++depth
        j += 2
        continue
      }
      if (text[j] === '*' && text[j + 1] === '/') {
        --depth
        j += 2
        if (!depth) return j
        continue
      }
      ++j
    }
    return len
  },
  readDollarDelimiter = (text, i) => {
    const len = text.length
    if (text[i + 1] >= '0' && text[i + 1] <= '9') return null
    let j = i + 1
    while (j < len) {
      const c = text[j]
      if (c === '$') return text.slice(i, j + 1)
      if (!isWordChar(c)) return null
      ++j
    }
    return null
  },
  scanStatementEnd = (text, i) => {
    const len = text.length
    let j = i,
      at_line_start = j === 0 || text[j - 1] === '\n',
      paren_depth = 0,
      atomic_depth = 0
    while (j < len) {
      const c = text[j]
      if (c === "'") {
        j = readSingleQuoted(text, j, isEscapeStringPrefix(text, j))
        at_line_start = false
        continue
      }
      if (c === '"') {
        j = readDoubleQuoted(text, j)
        at_line_start = false
        continue
      }
      if (c === '-' && text[j + 1] === '-') {
        j = skipToLineEnd(text, j)
        at_line_start = false
        continue
      }
      if (c === '/' && text[j + 1] === '*') {
        j = readBlockComment(text, j)
        at_line_start = false
        continue
      }
      if (isIdentStart(c)) {
        let end = j + 1
        while (end < len && isWordChar(text[end])) ++end
        const word = text.slice(j, end).toLowerCase()
        if (word === 'end') {
          if (atomic_depth > 0) --atomic_depth
        } else if (word === 'begin' || word === 'case') {
          if (atomic_depth > 0) ++atomic_depth
          else if (word === 'begin' && isAtomicKeyword(text, end))
            atomic_depth = 1
        }
        at_line_start = false
        j = end
        continue
      }
      if (c === '$') {
        const delim = readDollarDelimiter(text, j)
        if (delim) {
          const close = text.indexOf(delim, j + delim.length)
          j = close < 0 ? len : close + delim.length
          at_line_start = false
          continue
        }
      }
      // A psql meta command terminates the pending SQL statement. `\gset`
      // may follow the query on the same line, but `\;` stays in the SQL.
      if (
        c === '\\' &&
        text[j + 1] !== ';' &&
        (at_line_start || isSpace(text[j - 1]))
      )
        return j
      if (c === '(') ++paren_depth
      else if (c === ')' && paren_depth > 0) --paren_depth
      if (c === ';' && paren_depth === 0 && atomic_depth === 0) return j + 1
      if (c === '\n') at_line_start = true
      else if (c !== ' ' && c !== '\t' && c !== '\r') at_line_start = false
      ++j
    }
    return len
  },
  // `BEGIN ATOMIC` opens a compound body whose inner semicolons do not
  // terminate the statement.
  isAtomicKeyword = (text, at) => {
    let i = at
    while (i < text.length && isSpace(text[i])) ++i
    let end = i
    while (end < text.length && isWordChar(text[end])) ++end
    return text.slice(i, end).toLowerCase() === 'atomic'
  },
  // psql echoes one input line once even when it holds several statements.
  // Keep same-line batches together so the expected-output cursor stays aligned.
  extendStatementBatch = (text, end) => {
    let e = end,
      count = 1
    while (e < text.length) {
      let p = e
      while (
        p < text.length &&
        (text[p] === ' ' || text[p] === '\t' || text[p] === '\r')
      )
        ++p
      if (p >= text.length || text[p] === '\n' || text[p] === '\\') break
      if (text[p] === '-' && text[p + 1] === '-') break
      if (text[p] === '/' && text[p + 1] === '*') break
      const next = scanStatementEnd(text, p)
      if (next <= p) break
      e = next
      ++count
    }
    return [e, count]
  },
  squash = (s) => s.replace(/\s+/g, ' ').trim().toLowerCase(),
  firstWord = (s) => {
    const match = /^[a-z]+/.exec(s)
    return match ? match[0] : ''
  },
  // psql uses \; to keep one Query message from being split. Drop the escaping
  // backslash so each statement is valid standalone SQL.
  stripEscapedSemicolons = (text) => {
    const len = text.length
    let out = '',
      i = 0
    while (i < len) {
      const c = text[i]
      if (c === "'") {
        const end = readSingleQuoted(text, i, isEscapeStringPrefix(text, i))
        out += text.slice(i, end)
        i = end
        continue
      }
      if (c === '"') {
        const end = readDoubleQuoted(text, i)
        out += text.slice(i, end)
        i = end
        continue
      }
      if (c === '-' && text[i + 1] === '-') {
        const end = skipToLineEnd(text, i)
        out += text.slice(i, end)
        i = end
        continue
      }
      if (c === '/' && text[i + 1] === '*') {
        const end = readBlockComment(text, i)
        out += text.slice(i, end)
        i = end
        continue
      }
      if (c === '$') {
        const delim = readDollarDelimiter(text, i)
        if (delim) {
          const close = text.indexOf(delim, i + delim.length),
            end = close < 0 ? len : close + delim.length
          out += text.slice(i, end)
          i = end
          continue
        }
      }
      if (c === '\\' && text[i + 1] === ';') {
        out += ';'
        i += 2
        continue
      }
      out += c
      ++i
    }
    return out
  },
  // Blank out string literals, quoted identifiers and comments while keeping
  // the original length, so statement-level probes only see real SQL tokens.
  maskSql = (text) => {
    const len = text.length,
      out_li = []
    let i = 0,
      chunk = 0
    while (i < len) {
      const c = text[i]
      let end = -1
      if (c === "'")
        end = readSingleQuoted(text, i, isEscapeStringPrefix(text, i))
      else if (c === '"') end = readDoubleQuoted(text, i)
      else if (c === '-' && text[i + 1] === '-') end = skipToLineEnd(text, i)
      else if (c === '/' && text[i + 1] === '*') end = readBlockComment(text, i)
      else if (c === '$') {
        const delim = readDollarDelimiter(text, i)
        if (delim) {
          const close = text.indexOf(delim, i + delim.length),
            stop = close < 0 ? len : close + delim.length
          out_li.push(text.slice(chunk, i), ' '.repeat(stop - i))
          i = stop
          chunk = stop
          continue
        }
      } else if (isIdentStart(c)) {
        let stop = i + 1
        while (stop < len && isWordChar(text[stop])) ++stop
        i = stop
        continue
      }
      if (end >= 0) {
        out_li.push(text.slice(chunk, i), ' '.repeat(end - i))
        i = end
        chunk = end
        continue
      }
      ++i
    }
    out_li.push(text.slice(chunk))
    return out_li.join('')
  },
  // A COPY from stdio (`FROM STDIN` or the tolerated `FROM STDOUT`) consumes a
  // following data block. Only top-level statements outside literals count.
  copyStdioCount = (text) => {
    const masked = maskSql(text)
    let count = 0
    for (const statement of masked.split(';'))
      if (
        /\bcopy\b/i.test(statement) &&
        /\bfrom\s+(?:stdin|stdout)\b/i.test(statement)
      )
        ++count
    return count
  },
  // Split a raw SQL block into individual executable statements.
  splitStatements_ = (text) => {
    const sql_li = [],
      len = text.length
    let pos = 0
    while (pos < len) {
      while (pos < len && isSpace(text[pos])) ++pos
      if (pos >= len) break
      if (text[pos] === '-' && text[pos + 1] === '-') {
        pos = skipToLineEnd(text, pos)
        continue
      }
      if (text[pos] === '/' && text[pos + 1] === '*') {
        pos = readBlockComment(text, pos)
        continue
      }
      const end = scanStatementEnd(text, pos),
        sql = stripEscapedSemicolons(text.slice(pos, end)).trim()
      if (sql) sql_li.push(sql)
      pos = end > pos ? end : pos + 1
    }
    return sql_li
  },
  // Consume the inline data of COPY ... FROM stdin, including the terminating
  // \. line. A psql batch can contain several COPY commands, so keep one block
  // per command and return [data_block_li, next_position].
  consumeCopyData = (text, end, block_count = 1) => {
    const block_li = [],
      len = text.length
    let p = text.indexOf('\n', end)
    p = p < 0 ? len : p + 1
    while (block_li.length < block_count && p < len) {
      const line_li = []
      while (p < len) {
        const nl = text.indexOf('\n', p),
          line_end = nl < 0 ? len : nl,
          line = text.slice(p, line_end)
        p = nl < 0 ? len : nl + 1
        if (line.trim() === '\\.') break
        line_li.push(line)
      }
      block_li.push(line_li)
    }
    return [block_li, p]
  },
  // Split a SQL file into psql units: meta commands and SQL statements.
  // Leading comments are trivia; they carry no query result.
  scanUnits_ = (text) => {
    const unit_li = [],
      len = text.length
    let pos = 0
    while (pos < len) {
      let saw_newline = false,
        line_start = 0
      while (pos < len) {
        const c = text[pos]
        if (c === '\n') {
          saw_newline = true
          line_start = pos + 1
          ++pos
          continue
        }
        if (c === ' ' || c === '\t' || c === '\r') {
          ++pos
          continue
        }
        if (c === '-' && text[pos + 1] === '-') {
          pos = skipToLineEnd(text, pos)
          continue
        }
        if (c === '/' && text[pos + 1] === '*') {
          pos = readBlockComment(text, pos)
          continue
        }
        break
      }
      if (pos >= len) break
      const start = saw_newline ? line_start : pos
      if (text[pos] === '\\') {
        const end = skipToLineEnd(text, pos),
          raw_meta = text.slice(start, end).trimEnd(),
          meta = metaSummary_(raw_meta),
          is_copy_stdin =
            meta.command === 'copy' &&
            meta.direction === 'from' &&
            meta.transport === 'stdio',
          [data_block_li, next] = is_copy_stdin
            ? consumeCopyData(text, end, 1)
            : [[], end],
          data_li = data_block_li.flat()
        unit_li.push({
          type: UNIT_META,
          start,
          text: raw_meta,
          meta,
          data_li,
          data_block_li
        })
        pos = next
        continue
      }
      const first_end = scanStatementEnd(text, pos),
        sql_line_start = text.lastIndexOf('\n', first_end - 1) + 1,
        inline_meta =
          text[first_end] === '\\' &&
          text.slice(sql_line_start, first_end).trim() !== '',
        [end, statement_count] = inline_meta
          ? [skipToLineEnd(text, first_end), 1]
          : extendStatementBatch(text, first_end),
        // An inline `\g`-style command belongs to the echoed line but not to
        // the SQL sent to the server.
        sql = text.slice(start, inline_meta ? first_end : end).trim(),
        raw = text.slice(start, end).trimEnd(),
        copy_block_count = copyStdioCount(sql),
        [data_block_li, next] = copy_block_count
          ? consumeCopyData(text, end, copy_block_count)
          : [[], end],
        data_li = data_block_li.flat()
      unit_li.push({
        type: copy_block_count ? UNIT_COPY_STDIN : UNIT_SQL,
        start,
        text: raw,
        sql,
        statement_count,
        data_li,
        data_block_li
      })
      pos = next
    }
    // Track \set ECHO none/all: psql suppresses the echo of the units between.
    let muted = false
    for (const unit of unit_li) {
      const meta = unit.type === UNIT_META ? squash(unit.text) : ''
      if (meta === '\\set echo none') {
        unit.echo_muted = false
        muted = true
        continue
      }
      if (meta === '\\set echo all') {
        unit.echo_muted = true
        muted = false
        continue
      }
      unit.echo_muted = muted
    }
    return unit_li
  },
  // -------------------------------------------------------------------------
  // psql meta command summaries
  // -------------------------------------------------------------------------
  metaSummary_ = (text) => {
    const raw = text.trim(),
      match = /^\\([A-Za-z+]+)(?:\s+([\s\S]*))?$/.exec(raw)
    if (!match)
      return { command: 'unknown', modifier: '', args: '', verbose: false, raw }
    const command = match[1],
      args = (match[2] ?? '').trim(),
      verbose = command.endsWith('+'),
      base = command.replace(/\+$/, '')
    if (base === 'set') {
      const space = args.search(/\s/)
      return {
        command: base,
        modifier: '',
        args,
        verbose,
        var: space < 0 ? args : args.slice(0, space),
        expr: space < 0 ? '' : args.slice(space + 1).trim(),
        raw
      }
    }
    if (base === 'getenv' || base === 'setenv' || base === 'unset')
      return { command: base, modifier: '', args, verbose, var: args, raw }
    if (base === 'copy') {
      // For \copy (query) ... the direction keyword follows the closing paren;
      // scanning the whole argument would match FROM inside the subquery.
      let target = args
      if (args.startsWith('(')) {
        let depth = 0,
          i = 0
        while (i < args.length) {
          if (args[i] === '(') ++depth
          else if (args[i] === ')') {
            --depth
            if (!depth) {
              target = args.slice(i + 1).trim()
              break
            }
          }
          ++i
        }
      }
      const direction = /(?:^|\s)(from|to)\s+([\s\S]+)$/i.exec(target),
        target_spec = direction ? direction[2].trim() : target,
        transport = /^(stdin|stdout)\b/i.test(target_spec)
          ? 'stdio'
          : /^program\b/i.test(target_spec)
            ? 'program'
            : 'file'
      return {
        command: base,
        modifier: '',
        args,
        verbose,
        client_side: true,
        direction: direction ? direction[1].toLowerCase() : null,
        target: target_spec,
        transport,
        raw
      }
    }
    if (META_DESCRIBE_LI.includes(base))
      return {
        command: 'describe',
        modifier: base.slice(1),
        args,
        verbose,
        target: args,
        raw
      }
    if (base === 'c' || base === 'connect')
      return {
        command: 'connect',
        modifier: '',
        args,
        verbose,
        target: args,
        raw
      }
    if (base === 'i' || base === 'ir' || base === 'include')
      return {
        command: 'include',
        modifier: '',
        args,
        verbose,
        path: args,
        raw
      }
    if (base === 'g' || base === 'gset' || base === 'gexec')
      return { command: base, modifier: '', args, verbose, raw }
    if (base === 'if' || base === 'elif' || base === 'else' || base === 'endif')
      return { command: 'control', modifier: base, args, verbose, raw }
    if (base === 'o' || base === 'o+' || base === 'out')
      return { command: 'output', modifier: '', args, verbose, file: args, raw }
    if (base === 'pset')
      return { command: 'pset', modifier: '', args, verbose, raw }
    if (base === 'x' || base === 'a' || base === 't' || base === 'timing')
      return { command: 'toggle', modifier: base, args, verbose, raw }
    if (base === 'password')
      return {
        command: 'password',
        modifier: '',
        args,
        verbose,
        target: args,
        raw
      }
    if (base.startsWith('lo_'))
      return {
        command: 'large_object',
        modifier: base.slice(3),
        args,
        verbose,
        raw
      }
    return { command: base, modifier: '', args, verbose, raw }
  },
  // -------------------------------------------------------------------------
  // parallel_schedule, resultmap and extra tests
  // -------------------------------------------------------------------------
  normalizeNote = (line) => line.replace(/^#\s?/, '').trim(),
  parseSchedule_ = (text) => {
    const group_li = [],
      suite_map = new Map()
    let note_li = []
    for (const raw of text.split('\n')) {
      const line = raw.trim()
      if (!line) continue
      if (line.startsWith('#')) {
        note_li.push(normalizeNote(line))
        continue
      }
      const colon = line.indexOf(':')
      if (colon < 0) continue
      if (line.slice(0, colon).trim() !== 'test') continue
      const suite_li = line
        .slice(colon + 1)
        .trim()
        .split(/\s+/)
        .filter(Boolean)
      if (!suite_li.length) continue
      const group = { index: group_li.length, suite_li, note_li },
        position_map = new Map()
      suite_li.forEach((name, position) => {
        position_map.set(name, position)
        if (!suite_map.has(name))
          suite_map.set(name, {
            group_index: group.index,
            position,
            note_li
          })
      })
      group.position_map = position_map
      group_li.push(group)
      note_li = []
    }
    const suite_name_li = [...suite_map.keys()],
      dependency_li = []
    for (const group of group_li)
      for (const note of group.note_li) {
        const match =
          /^([a-z0-9_.]+)\s+(?:also\s+)?(?:depends|relies)\s+on\s+(.+)$/i.exec(
            note
          )
        if (!match || !suite_map.has(match[1])) continue
        const requires_li = match[2]
          .split(/,|\s+and\s+/i)
          .map((part) => part.trim().split(/\s+/)[0])
          .filter((name) => suite_map.has(name))
        if (requires_li.length)
          dependency_li.push({ suite: match[1], requires_li })
      }
    const create_index_group = suite_map.get('create_index')?.group_index ?? -1,
      late_match = group_li
        .flatMap((group) => group.note_li)
        .map((note) =>
          /many of the tests in later groups depend on ([a-z0-9_.]+)/i.exec(
            note
          )
        )
        .find(Boolean),
      late_group_requires_li = late_match ? [late_match[1]] : []
    return {
      group_li,
      suite_map,
      suite_name_li,
      dependency_li,
      setup_li: group_li[0]?.suite_li ?? [],
      create_index_group,
      late_group_requires_li
    }
  },
  parseResultmap_ = (text) =>
    text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
      .map((line) => {
        const match = /^([^:]+):([^:]+):(.*?)=(.*)$/.exec(line)
        return match
          ? {
              test: match[1],
              kind: match[2],
              platform: match[3],
              file: match[4]
            }
          : null
      })
      .filter(Boolean),
  parseExtraTests = (text, known_name_li) => {
    const known = new Set(known_name_li),
      extra = new Set()
    for (const raw of text.split('\n')) {
      if (!raw.includes('parallel_schedule')) continue
      for (const token of raw.split(/\s+/))
        if (known.has(token)) extra.add(token)
    }
    return [...extra]
  },
  listSqlSuites_ = () =>
    readdirSync(SQL_DIR)
      .filter((file) => file.endsWith('.sql'))
      .map((file) => file.slice(0, -'.sql'.length))
      .sort(),
  suiteTier_ = (name) => {
    const excluded = EXCLUDED_MAP.get(name),
      tier2 = TIER2_MAP.get(name)
    if (excluded) return { tier: EXCLUDED, ...excluded }
    if (tier2) return { tier: TIER2, ...tier2 }
    return { tier: TIER1, subsystem: null, category: null, reason: null }
  },
  expectedVariants_ = (name, resultmap_li) => {
    const prefix = `${name}_`,
      plain = `${name}.out`,
      variant_li = readdirSync(EXPECTED_DIR).filter((file) => {
        if (file === plain) return true
        if (!file.startsWith(prefix) || !file.endsWith('.out')) return false
        return /^\d+$/.test(file.slice(prefix.length, -'.out'.length))
      }),
      mapped_li = resultmap_li
        .filter((item) => item.test === name)
        .map((item) => item.file),
      all_li = [...new Set([...variant_li, ...mapped_li])],
      plain_path = `expected/${plain}`
    return all_li
      .map((file) => `expected/${file}`)
      .sort((a, b) => {
        if (a === plain_path) return -1
        if (b === plain_path) return 1
        return a.localeCompare(b)
      })
  },
  // -------------------------------------------------------------------------
  // SQL / expected-output pairing
  // -------------------------------------------------------------------------
  isBlank = (line) => line.trim() === '',
  isCommentEcho = (line) => {
    const t = line.trim()
    return (
      t === '' ||
      t.startsWith('--') ||
      t.startsWith('/*') ||
      t.startsWith('*') ||
      t.endsWith('*/')
    )
  },
  trimResult = (line_li) => {
    let start = 0,
      end = line_li.length
    while (start < end && isBlank(line_li[start])) ++start
    while (end > start && isCommentEcho(line_li[end - 1])) --end
    return line_li.slice(start, end)
  },
  echoLineMatch = (got, expect, allow_tail) => {
    const g = got.trimEnd(),
      e = expect.trimEnd()
    if (g === e) return true
    if (!allow_tail || !g.startsWith(e)) return false
    const rest = g.slice(e.length)
    return rest !== '' && (rest[0] === ' ' || rest[0] === '\t')
  },
  // Bucket by the first token; matchEchoAt still validates the full echo, so
  // short statements and trailing comments keep the same bucket.
  echoKey = (line) => {
    const match = /^\\?[A-Za-z0-9_.$+]+/.exec(line.trimStart())
    return match ? match[0].toLowerCase() : ''
  },
  matchEchoAt = (out_li, at, echo_li) => {
    let i = at
    for (let k = 0; k < echo_li.length; ++k) {
      const want = echo_li[k]
      if (want === '') continue
      while (i < out_li.length && isBlank(out_li[i])) ++i
      if (i >= out_li.length) return -1
      if (!echoLineMatch(out_li[i], want, k === echo_li.length - 1)) return -1
      ++i
    }
    return i
  },
  buildEchoIndex = (out_li) => {
    const index_map = new Map()
    out_li.forEach((line, index) => {
      const key = echoKey(line)
      if (!key) return
      const at_li = index_map.get(key) ?? []
      at_li.push(index)
      index_map.set(key, at_li)
    })
    return index_map
  },
  // Attach the expected output slice to each unit. Result regions run from the
  // end of one echoed unit to the start of the next.
  pairUnits_ = (unit_li, out_text) => {
    const out_li = out_text.split('\n'),
      echo_index = buildEchoIndex(out_li),
      key_cursor_map = new Map()
    let cursor = 0,
      prev_end = 0,
      prev_unit = -1
    for (let k = 0; k < unit_li.length; ++k) {
      const unit = unit_li[k]
      unit.result_li = []
      if (unit.echo_muted) {
        unit.echo_matched = false
        continue
      }
      const echo_li = unit.text.split('\n'),
        first = echo_li.find((line) => line !== '')
      if (first === undefined) {
        unit.echo_matched = false
        continue
      }
      const key = echoKey(first),
        candidate_li = echo_index.get(key) ?? [],
        key_cursor = key_cursor_map.get(key) ?? 0
      let hit = null,
        next_cursor = key_cursor
      for (let ci = key_cursor; ci < candidate_li.length; ++ci) {
        const at = candidate_li[ci]
        if (at < cursor) {
          next_cursor = ci + 1
          continue
        }
        const end = matchEchoAt(out_li, at, echo_li)
        if (end >= 0) {
          hit = { start: at, end }
          next_cursor = ci + 1
          break
        }
      }
      key_cursor_map.set(key, next_cursor)
      if (!hit) {
        unit.echo_matched = false
        continue
      }
      unit.echo_matched = true
      if (prev_unit >= 0)
        unit_li[prev_unit].result_li = trimResult(
          out_li.slice(prev_end, hit.start)
        )
      cursor = hit.end
      prev_end = hit.end
      prev_unit = k
    }
    if (prev_unit >= 0)
      unit_li[prev_unit].result_li = trimResult(out_li.slice(prev_end))
    return unit_li
  },
  // -------------------------------------------------------------------------
  // Expected output parsing
  // -------------------------------------------------------------------------
  isSeparatorLine = (line) => {
    const t = line.trimEnd()
    if (t.length < 2) return false
    let has_dash = false
    for (const c of t) {
      if (c === '-') has_dash = true
      else if (c !== '+' && c !== ' ') return false
    }
    return has_dash
  },
  columnBound = (sep_line) => {
    const bound_li = [0]
    for (let i = 0; i < sep_line.length; ++i)
      if (sep_line[i] === '+') bound_li.push(i)
    bound_li.push(sep_line.length)
    return bound_li
  },
  splitByBound = (line, bound_li) => {
    const padded = line.padEnd(bound_li.at(-1)),
      cell_li = []
    for (let i = 0; i < bound_li.length - 1; ++i)
      cell_li.push(
        padded.slice(i ? bound_li[i] + 1 : 0, bound_li[i + 1]).trim()
      )
    return cell_li
  },
  zeroColumns = (line_li, start) => {
    const decl = /^\((\d+) rows?\)$/.exec((line_li[start + 1] ?? '').trim())
    if (!isSeparatorLine(line_li[start]) || !decl) return null
    const count = Number(decl[1])
    return {
      columns: [],
      row_li: Array.from({ length: count }, () => []),
      declared_row_count: count,
      row_count: count,
      complete: true
    }
  },
  // psql aligned output does not escape '|' inside values, so use the column
  // boundary positions from the dashed separator line instead of splitting.
  parseRowBlock = (line_li, start) => {
    let sep = -1
    for (let i = start + 1; i < line_li.length; ++i)
      if (isSeparatorLine(line_li[i])) {
        sep = i
        break
      }
    if (sep < 1) return zeroColumns(line_li, start)
    const bound_li = columnBound(line_li[sep]),
      column_li = splitByBound(line_li[sep - 1], bound_li)
    let count_idx = -1
    for (let i = sep + 1; i < line_li.length; ++i)
      if (/^\(\d+ rows?\)$/.test(line_li[i].trim())) {
        count_idx = i
        break
      }
    const declared_row_count =
        count_idx < 0
          ? null
          : Number(/^\((\d+)/.exec(line_li[count_idx].trim())[1]),
      data_li = line_li.slice(sep + 1, count_idx < 0 ? undefined : count_idx),
      plain_li = data_li.map((line) => splitByBound(line, bound_li)),
      merged_li = []
    let merge_prev = false
    for (const line of data_li) {
      // A trailing '+' is usually psql's continuation marker, but it can be a
      // genuine value character; prefer the plain parse when the row count fits.
      const trimmed = line.trimEnd(),
        continued = trimmed.endsWith('+'),
        cell_li = splitByBound(
          continued ? trimmed.slice(0, -1) : line,
          bound_li
        )
      if (merge_prev && merged_li.length) {
        const prev = merged_li.at(-1)
        for (let i = 0; i < cell_li.length; ++i)
          prev[i] = (prev[i] ?? '') + '\n' + cell_li[i]
      } else merged_li.push(cell_li)
      merge_prev = continued
    }
    const row_li =
      declared_row_count === null || plain_li.length === declared_row_count
        ? plain_li
        : merged_li
    return {
      columns: column_li,
      row_li,
      declared_row_count,
      row_count: row_li.length,
      complete: declared_row_count === row_li.length
    }
  },
  parseExpandedBlock = (line_li) => {
    const row_li = [],
      column_li = []
    let current = null
    for (const line of line_li) {
      const t = line.trim()
      if (/^-\[ RECORD \d+ \]/.test(t)) {
        current = []
        row_li.push(current)
        continue
      }
      const bar = line.indexOf('|')
      if (bar < 0 || !current) continue
      const name = line.slice(0, bar).trim(),
        value = line.slice(bar + 1).trim()
      if (!column_li.includes(name)) column_li.push(name)
      current.push(value)
    }
    const declared = /^\((\d+) rows?\)$/.exec((line_li.at(-1) ?? '').trim())
    return {
      kind: EXPECT_EXPANDED,
      columns: column_li,
      row_li,
      declared_row_count: declared ? Number(declared[1]) : row_li.length,
      row_count: row_li.length
    }
  },
  parseExpectedResult_ = (line_li) => {
    if (!line_li.length) return { kind: EXPECT_EMPTY }
    let i = 0
    const notice_li = []
    while (i < line_li.length) {
      const t = line_li[i].trim()
      if (/^(NOTICE|WARNING|INFO|LOG|DETAIL|HINT|CONTEXT):/.test(t)) {
        notice_li.push(t)
        ++i
        continue
      }
      break
    }
    const body_li = line_li.slice(i)
    if (!body_li.length)
      return {
        kind: notice_li.length ? EXPECT_NOTICE : EXPECT_EMPTY,
        notice_li
      }
    const head = body_li[0].trim(),
      err = /^(ERROR|FATAL|PANIC):\s*(.*)$/.exec(head)
    if (err)
      return {
        kind: EXPECT_ERROR,
        sqlstate: inferSqlstate_(head),
        severity: err[1],
        message: err[2],
        line_li: body_li,
        notice_li
      }
    if (/^-\[ RECORD \d+ \]/.test(head))
      return { ...parseExpandedBlock(body_li), notice_li }
    const row_block = parseRowBlock(body_li, 0)
    if (row_block) return { kind: EXPECT_ROWS, ...row_block, notice_li }
    // Unprefixed continuation lines after NOTICE/DETAIL belong to the notice,
    // not to a command tag or a fresh result block.
    if (notice_li.length)
      return { kind: EXPECT_NOTICE, line_li: body_li, notice_li }
    const tag = firstWord(head.toLowerCase()).toUpperCase()
    if (
      body_li.length === 1 &&
      /^[A-Z][A-Z0-9 ]*$/.test(head) &&
      COMMAND_TAG_LI.includes(tag)
    )
      return { kind: EXPECT_COMMAND, tag: head, notice_li }
    return { kind: EXPECT_RAW, line_li: body_li, notice_li }
  },
  inferSqlstate_ = (message) => {
    const cached = SQLSTATE_CACHE_.get(message)
    if (cached) return cached
    const result = inferSqlstateUncached_(message)
    SQLSTATE_CACHE_.set(message, result)
    return result
  },
  inferSqlstateUncached_ = (message) => {
    const prefix = /^(ERROR|FATAL|PANIC|WARNING|NOTICE|INFO|LOG):/.exec(
        message
      ),
      body = message.replace(
        /^(ERROR|FATAL|PANIC|WARNING|NOTICE|INFO|LOG):\s*/,
        ''
      ),
      synced = syncedSqlstate_(body, prefix ? prefix[1] : '')
    if (synced) return synced
    if (body.includes('already exists')) {
      if (
        /^(role|type|constraint|extension|language|trigger|rule|policy|publication|subscription) "/.test(
          body
        ) ||
        /^(operator|text search) /.test(body)
      )
        return '42710'
      if (body.startsWith('schema "')) return '42P06'
      if (body.startsWith('database "')) return '42P04'
      if (/^(function|procedure|aggregate) /.test(body)) return '42723'
      return '42P07'
    }
    if (body.includes('does not exist')) {
      if (
        /^(role|type|tablespace|language) "/.test(body) ||
        body.startsWith('text search ')
      )
        return '42704'
      if (body.startsWith('operator ')) return '42883'
      if (body.startsWith('column "')) return '42703'
      if (body.startsWith('schema "')) return '3F000'
      if (body.startsWith('database "')) return '3D000'
      if (/^(function|procedure) "/.test(body)) return '42883'
      if (/^(relation|table) "/.test(body)) return '42P01'
      if (body.startsWith('cursor "')) return '34000'
      if (body.startsWith('prepared statement "')) return '26000'
      if (body.startsWith('savepoint "')) return '3B001'
      return '42704'
    }
    for (const [needle, code] of SQLSTATE_RULE_LI)
      if (body.includes(needle)) return code
    return DEFAULT_SQLSTATE
  },
  // -------------------------------------------------------------------------
  // Case classification
  // -------------------------------------------------------------------------
  classifyCase_ = (unit, tier_info) => {
    if (tier_info.tier === EXCLUDED) return [false, tier_info.reason]
    if (unit.echo_muted)
      return [false, 'psql echo suppressed (\\set ECHO none)']
    if (unit.type === UNIT_META) return [false, 'psql metacommand']
    const flat = squash(unit.sql),
      norm = flat.replace(/^create or replace /, 'create '),
      head = firstWord(flat)
    if (norm.startsWith('create extension')) return [false, 'extension']
    if (
      (norm.startsWith('create function') ||
        norm.startsWith('create procedure')) &&
      flat.includes('language c')
    )
      return [false, 'C-language UDF']
    if (
      norm.startsWith('create language') ||
      norm.startsWith('create transform') ||
      norm.startsWith('create access method')
    )
      return [false, 'unsupported server feature']
    if (
      norm.startsWith('create foreign data wrapper') ||
      norm.startsWith('create server') ||
      norm.startsWith('create user mapping') ||
      norm.startsWith('create foreign table')
    )
      return [false, 'foreign data wrapper / C handler']
    if (head === 'vacuum')
      return [
        false,
        flat.includes('vacuum full')
          ? 'VACUUM FULL physical rewrite'
          : 'VACUUM maintenance'
      ]
    if (head === 'reindex') return [false, 'REINDEX maintenance']
    if (head === 'cluster') return [false, 'CLUSTER physical rewrite']
    if (head === 'checkpoint') return [false, 'CHECKPOINT']
    return [true, null]
  },
  // -------------------------------------------------------------------------
  // Suite conversion
  // -------------------------------------------------------------------------
  lineAt = (text, at) => {
    let line = 1
    for (let i = 0; i < at && i < text.length; ++i) if (text[i] === '\n') ++line
    return line
  },
  buildCase = (unit, id, tier_info) => {
    const [supported, skip_reason] = classifyCase_(unit, tier_info),
      statement_li =
        unit.type === UNIT_META ? [] : splitStatements_(unit.sql ?? ''),
      expected = parseExpectedResult_(unit.result_li ?? []),
      case_item = {
        id,
        kind: unit.type,
        source_line: lineAt(unit.source_text ?? '', unit.start),
        sql: unit.sql ?? unit.text,
        statement_li,
        statement_count: statement_li.length,
        echo_matched: unit.echo_matched,
        echo_muted: unit.echo_muted ?? false,
        supported,
        skip_reason,
        expected
      }
    if (unit.type === UNIT_META)
      case_item.meta = unit.meta ?? metaSummary_(unit.text)
    if (unit.data_li?.length) case_item.data_li = unit.data_li
    if (unit.data_block_li?.length > 1)
      case_item.data_block_li = unit.data_block_li
    // A psql batch can hold several result blocks; the parsed `expected` keeps
    // the first summary while this field preserves the complete raw output.
    if (statement_li.length > 1 && unit.result_li?.length)
      case_item.raw_result_li = unit.result_li
    return case_item
  },
  // -------------------------------------------------------------------------
  // pgsql-parser annotation with a PostgreSQL 19 lexical fallback
  // -------------------------------------------------------------------------
  // `pgsql-parser` ships libpg_query for PostgreSQL 18, so it rejects syntax
  // added in 19 (for example ON CONFLICT DO SELECT). Rejection is expected and
  // must never abort conversion: the lexical tagger still classifies the unit.
  PGSQL_PARSER_STATE_ = { loaded: false, parse: null },
  PGSQL_AST_CACHE_ = new Map(),
  SQLSTATE_CACHE_ = new Map(),
  FEATURE_ORDER_LI = [
    'on_conflict_do_select',
    'on_conflict_do_select_for_update',
    'on_conflict_do_select_for_share',
    'on_conflict_do_select_for_no_key_update',
    'on_conflict_do_select_for_key_share',
    'on_conflict_do_update',
    'on_conflict_do_nothing',
    'on_conflict',
    'returning_old_new',
    'insert',
    'update',
    'delete',
    'merge',
    'select',
    'copy',
    'explain',
    'ddl',
    'transaction',
    'utility',
    'partition',
    'excluded',
    'meta'
  ],
  loadPgParser_ = async () => {
    if (PGSQL_PARSER_STATE_.loaded) return PGSQL_PARSER_STATE_.parse
    PGSQL_PARSER_STATE_.loaded = true
    try {
      const module = await import('pgsql-parser')
      PGSQL_PARSER_STATE_.parse = module.parse ?? module.default?.parse ?? null
    } catch {
      PGSQL_PARSER_STATE_.parse = null
    }
    return PGSQL_PARSER_STATE_.parse
  },
  lexicalStmtKind_ = (sql) => {
    const match = /[A-Za-z_][A-Za-z0-9_]*/.exec(maskSql(sql ?? '')),
      head = match ? match[0].toLowerCase() : ''
    if (head === 'abort') return 'rollback'
    if (head === 'end') return 'commit'
    if (head === 'start') return 'begin'
    return head || 'unknown'
  },
  astStmtKind_ = (stmt) => {
    if (!stmt || typeof stmt !== 'object') return null
    const key = Object.keys(stmt)[0]
    if (!key) return null
    return key
      .replace(/Stmt$/, '')
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .toLowerCase()
  },
  featureTagLi_ = (case_item) => {
    if (case_item.kind === UNIT_META) return ['meta']
    const sql = case_item.sql ?? '',
      masked = maskSql(sql).toLowerCase(),
      head = lexicalStmtKind_(sql),
      tag_set = new Set()
    if (
      [
        'insert',
        'update',
        'delete',
        'merge',
        'select',
        'copy',
        'explain'
      ].includes(head)
    )
      tag_set.add(head)
    if (
      [
        'create',
        'alter',
        'drop',
        'truncate',
        'comment',
        'grant',
        'revoke',
        'reindex'
      ].includes(head)
    )
      tag_set.add('ddl')
    if (
      [
        'begin',
        'start',
        'commit',
        'end',
        'rollback',
        'abort',
        'savepoint',
        'release'
      ].includes(head)
    )
      tag_set.add('transaction')
    if (
      [
        'set',
        'reset',
        'show',
        'discard',
        'listen',
        'notify',
        'unlisten',
        'load',
        'prepare',
        'execute',
        'deallocate',
        'declare',
        'fetch',
        'move',
        'close',
        'vacuum',
        'analyze',
        'checkpoint'
      ].includes(head)
    )
      tag_set.add('utility')
    if (/\bon\s+conflict\b/.test(masked)) {
      tag_set.add('on_conflict')
      const action = /\bdo\s+(nothing|update|select)\b/.exec(masked)
      if (action) {
        tag_set.add(`on_conflict_do_${action[1]}`)
        if (action[1] === 'select') {
          const lock =
            /\bdo\s+select\s+for\s+(update|share|no\s+key\s+update|key\s+share)\b/.exec(
              masked
            )
          if (lock)
            tag_set.add(
              `on_conflict_do_select_for_${lock[1].replace(/\s+/g, '_')}`
            )
        }
      }
    }
    const returning_at = masked.lastIndexOf('returning')
    if (
      returning_at >= 0 &&
      /\b(?:old|new)\b/.test(masked.slice(returning_at + 'returning'.length))
    )
      tag_set.add('returning_old_new')
    if (/\bpartition\b/.test(masked)) tag_set.add('partition')
    if (/\bexcluded\b/.test(masked)) tag_set.add('excluded')
    const tag_li = FEATURE_ORDER_LI.filter((tag) => tag_set.has(tag))
    return tag_li.length ? tag_li : [head || 'statement']
  },
  extractDiag_ = (expected, label) => {
    const pattern = new RegExp(`^${label}:\\s*(.*)$`),
      line_li = [...(expected.line_li ?? []), ...(expected.notice_li ?? [])]
    for (const line of line_li) {
      const match = pattern.exec(line.trim())
      if (match) return match[1]
    }
    return null
  },
  annotateCase_ = async (case_item) => {
    const sql = case_item.sql ?? ''
    case_item.feature_li = featureTagLi_(case_item)
    if (case_item.kind === UNIT_META) {
      case_item.ast_ok = false
      case_item.ast_fallback = false
      case_item.stmt_kind = 'meta'
      case_item.ast_stmt_count = 0
      case_item.ast_error = null
    } else {
      const cached = PGSQL_AST_CACHE_.get(sql)
      if (cached) {
        Object.assign(case_item, cached)
      } else {
        const parse = await loadPgParser_()
        if (!parse) {
          case_item.ast_ok = false
          case_item.ast_fallback = true
          case_item.stmt_kind = lexicalStmtKind_(sql)
          case_item.ast_stmt_count = 0
          case_item.ast_error = 'pgsql-parser unavailable'
        } else {
          try {
            const parsed = await parse(sql),
              stmt_li = parsed?.stmts ?? []
            case_item.ast_stmt_count = stmt_li.length
            case_item.ast_ok = stmt_li.length > 0
            case_item.ast_fallback = !case_item.ast_ok
            case_item.stmt_kind =
              astStmtKind_(stmt_li[0]?.stmt) ?? lexicalStmtKind_(sql)
            case_item.ast_error = case_item.ast_ok ? null : 'empty parse tree'
          } catch (error) {
            case_item.ast_ok = false
            case_item.ast_fallback = true
            case_item.stmt_kind = lexicalStmtKind_(sql)
            case_item.ast_stmt_count = 0
            case_item.ast_error = String(error?.message ?? error)
          }
        }
        PGSQL_AST_CACHE_.set(sql, {
          ast_ok: case_item.ast_ok,
          ast_fallback: case_item.ast_fallback,
          stmt_kind: case_item.stmt_kind,
          ast_stmt_count: case_item.ast_stmt_count,
          ast_error: case_item.ast_error
        })
      }
    }
    const expected = case_item.expected ?? { kind: EXPECT_EMPTY }
    case_item.expect_kind = expected.kind
    case_item.sqlstate =
      expected.kind === EXPECT_ERROR
        ? (expected.sqlstate ?? DEFAULT_SQLSTATE)
        : '00000'
    case_item.error_message =
      expected.kind === EXPECT_ERROR ? (expected.message ?? '') : null
    case_item.error_detail = extractDiag_(expected, 'DETAIL')
    case_item.error_hint = extractDiag_(expected, 'HINT')
    return case_item
  },
  convertSuite = async (name, tier_info, schedule, resultmap_li) => {
    const sql_text = await read(join(SQL_DIR, `${name}.sql`)),
      out_text = await read(join(EXPECTED_DIR, `${name}.out`)),
      unit_li = scanUnits_(sql_text)
    unit_li.forEach((unit) => {
      unit.source_text = sql_text
    })
    pairUnits_(unit_li, out_text)
    const case_li = []
    for (let index = 0; index < unit_li.length; ++index)
      case_li.push(
        await annotateCase_(buildCase(unit_li[index], index + 1, tier_info))
      )
    const schedule_hit = schedule.suite_map.get(name),
      variant_li = expectedVariants_(name, resultmap_li),
      skip_reason_li = [
        ...new Set(case_li.map((item) => item.skip_reason).filter(Boolean))
      ],
      statement_count = case_li.reduce(
        (sum, item) => sum + item.statement_count,
        0
      ),
      error_count = case_li.filter(
        (item) => item.expected.kind === EXPECT_ERROR
      ).length,
      meta_count = case_li.filter((item) => item.kind === UNIT_META).length,
      supported_count = case_li.filter((item) => item.supported).length
    return {
      name,
      tier: tier_info.tier,
      subsystem: tier_info.subsystem ?? null,
      category: tier_info.category ?? null,
      reason: tier_info.reason ?? null,
      sql: `sql/${name}.sql`,
      expected: `expected/${name}.out`,
      expected_variant_li: variant_li,
      resultmap_li: resultmap_li.filter((item) => item.test === name),
      schedule: {
        source: schedule_hit
          ? SCHEDULE_PARALLEL
          : schedule.extra_name_li.includes(name)
            ? SCHEDULE_EXTRA
            : SCHEDULE_NONE,
        group: schedule_hit?.group_index ?? null,
        position: schedule_hit?.position ?? null,
        requires_li: scheduleRequires(name, schedule)
      },
      totals: {
        cases: case_li.length,
        statements: statement_count,
        meta: meta_count,
        errors: error_count,
        supported: supported_count,
        skipped: case_li.length - supported_count
      },
      skip_reason_li,
      case_li
    }
  },
  scheduleRequires = (name, schedule) => {
    const explicit = schedule.dependency_li
        .filter((item) => item.suite === name)
        .flatMap((item) => item.requires_li),
      hit = schedule.suite_map.get(name),
      late =
        hit &&
        hit.group_index > schedule.create_index_group &&
        name !== 'create_index'
          ? schedule.late_group_requires_li
          : [],
      requires_li = [...new Set(['test_setup', ...explicit, ...late])]
    return requires_li
  },
  // -------------------------------------------------------------------------
  // pgbench.c extraction
  // -------------------------------------------------------------------------
  C_ESCAPE = {
    n: '\n',
    t: '\t',
    r: '\r',
    b: '\b',
    f: '\f',
    v: '\v',
    0: '\0',
    '\\': '\\',
    '"': '"',
    "'": "'",
    a: '\x07'
  },
  readCString = (text, at) => {
    const len = text.length
    let i = at + 1,
      out = ''
    while (i < len) {
      const c = text[i]
      if (c === '\\') {
        const next = text[i + 1]
        out += C_ESCAPE[next] ?? next
        i += 2
        continue
      }
      if (c === '"') return { value: out, end: i + 1 }
      out += c
      ++i
    }
    return { value: out, end: len }
  },
  readBalanced = (text, at, open, close) => {
    const len = text.length
    let depth = 0,
      i = at
    while (i < len) {
      const c = text[i]
      if (c === '"') {
        i = readCString(text, i).end
        continue
      }
      if (c === "'") {
        i = readSingleQuoted(text, i, true)
        continue
      }
      if (c === open) {
        ++depth
        ++i
        continue
      }
      if (c === close) {
        --depth
        if (!depth) return { inner: text.slice(at + 1, i), end: i + 1 }
        ++i
        continue
      }
      ++i
    }
    return { inner: text.slice(at + 1), end: len }
  },
  readParen = (text, at) => readBalanced(text, at, '(', ')'),
  readBraced = (text, at) => readBalanced(text, at, '{', '}'),
  splitTopLevel = (text, sep) => {
    const out_li = [],
      len = text.length
    let start = 0,
      depth = 0,
      i = 0
    while (i < len) {
      const c = text[i]
      if (c === '"') {
        i = readCString(text, i).end
        continue
      }
      if (c === "'") {
        i = readSingleQuoted(text, i, true)
        continue
      }
      if (c === '(') {
        ++depth
        ++i
        continue
      }
      if (c === ')') {
        --depth
        ++i
        continue
      }
      if (c === sep && !depth) {
        out_li.push(text.slice(start, i))
        start = i + 1
      }
      ++i
    }
    out_li.push(text.slice(start))
    return out_li
  },
  parseDefines = (text) => {
    const map = new Map()
    for (const line of text.split('\n')) {
      const t = line.trim()
      if (!t.startsWith('#define ')) continue
      const rest = t.slice('#define '.length).trim(),
        space = rest.search(/[ \t]/)
      if (space < 0) continue
      const name = rest.slice(0, space),
        value = rest.slice(space).trim(),
        num = /^(-?\d+)/.exec(value)
      if (num) map.set(name, num[1])
    }
    return map
  },
  // Expand a C string expression: adjacent literals, CppAsString2(NAME) and
  // the INT64_FORMAT placeholder.
  cStringExpr = (expr, define_map) => {
    let out = '',
      i = 0
    while (i < expr.length) {
      const c = expr[i]
      if (c === '"') {
        const { value, end } = readCString(expr, i)
        out += value
        i = end
        continue
      }
      if (expr.startsWith('INT64_FORMAT', i)) {
        out += '{int64}'
        i += 'INT64_FORMAT'.length
        continue
      }
      if (
        expr.startsWith('CppAsString2', i) ||
        expr.startsWith('CppAsString', i)
      ) {
        const open = expr.indexOf('(', i)
        if (open >= 0) {
          const { inner, end } = readParen(expr, open),
            name = inner.trim()
          out += define_map.get(name) ?? name
          i = end
          continue
        }
      }
      ++i
    }
    return out
  },
  intDefault = (text, pattern) => {
    const match = pattern.exec(text)
    return match ? Number(match[1]) : null
  },
  parseDdlInfo = (text, define_map) => {
    const at = text.indexOf('static const struct ddlinfo DDLs[]'),
      brace = text.indexOf('{', at),
      ddl_li = []
    if (at < 0) return ddl_li
    let i = brace,
      depth = 0
    while (i < text.length) {
      const c = text[i]
      if (c === '"') {
        i = readCString(text, i).end
        continue
      }
      if (c === '{') {
        ++depth
        if (depth === 2) {
          const close = readBraced(text, i),
            field_li = splitTopLevel(close.inner, ',').map((part) =>
              part.trim()
            )
          ddl_li.push({
            table: cStringExpr(field_li[0], define_map),
            small_columns: cStringExpr(field_li[1], define_map),
            big_columns: cStringExpr(field_li[2], define_map),
            declare_fillfactor: Number(field_li[3]) === 1
          })
          i = close.end
          --depth
          continue
        }
        ++i
        continue
      }
      if (c === '}') {
        --depth
        if (!depth) break
        ++i
        continue
      }
      ++i
    }
    return ddl_li
  },
  parseStringArray = (text, marker, define_map) => {
    const at = text.indexOf(marker)
    if (at < 0) return []
    const brace = text.indexOf('{', at),
      close = text.indexOf('};', brace),
      body = text.slice(brace + 1, close < 0 ? undefined : close),
      out_li = []
    for (const part of splitTopLevel(body, ',')) {
      const expr = part.trim()
      if (!expr || expr.startsWith('NULL')) continue
      out_li.push(cStringExpr(expr, define_map))
    }
    return out_li
  },
  parseCallArgs = (text, fn_name, call_marker) => {
    const fn = text.indexOf(fn_name)
    if (fn < 0) return []
    const call = text.indexOf(call_marker, fn)
    if (call < 0) return []
    const open = text.indexOf('(', call + call_marker.length)
    if (open < 0) return []
    const { inner } = readParen(text, open)
    return splitTopLevel(inner, ',').map((part) => part.trim())
  },
  parseCallString = (text, fn_name, call_marker, define_map) => {
    const arg_li = parseCallArgs(text, fn_name, call_marker)
    if (arg_li.length < 2) return null
    return {
      format: cStringExpr(arg_li[1], define_map),
      arg_li: arg_li.slice(2)
    }
  },
  parseFunctionBlock = (text, signature) => {
    const at = text.indexOf(signature)
    if (at < 0) return ''
    const brace = text.indexOf('{', at)
    if (brace < 0) return ''
    return readBraced(text, brace).inner
  },
  parseCallStringLi = (text, fn_name, call_marker, define_map) => {
    const block = parseFunctionBlock(text, fn_name),
      out_li = [],
      re = new RegExp(call_marker + '\\(', 'g')
    let match = re.exec(block)
    while (match) {
      const open = match.index + match[0].length - 1,
        { inner, end } = readParen(block, open),
        arg_li = splitTopLevel(inner, ',').map((part) => part.trim())
      if (arg_li.length >= 2)
        out_li.push({
          format: cStringExpr(arg_li[1], define_map),
          arg_li: arg_li.slice(2)
        })
      re.lastIndex = end
      match = re.exec(block)
    }
    return out_li
  },
  parseBuiltinScripts = (text, define_map) => {
    const at = text.indexOf('static const BuiltinScript builtin_script[]'),
      brace = text.indexOf('{', at),
      out_li = []
    if (at < 0) return out_li
    let i = brace + 1,
      depth = 0
    while (i < text.length) {
      const c = text[i]
      if (c === '"') {
        i = readCString(text, i).end
        continue
      }
      if (c === '{') {
        ++depth
        if (depth === 1) {
          const close = readBraced(text, i),
            field_li = splitTopLevel(close.inner, ',').map((part) =>
              part.trim()
            )
          if (field_li.length >= 3)
            out_li.push({
              name: cStringExpr(field_li[0], define_map),
              description: cStringExpr(field_li[1], define_map),
              script: cStringExpr(field_li[2], define_map)
            })
          i = close.end
          --depth
          continue
        }
        ++i
        continue
      }
      if (c === '}') {
        if (depth === 0) break
        --depth
        ++i
        continue
      }
      ++i
    }
    return out_li
  },
  parseScriptSteps = (script) => {
    const step_li = []
    for (const raw of script.split('\n')) {
      const line = raw.trim()
      if (!line) continue
      if (line.startsWith('\\set ')) {
        const rest = line.slice('\\set '.length).trim(),
          space = rest.indexOf(' '),
          name = space < 0 ? rest : rest.slice(0, space),
          expr = space < 0 ? '' : rest.slice(space + 1).trim(),
          random = /^random\((-?\d+),\s*(.+)\)$/.exec(expr)
        step_li.push({
          type: STEP_SET,
          var: name,
          expr,
          distribution: random ? DIST_UNIFORM : DIST_EXPRESSION,
          min: random ? Number(random[1]) : null,
          max: random ? random[2].trim() : null,
          inclusive: true
        })
        continue
      }
      const head = firstWord(line.toLowerCase())
      step_li.push({
        type: STEP_SQL,
        tag:
          head === 'begin'
            ? TAG_BEGIN
            : head === 'end' || head === 'commit'
              ? TAG_COMMIT
              : head === 'rollback'
                ? TAG_ROLLBACK
                : TAG_STATEMENT,
        sql: line
      })
    }
    return step_li
  },
  pgbenchWorkloads_ = async (pg_version) => {
    const text = await read(PGBENCH_C),
      define_map = parseDefines(text),
      constants = {
        nbranches: Number(define_map.get('nbranches')),
        ntellers: Number(define_map.get('ntellers')),
        naccounts: Number(define_map.get('naccounts')),
        scale_default: intDefault(text, /static int\s+scale\s*=\s*(-?\d+)/),
        scale_32bit_threshold: Number(define_map.get('SCALE_32BIT_THRESHOLD')),
        fillfactor_default: intDefault(
          text,
          /static int\s+fillfactor\s*=\s*(-?\d+)/
        )
      },
      ddl_li = parseDdlInfo(text, define_map),
      primary_key_sql_li = parseStringArray(text, 'DDLINDEXes[]', define_map),
      foreign_key_sql_li = parseStringArray(text, 'DDLKEYs[]', define_map),
      builtin_li = parseBuiltinScripts(text, define_map),
      branch = parseCallString(
        text,
        'initBranch',
        'printfPQExpBuffer',
        define_map
      ),
      teller = parseCallString(
        text,
        'initTeller',
        'printfPQExpBuffer',
        define_map
      ),
      account = parseCallString(
        text,
        'initAccount',
        'printfPQExpBuffer',
        define_map
      ),
      create_li = ddl_li.map((ddl) => ({
        table: ddl.table,
        small_columns: ddl.small_columns,
        big_columns: ddl.big_columns,
        declare_fillfactor: ddl.declare_fillfactor,
        small_sql:
          `create table ${ddl.table}(${ddl.small_columns})` +
          (ddl.declare_fillfactor
            ? ` with (fillfactor=${constants.fillfactor_default})`
            : ''),
        big_sql:
          `create table ${ddl.table}(${ddl.big_columns})` +
          (ddl.declare_fillfactor
            ? ` with (fillfactor=${constants.fillfactor_default})`
            : ''),
        id_width: ddl.small_columns === ddl.big_columns ? 'int' : 'int|bigint'
      })),
      server_side_li = [
        {
          table: 'pgbench_branches',
          count_expr: `${constants.nbranches} * :scale`,
          sql_template:
            'insert into pgbench_branches(bid,bbalance) ' +
            'select bid, 0 from generate_series(1, {count}) as bid',
          sql_scale_1:
            'insert into pgbench_branches(bid,bbalance) ' +
            `select bid, 0 from generate_series(1, ${constants.nbranches}) as bid`
        },
        {
          table: 'pgbench_tellers',
          count_expr: `${constants.ntellers} * :scale`,
          sql_template:
            'insert into pgbench_tellers(tid,bid,tbalance) ' +
            `select tid, (tid - 1) / ${constants.ntellers} + 1, 0 ` +
            'from generate_series(1, {count}) as tid',
          sql_scale_1:
            'insert into pgbench_tellers(tid,bid,tbalance) ' +
            `select tid, (tid - 1) / ${constants.ntellers} + 1, 0 ` +
            `from generate_series(1, ${constants.ntellers}) as tid`
        },
        {
          table: 'pgbench_accounts',
          count_expr: `${constants.naccounts} * :scale`,
          sql_template:
            'insert into pgbench_accounts(aid,bid,abalance,filler) ' +
            `select aid, (aid - 1) / ${constants.naccounts} + 1, 0, '' ` +
            'from generate_series(1, {count}) as aid',
          sql_scale_1:
            'insert into pgbench_accounts(aid,bid,abalance,filler) ' +
            `select aid, (aid - 1) / ${constants.naccounts} + 1, 0, '' ` +
            `from generate_series(1, ${constants.naccounts}) as aid`
        }
      ],
      drop_sql = parseCallString(
        text,
        'initDropTables',
        'executeStatement',
        define_map
      ),
      truncate_sql = parseCallString(
        text,
        'initTruncateTables',
        'executeStatement',
        define_map
      ),
      vacuum_call_li = parseCallStringLi(
        text,
        'initVacuum',
        'executeStatement',
        define_map
      ),
      vacuum_sql_li = vacuum_call_li.map((item) => item.format),
      partition_method_li = parseStringArray(
        text,
        'PARTITION_METHOD[]',
        define_map
      )
    return {
      source: 'src/bin/pgbench/pgbench.c',
      pg_version,
      constants,
      scale: {
        default: constants.scale_default,
        formula: {
          accounts: `${constants.naccounts} * :scale`,
          branches: `${constants.nbranches} * :scale`,
          tellers: `${constants.ntellers} * :scale`
        },
        id_type:
          `int when scale < ${constants.scale_32bit_threshold}, ` +
          'bigint otherwise (SCALE_32BIT_THRESHOLD)'
      },
      ddl: {
        order_li: create_li.map((ddl) => ddl.table),
        drop_sql:
          drop_sql?.format ??
          'drop table if exists pgbench_accounts, pgbench_branches, pgbench_history, pgbench_tellers',
        truncate_sql: truncate_sql?.format ?? null,
        create_li,
        primary_key_sql_li,
        foreign_key_sql_li,
        partition: {
          method_li: partition_method_li,
          accounts_partition_method_default: 'range',
          partitions_default: 0,
          range_part_size_formula:
            '(naccounts * :scale + partitions - 1) / partitions',
          note:
            'pgbench_accounts is partitioned by aid when --partitions > 0; ' +
            'each partition carries with (fillfactor=<fillfactor>)'
        },
        unlogged_note:
          'create unlogged table is used for --unlogged-tables when partitions are disabled'
      },
      data: {
        populate_order_li: [
          'pgbench_branches',
          'pgbench_tellers',
          'pgbench_accounts'
        ],
        client_side: {
          copy_sql_li: [
            {
              table: 'pgbench_branches',
              sql: 'copy pgbench_branches from stdin',
              row_format: branch?.format,
              arg_li: branch?.arg_li,
              distribution: 'bid = curr + 1, bbalance = 0, filler = NULL'
            },
            {
              table: 'pgbench_tellers',
              sql: 'copy pgbench_tellers from stdin',
              row_format: teller?.format,
              arg_li: teller?.arg_li,
              distribution: `tid = curr + 1, bid = curr / ${constants.ntellers} + 1, tbalance = 0, filler = NULL`
            },
            {
              table: 'pgbench_accounts',
              sql: 'copy pgbench_accounts from stdin',
              row_format: account?.format,
              arg_li: account?.arg_li,
              distribution: `aid = curr + 1, bid = curr / ${constants.naccounts} + 1, abalance = 0, filler = blank padded empty string`
            }
          ],
          freeze_note:
            'copy ... from stdin with (freeze on) is used on server version 14+'
        },
        server_side_sql_li: server_side_li,
        history_note: 'pgbench_history is not pre-populated',
        vacuum_analyze_sql_li: vacuum_sql_li
      },
      builtin_script_li: builtin_li.map((builtin) => ({
        name: builtin.name,
        description: builtin.description,
        script: builtin.script,
        transaction: builtin.script.includes('\nBEGIN;\n'),
        step_li: parseScriptSteps(builtin.script)
      })),
      rng: {
        seed_option: '--random-seed',
        default: 'time',
        generator: 'pg_prng_uint64_range',
        inclusive: true,
        note:
          'random(lo, hi) is uniform inclusive; the same seed must produce the ' +
          'same variable sequence in hidb_bench and PostgreSQL for parity'
      },
      parity: {
        sql_verbatim: true,
        note:
          'Replay the extracted SQL verbatim and evaluate \\set random(...) ' +
          'with the same pg_prng_uint64_range sequence'
      }
    }
  },
  // -------------------------------------------------------------------------
  // Manifest / fixture assembly
  // -------------------------------------------------------------------------
  pgVersion = async () => {
    const configure = await read(join(PG_ROOT_, 'configure')),
      match = /PACKAGE_VERSION='([^']+)'/.exec(configure)
    return match ? match[1] : 'unknown'
  },
  manifestEntry_ = (suite) => ({
    name: suite.name,
    tier: suite.tier,
    subsystem: suite.subsystem,
    category: suite.category,
    reason: suite.reason,
    sql: suite.sql,
    expected: suite.expected,
    expected_variant_li: suite.expected_variant_li,
    resultmap_li: suite.resultmap_li,
    schedule: suite.schedule,
    totals: suite.totals,
    skip_reason_li: suite.skip_reason_li
  }),
  buildManifest_ = (suite_li, schedule, resultmap_li, pg_version) => {
    const tier1_li = suite_li.filter((suite) => suite.tier === TIER1),
      tier2_li = suite_li.filter((suite) => suite.tier === TIER2),
      excluded_li = suite_li.filter((suite) => suite.tier === EXCLUDED),
      total_sql_count = suite_li.length,
      classified_count = tier1_li.length + tier2_li.length + excluded_li.length,
      extra_name_li = schedule.extra_name_li,
      unscheduled_li = suite_li
        .filter((suite) => suite.schedule.source === SCHEDULE_NONE)
        .map((suite) => suite.name)
    return {
      source: relative(WORKTREE_ROOT, REGRESS_DIR),
      pg_version,
      generated_by: 'tool/pgConvert.js',
      total_sql_count,
      tier_counts: {
        tier1: tier1_li.length,
        tier2: tier2_li.length,
        excluded: excluded_li.length
      },
      coverage_complete: classified_count === total_sql_count,
      schedule: {
        setup_li: schedule.setup_li,
        group_li: schedule.group_li.map((group) => ({
          index: group.index,
          suite_li: group.suite_li,
          note_li: group.note_li
        })),
        dependency_li: schedule.dependency_li,
        late_group_requires_li: schedule.late_group_requires_li,
        extra_test_li: extra_name_li,
        unscheduled_li
      },
      resultmap_li,
      tier1_li: tier1_li.map(manifestEntry_),
      tier2_li: tier2_li.map(manifestEntry_),
      excluded_li: excluded_li.map(manifestEntry_)
    }
  },
  buildIndex = (manifest, suite_li, workloads) => {
    const case_totals = suite_li.reduce(
      (sum, suite) => ({
        cases: sum.cases + suite.totals.cases,
        statements: sum.statements + suite.totals.statements,
        meta: sum.meta + suite.totals.meta,
        errors: sum.errors + suite.totals.errors,
        supported: sum.supported + suite.totals.supported,
        skipped: sum.skipped + suite.totals.skipped
      }),
      { cases: 0, statements: 0, meta: 0, errors: 0, supported: 0, skipped: 0 }
    )
    return {
      source: manifest.source,
      pg_version: manifest.pg_version,
      generated_by: manifest.generated_by,
      total_sql_count: manifest.total_sql_count,
      tier_counts: manifest.tier_counts,
      coverage_complete: manifest.coverage_complete,
      case_totals,
      schedule: manifest.schedule,
      resultmap_li: manifest.resultmap_li,
      pgbench: {
        file: 'pgbench_workloads.json',
        builtin_li: workloads.builtin_script_li.map((item) => item.name),
        table_li: workloads.ddl.order_li
      },
      suite_li: suite_li.map((suite) => ({
        name: suite.name,
        tier: suite.tier,
        subsystem: suite.subsystem,
        category: suite.category,
        schedule: suite.schedule,
        totals: suite.totals,
        skip_reason_li: suite.skip_reason_li,
        file: `regress/${suite.name}.json`
      }))
    }
  },
  writeJson = async (path, value) =>
    Bun.write(path, JSON.stringify(value, null, 2) + '\n'),
  suiteFixture = (suite) => ({
    name: suite.name,
    tier: suite.tier,
    subsystem: suite.subsystem,
    category: suite.category,
    reason: suite.reason,
    sql: suite.sql,
    expected: suite.expected,
    expected_variant_li: suite.expected_variant_li,
    resultmap_li: suite.resultmap_li,
    schedule: suite.schedule,
    totals: suite.totals,
    skip_reason_li: suite.skip_reason_li,
    case_li: suite.case_li
  }),
  writeLayout = async (
    out_dir,
    manifest_path,
    manifest,
    index,
    workloads,
    suite_li
  ) => {
    const regress_dir = join(out_dir, 'regress')
    mkdirSync(regress_dir, { recursive: true })
    await writeJson(manifest_path, manifest)
    await writeJson(join(out_dir, 'index.json'), index)
    await writeJson(join(out_dir, 'pgbench_workloads.json'), workloads)
    for (let i = 0; i < suite_li.length; ++i)
      await writeJson(
        join(regress_dir, `${suite_li[i].name}.json`),
        suiteFixture(suite_li[i])
      )
  },
  extract_ = async ({ out_dir, manifest_path } = {}) => {
    const target_dir = out_dir ?? mkdtempSync(join(tmpdir(), 'pg_convert_')),
      target_manifest = manifest_path ?? join(target_dir, 'pg_manifest.json'),
      pg_version = await pgVersion(),
      sql_name_li = listSqlSuites_(),
      schedule_text = await read(SCHEDULE_PATH),
      schedule_base = parseSchedule_(schedule_text),
      extra_name_li = parseExtraTests(
        await read(GNUMAKEFILE_PATH),
        sql_name_li
      ),
      schedule = { ...schedule_base, extra_name_li },
      resultmap_li = parseResultmap_(await read(RESULTMAP_PATH)),
      suite_li = []
    for (let i = 0; i < sql_name_li.length; ++i) {
      const name = sql_name_li[i]
      suite_li.push(
        await convertSuite(name, suiteTier_(name), schedule, resultmap_li)
      )
    }
    const manifest = buildManifest_(
        suite_li,
        schedule,
        resultmap_li,
        pg_version
      ),
      workloads = await pgbenchWorkloads_(pg_version),
      index = buildIndex(manifest, suite_li, workloads)
    await writeLayout(
      target_dir,
      target_manifest,
      manifest,
      index,
      workloads,
      suite_li
    )
    return {
      manifest,
      index,
      workloads,
      suite_li,
      out: target_dir,
      manifest_path: target_manifest
    }
  }

if (import.meta.main) {
  const { index, workloads, out } = await extract_({
      out_dir: FIXTURE_DIR,
      manifest_path: MANIFEST_PATH
    }),
    script_li = workloads.builtin_script_li.map((item) => item.name)
  console.log(
    `scanned ${index.total_sql_count} SQL suites ` +
      `(tier1=${index.tier_counts.tier1}, tier2=${index.tier_counts.tier2}, ` +
      `excluded=${index.tier_counts.excluded}); ` +
      `${index.case_totals.statements} statements, ` +
      `pgbench=[${script_li.join(', ')}] -> ${out}`
  )
}

export const PG_ROOT = PG_ROOT_,
  buildManifest = buildManifest_,
  classifyCase = classifyCase_,
  expectedVariants = expectedVariants_,
  inferSqlstate = inferSqlstate_,
  listSqlSuites = listSqlSuites_,
  manifestEntry = manifestEntry_,
  metaSummary = metaSummary_,
  pairUnits = pairUnits_,
  parseExpectedResult = parseExpectedResult_,
  parseResultmap = parseResultmap_,
  parseSchedule = parseSchedule_,
  pgbenchWorkloads = pgbenchWorkloads_,
  scanUnits = scanUnits_,
  splitStatements = splitStatements_,
  suiteTier = suiteTier_,
  extract = extract_
