# SQLancer 随机模糊测试

用确定性有界种子驱动 SQLancer 的 NoREC、TLP（WHERE、聚合、HAVING）与 PQS 三值逻辑差分判定，经 PostgreSQL v3 线协议持续访问运行中的 anydbd，定位崩溃、错误结果与类型推断缺陷。

每个种子生成固定数量的判定用例。用例只通过 psql 执行，普通 SQL 错误会被记录并跳过，不视为失败；判定不一致、连接中断或服务端崩溃会使运行器返回非零。

## 运行

默认先用 `cargo build -p anydb_srv` 重新构建 anydbd，再在 127.0.0.1:5432 启动确定性 mock 实例，随后回放 4 个种子、每个种子 40 个用例：

```sh
bun pg/sqlancer/run.js
```

连接已有外部实例时传入 `--dsn`（或设置 `ANYDB_DSN`），运行器从连接串解析 host 与 port 进行探测，不再构建或启动本地 anydbd：

```sh
bun pg/sqlancer/run.js --dsn "host=10.0.0.5 port=5432 user=anydb password=secret dbname=anydb"
bun pg/sqlancer/run.js --dsn "postgresql://anydb:secret@10.0.0.5:5432/anydb"
```

复用本机已运行的 anydbd 时用 `--no-start`；需要跳过默认构建时用 `--no-build`：

```sh
bun pg/sqlancer/run.js --no-start
bun pg/sqlancer/run.js --no-build
```

只查看生成的用例，不连接服务端：

```sh
bun pg/sqlancer/run.js --dry-run --seed 7 --seed-count 2 --max-cases 20 --oracle tlp
```

回放会在目标库创建 `sqlancer` schema，请只连接专用测试库，并使用权限受限的角色。

## 参数

- `--seed`：起始种子，默认 `1`。
- `--seed-count`：连续种子数量，默认 `4`，上限 `1000`。
- `--max-cases`：每个种子的判定用例数，默认 `40`，上限 `2000`。
- `--oracle`：`mixed`、`norec`、`tlp` 或 `pqs`，默认 `mixed`。
- `--dsn`：libpq 连接串，也可用环境变量 `ANYDB_DSN`；支持 URI 与 key-value 两种形式，优先于 host、port、user、db，并从中解析探测端点。
- `--host`、`--port`、`--user`、`--db`：本地 mock 的监听端点与连接角色。
- `--bin`：anydbd 可执行文件，默认 `anydb/target/debug/anydbd`。
- `--sqlancer-jar`：上游 SQLancer 可执行 jar，也可用环境变量 `SQLANCER_JAR`；省略时使用内置判定器。
- `--no-build`：跳过默认的 `cargo build -p anydb_srv`。
- `--no-start`：直接连接已有实例，不构建也不启动本地 anydbd。
- `--dry-run`：只打印语句。
- `--verbose`：打印被跳过的用例与错误摘要。

传入 DSN 时会先探测其中的 host 与 port；端点未监听时直接报错，不会回退到本地默认端点。

## 上游对接

`ref/suite/sqlancer`（`v2.0.0`）需要 Java 与 Maven 构建。构建出 jar 后通过 `--sqlancer-jar` 或环境变量 `SQLANCER_JAR` 指定，运行器先用 `--random-seed`、`--num-tries 1`、`--oracle`、`--connection-url` 逐种子执行上游，再执行内置判定器：

```sh
cd ref/suite/sqlancer
mvn -DskipTests package
bun pg/sqlancer/run.js --sqlancer-jar target/sqlancer-2.0.0.jar --seed-count 2
```

`mixed` 与 `tlp` 映射到上游的 `QUERY_PARTITIONING`，`norec` 与 `pqs` 分别映射到 `NOREC` 与 `PQS`。没有 Maven 的机器由内置生成器承担同样的确定性回放。

## 判定

- NoREC：`WHERE` 过滤后的行数必须等于同一谓词在投影中逐行计数的总和。
- TLP：原查询结果与 `p`、`NOT p`、`p IS NULL` 三个分区的并集在基数与去重集合上一致；聚合与 HAVING 变体做同样的重组合。
- PQS：由真实基准行物化恒真谓词与期望表达式，基准行必须出现在自身结果中。

内置判定器覆盖整数、文本、布尔与 numeric 列，包含内连接、外连接、`EXISTS`、`IN (子查询)`、`BETWEEN`、`LIKE`、`IS DISTINCT FROM`、`IS NOT DISTINCT FROM`、多列聚合与 `GROUP BY`。

`generator.test.js` 校验同一种子产生完全相同的用例列表、用例数量被正确钳制，并用 PostgreSQL 语法解析器确认生成的语句始终可解析；`run.test.js` 校验 key-value 与 URI 两类 DSN 的端点解析，以及默认构建、`--no-build`、`--no-start`、上游 jar 与外部端点的开关组合：

```sh
bun test pg/sqlancer
```

## 配套加固

本次回放定位并修复了三类缺陷：

- 聚合参数或 `FILTER` 中的相关子查询没有先物化，`SUM(EXISTS (...))` 等投影聚合返回错误结果；回归用例位于 `anydb/tests/diff_tier1/tests/sqlancer_regress.rs`。
- `IN (子查询)` 强制把左操作数压到子查询输出类型，`numeric`、`int8` 与 `float8` 组合会报类型错误；同时补上数值宽度间的比较与标量子查询左侧求值顺序。
- 缺少 `bit_and` 与 `bit_or` 聚合；回归用例位于 `anydb/sql/exec/tests/aggregate_sqlancer.rs` 与 `anydb/db/pg/binder/tests/sqlancer_regress.rs`。
