# T4 提供内部接口与投影

## 1. 位置
- 阶段一「两端能通话，重启不丢单」。本任务推进 R-4 两端重启不丢命令、不重复执行。
- 前置：T3 新增六张表。等它的：T6 接通领取、确认、上报与补发；T8 提供公开接口与权限。

## 2. 要知道的

**先读**
- `docs/task/ai-governance-2026-12-30/contract.md` 全文：接口、字段、拒绝码、状态映射都以它为准。
- `apps/api/src/app.module.ts`：模块怎样注册。
- `apps/api/src/platform/http/api-exception.filter.ts`、`response-envelope.interceptor.ts`：错误与信封格式。
- `apps/api/test/integration/` 中任意一个测试：怎样连接真实 PostgreSQL。
- `apps/api/src/platform/http/request-log.middleware.ts`：确认日志不含请求体和请求头。

**已定**
- 新模块 `apps/api/src/modules/agent-tickets/`，用 `PrismaService`；不改 `business-query-agent`。
- 文件分工：`worker-auth.guard.ts`、`worker.controller.ts`、`worker.dto.ts`、`ticket-commands.service.ts`、`ticket-projection.service.ts`、`display-status.ts`（纯函数）、`agent-tickets.module.ts`。
- 领取用条件更新（`updateMany` 带状态和旧租约条件，检查 `count===1`）。禁止 `$queryRawUnsafe`；能不用原生 SQL 就不用。
- 时间由可注入的 `now()` 提供，便于测试租约和在线判断。
- 新代码不写解释性注释。`TICKET_WORKER_KEY`、`AGENT_TICKETS_ENABLED` 写入 `.env.example` 和 `apps/api/.env.example`，值留空。

**投影规则**
- 收到 `snapshot`：更新 `exec_state`、`exec_snapshot`、`last_seq`；首次 `done` 且 `deploy.ok=true` 时写 `live_release`、`live_at`。
- `turns_count` 增加且状态离开 `done` 时，清空 `accepted_at`、`accepted_by`、`acceptance_kind`、`live_at`、`live_release`。
- 快照带 `revert_of` 且状态为 `gated`、`deploying`、`done`：目标工单写 `reverted_by_ticket_no`。
- 确认 `submit`、`revert_confirm` 为 `accepted`：同一事务写入工单的 `ticket_no`、`bot_ticket_id`。事件先于确认到达时，用事件中的编号补上；两者不一致返回 409 `TICKET_IDENTITY_CONFLICT`。
- `submit` 被拒绝：`exec_state=failed`，快照的 `result.summary` 写拒绝说明。
- `cancel` 被接受：写 `cancelled_at`。
- 除 `bot_ticket_id` 外，不得用 `title` 或正文匹配工单。

**边界与测试缝**
- 本任务不做公开接口、权限和通知。
- 测试缝：对 `AppModule` 起真实 HTTP，加真实 PostgreSQL；`display-status` 直接测。

**运行**
- `npm run build -w @dilee/api && node --test apps/api/test/unit/agent-tickets-*.test.cjs`
- `TEST_DATABASE_URL=… DATABASE_URL="$TEST_DATABASE_URL" node --test --test-concurrency=1 apps/api/test/integration/agent-tickets-*.test.cjs`
- `npm run typecheck -w @dilee/api`

**可能卡住**
- 若现有集成测试起不了 `AppModule`，改为直接起模块并写明原因；若仍不行，停下上报。

## 3. 步骤
1. 读五处，复述任务。
2. 写用例 1 的失败测试，打通「插入命令 → 领取 → 确认」。
3. 实现守卫、领取、确认。
4. 实现事件、投影、心跳、导入。
5. 实现 `display-status`，按契约第 6 节逐行测试。
6. 补全用例，跑全部命令，提交。

## 4. 用例
| 用例 | 输入 | 期望 | 测试缝 |
|---|---|---|---|
| 1 | 插入一条 `submit`，领取后确认 `T-0065` | 工单得到该编号，命令为 `accepted` | HTTP |
| 2 | 缺密钥、错密钥、带 `x-forwarded-for`、服务端未配密钥 | 都是 404，响应相同 | HTTP |
| 3 | 20 个并发领取，1 条命令 | 恰好 1 个得到命令 | HTTP |
| 4 | 领取后租约过期再领取 | 同一命令，`attempt=2` | HTTP |
| 5 | 同工单两条命令 | 第一条确认前领不到第二条；另一工单的命令可领 | HTTP |
| 6 | 相同确认两次；再发不同确认 | 200、200、409 | HTTP |
| 7 | 事件 1、2 重发，再发 3 | 事件表 3 行；`last_seq=3`；`duplicates` 正确 | HTTP |
| 8 | 先收 seq 3，再收 seq 2 | 投影保持 3 的内容，两行都保存 | HTTP |
| 9 | 导入 3 张两次 | 第二次 `created=0`，行数不变 | HTTP |
| 10 | 契约第 6 节每一行 | `display_status` 一致；未知状态为 `unknown` | 纯函数 |
