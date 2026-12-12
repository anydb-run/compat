# Redisson 分布式并发原语应用端到端兼容套件

引入上游 Redisson `4.8.0`，以真实 Java Netty `RedissonClient` 直连活跃 `anydbd` 的 Valkey 监听，覆盖分布式锁、读写锁、公平锁、信号量、限流器、映射与映射缓存、有序集合、多重映射、集合、流、原子长整型、批量与事务。

上游仓库只读。套件在 `compat/valkey/app/redisson` 内使用独立 `pom.xml`，通过 Maven 依赖 `org.redisson:redisson:4.8.0`，不改动 `ref/eco/app/redisson`。Maven 3.9.11 的固定分发包在首次运行时下载到 `compat/.cache/maven` 并按 SHA-512 校验，依赖缓存在 `compat/.cache/m2`，不依赖全局 Maven 或动态版本解析。

## 运行

需要 JDK 25 及以上。默认先重建 `anydbd`，再以真实模式启动 Valkey 监听，运行全部用例后停止进程：

```sh
bun compat/valkey/app/redisson/run.js
```

跳过重建或复用已启动的实例：

```sh
bun compat/valkey/app/redisson/run.js --no-build
bun compat/valkey/app/redisson/run.js --no-start --no-build
```

连接其他实例：

```sh
bun compat/valkey/app/redisson/run.js --dsn redis://:secret@10.0.0.5:6379
```

纯配置单测不连接服务端：

```sh
bun test compat/valkey/app/redisson/config.test.js
```

参数：

- `--dsn`：外部集群地址；指定后不构建、不启动。
- `--host`、`--port`：监听地址与 Valkey 端口，默认 `127.0.0.1:6379`。
- `--password`：登录密码，默认取 `ANYDB_VALKEY_PASSWORD`，否则 `secret`。
- `--pd-endpoint-li`：真实 anydbd 的 PD 端点，默认取 `ANYDB_PD_ENDPOINT_LI`，否则 `127.0.0.1:12379`。
- `--timeout`：单个用例的 JUnit 超时，单位为秒，默认 `300`。
- `--mock`：改用 `anydbd-mock` 快速自测；真实验收不使用。
- `--no-build`：复用已有 `anydbd`。
- `--no-start`：连接已运行实例，不新建进程。
- `--bin`：`anydbd` 路径。
- `--help`：显示帮助。

## 覆盖范围

- 握手：`HELLO 3` 的 RESP3 升级、`CLIENT CAPA REDIRECT` 能力声明、`CLIENT SETINFO` 库名与版本，以及 RESP2 默认路径。
- 分布式锁：`RLock` 可重入、看门狗经 `PEXPIRE` 续期、等待线程经 `PUBLISH` 唤醒、租约与竞争超时。
- 读写锁：多读共享、写锁互斥、释放后写锁获取。
- 公平锁：竞争线程按队列顺序串行进入临界区。
- 信号量：许可设置、阻塞获取、释放唤醒与剩余许可。
- 限流器：`struct.pack/unpack` 的 `Bc0I` 载荷、时间窗口与许可回收。
- 映射：批量写入、读取、键集合与删除。
- 映射缓存：字段级 TTL（`HPEXPIRE`/`HPTTL`）、`HSCAN` 键遍历与过期读取。
- 有序集合：分数写入、排名、分数查询、区间读取与删除。
- 多重映射：单次 5,000 个参数的 Lua `unpack` 批量 `RPUSH`。
- 集合：成员增删、去重与全量读取。
- 流：`XADD`、`XGROUP`、`XREADGROUP`、`XACK`、`XRANGE`、`XDEL` 与空读返回。
- 原子长整型：自增、增量、比较并设置。
- 批量与事务：`RBatch` 多命令提交，`MULTI`/`EXEC` 提交与回滚。

## 说明

真实模式下 `run.js` 为守护进程设置 `RUST_MIN_STACK=16777216`，避免每核任务线程使用默认小栈时在深层 Lua 调用中溢出。

所有键都带随机前缀，多个并发运行不会互相干扰；用例结束前删除本用例创建的键。
