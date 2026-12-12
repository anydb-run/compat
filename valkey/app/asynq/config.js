// Pure configuration helpers shared by the Asynq E2E runner and its suite.
//
// The upstream checkout is pinned so a stale copy cannot silently drive another
// release, and every connection value is built here so the unit suite can
// verify it without a daemon.

export const REF_TAG = 'v0.26.0',
  ASYNQ_MODULE = 'github.com/hibiken/asynq',
  DEFAULT_HOST = '127.0.0.1',
  DEFAULT_PORT = '6379',
  DEFAULT_PASSWORD = 'secret',
  DEFAULT_PD_ENDPOINT = '127.0.0.1:12379',
  DEFAULT_TIMEOUT = '3m',
  DEFAULT_GO = 'go',
  // Joins the listener host and port into the address the Go suite dials.
  goAddr = (host = DEFAULT_HOST, port = DEFAULT_PORT) => `${host}:${port}`,
  // Builds the arguments of the Go suite, which owns every E2E check.
  suiteArgv = (addr, password, timeout) => [
    '--addr',
    addr,
    '--password',
    password,
    '--timeout',
    timeout
  ]
