# S3 协议兼容性测试套件

面向 AnyDB S3 网关的独立对象协议兼容性测试与上游清单对账工具。

## 目录结构

- config.js：运行参数解析、SigV4 请求头与预签名 URL 签名、自路由访问密钥编码及端点探测
- manifest.js：解析上游 s3-tests 清单与 crates/e2e_test 用例清单，执行零静默遗漏对账
- suite/client.js：轻量级 Bun HTTP 客户端与 XML 解析辅助函数
- suite/*.js：按能力分组的在线协议用例（bucket、object、multipart、auth、policy）
- run.js：生命周期与测试执行入口（支持拉起本地 anydbd、接入外部集群或仅执行清单对账）

## 运行方式

在 compat 目录下执行：

```sh
# 运行 S3 单元测试与清单对账（离线执行，无需启动 anydbd）
bun run test:s3

# 仅执行上游测试清单对账
bun s3/run.js --scope manifest

# 编译并启动本地 anydbd 执行全量 S3 在线兼容性测试
bun s3/run.js

# 连接已启动的本地节点，跳过编译与启动
bun s3/run.js --no-build --no-start --access-key <AK> --secret-key <SK>

# 连接外部节点，仅运行指定分组
bun s3/run.js --dsn "s3://<AK>:<SK>@127.0.0.1:9000" --scope multipart
```

可用 `--scope` 取值：`all`、`manifest`、`bucket`、`object`、`multipart`、`auth`、`policy`。
