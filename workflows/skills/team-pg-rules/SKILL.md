---
name: team-pg-rules
description: 通用 PostgreSQL 严格模式 SQL 编写规则与避坑清单：GROUP BY 严格、HAVING 别名、SERIAL/VARCHAR/TIMESTAMP 类型差异、ON CONFLICT 约束、事务语法、连接管理、索引与执行计划、迁移幂等。在 PostgreSQL 项目里写 SQL 或数据库迁移前使用。
---

# PostgreSQL 严格模式 SQL 编写规则与避坑（通用）

> 本技能只放与具体项目无关的 PG 通用规则。**项目专属表结构与口径以当前仓库自带的技能与文档为准**，两者冲突时以仓库为准。
> **AI 不直连生产库**；需要生产证据时请有权限的人提供脱敏结果。

## 1. PG 严格模式（对比 SQLite 常见坑）

1. **`GROUP BY` 必须包含所有非聚合 `SELECT` 列**（PG 严格校验，SQLite 宽松）。
2. **`HAVING` 不能引用 `SELECT` 别名**：`HAVING cnt > 5` 必须写成 `HAVING COUNT(*) > 5`。
3. **自增主键用 `SERIAL`**（或 `GENERATED ... AS IDENTITY`），不要写 `AUTOINCREMENT`。
4. **`VARCHAR(N)` 超长直接报错**，长度不确定直接用 `TEXT`。
5. **空字符串不能写入 `TIMESTAMP` 列**：必须转成 `NULL`，禁止写 `''`。
6. **`ON CONFLICT (col)` 必须有对应的 `UNIQUE INDEX / CONSTRAINT`**，否则运行时报错。
7. **禁止 `BEGIN IMMEDIATE`**（PG 不支持），统一用 `BEGIN`。
8. **行结果与类型**：驱动返回的 `tuple` 不是带列名的 `Row`（需按游标类型转 dict）；`datetime` 不是字符串，不能直接做字符串比较。

## 2. 连接与事务

- **走项目统一的连接入口**：使用项目封装好的连接/连接池，不在业务代码里到处直接 `psycopg2.connect()`；连接用完归还（`with` / `try-finally`）。
- **参数化查询**：一律用占位符传参，禁止字符串拼接 SQL。
- **事务边界清晰**：多条写入要么全成功要么全回滚；长事务会持锁、阻塞 VACUUM，批量写入分批提交。

## 3. 索引与执行计划

- 新增高频查询条件或 JOIN 键时，同步评估索引；外键列通常需要单独建索引。
- 慢查询先跑 `EXPLAIN (ANALYZE, BUFFERS)` 看真实执行计划，再决定加索引、改写查询还是调整统计信息（`ANALYZE`）。
- 性能验证按真实数据量级（或合成压测数据）看执行计划，不只看小样本 `EXPLAIN`。

## 4. 测试提醒

- SQLite 单测拦不住 PG 严格语法与类型差异。**凡改 SQL 或表迁移，务必跑真实 PostgreSQL 的集成测试**（用项目自带的测试库夹具）。
- 迁移保持幂等（`CREATE TABLE IF NOT EXISTS`、`ADD COLUMN IF NOT EXISTS`）、可回滚；删列、改类型等破坏性变更分步发布。
- 大表加索引用 `CREATE INDEX CONCURRENTLY`（不能放在事务块里），避免长时间锁表。
