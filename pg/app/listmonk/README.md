# Listmonk 邮件营销应用端到端兼容套件

本地运行时，工具按需构建并启动 `anydbd`。用 `--config` 或 `ANYDB_CONFIG` 指定独立的测试配置目录，目录中须有 `node.nt`。数据在进程退出后仍保留。

调用 Listmonk 6.2.0 的真实 `schema.sql`、`internal/migrations` 迁移、`goyesql` 查询与 `internal/core` 工作流，对运行中的 anydbd 执行全新的首次安装、多版本升级、订阅者与活动全流程校验。

套件直接引入上游 Go 代码（`replace github.com/knadh/listmonk => ../../../../ref/eco/app/listmonk`），只读取 `ref/` 下的 SQL 与静态资源，不做任何修改，也不使用浏览器自动化。

## 运行

默认模式先执行 `cargo build -p anydb_srv` 重建 anydbd，再在 127.0.0.1:5432 启动实例，随后运行全部用例：

```sh
bun pg/app/listmonk/run.js
```

跳过重建可直接复用已有产物：

```sh
bun pg/app/listmonk/run.js --no-build
```

连接已在运行的实例时，不再构建或启动进程：

```sh
bun pg/app/listmonk/run.js --no-start --no-build --port 5432
```

连接外部 `anydbd` 实例时使用 `--dsn`，实例是否最新由调用方保证：

```sh
bun pg/app/listmonk/run.js --dsn "host=10.0.0.5 port=5432 user=anydb password=secret dbname=anydb"
```

也可以直接运行 Go 套件，要求 Listmonk 子模块已就位（`ref/eco/app/listmonk`）：

```sh
go run . --dsn "host=127.0.0.1 port=5432 user=anydb password=secret dbname=anydb"
```

参数：

- `--dsn`：外部集群连接串；指定后进入外部模式。
- `--host`、`--port`：监听地址，默认 127.0.0.1:5432。
- `--db`、`--user`、`--password`：连接数据库与凭证。
- `--dbname`：测试数据库名，默认 listmonk_e2e。
- `--ref`：上游 Listmonk 源码目录，默认 ../../../../ref/eco/app/listmonk；`run.js` 会透传给 Go 套件，直接运行 `go run .` 时同样可用。
- `--bin`：anydbd 可执行文件，默认 anydb/target/debug/anydbd。
- `--go`：Go 启动器，默认 go。
- `--keep`：结束后保留测试数据库。
- `--no-build`：跳过默认的 anydb_srv 重建。
- `--no-start`：不启动新进程，连接已有实例。
- `--help`：显示帮助。

`ANYDB_DSN`、`ANYDBD_BIN` 分别作为 `--dsn`、`--bin` 的环境变量回退。

## 覆盖范围

- 首次安装：执行上游 `schema.sql`，记录 `v6.2.0`，并用 `db.Preparex` 预处理 `models.Queries` 中的全部语句。
- 多版本迁移：把迁移版本回退到 `v4.1.0`，依次运行真实的 `V5_0_0` 到 `V6_2_0`。
- 枚举：校验 14 个自定义枚举、`ENUM_RANGE` 以及 `campaign_status[]` 文本数组编解码。
- 角色与用户：真实角色、bcrypt 用户创建、`CRYPT`/`GEN_SALT` 登录校验与 API 用户。
- 列表与模板：部分唯一默认模板索引、标签与订阅统计。
- 订阅者：单条插入、批量 upsert、订阅增删、退订、黑名单、按条件分段与只读事务预演、CSV 导出迭代器。
- 活动：创建、查询、预览、定时与运行状态推进、`next-campaigns` 多级 wCTE、`next-campaign-subscribers` 批次读取。
- 分析：打开、点击、退信阈值 wCTE、按时间聚合的 views/clicks/bounces 统计与导出。
- 隐私：`JSON_AGG` 组合的订阅者资料与活动记录导出。
- 物化视图：刷新全部三个物化视图并读取仪表盘数据。

## 说明

套件在独立数据库中运行，结束时删除；`--keep` 可保留现场便于排查。

Go 模块通过相对路径 `replace` 指向 `ref/eco/app/listmonk`，无需发布版本即可验证本地上游代码。

任一用例失败时进程返回非零，并打印逐项通过与失败汇总。
