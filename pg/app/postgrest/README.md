# PostgREST 端到端兼容套件

本地运行时，工具按需构建并启动 `anydbd`。用 `--config` 或 `ANYDB_CONFIG` 指定独立的测试配置目录，目录中须有 `node.nt`。数据在进程退出后仍保留。

使用 PostgREST 13.0.8 官方静态二进制直连运行中的 anydbd 实例，验证模式缓存自省、每请求角色与 JWT 声明切换、行级安全、资源嵌套以及完整 REST 读写与 RPC。

套件不依赖浏览器、Playwright 或 Chromium。

## 运行

默认先重建并启动anydbd 实例，再自动定位 PostgREST：

```sh
bun pg/app/postgrest/run.js
```

复用已有实例与产物：

```sh
bun pg/app/postgrest/run.js --no-start --no-build --port 5432
```

显式指定二进制：

```sh
POSTGREST_BIN=/opt/postgrest bun pg/app/postgrest/run.js
bun pg/app/postgrest/run.js --postgrest-bin /opt/postgrest
```

`--postgrest-bin` 与 `POSTGREST_BIN` 一旦给出就只接受可执行文件，文件缺失或权限不足会立即失败，不会回退到缓存或下载。

未显式指定时，按固定顺序查找 `compat/.cache/postgrest/v13.0.8/postgrest`、`PATH`，最后下载官方归档并校验固定 SHA-256 后原子落盘。`ref/` 目录只读，不会被修改。

参数：

- `--dsn`：外部 anydbd 连接串，指定后不再构建或启动进程。
- `--host`、`--port`：监听地址，默认 127.0.0.1:5432。
- `--db`、`--user`、`--password`：管理连接使用的数据库与凭证。
- `--bin`：anydbd 可执行文件。
- `--postgrest-bin`：PostgREST 可执行文件。
- `--postgrest-port`、`--admin-port`：HTTP 与管理端口，默认各自选择空闲端口。
- `--jwt-secret`：HS256 密钥。
- `--no-fixture`：复用已有数据库对象。
- `--no-build`：跳过 anydbd 重建。
- `--no-start`：连接已有实例。
- `--help`：显示帮助。

## 覆盖范围

- 自省：执行 `postgrest --dump-config` 与 `--dump-schema`，断言表、列类型、数组与枚举、主键、视图、外键关系、RPC 与时区列表。
- 查询：过滤、排序、分页、精确与计划计数、单对象、CSV、M2O/O2M/M2M 资源嵌套。
- 写入：`POST`、`PATCH`、`PUT` 合并写入、`DELETE`、`Location` 与 `Prefer: tx=rollback`。
- RPC：`GET` 与 `POST /rpc/...`。
- 安全：JWT 角色切换、每请求事务角色、行级安全策略与跨请求零状态泄露。
- 热重载：`LISTEN pgrst` 观察原子 `NOTIFY pgrst, 'reload schema'`，随后新表出现在 OpenAPI 与 REST 端点中。

## 说明

`fixture.sql` 创建 `authenticator`、`web_anon`、`api_user` 角色，以及表、视图、ENUM、JSONB、数组、外键、联结表、RPC 与 RLS 策略。重复运行时只忽略对象已存在或删除对象不存在这类幂等错误，其余失败会立即中止。
