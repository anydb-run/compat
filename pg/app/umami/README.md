# Umami Prisma 迁移与分析查询兼容套件

本地运行时，工具按需构建并启动 `anydbd`。用 `--config` 或 `ANYDB_CONFIG` 指定独立的测试配置目录，目录中须有 `node.nt`。数据在进程退出后仍保留。

读取 Umami 上游 `prisma/migrations` 并逐条执行，随后直接导入上游 `src/queries/prisma/*` 与 `src/queries/sql/*` 的分析查询，在 AnyDB 上验证结果形状与关键数值。

上游仓库只读。套件把 `schema.prisma` 与 `migrations` 复制到 `compat/.cache/umami/prisma`，只改写其中的 `generator.output`；查询模块通过 `tsconfig.json` 的路径别名直接指向 `ref/eco/app/umami/src`，不修改上游源码，也不引入 Next.js 运行时或浏览器自动化。

## 运行

默认模式先构建并启动 `anydbd`，重建目标库，执行全部迁移，准备查询依赖与 Prisma 客户端，再运行分析查询：

```sh
bun pg/app/umami/run.js
```

只执行迁移与自省校验：

```sh
bun pg/app/umami/migrate.js
```

连接已在运行的 `anydbd` 实例：

```sh
bun pg/app/umami/run.js --dsn "postgres://anydb:secret@10.0.0.5:5432/anydb"
```

复用已有监听且跳过重建：

```sh
bun pg/app/umami/run.js --no-start --no-build --port 5432
```

参数：

- `--dsn`：外部连接串，支持 URI 与 libpq 关键字形式；指定后不再构建或启动本地进程。
- `--host`、`--port`：本地监听地址，默认 127.0.0.1:5432。
- `--db`：管理库，默认本地为 anydb，外部连接为 postgres。
- `--dbname`：迁移库名，默认 umami。
- `--user`、`--password`：登录角色与口令。
- `--bin`：anydbd 可执行文件，默认 anydb/target/debug/anydbd。
- `--prisma-cli`：已有的 Prisma 命令行入口。
- `--no-prepare`：复用 compat/.cache/umami，不再复制上游工程。
- `--no-build`：跳过 anydb_srv 重建。
- `--no-start`：连接已有监听。
- `--help`：显示帮助。

## 迁移与自省

每次运行先删除并重建目标数据库，避免上一次的残留表影响判断。

每个迁移目录在独立事务内执行。事务开始时设置 `statement_timeout=30s` 与 `lock_timeout=5s`，然后按语句逐个执行迁移文件。失败时立即停止，不再重试，也不换库重跑全部迁移；输出包含迁移目录、失败语句序号、语句摘要与 SQLSTATE。

迁移完成后运行 `prisma db pull --print`，将输出与上游 `schema.prisma` 做结构化比较，校验模型、字段、类型、可空性、索引、唯一约束与枚举。数据库无法保存 Prisma 客户端生成的默认值，`cuid`、`uuid`、`ulid`、`nanoid` 这类默认值不会出现在自省结果中；与 Prisma 默认原生类型相同的注解也会被省略。比较时统一规范化这些表示差异。

上游迁移在 `annotation.annotation_id` 上额外建立了一个与主键列相同的唯一索引，自省会把该索引附加到 id 字段。比较时允许这种与主键等价的冗余唯一索引，其他索引差异仍然报错。

## 分析查询覆盖

测试夹具固定写入两个网站、多个会话与访问、页面浏览、自定义事件、性能事件、五种属性类型以及错误事件，因此所有断言都不依赖运行时钟。

覆盖的查询：

- 站点统计：`getWebsiteStats`，包含路径过滤与排除跳出。
- 页面浏览：`getPageviewStats`，覆盖日、小时、分钟、月、年五种粒度，以及 UTC、Asia/Shanghai 两个时区。
- 流量与渠道：`getWeeklyTraffic`、`getWebsiteListCharts`、`getChannelMetrics`。
- 留存与漏斗：`getRetention`、`getFunnel`、`getFunnelChart`、`getFunnelTimes`、`getFunnelBreakdown`，包含严格模式与步骤属性过滤。
- 路径与性能：`getJourney`、`getPerformanceStats`、`getPerformance`、`getBreakdown`。
- 事件属性：`getEventData`、`getEventDataById`、`getEventDataStats`、`getEventDataFields`、`getEventDataEvents`、`getEventDataProperties`、`getEventDataValues`、`getEventDataArraySeries`、`getEventDataDateSeries`、`getEventDataNumericSeries`、`getEventDataNumericStats`、`getEventDataPropertySeries`、`getEventDataPivot`，包含事件属性过滤。
- Prisma 查询：`getWebsite`、`getWebsites`、`getUserWebsites`、`getWebsiteCount`。
- 会话与错误：`tryClaimAnonymousSession`、`errors/store` 的配额与写入、`errors/query` 的问题列表、统计、字段值、事件列表与单事件详情。

上游 `getEventDataUsage` 只实现 ClickHouse 路径，关系路径调用 `notImplemented`。套件执行该调用并断言其返回上游定义的未实现错误，其余查询全部执行真实 SQL。

ClickHouse、Kafka 与 Redis 是可选后端，不属于 PostgreSQL 查询路径。套件在 `lib/` 中提供禁用适配器，让上游模块保持可导入；任何误调用会立即报错，不会返回假数据。

每个查询执行后校验结果形状与关键数值。失败输出精确查询名与 SQLSTATE，断言失败输出 `SQLSTATE none`，进程以非零状态退出。套件不使用跳过、静态假表或模拟查询结果。

## 依赖与缓存

`compat/.cache/umami` 保存复制后的 Prisma 工程、依赖树、生成的 Prisma 客户端与查询运行所需的模块。

首次运行若本机没有 `node_modules`，会从 Bun 的安装缓存装配固定版本的依赖闭包；缓存缺少包时再执行一次在线 `bun install`。已存在的完整安装结果会直接复用。

Prisma 客户端由 `prisma generate` 生成到缓存目录，`@/generated/prisma/client` 别名指向该产物；Bun 的其他运行期依赖由 `tsconfig.json` 的别名与缓存目录共同解析。

## 说明

`run.js` 复用 07g2a 迁移执行器重建数据库，并在迁移完成后运行查询套件，不修改 `migrate.js`。

查询套件通过 `--tsconfig-override` 启动独立的 Bun 进程，避免路径别名影响其他兼容套件。
