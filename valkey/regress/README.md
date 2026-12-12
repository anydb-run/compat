# Valkey 官方单元测试回归包

通过真实 RESP 重放 `tests/unit` 转换结果，覆盖字符串、哈希、集合、有序集合、列表、过期、事务、扫描、键空间、ACL、Lua 与 Function 等用例。

## 前置条件

- 活跃 `anydbd`，默认地址 `127.0.0.1:6379`。
- 默认密码 `secret`，与 `ANYDB_VALKEY_PASSWORD` 一致。
- 可用环境变量：
  - `ANYDB_VALKEY_ENDPOINT`：`host:port`。
  - `ANYDB_VALKEY_PASSWORD`：连接密码。
  - `VALKEY_REGRESS_FILE`：只运行指定上游文件。
  - `VALKEY_REGRESS_CASE`：只运行名称包含指定文本的用例。
  - `VALKEY_REGRESS_TRACE`：输出执行轨迹。

## 运行

```bash
cd compat/valkey/regress
cargo test
```

测试分为多个分组，分组之间通过文件锁串行访问同一逻辑库，避免 `FLUSHALL` 互相影响。

## 覆盖与跳过

- `valkey_manifest.json` 逐文件列出 `run` 或 `skip`。
- cluster、moduleapi、TLS、io-threads、MPTCP、socket-prioritization 等套件显式跳过。
- 其余跳过项按命令或内核能力记录原因，例如 `requires DEBUG`、`requires CONFIG SET`、`requires blocking client coordination`。
- `tests/binary.rs` 额外验证默认 RESP2 协商与包含 `\0`、`\xFF` 的键值往返。
