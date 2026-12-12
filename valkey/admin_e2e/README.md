# Tiny RDM 管理端端到端套件

以 `-tags web` 编译 Tiny RDM `v1.2.7` 的真实 `backend/services`，直连生产 `anydbd` 的 Valkey 监听，覆盖连接管理、键浏览、命令面板、发布订阅与监视器。

Go 模块位于 `suite/`，通过 `replace tinyrdm => ../../../../ref/eco/admin/tiny_rdm` 指向只读上游仓库，因此不修改 `ref/`。套件不开浏览器、不启动 Electron，也不使用 Wails 桌面界面。

## 运行

默认重建 `anydbd`，以真实模式启动 Valkey 监听，执行 `go vet` 与全部 Go 场景后停止进程：

```sh
bun compat/valkey/admin_e2e/run.js
```

复用已有二进制或已启动实例：

```sh
bun compat/valkey/admin_e2e/run.js --no-build
bun compat/valkey/admin_e2e/run.js --no-start --no-build --port 7001
```

连接其他实例：

```sh
bun compat/valkey/admin_e2e/run.js --dsn redis://:secret@10.0.0.5:6379
```

纯配置单测不连接服务端：

```sh
bun test compat/valkey/admin_e2e/config.test.js
```

参数：

- `--dsn`：外部集群地址；指定后不构建、不启动。
- `--host`、`--port`：监听地址与 Valkey 端口，默认 `127.0.0.1:6379`。
- `--password`：登录密码，默认取 `ANYDB_VALKEY_PASSWORD`，否则 `secret`。
- `--pd-endpoint-li`：真实 anydbd 的 PD 端点，默认取 `ANYDB_PD_ENDPOINT_LI`，否则 `127.0.0.1:12379`。
- `--config`：改用 anydbd 配置文件，替代 PD 端点。
- `--go`：Go 工具链路径，默认为 `go`。
- `--timeout`：Go 测试总超时，默认 `120s`。
- `--no-build`：复用已有 `anydbd`。
- `--no-start`：连接已运行实例，不新建进程。
- `--bin`：`anydbd` 路径。
- `--help`：显示帮助。

## 覆盖范围

- 连接管理：保存、读取、列举、测试与删除连接配置。
- 服务信息：`INFO` 的 server、clients、stats、memory、cpu 与 keyspace 段，校验 `maxmemory_policy:noeviction` 与真实内存统计。
- 键空间：`DBSIZE`、稀疏库号 `SELECT 1000000`、`SCAN ... TYPE`、精确匹配与全量扫描。
- 键类型：`TYPE` 返回 `ReJSON-RL`，Tiny RDM 侧映射为 `JSON`。
- 键详情：`TTL`/`PTTL`、`HSCAN`/`SSCAN`/`ZSCAN`、`XLEN`/`XRANGE`、`FT._LIST`。
- 管理命令：`CLIENT LIST`/`CLIENT INFO`/`CLIENT SETINFO`、`CONFIG GET`、`MEMORY USAGE`/`MEMORY STATS`、`OBJECT`、`SLOWLOG`、`DUMP`/`RESTORE`、`RENAME`、`FLUSHDB ASYNC`。
- 实时通道：`MONITOR` 命令流与 `PSUBSCRIBE`/`PUBLISH` 消息。
- 二进制安全：键与值包含 `\0`、`\xff` 与换行时经服务和命令面板往返一致。

套件只保留一个很小的数据集，扫描与详情读取均有固定上界，不会把整库键载入内存。
