// Disabled Redis adapter for the PostgreSQL-only Umami query suite.
//
// Redis is an optional cache and ClickHouse session-claim backend, not part of
// the PostgreSQL query path. Keeping `enabled` false makes the absence
// explicit, and any accidental client call fails closed instead of silently
// returning fake results.

const unavailable = (name) => () => {
    throw new Error(`Redis backend is disabled; ${name} is unavailable`)
  },
  disabled = {
    enabled: false,
    client: {
      isConnected: false,
      connect: unavailable('client.connect'),
      get: unavailable('client.get'),
      set: unavailable('client.set'),
      del: unavailable('client.del'),
      incr: unavailable('client.incr'),
      expire: unavailable('client.expire'),
      rateLimit: unavailable('client.rateLimit'),
      fetch: unavailable('client.fetch'),
      remove: unavailable('client.remove'),
      client: {
        get: unavailable('client.client.get'),
        set: unavailable('client.client.set'),
        del: unavailable('client.client.del')
      }
    }
  }

export default disabled
