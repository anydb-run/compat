# MariaDB sqllogictest 语料

本地启动需要支持 MariaDB 监听的 `anydbd`。用 `--config` 或 `ANYDB_CONFIG` 指定独立的测试配置目录，目录中须有 `node.nt`。

本目录用 MariaDB 线协议直连活跃 `anydbd:3306`，复用 `compat/pg/sqllogictest/slt.js`
的 `.slt` 解析与结果比较，只在本目录保留 MariaDB 生命周期与结果适配。

## 运行

```sh
cd compat
bun mariadb/sqllogictest/sltRun.js --dsn 'mysql://anydb:secret@127.0.0.1:3306/sqllogictest'
```

默认模式会构建并启动 `anydbd`，`--dsn` 指向已有服务。每次运行先重建
`sqllogictest` 数据库，保证连续两次结果一致。

## 语料

`suite/` 覆盖隐式类型转换、`UNSIGNED` 算术、`NULL` 排序、三值逻辑、字符串比较与
显式校对（`COLLATE utf8mb4_bin`）、聚合与 `HAVING`、`JOIN`、子查询、日期、JSON
与 `LIMIT/OFFSET`。

## 上游语料

`upstreamParse.test.js` 以清单覆盖 `ref/suite/sqllogictest_rs/tests/**/*.slt` 的全部
21 个文件：共享语法能表达的逐文件解析，依赖 `system`、`echo`、`let`、`copy`、
`control resultmode`、`retry/backoff` 或含空行多行错误块的上游 harness 语义文件显式
列为 harness-only 并要求解析器拒绝，不伪装成语义通过。新增或改名文件会让清单校验失败。
检出目录不在默认位置时，用 `MARIADB_SLT_UPSTREAM` 指向 `sqllogictest_rs` 根目录。
