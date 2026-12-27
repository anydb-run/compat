# Miniflux 端到端兼容验证

本地运行时，工具按需构建并启动 `anydbd`。用 `--config` 或 `ANYDB_CONFIG` 指定独立的测试配置目录，目录中须有 `node.nt`。数据在进程退出后仍保留。

在真实的 `anydbd` 上运行 Miniflux 2.3.6 的完整迁移、仓储函数与 API 处理函数。

验证不依赖浏览器或无头界面：Go 程序直接引用 `ref/eco/app/miniflux` 的
`internal/database`、`internal/storage` 与 `internal/api`，通过 `lib/pq`
执行上游 SQL，并用进程内 HTTP 服务调用真实 API 处理器。

## 覆盖范围

- 137 个上游迁移，覆盖 `tsvector`、JSONB、数组、窗口函数、部分索引、表达式索引与 `ALTER TABLE` 变更。
- `citext` 与 `pg_trgm` 扩展装载，`sha256`、`convert_to`、`convert_from`、`encode` 与 `decode`。
- 全文检索排名、稳定分页、订阅计数器、分类计数器与条目状态更新。
- 数据修改型 CTE：`DELETE ... RETURNING`、`UPDATE ... RETURNING`、归档与清理历史。
- SQL 游标：`DECLARE`、`FETCH NEXT`、`CLOSE`。
- 上游仓储：用户、分类、订阅、条目、API 密钥与密码校验。
- 上游 API 处理函数：`/v1/me`、`/v1/categories`、`/v1/feeds`、`/v1/feeds/{id}/entries`、`/v1/entries?search=`，以及 API 密钥认证。

## 运行

```bash
./run.sh
```

`run.sh` 只是 `run.js` 的薄封装，参数原样转发。`run.js` 使用
`compat/lib/daemon.js` 管理实例生命周期，与 River 等套件保持一致：构建
`anydbd`、在空闲端口启动 实例、执行验证，并在退出时回收自己启动的进程。
测试库名为 `miniflux_e2e`，每次运行前重建。

```bash
bun pg/app/miniflux/run.js
bun pg/app/miniflux/run.js --no-build
bun pg/app/miniflux/run.js --dsn "postgres://anydb:secret@127.0.0.1:5432/anydb"
```

`--dsn` 支持 URI 与关键字值两种连接串，目标测试库名通过 `--dbname` 指定。`--keep` 保留已存在的测试库，仅清空其中的业务表后重跑，因此可连续执行。

常用参数：

- `--no-build`：复用已有的 `anydb/target/debug/anydbd`。
- `--dsn <连接串>`：连接外部 `anydbd`，跳过构建与进程启动。
- `--dbname <名称>`：指定测试库名称。
- `--password <密码>`：登录密码，优先于 `ANYDB_PASSWORD` 与默认值。
- `--keep`：保留已有测试库，仅重建数据。
- `--bin <路径>`：指定 `anydbd` 可执行文件。

也可以直接运行 Go 程序：

```bash
go run . --host 127.0.0.1 --port 5432 --user anydb --password anydb
```

## 环境变量

- `ANYDB_DSN`：外部连接串，优先于地址参数。
- `ANYDBD_HOST`、`ANYDBD_PORT`：`anydbd` 地址。
- `ANYDBD_USER`、`ANYDBD_PASSWORD`：登录信息；`ANYDB_PASSWORD` 也可作为密码来源，`--password` 优先级最高。
- `ANYDBD_ADMIN_DB`：用于创建测试库的管理库，默认 `anydb`。
- `ANYDBD_BIN`：`anydbd` 可执行文件路径。

## 前置条件

- Go 1.26 或更高版本。
- 构建 `anydbd` 时需要 Rust nightly 工具链。

## 说明

`ref/eco/app/miniflux` 是只读的上游仓库，本目录不修改其中的任何文件。
`go.mod` 通过 `replace` 指向该上游目录，模块路径位于 `miniflux.app/v2` 之下，
因此可以引用上游的 `internal` 包。
