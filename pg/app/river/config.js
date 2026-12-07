// Pure CLI configuration helpers for the River job queue E2E runner.

export const DEFAULT_SCHEMA = 'river_e2e',
  DEFAULT_TIMEOUT = '2m',
  // River schema isolation arguments passed to the Go suite.
  suiteArgv = (dsn, schema, timeout, keep) => {
    const arg_li = ['.', '--dsn', dsn, '--schema', schema, '--timeout', timeout]
    if (keep) arg_li.push('--keep')
    return arg_li
  }
