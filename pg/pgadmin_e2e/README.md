# pgAdmin 4 与 PG 19 双向逻辑复制端到端验证

用无头 Chromium 驱动 pgAdmin 4 连接 `anydbd`，同时用标准 PostgreSQL 19
容器验证发布订阅双向往返。所有比对都走同一套规范化行哈希：先把两端会话
统一到 `TimeZone=UTC`、`DateStyle=ISO`，再按 `ORDER BY 主键` 流式分块计算
BLAKE3 或 SipHash，内存占用为 O(分块大小)。

## 目录

| 文件 | 作用 |
| --- | --- |
| `canonical.js` | 值规范化、BLAKE3 / SipHash-2-4 增量实现、行框架 |
| `csv.js` | 流式 CSV 记录解析（`COPY ... TO STDOUT`） |
| `sql.js` | 标识符/字面量/conninfo 转义、keyset 分页、目录查询 |
| `db.js` | `docker compose exec psql` 与本地 `psql` 两种端点 |
| `verify.js` | 分块流式表比对，首个差异定位 |
| `pg19.js` | PG 19 元数据断言（版本、统计视图、`contype='n'` 等） |
| `explain.js` | Explain JSON 校验（原生 Explain 与 TIKV Explain） |
| `repl_verify.js` | 出站、入站、双向零回环场景 |
| `pgadmin_spec.js` | Playwright GUI 流程 |
| `runner.js` | 实时入口 |
| `run_e2e.sh` | 推荐入口，负责环境加载与预检 |
| `*.test.js` | 不依赖 Docker / 浏览器的单元测试 |

## 运行

```bash
# 只跑单元测试
./pg/pgadmin_e2e/run_e2e.sh --unit

# 实时逻辑复制（需要 anydbd 与 pg/docker/pg/up.js 启动的 pg19）
./pg/pgadmin_e2e/run_e2e.sh --repl

# pgAdmin GUI（首次会自动安装 playwright 与 Chromium）
./pg/pgadmin_e2e/run_e2e.sh --gui

# 全部
./pg/pgadmin_e2e/run_e2e.sh
```

`runner.js` 也支持 `--chunk`、`--dml`、`--no-reconnect`、`--json`；
`--chunk` / `--dml` 必须是正整数，非法值会在构造 SQL 之前以非零状态退出。
`run_e2e.sh --help` 可查看入口参数，`--help` 与 `--unit` 不依赖 Docker、
curl 或 Playwright。

## 前置条件

- `../anydb/docker/docker-compose.yml` 中的 pgAdmin 4 已启动，默认
  `http://127.0.0.1:15050`。
- `pg/docker/pg/up.js` 已启动 `anydb-pg`，默认宿主机端口 `15432`。
- `anydbd` 可连接，默认 `127.0.0.1:5432`，且与 `anydb-pg` 在同一
  Docker 网络（出站订阅需要 pg19 能解析 `anydbd`）。
