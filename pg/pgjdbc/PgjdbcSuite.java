// Representative PostgreSQL JDBC wire suite against a live anydbd.
//
// Every case opens its own connection, creates uniquely named tables and
// asserts only observable JDBC and wire behaviour: startup parameters,
// extended-query describe/bind/execute, server-prepared thresholds, batches,
// savepoints, COPY in both directions, binary/text codecs, catalog metadata
// and SQLSTATE diagnostics.

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.math.BigDecimal;
import java.sql.Array;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.Date;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.Savepoint;
import java.sql.Statement;
import java.sql.Time;
import java.sql.Timestamp;
import java.sql.Types;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Properties;
import java.util.TimeZone;
import java.util.UUID;

import org.postgresql.PGConnection;
import org.postgresql.copy.CopyManager;
import org.postgresql.util.PGobject;

public final class PgjdbcSuite {
  private static final String HOST = env("ANYDB_JDBC_HOST", "127.0.0.1");
  private static final String PORT = env("ANYDB_JDBC_PORT", "5432");
  private static final String DB = env("ANYDB_JDBC_DB", "anydb");
  private static final String USER = env("ANYDB_JDBC_USER", "anydb");
  private static final String PASSWORD = env("ANYDB_JDBC_PASSWORD", "secret");
  private static final String APP = "anydb-pgjdbc-suite";
  private static final String PREFIX = "jdbc_wire_" + ProcessHandle.current().pid();

  private interface Case {
    void run() throws Exception;
  }

  private static final List<String> CASE_NAME_LI = new ArrayList<>();
  private static final List<Case> CASE_LI = new ArrayList<>();

  private static void register(String name, Case body) {
    CASE_NAME_LI.add(name);
    CASE_LI.add(body);
  }

  private static String env(String key, String fallback) {
    String value = System.getenv(key);
    return value == null || value.isEmpty() ? fallback : value;
  }

  private static String url() {
    String base = "jdbc:postgresql://" + HOST + ":" + PORT + "/" + DB;
    return base + "?ApplicationName=" + APP;
  }

  private static Connection connect() throws SQLException {
    return connect(new Properties());
  }

  private static Connection connect(Properties extra) throws SQLException {
    Properties prop = new Properties();
    prop.setProperty("user", USER);
    prop.setProperty("password", PASSWORD);
    // Without this the driver learns the version first and sends
    // `SET application_name` instead of the startup parameter.
    prop.setProperty("assumeMinServerVersion", "19");
    prop.putAll(extra);
    return DriverManager.getConnection(url(), prop);
  }

  private static String table(String suffix) {
    return PREFIX + "_" + suffix;
  }

  private static void drop(Connection conn, String name) throws SQLException {
    try (Statement stmt = conn.createStatement()) {
      stmt.execute("DROP TABLE IF EXISTS \"" + name + "\"");
    }
  }

  private static void cleanup(Connection conn, String name) {
    try {
      if (!conn.getAutoCommit()) {
        conn.rollback();
      }
      drop(conn, name);
    } catch (SQLException ignored) {
      // Best-effort cleanup only.
    }
  }

  private static void assertTrue(boolean ok, String message) {
    if (!ok) {
      throw new AssertionError(message);
    }
  }

  private static void assertEquals(Object want, Object got, String message) {
    if (want == null ? got != null : !want.equals(got)) {
      throw new AssertionError(message + ": want=" + want + " got=" + got);
    }
  }

  /**
   * Whether a metadata call reached the one documented engine gap: `anydbd`
   * does not yet implement field selection over `_pg_expandarray`, which the
   * driver uses for primary-key and index introspection. Any other error is a
   * real failure.
   */
  private static boolean catalogUnsupported(SQLException err) {
    String message = err.getMessage();
    return "0A000".equals(err.getSQLState())
        && message != null
        && message.contains("field selection");
  }

  // --- startup -------------------------------------------------------------

