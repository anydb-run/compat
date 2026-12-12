# Valkey JSON 与 Search 上游套件实测

用上游 valkey-json 1.1.0 与 valkey-search 1.3.0 的 Python 集成测试直连真实 anydbd，验证 RFC 9535 路径、哈希与 JSON 索引、多语言分词、向量检索与聚合命令。

夹具不启动 `valkey-server`，也不下载或加载任何 C 模块二进制。`pytest_plugin.py` 把上游的 `ValkeyServerHandle` 重定向到 `compat/lib/daemon.js` 以 `mock: false` 拉起的 anydbd，每条用例仍执行上游原始断言。

上游 1.1.0 的用例仍在参数里写 v1 点路径。夹具在命令发出前把这些输入统一改写成 RFC 9535 `$` 路径，服务端本身只接受 `$` 语法，不再保留任何 v1 兼容分支。断言只按 `$` 语义比对，专门验证旧返回形状的用例进入跳过清单。

## 准备

测试环境的 Python 依赖固定在 `requirements.lock`，测试框架源码固定在 `valkeytestframework.lock` 记录的提交并放在 `py/` 下，运行期不联网克隆。

```sh
bun compat/valkey/module_suite/prepare.js
```

## 运行

```sh
bun compat/valkey/module_suite/runner.js \
  --suite all \
  --pd-endpoint-li 127.0.0.1:12379,127.0.0.1:22379,127.0.0.1:32379
```

可选参数：

- `--suite json` 或 `--suite search` 只跑一个套件
- `--host` 与 `--port` 指定 anydbd 监听地址，默认自动选择空闲端口
- `--password` 指定 anydbd 的 valkey 密码
- `--dsn` 直连已有 anydbd，跳过构建与启动
- `--no-build` 复用现有二进制
- `--timeout` 设置单条用例的 pytest 超时秒数

## 清单

`valkey_manifest.json` 逐文件列出 run 或 skip，并给出跳过原因。run 文件用 `run_test_li` 精确列出实测用例，用 `skip_test_li` 列出因 v1 点路径、模块私有 INFO、RDB 辅助数据、集群拓扑或低精度向量存储而跳过的用例。收集结果必须被清单完整覆盖，未列文件或未列选择器都会直接失败。