- `anydb_pgext` 在两端已加载，提供 `u64`、`vector` 等类型。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ANYDBD_KIND` | `host` | `host` 或 `docker` |
| `ANYDBD_HOST` / `ANYDBD_PORT` | `127.0.0.1` / `5432` | anydbd 地址 |
| `ANYDBD_USER` / `ANYDBD_PASSWORD` / `ANYDBD_DB` | `anydb` | 登录信息 |
| `ANYDBD_COMPOSE_FILE` / `ANYDBD_SERVICE` | 空 / `anydbd` | `kind=docker` 时必填 |
| `ANYDBD_CONTAINER` | `kind=docker` 时为 `anydbd` | 扫描 anydbd 容器日志 |
| `ANYDBD_LOG_FILE` | 空 | `kind=host` 时指定日志文件，按运行前偏移扫描 |
| `ANYDBD_PGOPTIONS` | 空 | 传给 anydbd 的 libpq `PGOPTIONS` |
| `PG19_PGOPTIONS` | `-c TimeZone=UTC -c DateStyle=ISO,MDY` | 传给 pg19 的启动参数 |
| `ANYDBD_SUB_HOST` | `anydbd` | pg19 容器内看到的 anydbd 名 |
| `PG19_SUB_HOST` | 视 `ANYDBD_KIND` 推导 | anydbd 看到的 pg19 名 |
| `ANYDB_PG_CONTAINER` | `anydb-pg` | pg19 容器名，用于日志与重启 |
| `PG_REPL_CHUNK` | `2000` | 每次哈希的行数 |
| `PG_REPL_DML` | `50000` | 混合 DML 规模 |
| `PG_REPL_SSLMODE` | `disable` | 订阅连接 sslmode |
| `PG_REPL_RECONNECT` | `1` | 是否执行断网重启续传 |
| `PGADMIN_URL` / `PGADMIN_EMAIL` / `PGADMIN_PASSWORD` | pg/docker/.env | pgAdmin 登录 |
| `PGADMIN_SERVER` / `PGADMIN_DB` | `anydbd` / `anydb` | pgAdmin 中的服务器名与维护库 |
| `PGADMIN_SERVER_HOST` / `PGADMIN_SERVER_PORT` | 视 `ANYDBD_KIND` 推导 | 服务器缺失时通过 UI 注册使用的地址 |
| `PGADMIN_TENANT` | `anydb` | Mode A 租户名 |
| `PGADMIN_TABLE` | `public.e2e_gui` | 元数据断言使用的表 |

## 覆盖范围

GUI：

- 登录、打开预注册的 `anydbd`、连接密码对话框。
- 展开 Databases / Schemas / Tables / Columns / Indexes / Views /
  Sequences / Types（含枚举）/ Triggers / Login Group Roles / Publications。
- Query Tool 建表并写入 `vector`、`u64`、`numeric(12,4)`、生成列，
  创建枚举、触发器、登录角色、发布与禁用订阅。
- pgAdmin 原生 Explain 响应校验 `Plan`、`Node Type`、`Actual Total Time`。
- 手工 `EXPLAIN (ANALYZE, TIKV, FORMAT JSON)`：递归检查整棵 Plan 树里的
  `TiKvCoprocessorDAG`，并解包 Query Tool `/sqleditor/poll/` 的
  `data.result`；缺少 TiKV 标记直接失败。
- `SHOW server_version` / `server_version_num`（精确 `19.0` / `190000`）、
  `pg_enum` / `pg_trigger` / `pg_get_triggerdef` / `pg_roles` /
  `pg_publication` / `pg_publication_tables` / `pg_subscription` /
  `pg_stat_subscription` / `pg_replication_slots`、
  `pg_stat_gssapi`、`pg_user`、`pg_stat_all_tables`、
  `pg_statio_all_tables` / `pg_statio_all_indexes` /
  `pg_statio_all_sequences`、`pg_constraint.contype='n'`、
  `pg_attribute.attgenerated`、`pg_class.relallfrozen`。三个 statio 视图
  都按 PG 19 标准列名严格校验，缺列会直接失败。
- Mode A 租户：`user@tenant` 登录级探测建库并校验可见性，同时在 pgAdmin
  中刷新对象树、打开该库的 Query Tool 并查询 `current_database()`；
  任何建库/删库错误都会上报而不是吞掉。
- 控制台无未捕获 JS 错误；pgAdmin 截图失败现场保存在 `artifacts/`。
- GUI 套件同样按运行前偏移扫描 anydbd 日志，`ERROR:`/`FATAL:`/`PANIC:`
  任意一行都会使运行失败。

逻辑复制：

- 出站：`anydbd` 发布 -> 标准 PG 19 订阅，`copy_data=true` 初始
  COPY、多 tablesync worker、`INSERT`/`UPDATE`/`DELETE`/`TRUNCATE`、
  复合主键与主键更新、NULL、`NaN`/`-0.0`、`numeric` 尾零、`u64`/`vector`。
- 断点续传：停止 pg19 容器、继续写入、启动后从 `confirmed_flush_lsn`
  恢复并逐行一致。
- 入站：标准 PG 19 发布 -> `anydbd` 订阅，`origin 'none'`。
- 零回环：双向发布同一张表，两端各写一行后收敛为两行，无重复、无
  apply 错误。
- 元数据：`anydbd` 上的 PG 19 目录视图全量断言。
- 日志：扫描 pg19 与 anydbd 的 `ERROR:`/`FATAL:`/`PANIC:` 行；
  docker 场景用 `ANYDBD_CONTAINER`，host 场景用 `ANYDBD_LOG_FILE`
  并只读取本次运行开始后的内容。

## 复杂度

表比对逐块读取，内存只保留当前分块与增量哈希状态；BLAKE3 的内部状态是
1 KiB 待处理块、对数级归并栈和最近 1 KiB 块，SipHash 只有 8 字节缓冲。
哈希值只用于分块比较，不保存整表行。