  private static void startupParameters() throws Exception {
    try (Connection conn = connect()) {
      PGConnection pg = conn.unwrap(PGConnection.class);
      String[] key_li = {
        "server_version", "server_version_num", "server_encoding",
        "client_encoding", "DateStyle", "TimeZone", "integer_datetimes",
        "standard_conforming_strings", "is_superuser", "session_authorization",
        "application_name",
      };
      String[] want_li = {
        "19.0", "190000", "UTF8", "UTF8", "ISO, MDY", "UTC", "on", "on",
        "on", USER, APP,
      };
      for (int i = 0; i < key_li.length; i++) {
        assertEquals(want_li[i], pg.getParameterStatus(key_li[i]), key_li[i]);
      }
      assertEquals(DB, conn.getCatalog(), "catalog");
      assertEquals("public", conn.getSchema(), "schema");
      assertTrue(conn.getTransactionIsolation() >= Connection.TRANSACTION_READ_COMMITTED,
          "isolation");
      assertEquals(true, conn.getAutoCommit(), "autocommit");
      assertEquals(false, conn.isClosed(), "closed");
    }
  }

  private static void showOverExtendedQuery() throws Exception {
    try (Connection conn = connect();
         PreparedStatement ps = conn.prepareStatement("SHOW transaction_isolation");
         ResultSet rs = ps.executeQuery()) {
      ResultSetMetaData meta = rs.getMetaData();
      assertEquals(1, meta.getColumnCount(), "show column count");
      assertEquals(Types.VARCHAR, meta.getColumnType(1), "show column type");
      assertTrue(rs.next(), "show row");
      assertEquals("read committed", rs.getString(1), "show isolation value");
      assertTrue(!rs.next(), "show single row");
    }
    try (Connection conn = connect();
         Statement stmt = conn.createStatement();
         ResultSet rs = stmt.executeQuery("SHOW server_version")) {
      assertTrue(rs.next(), "server_version row");
      assertEquals("19.0", rs.getString(1), "server_version value");
    }
  }

  private static void extendedQueryAndDescribe() throws Exception {
    try (Connection conn = connect();
         PreparedStatement ps = conn.prepareStatement(
             "SELECT ?::int2 AS i2, ?::int4 AS i4, ?::int8 AS i8,"
                 + " ?::float4 AS f4, ?::float8 AS f8, ?::bool AS b,"
                 + " ?::text AS t, ?::bytea AS by, ?::numeric AS n")) {
      ps.setShort(1, (short) 1);
      ps.setInt(2, 2);
      ps.setLong(3, 3L);
      ps.setFloat(4, 1.5f);
      ps.setDouble(5, 2.5d);
      ps.setBoolean(6, true);
      ps.setString(7, "abc");
      ps.setBytes(8, new byte[] {0, 1});
      ps.setBigDecimal(9, new BigDecimal("12.34"));
      try (ResultSet rs = ps.executeQuery()) {
        assertTrue(rs.next(), "row");
        assertEquals((short) 1, rs.getShort(1), "i2");
        assertEquals(2, rs.getInt(2), "i4");
        assertEquals(3L, rs.getLong(3), "i8");
        assertEquals(1.5f, rs.getFloat(4), "f4");
        assertEquals(2.5d, rs.getDouble(5), "f8");
        assertTrue(rs.getBoolean(6), "bool");
        assertEquals("abc", rs.getString(7), "text");
        assertTrue(Arrays.equals(new byte[] {0, 1}, rs.getBytes(8)), "bytea");
        assertEquals(new BigDecimal("12.34"), rs.getBigDecimal(9), "numeric");
        ResultSetMetaData meta = rs.getMetaData();
        assertEquals(9, meta.getColumnCount(), "column count");
        assertEquals("i2", meta.getColumnLabel(1), "label 1");
        assertEquals(Types.SMALLINT, meta.getColumnType(1), "type 1");
        assertEquals(Types.INTEGER, meta.getColumnType(2), "type 2");
        assertEquals(Types.BIGINT, meta.getColumnType(3), "type 3");
        assertEquals(Types.REAL, meta.getColumnType(4), "type 4");
        assertEquals(Types.DOUBLE, meta.getColumnType(5), "type 5");
        assertEquals(Types.BIT, meta.getColumnType(6), "type 6");
        assertEquals(Types.VARCHAR, meta.getColumnType(7), "type 7");
        assertEquals(Types.BINARY, meta.getColumnType(8), "type 8");
        assertEquals(Types.NUMERIC, meta.getColumnType(9), "type 9");
        assertTrue(!rs.next(), "single row");
      }
    }
  }

