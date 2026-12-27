# SQLsmith 随机语法树模糊测试

本地运行时，工具按需构建并启动 `anydbd`。用 `--config` 或 `ANYDB_CONFIG` 指定独立的测试配置目录，目录中须有 `node.nt`。数据在进程退出后仍保留。

用固定种子生成随机 SQL 抽象语法树，经 PostgreSQL v3 线协议持续发送到运行中的 anydbd，覆盖深层表达式、类型转换、连接与子查询，验证服务端不崩溃、不栈溢出。

## 运行

默认先用 `cargo build -p anydb_srv` 重新构建 anydbd，再在 127.0.0.1:5432 启动实例，随后回放 4 个种子、每个种子 100 条语句：

```sh
bun pg/sqlsmith/run.js
```

连接已有外部实例时传入 `--dsn`（或设置 `ANYDB_DSN`），运行器会从连接串解析 host 与 port 进行探测，不再构建或启动本地 anydbd：

```sh
bun pg/sqlsmith/run.js --dsn "host=10.0.0.5 port=5432 user=anydb password=secret dbname=anydb"
bun pg/sqlsmith/run.js --dsn "postgresql://anydb:secret@10.0.0.5:5432/anydb"
```

复用本机已运行的 anydbd 时用 `--no-start`；需要跳过默认构建时用 `--no-build`：

```sh
bun pg/sqlsmith/run.js --no-start
bun pg/sqlsmith/run.js --no-build
```

只查看生成的语句，不连接服务端：

```sh
bun pg/sqlsmith/run.js --dry-run --seed 7 --seed-count 2 --max-queries 20
```

回放会在目标库重建 `sqlsmith` schema，请只连接专用测试库，并使用权限受限的角色。

## 参数

- `--seed`：起始种子，默认 `1`。
- `--seed-count`：连续种子数量，默认 `4`，上限 `1000`。
- `--max-queries`：每个种子的语句数，默认 `100`，上限 `10000`。
- `--max-depth`：生成语法树的最大高度，默认 `6`，上限 `8`。
- `--dsn`：libpq 连接串，也可用环境变量 `ANYDB_DSN`；支持 URI 与 key-value 两种形式，优先于 host、port、user、db，并从中解析探测端点。
- `--host`、`--port`、`--user`、`--db`：本地实例 的监听端点与连接角色。
- `--bin`：anydbd 可执行文件，默认 `anydb/target/debug/anydbd`。
- `--sqlsmith-bin`：上游 SQLsmith 可执行文件；省略时使用内置生成器。
- `--no-build`：跳过默认的 `cargo build -p anydb_srv`。
- `--no-start`：直接连接已有实例，不构建也不启动本地 anydbd。
- `--dry-run`：只打印语句。

传入 DSN 时会先探测其中的 host 与 port；端点未监听时直接报错，不会回退到本地默认端点。

## 上游对接

`ref/suite/sqlsmith`（`v1.5`）依赖 C++11 与 libpqxx。构建好二进制后通过 `--sqlsmith-bin` 或环境变量 `SQLSMITH_BIN` 指定，运行器会用 `--seed`、`--max-queries`、`--target` 三个参数逐个种子回放。未提供二进制时，内置生成器承担同样的确定性回放职责，因此没有 libpqxx 的机器也能执行。

## 判定

回放仅以服务端崩溃为失败：连接中断、anydbd 退出，或日志出现 `panicked at`、`stack overflow`、`fatal runtime error`、`SIGSEGV`、`SIGABRT`、`core dumped` 之一即返回非零。普通 SQL 错误是模糊测试的正常输出，不视为失败。

`generator.test.js` 校验同一份种子产生完全相同的语句列表、参数上限被正确钳制，并用 PostgreSQL 语法解析器确认生成语句始终可解析；`run.test.js` 校验 key-value 与 URI 两类 DSN 的端点解析，以及默认构建、`--no-build`、`--no-start` 与外部端点的开关组合：

```sh
bun run test:sqlsmith
```

## 配套加固

本次回放定位并修复了两类栈耗尽缺陷，回归用例分别位于 `anydb/db/pg/parser/tests/regress.rs` 与 `anydb/db/pg/binder/tests/stack_depth.rs`：

- 解析器只按语法深度计数，嵌套函数调用等结构在计数到达上限前就耗尽线程栈；现同时按栈指针位移检查预算，超限返回 `54001`。
- 绑定器递归深度跟随抽象语法树而非语法深度，扁平的长 `AND`/算术链、连接链与集合运算链、嵌套子查询都会溢出；现按栈预算返回 `54001`，连接树判定改为迭代遍历。
