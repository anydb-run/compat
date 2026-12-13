// MySQL wire adapter for the shared sqllogictest record loop.
//
// The MariaDB runner needs the same `{ rows, count, error }` shape the
// PostgreSQL runner consumes, while the wire client reports an ERR packet with
// both a numeric errno and a SQLSTATE. sqllogictest matches the SQLSTATE, so
// the adapter exposes it as `code`.

import { mysqlConnect } from '../tool/mysqlWire.js'

// Converts one wire result into the record-runner result shape.
export const sltResult = (out) => {
  if (out?.error) {
    const error = new Error(out.error.message)
    error.code = out.error.sqlstate
    error.errno = out.error.code
    error.sqlstate = out.error.sqlstate
    return { rows: [], count: 0, columns: [], error }
  }
  const rows = (out?.rows ?? []).map((row) =>
    row.map((value) => (value === null ? 'NULL' : value))
  )
  return {
    rows,
    count: out?.affected ?? 0,
    columns: out?.columns ?? [],
    error: null
  }
}

// Connects and returns a record-oriented connection.
export const sltConnect = async (cfg) => {
  const conn = await mysqlConnect(cfg)
  return {
    raw: conn,
    query: async (sql) => sltResult(await conn.query(sql)),
    close: () => conn.close()
  }
}