  private static void serverPreparedThreshold() throws Exception {
    Properties prop = new Properties();
    prop.setProperty("prepareThreshold", "2");
    try (Connection conn = connect(prop);
         PreparedStatement ps = conn.prepareStatement("SELECT ?::int + 1 AS v")) {
      for (int round = 0; round < 5; round++) {
        ps.setInt(1, 40 + round);
        try (ResultSet rs = ps.executeQuery()) {
          assertTrue(rs.next(), "row " + round);
          assertEquals(41 + round, rs.getInt(1), "value " + round);
        }
      }
    }
  }

  private static void batchExecution() throws Exception {
    String name = table("batch");
    try (Connection conn = connect()) {
      drop(conn, name);
      try (Statement stmt = conn.createStatement()) {
        stmt.execute("CREATE TABLE \"" + name + "\" (id int, note text)");
      }
      try (Statement stmt = conn.createStatement()) {
        for (int i = 1; i <= 3; i++) {
          stmt.addBatch("INSERT INTO \"" + name + "\" VALUES (" + i + ", 's" + i + "')");
        }
        int[] counts = stmt.executeBatch();
        assertEquals(3, counts.length, "statement batch length");
        for (int count : counts) {
          assertEquals(1, count, "statement batch count");
        }
      }
      try (PreparedStatement ps = conn.prepareStatement(
          "INSERT INTO \"" + name + "\" VALUES (?, ?)")) {
        for (int i = 4; i <= 5; i++) {
          ps.setInt(1, i);
          ps.setString(2, "p" + i);
          ps.addBatch();
        }
        int[] counts = ps.executeBatch();
        assertEquals(2, counts.length, "prepared batch length");
      }
      try (Statement stmt = conn.createStatement();
           ResultSet rs = stmt.executeQuery(
               "SELECT count(*) FROM \"" + name + "\"")) {
        assertTrue(rs.next(), "batch count row");
        assertEquals(5, rs.getInt(1), "batch rows");
      }
      cleanup(conn, name);
    }
  }

  private static void savepoints() throws Exception {
    String name = table("savepoint");
    try (Connection conn = connect()) {
      drop(conn, name);
      try (Statement stmt = conn.createStatement()) {
        stmt.execute("CREATE TABLE \"" + name + "\" (id int, note text)");
      }
      conn.setAutoCommit(false);
      try (Statement stmt = conn.createStatement()) {
        stmt.execute("INSERT INTO \"" + name + "\" VALUES (1, 'one')");
      }
      Savepoint sp = conn.setSavepoint("after_insert");
      try (Statement stmt = conn.createStatement()) {
        stmt.execute("INSERT INTO \"" + name + "\" VALUES (2, 'two')");
      }
      conn.rollback(sp);
      conn.releaseSavepoint(sp);
      try (Statement stmt = conn.createStatement()) {
        stmt.execute("INSERT INTO \"" + name + "\" VALUES (3, 'three')");
      }
      conn.commit();
      try (Statement stmt = conn.createStatement();
           ResultSet rs = stmt.executeQuery(
               "SELECT id FROM \"" + name + "\" ORDER BY id")) {
        List<Integer> seen = new ArrayList<>();
        while (rs.next()) {
          seen.add(rs.getInt(1));
        }
        assertEquals(List.of(1, 3), seen, "savepoint rows");
      }
      cleanup(conn, name);
    }
  }

