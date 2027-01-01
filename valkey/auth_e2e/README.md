# Valkey 认证与令牌吊销端到端验证

直连真实 `anydbd` 的 PostgreSQL 与 Valkey 双监听端口，针对 `EV1_06` 验证以下安全与控制面语义：

- `SELECT anydb.valkey_enable()` 获取租户 Valkey `resource_id`
- 隔离角色与 `SELECT anydb.valkey_acl_set(...)` 前缀授权，通过 `SELECT anydb.token_new(...)` 签发 `adb1.*` 令牌
- `AUTH <resource_id> <token>` 登录、允许前缀内读写删、越界前缀返回 `NOPERM`、`QUIT` 正确断开连接
- `SELECT anydb.token_revoke(<credential_id>::bigint)` 吊销令牌并核对 `anydb.token_ls` `enabled=false`
- 吊销后新连接 `AUTH` 立即拒绝（`WRONGPASS` / `NOAUTH`），已认证长连接在刷新窗口内拒绝后续命令（`NOAUTH`）

## 运行

本地双监听启动（默认）：

```sh
bun compat/valkey/auth_e2e/run.js
```

连接已运行的线上集群（如 `EV1_06` 真机验收）：

```sh
bun compat/valkey/auth_e2e/run.js \
  --dsn valkey://:<valkey_pw>@10.0.0.5:6379 \
  --pg-dsn postgres://anydb:<pg_pw>@10.0.0.5:5432/anydb
```

仅验证离线单测与 mock TCP 闭环（不触发编译或外部网络）：

```sh
bun test compat/valkey/auth_e2e/run.test.js
```
