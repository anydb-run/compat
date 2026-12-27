# sqllogictest 兼容性套件

本地运行时，工具按需构建并启动 `anydbd`。用 `--config` 或 `ANYDB_CONFIG` 指定独立的测试配置目录，目录中须有 `node.nt`。数据在进程退出后仍保留。

用 `sqllogictest-rs` v0.29.1 的 `.slt` 语法连接 anydbd，覆盖建表与变更、增删改、连接、聚合、表达式、排序、空值语义与子查询，并同时运行上游仓库自带的 PostgreSQL 语料。

运行器自带 PostgreSQL v3 简单查询客户端，支持 SCRAM-SHA-256、MD5 与明文认证，不需要 `psql` 或 `tokio-postgres`。每个文件使用一条连接，记录之间共享会话状态。

## 运行

默认模式先执行 `cargo build -p anydb_srv` 重建可执行文件，再在 127.0.0.1:5432 启动实例，随后依次运行本地 `suite/` 与上游 `../ref/suite/sqllogictest_rs/sqllogictest-engines/src/postgres/` 下的全部套件：

```sh
bun pg/sqllogictest/run.js
```

上游语料缺失时（例如只检出 `compat` 子仓）自动跳过，只运行本地套件。

默认模式要求端口空闲，避免误连其他进程构建的实例；跳过重建可直接复用已有产物：

```sh
bun pg/sqllogictest/run.js --no-build
```

连接已在运行的 实例时，不再构建或启动进程：

```sh
bun pg/sqllogictest/run.js --no-start --no-build
```

连接外部 `anydbd` 实例时使用 `--dsn`，此时不构建、不启动任何进程：

```sh
bun pg/sqllogictest/run.js --dsn "host=10.0.0.5 port=5432 user=anydb password=secret dbname=anydb"
```

参数：

- `--dsn`：外部集群的连接字符串，支持 libpq 键值与 `postgresql://` URI；指定后进入外部模式。
- `--host`、`--port`：实例监听地址，默认 127.0.0.1:5432。
- `--user`、`--db`：本地登录角色与数据库，默认 anydb。
- `--bin`：anydbd 可执行文件，默认 anydb/target/debug/anydbd。
- `--suite`：只运行指定目录，覆盖默认的本地套件与上游语料。
- `--filter`：只运行相对路径包含该文本的文件。
- `--list`：只列出发现的文件，不连接实例。
- `--no-build`：跳过默认的 anydb_srv 重建。
- `--no-start`：不启动新进程，连接已有实例。
- `--help`：显示帮助。

`ANYDB_DSN`、`ANYDBD_BIN`、`ANYDB_PASSWORD`、`SQLLOGICTEST_SUITE` 分别作为对应参数的环境变量回退。

## 套件布局

`suite/` 下每个文件自建并清理测试表，按类别命名：

- `01_ddl.slt`：建表、默认约束、主键与外键、索引、视图与表结构变更。
- `02_dml.slt`：多行插入、更新、删除、`RETURNING` 与 `ON CONFLICT`。
- `03_joins.slt`：内连接、左连接、右连接、全连接、交叉连接、自连接与连接聚合。
- `04_aggregates.slt`：计数、求和、平均、极值、分组、`HAVING`、去重与 `FILTER`。
- `05_expressions.slt`：算术、类型转换、字符串与数学函数、日历运算与空值函数。
- `06_sorting.slt`：升降序、空值位置、分页、行排序、值排序与哈希阈值。
- `07_null.slt`：空值判定、三值逻辑、`IS DISTINCT FROM` 与空值分组。
- `08_subqueries.slt`：标量子查询、`IN`、`EXISTS`、相关子查询、派生表、公共表表达式与集合运算。

## 输出

每个文件输出一行结果与记录数。失败时按 `文件:行号` 打印记录类型、SQL 以及稳定的期望值与实际值差异，任一记录失败时进程返回非零。

比较规则与 `sqllogictest-rs` 一致：单值去除首尾空白并压缩连续空白，行排序与值排序分别对应 `rowsort` 与 `valuesort`，超过 `hash-threshold` 时改为输出整行哈希；`statement error` 支持正则、`(SQLSTATE)` 与多行精确匹配。

上游语料的 `timestamptz` 期望值录制于非 UTC 会话，浮点期望值采用 `1` 这类最短显示。比较前把带数值偏移的时间统一换算为同一 UTC 时刻，并把 `1.0` 这类整数值浮点归一为 `1`，避免纯表示差异掩盖真实结果差异。
