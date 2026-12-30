# T3 新增六张表

## 1. 位置
- 阶段一「两端能通话，重启不丢单」。本任务推进 R-3 需求记录进数据库。
- 前置：无。等它的：T4 提供内部接口与投影。

## 2. 要知道的

**先读**
- `docs/task/ai-governance-2026-12-30/contract.md`：字段含义与状态。
- `apps/api/prisma/schema.prisma` 末尾的 `AgentGapCandidate`、`AgentGapReport`：命名与映射习惯。
- `apps/api/prisma/migrations/20261125090000_agent_gap_candidates/migration.sql`：手写迁移的样子。
- `apps/api/test/unit/agent-gap-tables-migration.test.cjs`：迁移测试的写法。

**已定**
- 迁移目录 `20261230210000_agent_tickets`，只新增，不改旧表（设计 8.3）。
- 不与业务表建外键，`requester_id` 等是逻辑引用（沿用 `AgentSession` 上方注释的规则）。六张新表之间可以建外键，`onDelete: Restrict`。
- 新代码不写解释性注释（11-22 治理决定）。
- 状态列用 `VarChar`，不用数据库枚举，与现有 `agent_*` 表一致。

**边界与测试缝**
- 改 `schema.prisma`、一个迁移、一个测试。不写服务代码。
- 测试缝：迁移测试加 `TEST_DATABASE_URL` 指向的真实 PostgreSQL。

**运行**
- `npx prisma generate --schema apps/api/prisma/schema.prisma && npm run build -w @dilee/api && node --test apps/api/test/unit/*migration*.test.cjs apps/api/test/unit/agent-tickets-migration.test.cjs`
- `npx prisma migrate deploy --schema apps/api/prisma/schema.prisma`，环境变量 `DATABASE_URL="$TEST_DATABASE_URL"`
- `npx prisma migrate diff --from-url "$TEST_DATABASE_URL" --to-schema-datamodel apps/api/prisma/schema.prisma --script`：输出中不得出现新表

**可能卡住**
- 若 `migrate diff` 对**旧表**报差异，那是既有漂移，记录下来，不修。

## 3. 表

除注明外都有 `id uuid`、`created_at`；可变表加 `updated_at`。

- `agent_tickets`：`bot_ticket_id varchar(64) 可空唯一`、`ticket_no varchar(20) 可空唯一`、`source varchar(10)`（web/feishu/import）、`requester_id uuid 可空`、`title varchar(120)`、`original_text text`、`brief text 可空`、`module varchar(20) 可空`、`page_path varchar(300) 可空`、`visibility varchar(10) 默认 normal`（normal/finance）、`client_request_id varchar(64) 可空`、`exec_state varchar(20) 可空`、`exec_snapshot jsonb 可空`、`last_seq int 默认 0`、`live_release varchar(64) 可空`、`live_at 可空`、`accepted_at 可空`、`accepted_by uuid 可空`、`acceptance_kind varchar(20) 可空`（user/delegate/timeout/import）、`cancelled_at 可空`、`revert_of_ticket_id uuid 可空`、`reverted_by_ticket_no varchar(20) 可空`。唯一 `(requester_id, client_request_id)`；索引 `(requester_id, updated_at)`、`(exec_state)`、`(updated_at)`。
- `agent_ticket_messages`：`ticket_id`、`author_id uuid 可空`、`kind varchar(20)`（original/append/acceptance/system）、`body text`、`client_request_id varchar(64) 可空`。唯一 `(ticket_id, client_request_id)`；索引 `(ticket_id, created_at)`。
- `agent_ticket_commands`：`ticket_id`、`order_no bigserial 唯一`、`type varchar(20)`、`payload jsonb`、`actor_id uuid`、`client_request_id varchar(64) 可空`、`state varchar(12) 默认 pending`、`attempt int 默认 0`、`lease_until 可空`、`leased_by varchar(80) 可空`、`result jsonb 可空`、`settled_at 可空`。唯一 `(ticket_id, client_request_id)`；索引 `(state, order_no)`、`(ticket_id, order_no)`。
- `agent_ticket_events`：`order_no bigserial 唯一`、`ticket_id`、`seq int`、`type varchar(20)`、`data jsonb`、`at timestamp`。唯一 `(ticket_id, seq)`；索引 `(type, created_at)`。
- `agent_notifications`：`user_id uuid`、`ticket_id`、`kind varchar(30)`、`dedupe_key varchar(120)`、`read_at 可空`。唯一 `(user_id, dedupe_key)`；索引 `(user_id, read_at)`。
- `agent_ticket_workers`：主键 `worker_id varchar(80)`、`version varchar(80)`、`queue_length int`、`current_ticket_no varchar(20) 可空`、`last_seen_at`。

Prisma 模型名：`AgentTicket`、`AgentTicketMessage`、`AgentTicketCommand`、`AgentTicketEvent`、`AgentNotification`、`AgentTicketWorker`。`order_no` 用 `BigInt @default(autoincrement())`。

## 4. 步骤
1. 读四处，复述任务。
2. 写失败测试，再写模型和迁移。
3. 在测试库执行迁移，做 `migrate diff`。
4. 跑全部迁移测试，提交。

## 5. 用例
| 用例 | 输入 | 期望 | 测试缝 |
|---|---|---|---|
| 1 | 迁移 SQL | 不含 `DROP`、`ALTER TABLE` 旧表、`UPDATE`、`DELETE` | 迁移测试 |
| 2 | 空库执行全部迁移 | 成功，六张表存在 | PostgreSQL |
| 3 | 同一 `(ticket_id, seq)` 插两次 | 第二次唯一冲突 | PostgreSQL |
| 4 | 两行 `ticket_no` 为空 | 都成功 | PostgreSQL |
| 5 | `migrate diff` | 新表无差异 | PostgreSQL |