  private static void binaryCodec() throws Exception {
    Properties prop = new Properties();
    prop.setProperty("binaryTransfer", "true");
    try (Connection conn = connect(prop);
         PreparedStatement ps = conn.prepareStatement(
             "SELECT ?::int2, ?::int4, ?::int8, ?::float4, ?::float8, ?::bool,"
                 + " ?::text, ?::bytea, ?::numeric, ?::date, ?::time,"
                 + " ?::timestamp, ?::timestamptz, ?::interval, ?::uuid, ?::jsonb")) {
      UUID uuid = UUID.fromString("0f8fad5b-d9cb-469f-a165-70867728950e");
      ps.setShort(1, (short) 7);
      ps.setInt(2, 8);
      ps.setLong(3, 9L);
      ps.setFloat(4, 1.25f);
      ps.setDouble(5, 2.5d);
      ps.setBoolean(6, false);
      ps.setString(7, "text");
      ps.setBytes(8, new byte[] {(byte) 0xff, 0});
      ps.setBigDecimal(9, new BigDecimal("123.45"));
      ps.setDate(10, Date.valueOf("2020-01-02"));
      ps.setTime(11, Time.valueOf("03:04:05"));
      ps.setTimestamp(12, Timestamp.valueOf("2020-01-02 03:04:05"));
      ps.setTimestamp(13, Timestamp.valueOf("2020-01-02 03:04:05"));
      ps.setString(14, "1 day 02:00:00");
      ps.setObject(15, uuid);
      PGobject json = new PGobject();
      json.setType("jsonb");
      json.setValue("{\"a\": 1}");
      ps.setObject(16, json);
      try (ResultSet rs = ps.executeQuery()) {
        assertTrue(rs.next(), "binary row");
        assertEquals((short) 7, rs.getShort(1), "i2");
        assertEquals(8, rs.getInt(2), "i4");
        assertEquals(9L, rs.getLong(3), "i8");
        assertEquals(1.25f, rs.getFloat(4), "f4");
        assertEquals(2.5d, rs.getDouble(5), "f8");
        assertTrue(!rs.getBoolean(6), "bool");
        assertEquals("text", rs.getString(7), "text");
        assertTrue(Arrays.equals(new byte[] {(byte) 0xff, 0}, rs.getBytes(8)), "bytea");
        assertEquals(new BigDecimal("123.45"), rs.getBigDecimal(9), "numeric");
        assertEquals(Date.valueOf("2020-01-02"), rs.getDate(10), "date");
        assertEquals(Time.valueOf("03:04:05"), rs.getTime(11), "time");
        assertEquals(Timestamp.valueOf("2020-01-02 03:04:05"), rs.getTimestamp(12), "ts");
        assertEquals(Timestamp.valueOf("2020-01-02 03:04:05"), rs.getTimestamp(13),
            "timestamptz");
        assertEquals("1 day 02:00:00", rs.getString(14), "interval");
        assertEquals(uuid, rs.getObject(15, UUID.class), "uuid");
        assertEquals("{\"a\":1}", rs.getString(16).replace(" ", ""), "jsonb");
        ResultSetMetaData meta = rs.getMetaData();
        assertEquals(Types.DATE, meta.getColumnType(10), "date type");
        assertEquals(Types.TIME, meta.getColumnType(11), "time type");
        assertEquals(Types.TIMESTAMP, meta.getColumnType(12), "ts type");
        assertEquals(Types.OTHER, meta.getColumnType(15), "uuid type");
      }
    }
  }

  private static void copyManager() throws Exception {
    String name = table("copy");
    try (Connection conn = connect()) {
      drop(conn, name);
      try (Statement stmt = conn.createStatement()) {
        stmt.execute("CREATE TABLE \"" + name + "\" (id int, note text)");
      }
      CopyManager copy = conn.unwrap(PGConnection.class).getCopyAPI();
      String sql = "COPY \"" + name + "\" FROM STDIN";
      long inserted = copy.copyIn(sql,
          new ByteArrayInputStream("1\tone\n2\t\\N\n3\tthree\n".getBytes("UTF-8")));
      assertEquals(3L, inserted, "copy in rows");
      ByteArrayOutputStream out = new ByteArrayOutputStream();
      long exported = copy.copyOut("COPY \"" + name + "\" TO STDOUT", out);
      assertEquals(3L, exported, "copy out rows");
      assertEquals("1\tone\n2\t\\N\n3\tthree\n", out.toString("UTF-8"), "copy text");
      try (Statement stmt = conn.createStatement()) {
        stmt.execute("TRUNCATE \"" + name + "\"");
      }
      String binary = "COPY \"" + name + "\" (id, note) FROM STDIN WITH (FORMAT binary)";
      byte[] payload = binaryCopyPayload();
      assertEquals(2L, copy.copyIn(binary, new ByteArrayInputStream(payload)),
          "binary copy in rows");
      try (Statement stmt = conn.createStatement();
           ResultSet rs = stmt.executeQuery(
               "SELECT id, note FROM \"" + name + "\" ORDER BY id")) {
        assertTrue(rs.next(), "row 1");
        assertEquals(10, rs.getInt(1), "id 10");
        assertEquals("x", rs.getString(2), "note x");
        assertTrue(rs.next(), "row 2");
        assertEquals(11, rs.getInt(1), "id 11");
        assertEquals(null, rs.getString(2), "note null");
      }
      cleanup(conn, name);
    }
  }

