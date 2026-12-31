# S3 协议兼容性测试套件

面向 AnyDB S3 网关的独立对象协议兼容性测试与上游清单对账工具，支持本地单节点、多节点批量对账与结构化 JSON 报告输出。

## 目录结构

- config.js：运行参数解析、SigV4 请求头与预签名 URL 签名、自路由访问密钥编码及端点探测
- manifest.js：解析上游 s3-tests 清单与 crates/e2e_test 用例清单，执行零静默遗漏对账
- suite/client.js：轻量级 Bun HTTP 客户端与 XML 解析辅助函数
- suite/*.js：按能力分组的在线协议用例（bucket、object、multipart、auth、policy）
- run.js：生命周期与测试执行入口（支持本地单机、多节点批量接入与仅执行清单对账）

## 运行方式

在 compat 目录下执行：

```sh
# 运行 S3 单元测试与清单对账（离线执行，无需启动 anydbd）
bun run test:s3

# 仅执行上游测试清单对账
bun s3/run.js --scope manifest

# 编译并启动本地 anydbd 执行全量 S3 在线兼容性测试
bun s3/run.js

# 连接已启动的本地或外部节点，跳过编译与启动（默认端口 9010，缺省使用根访问密钥）
bun s3/run.js --dsn http://127.0.0.1:9010 --no-build --no-start

# 连接外部单节点，仅运行指定分组
bun s3/run.js --dsn "s3://<AK>:<SK>@127.0.0.1:9010" --scope multipart

# 在标准错误输出实时打印进度诊断，同时保持 --json 标准输出为单一有效 JSON
bun s3/run.js --dsn http://127.0.0.1:9010 --no-build --no-start --scope auth --json --progress

# 多节点批量运行并输出结构化 JSON 对账报告
bun s3/run.js --dsn-li "s3://<AK>:<SK>@127.0.0.1:9011,s3://<AK>:<SK>@127.0.0.1:9012" --mode multi --json

# 同时运行单机与多节点批量对账并输出单一 JSON 报告
bun s3/run.js --dsn-li "s3://<AK>:<SK>@127.0.0.1:9011,s3://<AK>:<SK>@127.0.0.1:9012" --mode both --json
```

## 参数与批量对账说明

- `--dsn-li <uri1,uri2,...>`：以逗号分隔的多节点 S3 接入串列表，缺省时依次读取环境变量 `ANYDB_S3_DSN_LI` 与 `ANYDB_DSN_LI`；出现空项时直接报错退出。
- `--mode <single|multi|both>`：执行模式；未传 `--mode` 与 `--dsn-li` 时保持默认单机流程；传入 `--dsn-li` 且省略 `--mode` 时，若同时指定 `--dsn` 或 `ANYDB_DSN` 则取 `both`，否则取 `multi`；`multi` 与 `both` 模式下必须提供 `--dsn-li`。
- `--json`：批量模式下静默子过程标准输出并输出单一结构化 JSON 对账报告，包含 `mode`、`scope`、`implemented`（来自 `manifestSummary()` 汇总）、`executed`、`passed`、`failed`、`skipped`（固定为 `0`）、`reconciled`、`reconciliation_errors`、`daemon_errors`、`single` 与 `multi` 环境分节，以及逐用例 `name`、`group`、`status`、`ms`、`target` 字段；任一用例失败、节点不可达、服务日志命中崩溃与错误签名、目标身份不符或发现数与执行结果无法逐项对账时均按失败阻断并返回退出码 `1`。
- `--progress`（或环境变量 `ANYDB_S3_PROGRESS=1`）：将无缓冲的逐用例开始/结束进度输出到标准错误输出，即使配合 `--json` 运行也能在标准输出保持单一合法 JSON 的同时定位卡住的用例；非 `--json` 模式下默认在标准错误输出打印每个用例的开始行。
- `--request-timeout-ms <ms>` / `--case-timeout-ms <ms>`（或环境变量 `ANYDB_S3_REQUEST_TIMEOUT_MS` / `ANYDB_S3_CASE_TIMEOUT_MS`）：分别限制单次 HTTP 请求（默认 30000 毫秒）和单个用例及其清理阶段（默认 60000 毫秒）的超时上限，避免挂起请求导致空输出。
- `--scope <name>`：可选值为 `all`、`manifest`、`bucket`、`object`、`multipart`、`auth`、`policy`。

## 目标身份与逐项对账

- 所有单机与多节点目标在运行协议用例前先执行端点探测：仅接受 AnyDB S3 网关的 `x-amz-request-id` 格式 `req-<4 位十六进制核号>-<16 位十六进制序号>`，命中 RustFS 等参考服务响应或请求号格式不符时直接报错退出，防止误测参考目标。
- 本地自启的 `anydbd` 子进程会读取 `/proc/<pid>/cmdline` 校验可执行文件为预期 `anydbd`，拒绝 RustFS 参考进程或其他进程；外部节点与无进程号句柄由端点身份探测约束。
- 每个目标的执行摘要携带 `expected`、`executed`、`skipped`、`reconciled` 与端点身份，批量报告逐目标核对期望用例数与实际结果数、重复结果名、跳过标记及清单发现数；对账不一致时在 `reconciliation_errors` 中记录并返回退出码 `1`。
