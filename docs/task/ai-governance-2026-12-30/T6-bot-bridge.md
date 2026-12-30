# T6 接通领取、确认、上报与补发

## 1. 位置
- 阶段一「两端能通话，重启不丢单」。本任务推进 R-4 两端重启不丢命令、不重复执行。
- 前置：T4 提供内部接口与投影、T5 让机器人接受确定的命令。等它的：T7 导入历史与安全更新机器人、T12 端到端演练。

## 2. 要知道的

**先读**
- `docs/task/ai-governance-2026-12-30/contract.md` 全文。
- `tools/ticket-agent/src/main.ts`：启动顺序、退出约定、配置读取。
- `tools/ticket-agent/src/ticket-store.ts`：原子写与 `onChange`。
- `tools/ticket-agent/src/coordinator.ts` 的 `executeCommand`、`recoverOnStartup`。

**已定**
- 新文件：`bridge-client.ts`（HTTP）、`bridge-outbox.ts`（本地待发）、`bridge-worker.ts`（循环）。用内置 `fetch`，不加依赖。
- 配置：`TICKET_API_URL`（默认 `http://127.0.0.1:3001/api/v1`）、`TICKET_WORKER_KEY`、`TICKET_WORKER_ID`（默认主机名）。密钥为空则不启用桥接，机器人照旧只用飞书。
- `TICKET_API_URL` 只允许 `127.0.0.1`、`localhost`、`::1`，否则退出码 2，避免密钥外发。
- 飞书三项配置**全部为空**时不连飞书，但必须启用桥接；只填一部分仍算配置缺失。两边都没有则退出码 2。
- 待发事件存 `<ticketsDir>/outbox/`，每条一个文件，先写临时文件再改名；文件名含全局递增号以保证顺序。发送成功才删除。每张工单的 `seq` 存 `<ticketsDir>/outbox-seq.json`，丢失时从 `max(现有待发, 工单记录)` 恢复，因此 `seq` 也写入工单字段 `eventSeq`。
- 只发契约规定的变化：快照与上一次相同（忽略 `updated_at`）则不发。
- 启动时先为每张 `webTicketId` 非空的工单补发一次当前快照，再开始领取。
- 失败重试：1、2、4…最长 30 秒，加随机抖动；401/404 记录「密钥或开关不匹配」并按 30 秒重试；409 `TICKET_UNKNOWN`、400 的事件移到 `outbox/dead/` 并记日志，不阻塞后面的事件。
- 领取与上报是两个独立循环：上报失败不影响执行。
- 新代码不写解释性注释。

**边界与测试缝**
- 测试缝：对一个本地假 API（`node:http`）运行真实 `BridgeWorker`；与真实 API 的联调归 T12。
- 不改 API 代码。发现契约对不上，停下上报。

**运行**
- `cd tools/ticket-agent && npm test && npm run typecheck`

**可能卡住**
- 「已执行、未确认」时崩溃：租约到期后命令会再来。依赖 `executeCommand` 的幂等；若某种命令做不到，停下上报。
- 关闭时先停领取，再等上报循环发完当前一条，最后走现有 `drain`。

## 3. 步骤
1. 读四处，复述任务。
2. 写用例 1 的失败测试。
3. 实现客户端和待发目录，先测待发目录。
4. 实现两个循环与心跳。
5. 接入 `main.ts`，保持现有启动顺序。
6. 补全用例，跑全部测试，提交。

## 4. 用例
| 用例 | 输入 | 期望 | 测试缝 |
|---|---|---|---|
| 1 | 假 API 给一条 `submit` | 收到确认，随后快照依次到 `done`，`seq` 连续 | `BridgeWorker` |
| 2 | 执行后、确认前断开，再给同一命令 | 工单 1 张，执行 1 次，确认成功 | 同上 |
| 3 | API 停 5 次请求后恢复 | 工单照常执行；事件按序补齐，无重复文件 | 同上 |
| 4 | 有 3 条待发事件时重建 worker | 三条按原顺序发出 | 同上 |
| 5 | 第一条事件得到 400 | 移到 `dead/`，第二条照常发出 | 同上 |
| 6 | `outbox-seq.json` 被删 | 新事件的 `seq` 大于以前所有值 | 待发目录 |
| 7 | `TICKET_API_URL=http://example.com` | 退出码 2 | `main` 配置函数 |
| 8 | 只配桥接、不配飞书 | 正常启动，不连飞书 | 同上 |
