// Disabled ClickHouse adapter for the PostgreSQL-only Umami query suite.
//
// Every upstream query imports `@/lib/clickhouse`, but this suite never sets
// CLICKHOUSE_URL, so `runQuery` always takes the PostgreSQL path. Keeping the
// import resolvable without shipping a ClickHouse client makes the absence of
// the service explicit: any accidental call fails loudly instead of reaching a
// fake table.

const unavailable =
    (name) =>
    () => {
      throw new Error(`ClickHouse backend is disabled; ${name} is unavailable`)
    },
  disabled = {
    enabled: false,
    client: undefined,
    log: () => {},
    connect: async () => undefined,
    getDateStringSQL: unavailable('getDateStringSQL'),
    getDateSQL: unavailable('getDateSQL'),
    getSearchSQL: unavailable('getSearchSQL'),
    getFilterQuery: unavailable('getFilterQuery'),
    getPropertyFilterQuery: unavailable('getPropertyFilterQuery'),
    getUTCString: unavailable('getUTCString'),
    parseFilters: unavailable('parseFilters'),
    pagedRawQuery: unavailable('pagedRawQuery'),
    findUnique: unavailable('findUnique'),
    findFirst: unavailable('findFirst'),
    rawQuery: unavailable('rawQuery'),
    insert: unavailable('insert')
  }

export default disabled
