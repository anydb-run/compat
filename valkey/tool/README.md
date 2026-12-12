# Valkey 测试转换工具

把上游 `tests/unit` 的 Tcl 用例转换成 Rust 回归包，并保持命令表与上游 JSON 同步。

## 运行

```bash
cd compat
bun valkey/tool/valkeyCmdSync.js
bun valkey/tool/valkeyConvert.js
```

`upgrade.sh convert --only valkey` 会按顺序调用这两个脚本。

## valkeyCmdSync.js

- 调用 `anydb/db/valkey/proto/tool/command_table_gen.js` 重新生成静态命令表。
- 生成后执行 `git diff --exit-code -- anydb/db/valkey/proto/src/command_table`，不一致即失败。
- 逐字段核对 `arity`、`key_spec_li` 与 `acl_cat`，保留 `arity: -1` 和 `key_specs.last_key: -1` 的原始语义。
- 输出 `valkey_commands.json`。

## valkeyConvert.js

- 单次线性扫描每个 Tcl 文件，解析花括号、引号、变量、命令替换与 `{*}` 展开。
- 逐文件在 `valkey_manifest.json` 中标记 `run` 或 `skip`，覆盖全部 188 个上游文件。
- `valkey_case_skip.json` 记录用例级跳过原因。
- 生成 `valkey/regress/cases/*.json` 与 `valkey/regress/tests/suite.rs`。
- `valkeyRustGen.js` 仅作为内部模块，不进入 `ref/manifest.nt`。

## 测试

```bash
cd compat
bun run test:valkey
```
