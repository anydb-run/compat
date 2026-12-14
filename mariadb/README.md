# MariaDB 13 兼容性套件与无头应用验证

本目录覆盖 MariaDB 13 的官方回归套件转换、错误码同步与无头应用验证。

## 套件

- `tool/mariadbErrSync.js`：从 `ref/protocol/mariadb` 的 `errmsg-utf8.txt` 与
  `VERSION` 生成 `mariadb_errcodes.json`，`--write-rust` 同时生成
  `anydb/db/mariadb/err/src/mariadb_err_gen/`。
- `tool/mariadbConvert.js`：把 `mysql-test/main` 的有界清单转换为
  `regress/<name>.json`，并串行调用错误码同步与 Rust 语料生成。
- `tool/mtrRun.js`：通过标准 MySQL 线协议执行转换后的语句流，逐条比较
  MariaDB `.result` 投影出的行与错误。
- `tool/mariadbRustGen.js`：把转换后的语句输出为分片的解析器语料。

```sh
./upgrade.sh convert --only mariadb
cd compat && bun run test:mariadb
bun mariadb/tool/mtrRun.js --dsn 'mysql://anydb:secret@127.0.0.1:3306/mtr'
```

## 应用验证

覆盖 WordPress、Gitea、Ghost、Directus、Adminer 与 phpMyAdmin。

`mtr_tier1.txt` 只登记转换器支持的有界用例；不支持的指令会在转换阶段带着
文件与行号硬失败，不会静默跳过。
