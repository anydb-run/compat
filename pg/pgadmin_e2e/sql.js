// SQL construction shared by the live verifier and the unit tests.
//
// Every identifier and literal is quoted here rather than interpolated by
// callers, so a table name taken from a configuration file cannot change the
// shape of a statement.

export const quoteIdent = (name) => `"${String(name).replaceAll('"', '""')}"`,
  quoteQualified = (name) =>
    String(name)
      .split('.')
      .map((part) => quoteIdent(part))
      .join('.'),
  quoteLiteral = (value) =>
    value === null || value === undefined
      ? 'NULL'
      : `'${String(value).replaceAll("'", "''")}'`,
  // libpq conninfo: backslash and single quote are the only escapes inside a
  // single-quoted value.
  quoteConninfo = (value) =>
    `'${String(value).replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`,
  conninfoBuild = (cfg) => {
    const part_li = [
      `host=${quoteConninfo(cfg.host)}`,
      `port=${cfg.port}`,
      `dbname=${quoteConninfo(cfg.dbname)}`,
      `user=${quoteConninfo(cfg.user)}`,
      `password=${quoteConninfo(cfg.password)}`,
      `sslmode=${cfg.sslmode ?? 'prefer'}`
    ]
    if (cfg.application_name)
      part_li.push(`application_name=${quoteConninfo(cfg.application_name)}`)
    return part_li.join(' ')
  },
  keyTuple = (item_li, render) =>
    item_li.length === 1
      ? render(item_li[0])
      : `(${item_li.map(render).join(', ')})`,
  keyLiteral = (value) => quoteLiteral(value),
  keysetPageSql = (table, pk_li, chunk, cursor_li, column_li) => {
    const order = pk_li.map(quoteIdent).join(', '),
      select = column_li?.length ? column_li.map(quoteIdent).join(', ') : '*'
    let sql = `SELECT ${select} FROM ${quoteQualified(table)}`
    if (cursor_li)
      sql += ` WHERE ${keyTuple(pk_li, quoteIdent)} > ${keyTuple(
        cursor_li,
        keyLiteral
      )}`
    return `${sql} ORDER BY ${order} LIMIT ${Number(chunk)}`
  },
  orderedSelectSql = (table, column_li, pk_li) =>
    `SELECT ${column_li.map(quoteIdent).join(', ')} FROM ${quoteQualified(
      table
    )} ORDER BY ${pk_li.map(quoteIdent).join(', ')}`,
  copyCsvSql = (select_sql) =>
    `COPY (${select_sql}) TO STDOUT WITH (FORMAT csv)`,
  tableColumnsSql = (table) => {
    const qualified = quoteQualified(table)
    return (
      'SELECT a.attname, format_type(a.atttypid, a.atttypmod), ' +
      'a.attgenerated FROM pg_attribute a ' +
      `WHERE a.attrelid = ${quoteLiteral(qualified)}::regclass ` +
      'AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum'
    )
  },
  // `indkey` carries the key column order; return it with every attribute so
  // the caller can order names without `array_position` or `ANY`.
  tablePkSql = (table) => {
    const qualified = quoteQualified(table)
    return (
      'SELECT a.attnum::text, a.attname, i.indkey::text FROM pg_index i ' +
      'JOIN pg_attribute a ON a.attrelid = i.indrelid ' +
      `WHERE i.indrelid = ${quoteLiteral(qualified)}::regclass ` +
      'AND i.indisprimary AND a.attnum > 0 AND NOT a.attisdropped ' +
      'ORDER BY a.attnum'
    )
  },
  tablePkParse = (rows) => {
    if (!rows.length) return []
    const order = (rows[0][2] ?? '')
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map(Number),
      name_by_attnum = new Map(rows.map((row) => [Number(row[0]), row[1]]))
    return order.map((attnum) => name_by_attnum.get(attnum)).filter(Boolean)
  },
  countSql = (table) => `SELECT count(*) FROM ${quoteQualified(table)}`,
  dropSubscriptionSql = (name) =>
    `DROP SUBSCRIPTION IF EXISTS ${quoteIdent(name)}`,
  dropPublicationSql = (name) =>
    `DROP PUBLICATION IF EXISTS ${quoteIdent(name)}`,
  subscriptionRelStateSql = (name) =>
    'SELECT c.relname, r.srsubstate FROM pg_subscription_rel r ' +
    'JOIN pg_class c ON c.oid = r.srrelid ' +
    'JOIN pg_subscription s ON s.oid = r.srsubid ' +
    `WHERE s.subname = ${quoteLiteral(name)} ORDER BY c.relname`,
  subscriptionWorkerSql = (name) =>
    'SELECT pid, relid, worker_type FROM pg_stat_subscription ' +
    `WHERE subname = ${quoteLiteral(name)} ORDER BY pid`

/** Column names exposed by a PG 19 catalog view, in definition order. */
export const viewColumnSql = (view) =>
  'SELECT a.attname FROM pg_attribute a ' +
  `WHERE a.attrelid = ${quoteLiteral('pg_catalog.' + view)}::regclass ` +
  'AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum'
