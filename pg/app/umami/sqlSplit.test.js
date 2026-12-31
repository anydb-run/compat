import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MIGRATION_CNT, REF_PRISMA_DIR } from './config.js'
import { sqlCommentStrip, sqlStatementSplit, statementSummary } from './sqlSplit.js'

describe('migration SQL splitter', () => {
  test('semicolons in comments, strings and dollar quotes do not split', () => {
    const text = `-- leading comment; stays
CREATE TABLE t (a text DEFAULT 'x;y', b text DEFAULT 'it''s');
/* block; comment */
INSERT INTO t VALUES ($tag$body; text$tag$);
SELECT "a;b" FROM t;
`
    expect(sqlStatementSplit(text)).toEqual([
      `-- leading comment; stays
CREATE TABLE t (a text DEFAULT 'x;y', b text DEFAULT 'it''s')`,
      '/* block; comment */\nINSERT INTO t VALUES ($tag$body; text$tag$)',
      'SELECT "a;b" FROM t'
    ])
  })

  test('a backslash only escapes inside E-strings', () => {
    expect(sqlStatementSplit("INSERT INTO t VALUES ('C:\\'); SELECT 1;")).toEqual([
      "INSERT INTO t VALUES ('C:\\')",
      'SELECT 1'
    ])
    expect(sqlStatementSplit("SELECT E'C:\\\\'; SELECT 2;")).toEqual([
      "SELECT E'C:\\\\'",
      'SELECT 2'
    ])
  })

  test('comment-only input yields no statement', () => {
    expect(sqlStatementSplit('-- nothing\n/* nothing */\n')).toEqual([])
  })

  test('nested block comments are tracked', () => {
    expect(sqlStatementSplit('/* a /* b; */ c; */ SELECT 1;')).toEqual([
      '/* a /* b; */ c; */ SELECT 1'
    ])
  })

  test('summaries drop comments and collapse whitespace', () => {
    expect(statementSummary('-- note\nALTER TABLE t\n  ADD COLUMN a int')).toBe(
      'ALTER TABLE t ADD COLUMN a int'
    )
  })

  test('every upstream migration splits into non-empty statements', () => {
    const migration_dir = join(REF_PRISMA_DIR, 'migrations'),
      dir_li = existsSync(migration_dir)
        ? readdirSync(migration_dir, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name)
            .sort()
        : []
    expect(dir_li.length).toBe(MIGRATION_CNT)
    let total = 0
    for (const name of dir_li) {
      const stmt_li = sqlStatementSplit(
        readFileSync(join(migration_dir, name, 'migration.sql'), 'utf8')
      )
      expect(stmt_li.length).toBeGreaterThan(0)
      for (const stmt of stmt_li) {
        expect(sqlCommentStrip(stmt).length).toBeGreaterThan(0)
        expect(stmt.endsWith(';')).toBe(false)
      }
      total += stmt_li.length
    }
    // Prisma's 27 migrations carry several hundred statements in total.
    expect(total).toBeGreaterThan(200)
  })
})
