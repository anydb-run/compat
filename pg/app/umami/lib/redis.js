// Disabled Redis adapter for the PostgreSQL-only Umami query suite.
//
// Redis backs the ClickHouse session-claim path only. Without a PostgreSQL
// caller that needs it, the suite keeps `enabled` false and leaves `client`
// unset so a mistaken access fails during development rather than silently
// returning empty results.

const disabled = {
  enabled: false,
  client: undefined
}

export default disabled
