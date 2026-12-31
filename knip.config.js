export default {
  entry: [
    '**/run.js',
    '**/runner.js',
    '**/prepare.js',
    '**/migrate.js',
    '**/seed.js',
    '**/up.js',
    '**/stop.js',
    '**/*.test.js',
    'mariadb/sqllogictest/sltRun.js',
    'mariadb/tool/mariadbConvert.js',
    'mariadb/tool/mariadbErrSync.js',
    'mariadb/tool/mariadbRustGen.js',
    'mariadb/tool/mtrRun.js',
    'oracle/tool/oraErrSync.js',
    'pg/app/postgrest/suite.js',
    'pg/app/umami/suite.js',
    'pg/app/umami/lib/clickhouse.js',
    'pg/app/umami/lib/kafka.js',
    'pg/app/umami/lib/redis.js',
    'pg/pgadmin_e2e/pgadmin_live.js',
    'pg/tool/pgConvert.js',
    'pg/tool/pgErrSync.js',
    'pg/tool/pgRustGen.js',
    'valkey/app/bullmq/suite.js',
    'valkey/tool/valkeyCmdSync.js',
    'valkey/tool/valkeyConvert.js'
  ],
  ignoreDependencies: ['@1-/mdt'],
  rules: {
    duplicates: 'off'
  }
}
