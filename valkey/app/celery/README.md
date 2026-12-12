# Celery 任务队列应用端到端兼容套件

引入上游 Celery `5.7.0` 与 `kombu` `5.7.0`，以真实 `Celery` 应用、任务工作进程、`kombu` 传输层与 `RedisBackend` 直连活跃 `anydbd` 的 Valkey 监听，覆盖任务入队与消费、结果通知、画布组合、未确认消息恢复、Pub/Sub 扇出以及事务结果写入。

上游仓库只读。套件在 `compat/.cache/celery_venv` 内创建独立 `uv` 虚拟环境并安装 `celery[redis]==5.7.0`，运行时通过 `PYTHONPATH` 让 `celery` 解析到 `ref/eco/app/celery`，因此不改动 `ref/`，也不依赖已发布的 Python 包源码。

## 运行

默认先重建 `anydbd`，再以真实模式启动 Valkey 监听，运行全部用例后停止进程：

```sh
bun compat/valkey/app/celery/run.js
```

跳过重建或复用已启动的实例：

```sh
bun compat/valkey/app/celery/run.js --no-build
bun compat/valkey/app/celery/run.js --no-start --no-build
```

连接其他实例：

```sh
bun compat/valkey/app/celery/run.js --dsn redis://:secret@10.0.0.5:6379/0
```

纯配置单测不连接服务端：

```sh
bun test compat/valkey/app/celery/config.test.js
```

参数：

- `--dsn`：外部集群地址；指定后不构建、不启动。
- `--host`、`--port`：监听地址与 Valkey 端口，默认 `127.0.0.1:6379`。
- `--password`：登录密码，默认取 `ANYDB_VALKEY_PASSWORD`，否则 `secret`。
- `--pd-endpoint-li`：真实 anydbd 的 PD 端点，默认取 `ANYDB_PD_ENDPOINT_LI`，否则 `127.0.0.1:12379`。
- `--timeout`：单次等待与套件超时，单位为秒，默认 `180`。
- `--mock`：改用 `anydbd-mock` 快速自测；真实验收不使用。
- `--no-build`：复用已有 `anydbd`。
- `--no-start`：连接已运行实例，不新建进程。
- `--bin`：`anydbd` 路径。
- `--help`：显示帮助。

## 覆盖范围

- 任务往返：`Celery(broker, backend)` 的真实入队、工作进程消费与结果读取。
- 二进制载荷：参数与返回值中的 `\0`、`\xff` 字节在 JSON 传输与结果后端中往返。
- 画布：`group`、`chain`、`chord` 及其回调任务。
- 结果后端：`SETEX`、TTL、`SET`、`GET`、`DELETE`，以及结果写入时同一管道内的 `PUBLISH` 通知。
- 事务：`WATCH`、`MULTI`、`EXEC` 的正常提交与被监视键变更后的回滚。
- 列表：`LPUSH`、`BRPOP`、`RPOPLPUSH`、`BLMOVE` 以及阻塞唤醒。
- 未确认消息：`BRPOP` 后写入 Hash/ZSet 的未确认索引，经 `WATCH`/`MULTI`/`EXEC` 原子恢复到队列，并通过 `ZRANGE ... BYSCORE REV` 的可见性超时路径恢复。
- Pub/Sub 扇出：两个消费者通过 `PSUBSCRIBE` 同时收到 fanout 消息，退出后模式订阅归零。
- 协议边界：RESP3 下脚本返回空值编码为 `_`，有序集合 `WITHSCORES` 返回成对嵌套数组。

## 说明

工作进程以 `--pool=solo --concurrency=1` 运行，并在套件结束时先发送 `SIGTERM`、超时后发送 `SIGKILL`，避免遗留进程继续消费队列。

任务队列、交换机与结果键都带有进程前缀，多个并发运行不会互相消费；套件结束前用 `SCAN` 与 `UNLINK` 清理本进程创建的键。

真实模式下 `run.js` 为守护进程设置 `RUST_MIN_STACK=16777216`，避免每核任务线程使用默认小栈时在深层脚本调用中溢出。
