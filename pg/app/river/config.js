// Pure CLI configuration helpers for the River job queue E2E runner.

export const DEFAULT_HOST = '127.0.0.1',
  DEFAULT_PORT = '5432',
  DEFAULT_DB = 'anydb',
  DEFAULT_USER = 'anydb',
  DEFAULT_PASSWORD = 'secret',
  DEFAULT_SCHEMA = 'river_e2e',
  DEFAULT_TIMEOUT = '2m'

// The admin listener must not collide with the PostgreSQL port.
export const adminPort = (port) => {
  const value = Number(port)
  return value < 60000 ? value + 1000 : 19187
}

// PostgreSQL connection string for the River suite.
export const dsnBuild = (host, port, db, user, password) =>
  `host=${host} port=${port} dbname=${db} user=${user} password=${password}`

// Command line used to start the deterministic in-process daemon.
export const daemonArgv = (bin, host, port) => [
  bin,
  '--mock',
  '--pg-plain-listen',
  host + ':' + port,
  '--admin-listen',
  host + ':' + adminPort(port)
]

// River schema isolation arguments passed to the Go suite.
export const suiteArgv = (dsn, schema, timeout, keep) => {
  const arg_li = ['.', '--dsn', dsn, '--schema', schema, '--timeout', timeout]
  if (keep) arg_li.push('--keep')
  return arg_li
}
