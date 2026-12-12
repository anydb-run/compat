# Asynq 队列应用端到端兼容套件

引入上游 Asynq `v0.26.0`，以真实 `asynq.NewClient`、`asynq.NewServer`、`asynq.NewScheduler` 与 `asynq.NewInspector` 直连活跃 `anydbd` 的 Valkey 监听，执行入队、并发处理、周期调度、检视器查询与二进制载荷往返。

Go 模块通过 `replace github.com/hibiken/asynq => ../../../../ref/eco/app/asynq` 指向只读上游仓库，因此不修改 `ref/`。模块路径置于上游模块之下，套件才能直接调用 `internal/rdb` 中内嵌的 Lua 脚本。

## 运行

默认先重建 `anydbd`，以真实模式启动 Valkey 监听，执行 `go vet` 与全部场景后停止进程：

```sh
bun compat/valkey/app/asynq/run.js
```

跳过重建或复用已启动的实例：

```sh
bun compat/valkey/app/asynq/run.js --no-build
bun compat/valkey/app/asynq/run.js --no-start --no-build
```

连接其他实例：

```sh
bun compat/valkey/app/asynq/run.js --dsn redis://:secret@10.0.0.5:6379
```

纯配置单测不连接服务端：

```sh
bun test compat/valkey/app/asynq/config.test.js
```

参数：

- `--dsn`：外部集群地址；指定后不构建、不启动。
- `--host`、`--port`：监听地址与 Valkey 端口，默认 `127.0.0.1:6379`。
- `--password`：登录密码，默认取 `ANYDB_VALKEY_PASSWORD`，否则 `secret`。
- `--pd-endpoint-li`：真实 anydbd 的 PD 端点，默认取 `ANYDB_PD_ENDPOINT_LI`，否则 `127.0.0.1:12379`。
- `--timeout`：套件总超时，默认 `3m`。
- `--go`：Go 工具链路径，默认为 `go`。
- `--mock`：改用 `anydbd-mock` 快速自测；真实验收不使用。
- `--no-build`：复用已有 `anydbd`。
- `--no-start`：连接已运行实例，不新建进程。
- `--bin`：`anydbd` 路径。
- `--help`：显示帮助。

## 覆盖范围

- 握手：go-redis v9 的 `HELLO 3` 升级、默认 `CLIENT SETINFO` 身份与显式库名设置。
- 二进制载荷：Protobuf 编码的任务消息携带 `\0` 与 `\xff` 载荷，经原始 `ARGV` 与检视器往返一致。
- 客户端与服务端：并发工作器处理批量任务，任务 Hash 元数据、完成结果与服务端心跳注册表。
- 调度器：真实 `Scheduler` 周期入队，检视器读取调度条目 Hash 与心跳时间。
- 定时与重试：`internal/rdb` 直接驱动 `scheduled` 与 `retry` 有序集合，到点后转发到待处理列表。
- Lua 能力：`table.getn`、`string.find`、`string.sub`、`redis.status_reply`、`redis.error_reply`，以及聚合集合回收的内存采样路径。
- 脚本缓存：`SCRIPT LOAD` 的 SHA 可跨连接 `EVALSHA`，未知 SHA 返回 `NOSCRIPT`，客户端据此回退执行。
- 列表命令：`LPUSH`、`LMOVE` 与 `BLMOVE` 的阻塞唤醒延迟。
- 键空间：`KEYS` 与 `SCAN` 结果一致，任务键类型为 Hash、待处理键类型为 List。

## 说明

`run.js` 为守护进程设置 `RUST_MIN_STACK=16777216`，避免每核任务线程在深层脚本调用中溢出。

套件在读取队列计数前先停止工作器，使检视器的多条独立读取面对空闲队列；服务端注册表、调度条目与任务信息仍在守护进程活跃时读取。
