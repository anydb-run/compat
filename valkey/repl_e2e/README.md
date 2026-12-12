# Valkey 与上游 valkey-server 双向复制互通实测

在真实 `anydbd` 与 `valkey/valkey:9.2.1` 之间验证 `PSYNC2` 复制：既验证 anydbd 作为主库向官方从库推送快照与增量流，也验证 anydbd 通过 `REPLICAOF` 接受官方主库的快照与增量流。

## 前置条件

- 本机可用的 Docker 守护进程。
- 已预拉取镜像 `valkey/valkey:9.2.1`。运行期不会联网拉取，缺失时直接失败并给出 `docker pull` 命令。
- 真实 `anydbd` 需要 TiKV 9 与 PD 9 控制面，通过 `--pd-endpoint-li` 或 `ANYDB_PD_ENDPOINT_LI` 提供 PD 地址，或用 `--config` 指定配置文件。

## 运行

```bash
bun compat/valkey/repl_e2e/runner.js --pd-endpoint-li 127.0.0.1:2379
```

常用参数：

- `--host`：anydbd 与 valkey-server 的地址，默认 `127.0.0.1`。
- `--port`：anydbd 的 valkey 监听端口，默认动态分配。
- `--repl-port`：valkey-server 端口，默认动态分配。
- `--password`：anydbd 的 valkey 密码，默认取 `ANYDB_VALKEY_PASSWORD`。
- `--no-build`：复用已有的 `anydbd` 二进制。
- `--dsn`：连接已存在的外部 anydbd，跳过构建与启动。
- `--json`：输出机器可读报告。

纯配置与协议编解码单测不依赖 Docker 或服务：

```bash
bun test compat/valkey/repl_e2e
```

## 覆盖项

- anydbd 主库到官方从库：`FULLRESYNC`、RDB 快照、增量流、`DBSIZE` 与抽样键一致、`REPLCONF ACK`、写入暂停后追平、断链重连与 `PSYNC` 偏移接续。
- 官方主库到 anydbd 从库：`REPLICAOF`、`+FULLRESYNC`、`VALKEY080`/`VALKEY081` 快照、增量流、`REPLCONF ACK`、防回环、断链重连与 `PSYNC` 偏移接续。
- 二进制键值与 `\0`/`\xFF` 载荷。

## 清理与失败语义

- 容器名固定为 `anydb-repl-e2e-primary` 与 `anydb-repl-e2e-replica`，启动前与退出时都会强制删除，信号退出同样清理。
- Docker、镜像、PD、握手或断言任一失败都会显式失败，不会跳过、不会回退到 mock，也不会以单节点结果冒充双向复制。
