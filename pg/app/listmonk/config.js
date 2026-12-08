// Pure CLI configuration helpers for the Listmonk E2E runner.

export const DEFAULT_DB_NAME = 'listmonk_e2e',
  // The admin DSN names the instance; the Go harness derives the test database.
  suiteArgv = (dsn, dbname, keep) => {
    const arg_li = ['.', '--dsn', dsn, '--dbname', dbname]
    if (keep) arg_li.push('--keep')
    return arg_li
  }