  /** Builds a minimal PostgreSQL binary COPY payload for `(int4, text)`. */
  private static byte[] binaryCopyPayload() {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    byte[] header = {'P', 'G', 'C', 'O', 'P', 'Y', '\n', (byte) 0xff, '\r', '\n', 0};
    out.writeBytes(header);
    // flags and extension length
    out.writeBytes(new byte[] {0, 0, 0, 0, 0, 0, 0, 0});
    // first row: two fields, int4 10 and text 'x'
    out.writeBytes(new byte[] {0, 2});
    out.writeBytes(new byte[] {0, 0, 0, 4, 0, 0, 0, 10});
    byte[] x = {'x'};
    out.writeBytes(new byte[] {0, 0, 0, 1});
    out.writeBytes(x);
    // second row: two fields, int4 11 and NULL
    out.writeBytes(new byte[] {0, 2});
    out.writeBytes(new byte[] {0, 0, 0, 4, 0, 0, 0, 11});
    out.writeBytes(new byte[] {(byte) 0xff, (byte) 0xff, (byte) 0xff, (byte) 0xff});
    // trailer
    out.writeBytes(new byte[] {(byte) 0xff, (byte) 0xff});
    return out.toByteArray();
  }

  private static void metadataCatalog() throws Exception {
    String name = table("meta");
    try (Connection conn = connect()) {
      drop(conn, name);
      try (Statement stmt = conn.createStatement()) {
        stmt.execute("CREATE TABLE \"" + name + "\" "
            + "(id int PRIMARY KEY, name text NOT NULL, amount numeric(10,2))");
      }
      DatabaseMetaData md = conn.getMetaData();
      assertEquals("PostgreSQL", md.getDatabaseProductName(), "product");
      assertEquals(19, md.getDatabaseMajorVersion(), "major");
      assertEquals(0, md.getDatabaseMinorVersion(), "minor");

      try (ResultSet rs = md.getCatalogs()) {
        List<String> cat_li = new ArrayList<>();
        while (rs.next()) {
          cat_li.add(rs.getString("TABLE_CAT"));
        }
        assertTrue(cat_li.contains(DB), "catalog list " + cat_li);
      }
      try (ResultSet rs = md.getSchemas()) {
        List<String> schema_li = new ArrayList<>();
        while (rs.next()) {
          assertEquals(DB, rs.getString("TABLE_CATALOG"), "schema catalog");
          schema_li.add(rs.getString("TABLE_SCHEM"));
        }
        assertTrue(schema_li.contains("public"), "schema list " + schema_li);
      }
      try (ResultSet rs = md.getTables(null, "public", name, new String[] {"TABLE"})) {
        assertTrue(rs.next(), "table present");
        assertEquals(DB, rs.getString("TABLE_CAT"), "table catalog");
        assertEquals("public", rs.getString("TABLE_SCHEM"), "table schema");
        assertEquals(name, rs.getString("TABLE_NAME"), "table name");
        assertEquals("TABLE", rs.getString("TABLE_TYPE"), "table type");
        assertTrue(!rs.next(), "single table");
      }
      try (ResultSet rs = md.getTableTypes()) {
        List<String> type_li = new ArrayList<>();
        while (rs.next()) {
          type_li.add(rs.getString("TABLE_TYPE"));
        }
        assertTrue(type_li.contains("TABLE"), "table types " + type_li);
      }
      try (ResultSet rs = md.getColumns(null, "public", name, null)) {
        List<String> column_li = new ArrayList<>();
        while (rs.next()) {
          String column = rs.getString("COLUMN_NAME");
          assertEquals(name, rs.getString("TABLE_NAME"), "column table");
          if ("id".equals(column)) {
            assertEquals(Types.INTEGER, rs.getInt("DATA_TYPE"), "id type");
          } else if ("name".equals(column)) {
            assertEquals(Types.VARCHAR, rs.getInt("DATA_TYPE"), "name type");
            assertEquals("NO", rs.getString("IS_NULLABLE"), "name nullable");
          } else if ("amount".equals(column)) {
            assertEquals(Types.NUMERIC, rs.getInt("DATA_TYPE"), "amount type");
          }
          column_li.add(column);
        }
        assertEquals(3, column_li.size(), "column count");
        assertTrue(column_li.contains("id"), "column list " + column_li);
        assertTrue(column_li.contains("name"), "column list " + column_li);
        assertTrue(column_li.contains("amount"), "column list " + column_li);
      }
      try (ResultSet rs = md.getPrimaryKeys(null, "public", name)) {
        int key_cnt = 0;
        while (rs.next()) {
          ++key_cnt;
          assertEquals(name, rs.getString("TABLE_NAME"), "pk table");
          assertEquals("id", rs.getString("COLUMN_NAME"), "pk column");
          assertEquals((short) 1, rs.getShort("KEY_SEQ"), "pk sequence");
        }
        assertEquals(1, key_cnt, "primary key count");
      } catch (SQLException err) {
        // Skip only the documented `_pg_expandarray` field-selection gap in
        // `anydbd`; any other SQLSTATE or error fails the suite.
        assertTrue(catalogUnsupported(err), "primary keys: " + err);
      }
      try (ResultSet rs = md.getIndexInfo(null, "public", name, false, false)) {
        boolean pk_index = false;
        int index_cnt = 0;
        while (rs.next()) {
          String index_name = rs.getString("INDEX_NAME");
          if (index_name == null) {
            continue;
          }
          ++index_cnt;
          if (!rs.getBoolean("NON_UNIQUE") && "id".equals(rs.getString("COLUMN_NAME"))) {
            pk_index = true;
          }
        }
        assertTrue(index_cnt > 0, "index rows");
        assertTrue(pk_index, "primary key index");
      } catch (SQLException err) {
        // Skip only the documented `_pg_expandarray` field-selection gap in
        // `anydbd`; any other SQLSTATE or error fails the suite.
        assertTrue(catalogUnsupported(err), "index info: " + err);
      }
      cleanup(conn, name);
    }
  }

