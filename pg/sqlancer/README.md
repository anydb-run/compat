# SQLancer 随机模糊测试

本地运行时，工具按需构建并启动 `anydbd`。用 `--config` 或 `ANYDB_CONFIG` 指定独立的测试配置目录，目录中须有 `node.nt`。数据在进程退出后仍保留。

以确定性有界种子运行上游 `ref/suite/sqlancer` 的 PostgreSQL NoREC、`QUERY_PARTITIONING`（TLP）与 PQS 判定，经 PostgreSQL v3 线协议持续访问 anydbd，定位崩溃、错误结果与类型推断缺陷。

默认流程会重新构建 anydbd、启动 实例、准备 `test` 兼容库、从上游源码构建并缓存 SQLancer，然后逐个种子执行真实判定。任何服务端崩溃、连接中断或判定不一致都会直接失败，不会被转换为跳过。

## 运行

默认先用 `cargo build -p anydb_srv` 重新构建 anydbd，在 127.0.0.1:5432 启动实例，随后执行种子 5 的 NoREC、TLP 与 PQS 组合：

```sh
bun pg/sqlancer/run.js
```

首次运行会把 `ref/suite/sqlancer` 复制到 `compat/.cache/sqlancer`，用 `mvn`（缺失时用 `mise x maven@3.9.16`）构建 jar。之后的运行直接复用缓存。

连接已有外部实例时传入 `--dsn`（或设置 `ANYDB_DSN`），运行器从连接串解析 host 与 port 探测端点，不再构建或启动本地 anydbd：

```sh
bun pg/sqlancer/run.js --dsn "host=10.0.0.5 port=5432 user=anydb password=secret dbname=anydb"
bun pg/sqlancer/run.js --dsn "postgresql://anydb:secret@10.0.0.5:5432/anydb"
```

复用本机已运行的 anydbd 时用 `--no-start`；跳过 anydbd 构建时用 `--no-build`；已有上游 jar 时用 `--sqlancer-jar`（或环境变量 `SQLANCER_JAR`）：

```sh
bun pg/sqlancer/run.js --no-start
bun pg/sqlancer/run.js --no-build
bun pg/sqlancer/run.js --sqlancer-jar /opt/sqlancer-2.0.0.jar
```

只查看计划执行的命令：

```sh
bun pg/sqlancer/run.js --dry-run --seed 5 --seed-count 2 --oracle tlp
```

回放会在目标库创建并删除 `databaseN`，请只连接专用测试实例，并使用权限受限的角色。

## 参数

- `--seed`：起始种子，默认 `5`。
- `--seed-count`：连续种子数量，默认 `1`，上限 `1000`。
- `--num-queries`：每个种子的上游查询数，默认 `200`。
- `--timeout-seconds`：每个种子的上游超时，默认 `60`。
- `--oracle`：`mixed`、`norec`、`tlp` 或 `pqs`，默认 `mixed`。`mixed` 运行 `PQS,NOREC` 与 `PQS,QUERY_PARTITIONING` 两组组合，`norec` 与 `tlp` 各自保留 PQS 以启用已知类型约束。
- `--dsn`：libpq 连接串，也可用环境变量 `ANYDB_DSN`；支持 URI 与 key-value 两种形式，优先于 host、port、user、db，并从中解析探测端点。
- `--host`、`--port`、`--user`、`--db`：本地实例 的监听端点、连接角色与管理库。
- `--bin`：anydbd 可执行文件，默认 `anydb/target/debug/anydbd`。
- `--sqlancer-jar`：上游 SQLancer jar，也可用环境变量 `SQLANCER_JAR`。
- `--no-build`：跳过默认的 `cargo build -p anydb_srv`。
- `--no-start`：直接连接已有实例，不构建也不启动本地 anydbd。
- `--no-sqlancer-build`：不构建上游 jar，只使用缓存或 `--sqlancer-jar`。
- `--dry-run`：只打印计划命令。
- `--verbose`：打印成功种子的上游输出。

传入 DSN 时会先探测其中的 host 与 port；端点未监听时直接报错，不会回退到本地默认端点。

## 上游对接

`ref/suite/sqlancer`（`v2.0.0`）需要 Java 与 Maven。运行器默认从上游源码构建并缓存 jar，也接受已有的 `--sqlancer-jar`：

```sh
cd ref/suite/sqlancer
mvn -DskipTests package
bun pg/sqlancer/run.js --sqlancer-jar target/sqlancer-2.0.0.jar --seed-count 2
```

`mixed` 与 `tlp` 映射到上游的 `QUERY_PARTITIONING`，`norec` 映射到 NoREC，`pqs` 映射到 PQS。上游执行时使用 `--num-threads 1`、`--num-tries 1` 与固定 `--random-seed`，保证同一组参数可复现。

## 判定

- NoREC：`WHERE` 过滤后的行数必须等于同一谓词在投影中逐行计数的总和。
- TLP：原查询结果与 `p`、`NOT p`、`p IS NULL` 三个分区的并集在基数与去重集合上一致；聚合与 HAVING 变体做同样的重组合。
- PQS：由真实基准行物化恒真谓词与期望表达式，基准行必须出现在自身结果中。

## 失败处理

运行器不会把类型推断、计划器或意外的 SQL 执行错误当作通过。上游返回非零、anydbd 进程退出、日志出现 panic 或判定不一致时，都会输出上游日志路径并返回非零。

`compat/package.json` 的 `test:pg` 会按目录发现并运行 `pg/sqlancer` 下的快速单元测试，覆盖种子列表、oracle 组合、DSN 端点解析以及构建、启动开关；只跑本套件可用 `test:sqlancer`：

```sh
bun run test:sqlancer
```
