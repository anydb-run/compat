# River 任务队列端到端兼容套件

本地运行时，工具按需构建并启动 `anydbd`。用 `--config` 或 `ANYDB_CONFIG` 指定独立的测试配置目录，目录中须有 `node.nt`。数据在进程退出后仍保留。

调用 River 0.51.2 的 `riverpgxv5` 迁移与客户端，对运行中的 anydbd 执行真实的任务入队、出队、重试与取消流程，并直接校验枚举状态、复合主键、`SELECT ... FOR UPDATE SKIP LOCKED`、咨询锁、`LISTEN`/`NOTIFY` 以及 pgx 二进制 COPY 批量写入。

套件只使用 River 公开 API 与 pgx，不依赖浏览器或界面自动化。

## 运行

默认模式先执行 `cargo build -p anydb_srv` 重建 anydbd，再在 127.0.0.1:5432 启动实例，随后运行全部用例：

```sh
bun pg/app/river/run.js
```

跳过重建可直接复用已有产物：

```sh
bun pg/app/river/run.js --no-build
```

连接已在运行的实例时，不再构建或启动进程：

```sh
bun pg/app/river/run.js --no-start --no-build --port 5432
```

连接外部 `anydbd` 实例时使用 `--dsn`，实例是否最新由调用方保证：

```sh
bun pg/app/river/run.js --dsn "host=10.0.0.5 port=5432 user=anydb password=secret dbname=anydb"
```

也可以直接运行 Go 套件，要求 River 子模块已就位（`ref/eco/app/river`）：

```sh
go run . --dsn "host=127.0.0.1 port=5432 user=anydb password=secret dbname=anydb"
```

参数：

- `--dsn`：外部集群连接串；指定后进入外部模式。
- `--host`、`--port`：监听地址，默认 127.0.0.1:5432。
- `--db`、`--user`、`--password`：连接数据库与凭证。
- `--schema`：隔离的 River schema，默认 river_e2e。
- `--timeout`：套件总超时，默认 2m。
- `--bin`：anydbd 可执行文件，默认 anydb/target/debug/anydbd。
- `--go`：Go 启动器，默认 go。
- `--keep`：结束后保留 schema，便于排查。
- `--no-build`：跳过默认的 anydb_srv 重建。
- `--no-start`：不启动新进程，连接已有实例。
- `--help`：显示帮助。

`ANYDB_DSN`、`ANYDBD_BIN` 分别作为 `--dsn`、`--bin` 的环境变量回退。

## 覆盖范围

- 迁移：先用 `rivermigrate` 升到版本 2，再升到最新版本，校验 `river_migration` 的 `(line, version)` 复合主键与幂等重跑。
- 枚举：校验 `river_job_state` 的八个状态标签。
- 入队与出队：真实 River 客户端启动 worker，等待任务完成并校验参数往返。
- 重试：worker 前两次失败，客户端按自定义策略立即重试，校验尝试次数与 `errors` 数组。
- 取消：取消尚未执行的计划任务，校验 `cancelled` 状态与 `finalized_at`。
- 并发：两个客户端多 worker 共用队列，校验每个任务恰好执行一次。
- 咨询锁：两个会话竞争同一事务级咨询锁，提交后方可获取。
- 通知：跨会话 `LISTEN`/`NOTIFY` 回传负载。
- 批量写入：`InsertMany` 扩展协议与 `InsertManyFast` 二进制 COPY 各写一批并校验行数与参数。

## 说明

套件在 `--schema` 指定的独立 schema 中建表，结束时删除，不依赖预置数据。

Go 模块通过相对路径 `replace` 指向 `ref/eco/app/river` 的 `river`、`riverdriver`、`riverdriver/riverpgxv5`、`rivershared` 与 `rivertype` 子模块，因此无需发布版本即可验证本地上游代码。

任一用例失败时进程返回非零，并打印逐项通过与失败汇总。