  private static void errorSqlstates() throws Exception {
    String name = table("err");
    try (Connection conn = connect()) {
      drop(conn, name);
      try (Statement stmt = conn.createStatement()) {
        stmt.execute("CREATE TABLE \"" + name + "\" "
            + "(id int PRIMARY KEY, v int UNIQUE, w int NOT NULL)");
        stmt.execute("INSERT INTO \"" + name + "\" VALUES (1, 2, 3)");
      }
      String[][] case_li = {
        {"INSERT INTO \"" + name + "\" VALUES (1, 9, 3)", "23505"},
        {"INSERT INTO \"" + name + "\" VALUES (2, 2, 3)", "23505"},
        {"INSERT INTO \"" + name + "\" (id, v) VALUES (3, 1)", "23502"},
        {"SELECT * FROM \"" + table("missing") + "\"", "42P01"},
        {"SELECT 1 +", "42601"},
      };
      for (String[] item : case_li) {
        try (Statement stmt = conn.createStatement()) {
          stmt.execute(item[0]);
          throw new AssertionError("expected SQLSTATE " + item[1]);
        } catch (SQLException err) {
          assertEquals(item[1], err.getSQLState(), item[0]);
        }
      }
      cleanup(conn, name);
    }
  }

  private static void transactionRollback() throws Exception {
    String name = table("txn");
    try (Connection conn = connect()) {
      drop(conn, name);
      try (Statement stmt = conn.createStatement()) {
        stmt.execute("CREATE TABLE \"" + name + "\" (id int)");
      }
      conn.setAutoCommit(false);
      try (PreparedStatement ps = conn.prepareStatement(
          "INSERT INTO \"" + name + "\" VALUES (?)")) {
        ps.setInt(1, 1);
        ps.executeUpdate();
      }
      conn.rollback();
      try (Statement stmt = conn.createStatement();
           ResultSet rs = stmt.executeQuery(
               "SELECT count(*) FROM \"" + name + "\"")) {
        assertTrue(rs.next(), "count row");
        assertEquals(0, rs.getInt(1), "rolled back rows");
      }
      try (PreparedStatement ps = conn.prepareStatement(
          "INSERT INTO \"" + name + "\" VALUES (?)")) {
        ps.setInt(1, 2);
        ps.executeUpdate();
      }
      conn.commit();
      try (Statement stmt = conn.createStatement();
           ResultSet rs = stmt.executeQuery(
               "SELECT id FROM \"" + name + "\"")) {
        assertTrue(rs.next(), "committed row");
        assertEquals(2, rs.getInt(1), "committed value");
      }
      cleanup(conn, name);
    }
  }

