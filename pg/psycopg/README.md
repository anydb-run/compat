# psycopg 3 线协议兼容性套件

本地运行时，工具按需构建并启动 `anydbd`。用 `--config` 或 `ANYDB_CONFIG` 指定独立的测试配置目录，目录中须有 `node.nt`。数据在进程退出后仍保留。

用官方 Python 驱动 psycopg 3.3.9 连接 anydbd，覆盖扩展查询、参数类型推断、流水线、COPY 双向传输、监听通知、取消请求与二进制编解码。

## 运行

默认模式会先执行 `cargo build -p anydb_srv` 重建可执行文件，再在 127.0.0.1:5432 启动实例，随后运行全部用例：

```sh
bun pg/psycopg/run.js
```

默认模式要求端口空闲，避免误连其他进程构建的实例；端口已占用时请改用 `--no-start` 或 `--port`。跳过重建可直接复用已有产物：

```sh
bun pg/psycopg/run.js --no-build
```

连接已在运行的 实例时，不再构建或启动进程：

```sh
bun pg/psycopg/run.js --no-start --no-build
```

连接外部 `anydbd` 实例时使用 `--dsn`。此时套件不构建、不启动任何进程，实例是否最新由调用方保证：

```sh
bun pg/psycopg/run.js --dsn "host=10.0.0.5 port=5432 user=anydb password=secret dbname=anydb"
```

参数：

- `--dsn`：外部集群的连接字符串；指定后进入外部模式。
- `--host`、`--port`：实例监听地址，默认 127.0.0.1:5432。
- `--bin`：anydbd 可执行文件，默认 anydb/target/debug/anydbd。
- `--python`：Python 解释器，默认 python3。
- `--no-build`：跳过默认的 anydb_srv 重建。
- `--no-start`：不启动新进程，连接已有实例。
- `--help`：显示帮助。

`ANYDB_DSN`、`ANYDBD_BIN`、`PSYCOPG_PYTHON` 分别作为 `--dsn`、`--bin`、`--python` 的环境变量回退。

## 说明

套件按用例独立建连，自建的表在结束时删除，不依赖预置数据。

运行时通过 PYTHONPATH 加载 `ref/eco/app/psycopg` 下的 psycopg 源码；可用 `PSYCOPG_PATH` 指向其他包含 psycopg 包的目录。

任一用例失败时进程返回非零，并打印完整回溯与通过/失败汇总。
