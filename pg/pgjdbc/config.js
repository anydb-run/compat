// Pure CLI configuration helpers for the pgjdbc wire suite.

import { join } from 'node:path'

export const JAR_VERSION = '42.7.15',
  JAR_NAME = 'postgresql-' + JAR_VERSION + '.jar',
  // Published artifact of REL42.7.15 on Maven Central.
  JAR_SHA256 =
    '9776fca62dfc84f312d5c1aff9791f6f3cf56d518a8eca4a3a8dca7a95ef8881',
  JAR_URL =
    'https://repo1.maven.org/maven2/org/postgresql/postgresql/' +
    JAR_VERSION +
    '/' +
    JAR_NAME,
  SUITE_CLASS = 'PgjdbcSuite',
  // JDBC connection URL used by the suite.
  jdbcUrl = (host, port, db) =>
    'jdbc:postgresql://' + host + ':' + port + '/' + db,
  // Environment handed to the Java process.
  jdbcEnv = (host, port, db, user, password) => ({
    ANYDB_JDBC_HOST: host,
    ANYDB_JDBC_PORT: port,
    ANYDB_JDBC_DB: db,
    ANYDB_JDBC_USER: user,
    ANYDB_JDBC_PASSWORD: password
  }),
  // Ordered jar search path: explicit flags, environment, local cache, then a
  // driver built from the reference checkout.
  jarCandidateList = (dir, repo_root, explicit_li = []) => [
    ...explicit_li,
    join(dir, 'lib', JAR_NAME),
    join(
      repo_root,
      'ref',
      'eco',
      'app',
      'pgjdbc',
      'pgjdbc',
      'build',
      'libs',
      JAR_NAME
    )
  ]
