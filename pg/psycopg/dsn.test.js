import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'

const DIR = import.meta.dirname,
  SCRIPT =
    'import sys; sys.path.insert(0, sys.argv[1]); ' +
    'from dsn import param_add; ' +
    'print(param_add(sys.argv[2], "application_name", "app name"))',
  // Runs the pure helper without importing psycopg, which the test host may
  // not have installed.
  paramAdd = (dsn) => {
    const out = spawnSync('python3', ['-I', '-B', '-c', SCRIPT, DIR, dsn], {
      encoding: 'utf8'
    })
    if (out.status !== 0) throw new Error(out.stderr)
    return out.stdout.trim()
  }

describe('psycopg DSN parameter handling', () => {
  test('a URI keeps its scheme and gains an encoded query parameter', () => {
    if (!Bun.which('python3')) return
    expect(paramAdd('postgresql://alice:secret@db.example.com:6543/app')).toBe(
      'postgresql://alice:secret@db.example.com:6543/app' +
        '?application_name=app%20name'
    )
    expect(paramAdd('postgres://db.example.com/app?sslmode=require')).toBe(
      'postgres://db.example.com/app?sslmode=require' +
        '&application_name=app%20name'
    )
  })

  test('a keyword/value DSN gains a quoted keyword parameter', () => {
    if (!Bun.which('python3')) return
    expect(paramAdd("host=db.example.com port=5432 dbname='app db'")).toBe(
      "host=db.example.com port=5432 dbname='app db' " +
        "application_name='app name'"
    )
    expect(paramAdd('host=db.example.com')).toBe(
      'host=db.example.com application_name=\'app name\''
    )
  })
})
