# pgAdmin 4 目录探测与 PG 19 双向逻辑复制端到端验证

本地运行时，工具按需构建并启动 `anydbd`。用 `--config` 或 `ANYDB_CONFIG` 指定独立的测试配置目录，目录中须有 `node.nt`。数据在进程退出后仍保留。

直接用 `psql` 执行 pgAdmin 4 内置的对象树与属性查询，验证 `anydbd` 的目录兼容性；同一套件还保留标准 PostgreSQL 19 容器的双向逻辑复制校验。目录查询模板取自
`ref/eco/admin/pgadmin4/web/pgadmin/browser/server_groups/servers/`，
全部检查走 SQL 与线协议，不依赖任何图形界面或浏览器驱动。

## 目录

| 文件 | 作用 |
| --- | --- |
| `pgadmin_spec.js` | 直接目录探测、Query Tool SQL、Explain 与订阅校验 |
| `runner.js` | 实时入口与参数解析 |
| `run_e2e.sh` | 推荐入口，负责环境加载与预检 |
| `repl_verify.js` | 出站、入站、双向零回环场景 |
| `verify.js` | 分块流式表比对，首个差异定位 |
| `pg19.js` | PG 19 元数据断言 |
| `explain.js` | Explain JSON 校验 |
| `db.js` | `psql` 端点与环境，连接串解析复用共享实现 |
| `sql.js` | 标识符、字面量、conninfo 与目录查询 |
| `canonical.js` / `csv.js` | 规范化行哈希与流式 CSV 解析 |
| `*.test.js` | 不依赖外部服务的单元测试，另含自建 `anydbd` 的实时目录测试 |

## 运行

```bash
# 只跑单元测试
./pg/pgadmin_e2e/run_e2e.sh --unit

# 构建 anydb_srv、启动 anydbd，并跑直接目录探测
./pg/pgadmin_e2e/run_e2e.sh

# 连接外部 anydbd，跳过构建与进程启动
bun pg/pgadmin_e2e/runner.js --dsn "host=127.0.0.1 port=5432 user=anydb password=secret dbname=anydb"

# 复用已经运行的 anydbd
bun pg/pgadmin_e2e/runner.js --no-start --no-build

# 逻辑复制（需要 pg/docker/pg/up.js 启动的 pg19 与真实 anydbd）
./pg/pgadmin_e2e/run_e2e.sh --repl

# 两套实时用例
./pg/pgadmin_e2e/run_e2e.sh --all
```

默认情况下 `runner.js` 通过共享的 `lib/daemon.js` 执行 `cargo build -p anydb_srv`，
在空闲端口启动 `anydbd`，结束或收到中断信号时回收子进程。`--no-build` 复用已有二进制。
`--dsn` 直接连接外部实例；只设置 `ANYDBD_HOST` / `ANYDBD_PORT` 时默认在该
地址启动服务，配合 `--no-start` 可接管已有实例。外部实例不会被本套件构建
或停止。

`runner.js` 还支持 `--chunk`、`--dml`、`--no-reconnect`、`--json`；
`--chunk` / `--dml` 必须是正整数，非法值会在构造 SQL 之前以非零状态退出。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ANYDBD_KIND` | `host` | `host` 或 `docker` |
| `ANYDBD_HOST` / `ANYDBD_PORT` | `127.0.0.1` / 空闲端口 | anydbd 地址 |
| `ANYDB_DSN` | 空 | libpq 连接串或 URI，优先于默认地址 |
| `ANYDBD_USER` / `ANYDBD_PASSWORD` / `ANYDBD_DB` | `anydb` | 登录信息 |
| `ANYDBD_BIN` | `anydb/target/debug/anydbd` | 可执行文件 |
| `ANYDBD_LOG_FILE` | 空 | 零 ERROR 扫描使用的日志文件 |
| `ANYDBD_COMPOSE_FILE` / `ANYDBD_SERVICE` | 空 / `anydbd` | `kind=docker` 时必填 |
| `ANYDBD_CONTAINER` | `kind=docker` 时为 `anydbd` | anydbd 容器日志来源 |
| `ANYDBD_PGOPTIONS` | 空 | 传给 anydbd 的 libpq `PGOPTIONS` |
| `PG19_PGOPTIONS` | `-c TimeZone=UTC -c DateStyle=ISO,MDY` | 传给 pg19 的启动参数 |
| `ANYDBD_SUB_HOST` | `anydbd` | pg19 容器内看到的 anydbd 名 |
| `PG19_SUB_HOST` | 视 `ANYDBD_KIND` 推导 | anydbd 看到的 pg19 名 |
| `ANYDB_PG_CONTAINER` | `anydb-pg` | pg19 容器名，用于日志与重启 |
| `PG_REPL_CHUNK` | `2000` | 每次哈希的行数 |
| `PG_REPL_DML` | `50000` | 混合 DML 规模 |
| `PG_REPL_SSLMODE` | `disable` | 订阅连接 sslmode |
| `PG_REPL_RECONNECT` | `1` | 是否执行断网重启续传 |

## 直接目录覆盖

- Query Tool：`SHOW server_version`、`server_version_num`、普通 `SELECT`、
  `ARRAY(SELECT ...)`、`= ANY(...)`、`<> ALL(...)`、`to_hex`、`decode`、
  `to_timestamp`、列默认值与 `pg_show_all_settings()`。
- 对象树：数据库、模式、表、列、枚举、索引、视图、触发器、序列、发布、
  订阅、登录角色。查询沿用 pgAdmin 的节点模板，只把当前目录无法解析的
  类型命名空间连接改为外连接。
- Explain：`EXPLAIN (FORMAT JSON)` 与
  `EXPLAIN (ANALYZE, TIKV, FORMAT JSON)`，递归校验 Plan 节点并要求 TIKV
  计划树带 `TiKvCoprocessorDAG` 标记。
- 订阅：`CREATE SUBSCRIPTION`（`connect = false`、`create_slot = false`）
  后校验 `pg_subscription`、`pg_replication_slots`、`pg_stat_subscription`
  的字段与行数。
- 目录回归：`pg_statio_all_indexes` 主键索引行、`pg_depend` 内部依赖、
  系统目录 `pg_class` 行、主键索引约束连接、`pg_trigger.tgfoid` 到
  `pg_proc` 的连接、`DROP ROLE`、同组织兄弟数据库、发布表的模式限定以及
  PG 19 序列发现查询。
- 日志：启动的进程日志按本次运行起点扫描
  `ERROR:`/`FATAL:`/`PANIC:`，任意一行都会失败。

## 逻辑复制覆盖

- 出站：`anydbd` 发布 -> 标准 PG 19 订阅，`copy_data=true` 初始
  COPY、多 tablesync worker、`INSERT`/`UPDATE`/`DELETE`/`TRUNCATE`、
  复合主键与主键更新、NULL、`NaN`/`-0.0`、`numeric` 尾零、`u64`/`vector`。
- 断点续传：停止 pg19 容器、继续写入、启动后从 `confirmed_flush_lsn`
  恢复并逐行一致。
- 入站：标准 PG 19 发布 -> `anydbd` 订阅，`origin 'none'`。
- 零回环：双向发布同一张表，两端各写一行后收敛为两行，无重复、无
  apply 错误。
- 日志：扫描 pg19 与 anydbd 的 `ERROR:`/`FATAL:`/`PANIC:` 行。

## 清理

`runner.js` 只回收自己启动的 `anydbd`；外部 DSN 与 `--no-start` 的连接
从不终止。逻辑复制套件启动的 Docker 容器由调用方管理，重启校验会显式
停止并启动 `anydb-pg` 后等待其重新就绪。
