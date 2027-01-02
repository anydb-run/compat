// Pure CLI configuration helpers for the pgjdbc wire suite.

import { join } from 'node:path'
import {
  DEFAULT_DB,
  DEFAULT_USER,
  configResolve as daemonConfigResolve,
  dsnParse,
  optParse
} from '../../lib/daemon.js'

export const parse = (arg_li = Bun.argv.slice(2)) =>
  optParse(
    {
      db: { type: 'string', default: DEFAULT_DB },
      user: { type: 'string', default: DEFAULT_USER },
      // No password default here: the lifecycle resolves --password over
      // ANYDB_PASSWORD over the shared default.
      password: { type: 'string' },
      jar: { type: 'string' },
      java: { type: 'string', default: 'java' }
    },
    arg_li
  )

// Resolves the endpoint and the connection fields handed to the Java suite.
// An external DSN carries its own database, user and password, matching the
// sqllogictest runner.
export const configResolve = (opt, env = process.env) => {
  const cfg = daemonConfigResolve(opt, env),
    fallback_password =
      opt.password ??
      env.ANYDB_PG_PASSWORD ??
      env.ANYDB_POSTGRESQL_PASSWORD ??
      env.ANYDB_INIT_PASSWORD ??
      env.ANYDB_PASSWORD ??
      cfg.password,
    // The caller already resolved the fallbacks, so hand them to dsnParse
    // instead of letting its own defaults shadow --user/--password/--db.
    parsed = cfg.external
      ? dsnParse(cfg.dsn, {
          user: opt.user,
          password: fallback_password,
          database: opt.db
        })
      : null
  return {
    ...cfg,
    user: parsed?.user ?? opt.user,
    password: opt.password ?? parsed?.password ?? fallback_password,
    database: parsed?.database ?? opt.db
  }
}

const JAR_VERSION = '42.7.15'
export const JAR_NAME = 'postgresql-' + JAR_VERSION + '.jar',
  // Published artifact of REL42.7.15 on Maven Central.
  JAR_SHA256 = '9776fca62dfc84f312d5c1aff9791f6f3cf56d518a8eca4a3a8dca7a95ef8881',
  JAR_URL =
    'https://repo1.maven.org/maven2/org/postgresql/postgresql/' + JAR_VERSION + '/' + JAR_NAME,
  SUITE_CLASS = 'PgjdbcSuite',
  // JDBC connection URL used by the suite.
  jdbcUrl = (host, port, db) => 'jdbc:postgresql://' + host + ':' + port + '/' + db,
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
    join(repo_root, 'ref', 'eco', 'app', 'pgjdbc', 'pgjdbc', 'build', 'libs', JAR_NAME)
  ]
