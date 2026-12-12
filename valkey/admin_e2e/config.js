// Pure configuration of the headless Tiny RDM administration E2E.
//
// The suite drives the real Tiny RDM `backend/services` packages with
// `-tags web` against one production anydbd listener. Everything here is
// side-effect free so `config.test.js` can verify the argument space without
// building a daemon or opening a socket.

export const DEFAULT_HOST = '127.0.0.1',
  DEFAULT_PORT = '6379',
  DEFAULT_PASSWORD = 'secret',
  DEFAULT_PD_ENDPOINT = '127.0.0.1:12379',
  DEFAULT_GO = 'go',
  DEFAULT_TIMEOUT = '120s',
  GO_BUILD_TAG = 'web',
  // Joins the listener host and port into the address the Go suite dials.
  endpointText = (host = DEFAULT_HOST, port = DEFAULT_PORT) =>
    `${host}:${port}`,
  // Rebuilds the Tiny RDM service packages before the test binary starts.
  goVetArgv = (go = DEFAULT_GO) => [go, 'vet', '-tags', GO_BUILD_TAG, './...'],
  // Runs every Go scenario once; the Go test timeout is the overall bound.
  goTestArgv = (go = DEFAULT_GO, timeout = DEFAULT_TIMEOUT) => [
    go,
    'test',
    '-tags',
    GO_BUILD_TAG,
    '-count=1',
    '-timeout',
    timeout,
    './...'
  ]
