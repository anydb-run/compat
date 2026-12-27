# pgjdbc 线协议兼容性套件

本地运行时，工具按需构建并启动 `anydbd`。用 `--config` 或 `ANYDB_CONFIG` 指定独立的测试配置目录，目录中须有 `node.nt`。数据在进程退出后仍保留。

用官方 Java 驱动 pgjdbc 42.7.15 连接运行中的 anydbd，覆盖启动参数、扩展查询、服务端预备语句、批量执行、保存点、COPY 双向传输、二进制与文本编解码、目录元数据与 SQLSTATE 诊断。

## 运行

默认启动一个anydbd，随后编译并运行全部用例：

```sh
bun pg/pgjdbc/run.js
```

连接已有实例时跳过启动与构建：

```sh
bun pg/pgjdbc/run.js --no-start --no-build --host 10.0.0.5 --port 5432
```

参数：

- `--dsn`：外部实例连接串，设置后跳过构建与启动。
- `--host`、`--port`：anydbd 地址，默认 127.0.0.1:5432。
- `--db`、`--user`、`--password`：连接数据库与凭证。
- `--bin`：anydbd 可执行文件，默认 anydb/target/debug/anydbd。
- `--jar`：pgjdbc 驱动 jar，默认使用本地缓存。
- `--java`：Java 启动器，默认 java。
- `--no-build`：跳过默认的 anydb_srv 重建，复用现有二进制。
- `--no-start`：不启动新进程，直接连接现有实例。

## 驱动解析

按以下顺序查找 pgjdbc 42.7.15：

1. `--jar` 指定的路径。
2. 环境变量 `PGJDBC_JAR`。
3. `pg/pgjdbc/lib/postgresql-42.7.15.jar` 本地缓存。
4. `ref/eco/app/pgjdbc` 中用 Gradle 构建出的驱动。

以上都不存在时，从 Maven Central 下载并按 SHA-256 校验后写入本地缓存。缓存目录不纳入版本管理。

## 覆盖范围

- 启动参数：`server_version`、编码、`DateStyle`、`TimeZone`、`standard_conforming_strings`、`application_name` 等。
- 扩展查询：Parse、Bind、Describe、Execute、Sync，参数类型推断与结果类型 OID。
- 扩展查询下的 `SHOW`：Describe 阶段返回单列文本描述，Execute 阶段返回对应行。
- 服务端预备语句：`prepareThreshold` 达到后重复执行。
- 批量执行：Statement 与 PreparedStatement 两种批量模式。
- 保存点：回滚到保存点、释放保存点。
- COPY：文本与二进制导入导出，含空值。
- 编解码：整数、浮点、布尔、文本、字节串、numeric、日期时间、UUID、jsonb。
- 数组：`array[1,2,3]` 与 `array['x','y']` 的具体数组类型 OID（`_int4`、`_text`）、`getArray()` 基础类型与元素解码。
- 元数据：目录、模式、表、表类型查询。
- 诊断：唯一约束、非空约束、缺表与语法错误的 SQLSTATE。

## 说明

套件为每个用例独立建连，自建表在结束时删除，不依赖预置数据。连接时把 JVM 默认时区设为 UTC，与 anydbd 的 `TimeZone` 保持一致。

任一用例失败时进程返回非零，并打印完整回溯与通过/失败汇总。
