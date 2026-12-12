# BullMQ 队列应用端到端兼容套件

引入上游 BullMQ `v6.7.13` 的 TypeScript 源码，在 Bun 中驱动真实的 `Queue`、`Worker`、`QueueEvents`、`FlowProducer` 与 `JobScheduler`，直连活跃 `anydbd` 的 Valkey 监听执行完整 `src/commands/*.lua` 脚本，覆盖入队、延迟、优先级、定时重复、父子任务、限流、锁续期、重试退避与二进制载荷。

上游仓库只读。套件在 `compat/.cache/bullmq` 内复制源码、安装运行期依赖并重新生成上游构建才会产出的 `src/scripts/*.ts`，因此不会改动 `ref/eco/app/bullmq`，也不依赖其 `dist`。

## 运行

默认先重建 `anydbd`，再以真实模式启动 Valkey 监听，运行全部场景后停止进程：

```sh
bun compat/valkey/app/bullmq/run.js
```

跳过重建或复用已启动的实例：

```sh
bun compat/valkey/app/bullmq/run.js --no-build
bun compat/valkey/app/bullmq/run.js --no-start --no-build
```

连接其他实例：

```sh
bun compat/valkey/app/bullmq/run.js --dsn redis://:secret@10.0.0.5:6379
```

只运行指定场景：

```sh
bun compat/valkey/app/bullmq/run.js --scenario flow-producer --scenario lock-renewal
```

纯配置单测不连接服务端：

```sh
bun test compat/valkey/app/bullmq/config.test.js
```

参数：

- `--dsn`：外部集群地址；指定后不构建、不启动。
- `--host`、`--port`：监听地址与 Valkey 端口，默认 `127.0.0.1:6379`。
- `--password`：登录密码，默认取 `ANYDB_VALKEY_PASSWORD`，否则 `secret`。
- `--pd-endpoint-li`：真实 anydbd 的 PD 端点，默认取 `ANYDB_PD_ENDPOINT_LI`，否则 `127.0.0.1:12379`。
- `--scenario`：只运行指定场景，可重复。
- `--mock`：改用 `anydbd-mock` 快速自测；真实验收不使用。
- `--no-build`：复用已有 `anydbd`。
- `--no-start`：连接已运行实例，不新建进程。
- `--bin`：`anydbd` 路径。
- `--help`：显示帮助。

## 覆盖范围

- 基础队列：入队、出队、完成事件与任务计数。
- 延迟任务：延迟到期后才处理，并校验延迟窗口。
- 优先级任务：同一队列内按优先级出队。
- 定时重复：`upsertJobScheduler`、`getJobSchedulers` 与移除调度。
- 父子任务：`FlowProducer` 的依赖顺序与父任务等待。
- 限流：并发工作器按 `limiter` 的时间窗放行。
- 锁续期：任务执行时间超过 `lockDuration` 时续锁，不触发 stalled。
- 重试退避：固定退避、尝试次数与最终成功状态。
- 二进制载荷：任务名、数据与返回值中的 `\0`、`\xFF` 往返，以及 RESP 原始字节写入与读取。
- 管理操作：完成指标、修改优先级、提升延迟任务、范围读取、清理与清空。
- 批量参数：7000 个参数的 `resume` 脚本 `unpack` 路径。
- RESP3：Bun 原生客户端适配器的连接与任务流。

## 说明

延迟有序集合的写放大回归位于 `anydb/db/valkey/store/tests/zset_bct.rs`，直接读取存储元数据验证 BullMQ 的时间戳 `ZADD` 模式保持 `bct_enabled = false`，不从服务端 RESP 读取该标志。

套件同时验证了 BullMQ 依赖的若干通用协议边界：`CLIENT SETNAME` 接受 Valkey 的 128 字节上限（BullMQ 的连接名按前缀、队列名 Base64 与角色后缀组合），`RPOPLPUSH` 与 `ZREMRANGEBYRANK`、`ZREMRANGEBYSCORE`、`ZREMRANGEBYLEX` 在普通命令与 Lua 脚本内均可分派。并发脚本遇到事务冲突时由服务端回滚回复并重放整条命令，避免把内部竞争暴露给客户端。

真实模式下 `run.js` 为守护进程设置 `RUST_MIN_STACK=16777216`，避免每核任务线程使用默认小栈时在深层脚本调用中溢出。
