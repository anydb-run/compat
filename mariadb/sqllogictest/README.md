# MariaDB sqllogictest 语料

本目录用 MariaDB 线协议直连活跃 `anydbd:3306`，复用 `compat/pg/sqllogictest/slt.js`
的 `.slt` 解析与结果比较，只在本目录保留 MariaDB 生命周期与结果适配。

## 运行

```sh
cd compat
bun mariadb/sqllogictest/sltRun.js --dsn 'mysql://anydb:secret@127.0.0.1:3306/sqllogictest'
```

默认模式会构建并启动 `anydbd-mock`，`--dsn` 指向已有服务。每次运行先重建
`sqllogictest` 数据库，保证连续两次结果一致。

## 语料

`suite/` 覆盖隐式类型转换、`UNSIGNED` 算术、`NULL` 排序、三值逻辑、字符串比较、
聚合与 `HAVING`、`JOIN`、子查询、日期、JSON 与 `LIMIT/OFFSET`。

## 上游语料

`upstreamParse.test.js` 只验证 `ref/suite/sqllogictest_rs` 中可按 SQL 记录解析的文件；
依赖 `control resultmode`、`system`、`include` 子目录等上游 harness 语义的文件在测试中
显式列为 harness-only，不伪装成语义通过。
