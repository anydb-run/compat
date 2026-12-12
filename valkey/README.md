# Valkey 9.2.1 官方套件、生态应用与管理工具验证

覆盖官方 Tcl 命令套件转换、JSON 与 Search 上游套件、队列与缓存应用、Tiny RDM 管理端以及和 valkey-server 的双向复制实测。

- `tool/`：Tcl 测试转换器与命令元数据同步。
- `regress/`：Rust 回归用例。
- `module_suite/`：valkey-json 与 valkey-search 上游 pytest 套件。
- `app/`：BullMQ、asynq、Celery 与 Redisson 端到端。
- `admin_e2e/`：Tiny RDM `-tags web` 后端服务端到端。
- `repl_e2e/`：与 valkey-server 9.2.1 的双向 `PSYNC2` 实测。

各套件均直连真实 `anydbd`，不使用 `anydbd-mock`、浏览器或图形界面。