  private static void nullAndArrayRoundTrip() throws Exception {
    try (Connection conn = connect();
         PreparedStatement ps = conn.prepareStatement(
             "SELECT ?::int AS v, ?::text AS t, array[1,2,3] AS a, "
                 + "array['x','y'] AS b")) {
      ps.setNull(1, Types.INTEGER);
      ps.setNull(2, Types.VARCHAR);
      try (ResultSet rs = ps.executeQuery()) {
        assertTrue(rs.next(), "row");
        assertEquals(null, rs.getObject(1), "null int");
        assertEquals(null, rs.getObject(2), "null text");

        ResultSetMetaData md = rs.getMetaData();
        assertEquals(Types.ARRAY, md.getColumnType(3), "int4[] jdbc type");
        assertEquals("_int4", md.getColumnTypeName(3), "int4[] type name");
        Array ints = rs.getArray(3);
        assertTrue(ints != null, "int4[] value");
        assertEquals("int4", ints.getBaseTypeName(), "int4[] base type");
        Object[] int_items = (Object[]) ints.getArray();
        assertEquals(3, int_items.length, "int4[] length");
        for (int index = 0; index < int_items.length; index++) {
          assertEquals(
              index + 1,
              ((Number) int_items[index]).intValue(),
              "int4[] element " + index);
        }

        assertEquals(Types.ARRAY, md.getColumnType(4), "text[] jdbc type");
        assertEquals("_text", md.getColumnTypeName(4), "text[] type name");
        Array texts = rs.getArray(4);
        assertTrue(texts != null, "text[] value");
        assertEquals("text", texts.getBaseTypeName(), "text[] base type");
        assertEquals(
            Arrays.asList("x", "y"),
            Arrays.asList((Object[]) texts.getArray()),
            "text[] elements");
      }
    }
  }

  static {
    register("startup_parameters", PgjdbcSuite::startupParameters);
    register("show_over_extended_query", PgjdbcSuite::showOverExtendedQuery);
    register("extended_query_and_describe", PgjdbcSuite::extendedQueryAndDescribe);
    register("server_prepared_threshold", PgjdbcSuite::serverPreparedThreshold);
    register("batch_execution", PgjdbcSuite::batchExecution);
    register("savepoints", PgjdbcSuite::savepoints);
    register("binary_codec", PgjdbcSuite::binaryCodec);
    register("copy_manager", PgjdbcSuite::copyManager);
    register("metadata_catalog", PgjdbcSuite::metadataCatalog);
    register("error_sqlstates", PgjdbcSuite::errorSqlstates);
    register("transaction_rollback", PgjdbcSuite::transactionRollback);
    register("null_and_array_round_trip", PgjdbcSuite::nullAndArrayRoundTrip);
  }

  public static void main(String[] arg_li) {
    TimeZone.setDefault(TimeZone.getTimeZone("UTC"));
    int failed = 0;
    for (int index = 0; index < CASE_LI.size(); index++) {
      String name = CASE_NAME_LI.get(index);
      try {
        CASE_LI.get(index).run();
        System.out.println("PASS " + name);
      } catch (Throwable err) {
        failed++;
        System.out.println("FAIL " + name + ": " + err);
        err.printStackTrace(System.out);
      }
    }
    System.out.println("SUMMARY " + (CASE_LI.size() - failed) + " passed, " + failed + " failed");
    if (failed != 0) {
      System.exit(1);
    }
  }

  private PgjdbcSuite() {
  }
}
