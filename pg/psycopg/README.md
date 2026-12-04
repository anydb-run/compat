# psycopg 3 线协议兼容性套件

用官方 Python 驱动 psycopg 3.3.9 连接运行中的 anydbd，覆盖扩展查询、参数类型推断、流水线、COPY 双向传输、监听通知、取消请求与二进制编解码。

## 运行

默认在 127.0.0.1:5432 启动一个确定性的 mock anydbd，随后运行全部用例：

```sh
bun pg/psycopg/run.js
```

连接已有实例时跳过启动：

```sh
bun pg/psycopg/run.js --no-start --dsn "host=10.0.0.5 port=5432 user=anydb password=secret dbname=anydb"
```

参数：

- `--dsn`：连接字符串，默认使用本地 mock 实例。
- `--host`、`--port`：mock 实例监听地址，默认 127.0.0.1:5432。
- `--bin`：anydbd 可执行文件，默认 anydb/target/debug/anydbd。
- `--python`：Python 解释器，默认 python3。
- `--build`：启动前重新构建 anydbd。
- `--no-start`：不启动新进程，直接连接现有实例。

## 说明

套件按用例独立建连，自建的表在结束时删除，不依赖预置数据。

运行时通过 PYTHONPATH 加载 `ref/eco/app/psycopg` 下的 psycopg 源码；可用 `PSYCOPG_PATH` 指向其他包含 psycopg 包的目录。

任一用例失败时进程返回非零，并打印完整回溯与通过/失败汇总。
