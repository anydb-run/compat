# Umami Prisma 迁移与自省兼容套件

读取 Umami 上游 `prisma/migrations` 的 27 个迁移，按目录顺序逐条执行，再用 `prisma db pull --print` 校验 29 个模型与上游 `schema.prisma` 的结构一致。

上游仓库只读。套件把 `schema.prisma` 与 `migrations` 复制到 `compat/.cache/umami/prisma`，只改写其中的 `generator.output`；Prisma 命令行与依赖在缓存目录内独立解析，不需要改动 `ref/` 或 `compat/package.json`。

## 运行

默认模式先构建并启动 `anydbd-mock`，重建目标库，逐条执行迁移，最后运行自省校验：

```sh
bun pg/app/umami/migrate.js
```

连接已在运行的真实 TiKV 集群：

```sh
bun pg/app/umami/migrate.js --dsn "postgres://anydb:secret@10.0.0.5:5432/anydb"
```

复用已有监听且跳过重建：

```sh
bun pg/app/umami/migrate.js --no-start --no-build --port 5432
```

参数：

- `--dsn`：外部连接串，支持 URI 与 libpq 关键字形式；指定后不再构建或启动本地进程，套件用其中的账号连接管理库并重建目标库。
- `--host`、`--port`：本地监听地址，默认 127.0.0.1:5432。
- `--db`：管理库，默认本地为 anydb，外部连接为 postgres。
- `--dbname`：迁移库名，默认 umami。
- `--user`、`--password`：登录角色与口令。
- `--bin`：anydbd 可执行文件，默认 anydb/target/debug/anydbd。
- `--prisma-cli`：已有的 Prisma 命令行入口，跳过依赖准备。
- `--no-prepare`：直接复用 compat/.cache/umami，不再复制上游工程。
- `--no-build`：跳过 anydb_srv_mock 重建。
- `--no-start`：连接已有监听。
- `--help`：显示帮助。

## 执行模型

每次运行先删除并重建目标数据库，避免上一次的残留表影响判断。

每个迁移目录在独立事务内执行。事务开始时设置 `statement_timeout=30s` 与 `lock_timeout=5s`，然后按语句逐个执行迁移文件。日志逐条输出迁移目录与耗时。

失败时立即停止，不再重试，也不换库重跑全部迁移。输出包含迁移目录、失败语句序号、语句摘要与 SQLSTATE，进程以非零状态退出。

## 自省校验

迁移完成后运行 `prisma db pull --print`，将输出与上游 `schema.prisma` 做结构化比较，校验模型、字段、类型、可空性、索引、唯一约束与枚举。模型数量不是 29 或存在结构差异时失败。

数据库无法保存 Prisma 客户端生成的默认值，`cuid`、`uuid`、`ulid`、`nanoid` 这类默认值不会出现在自省结果中；与 Prisma 默认原生类型相同的注解（例如 `Int` 的 `@db.Integer`、`String` 的 `@db.Text`）也会被省略。比较时统一规范化这些表示差异，其余差异一律报错。

上游迁移在 `annotation.annotation_id` 上额外建立了一个与主键列相同的唯一索引，自省会把该索引附加到 id 字段。比较时允许这种与主键等价的冗余唯一索引，其他索引差异仍然报错。

## 缓存

`compat/.cache/umami` 保存复制后的 Prisma 工程、生成的依赖树与 Prisma 配置。首次运行若本机没有 `node_modules`，会从 Bun 的安装缓存装配固定的 Prisma 7.10.1 依赖闭包，因此离线环境也能运行；已存在的在线安装结果会直接复用。
