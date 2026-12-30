# T8 提供公开接口与权限

## 1. 位置
- 阶段二「用户能在 Web 走完全程」。本任务推进 R-7 Web 能操作工单全程、R-8 权限和财务可见性、R-9 上线后验收。
- 前置：T4 提供内部接口与投影。等它的：T9 实时事件与通知、T10 工单列表与详情页面。

## 2. 要知道的

**先读**
- `docs/task/ai-governance-2026-12-30/contract.md` 第 3、6、7 节。
- `docs/design/dilee-ai-governance-2026-12-30.md` 第 5、6.2、8.1 节。
- `apps/api/src/modules/agent-tickets/`：T4 的服务与状态函数。
- `apps/api/src/modules/business-query-agent/query-permission.guard.ts`、`access-level.ts`：怎样读取有效角色。
- `apps/api/src/platform/attachments/attachments.controller.ts`：附件上传与下载，注意下载只校验登录。

**已定**
- 控制器前缀 `business-query/tickets`，先过 `AuthenticationGuard`。没有任何有效角色的用户返回 403。角色每次请求重新读取。
- 角色判断：老板 `laoban`、财务 `caiwu`、管理员 `administrator`。
- 权限只由纯函数 `ticket-policy.ts` 判断，控制器和服务都调用它。
- 写操作在一个事务里写消息、命令和审计（`AuditService.record` 传事务客户端），审计不写正文。
- 每个写请求带 `client_request_id`（8–64 字符）。相同键相同内容返回原结果；内容不同返回 409 `IDEMPOTENCY_CONFLICT`。
- 附件关联复用 `attachment_links`：随提单的 `entity_type=agent_ticket`、`entity_id=工单 id`；随补充的 `entity_type=agent_ticket_message`、`entity_id=消息 id`。
- 幂等的内容比对用已存的原字段与命令 `payload`，附件按 id 集合比较；不加哈希列。
- 确认撤销时先对目标工单加行锁（事务内条件更新 `updated_at`），再检查有无未结束的撤销单，防止并发建两张。
- 网页端造成的任何变化（补充、验收、取消）都要更新 `agent_tickets.updated_at`，T9 靠它推送。
- 新代码不写解释性注释。

**边界与测试缝**
- 不做 SSE、通知、定时任务（T9）和页面。
- 测试缝：真实 HTTP 加真实 PostgreSQL，用内部接口扮演机器人。

**运行**
- 与 T4 相同，另加 `npm run test:unit:api`

**可能卡住**
- 附件下载接口目前登录即可访问。工单附件必须经 `GET /business-query/tickets/:id/attachments/:attachmentId` 按工单权限下载；不改通用接口，在报告里写明通用接口的残余风险。

## 3. 接口

| 接口 | 要点 |
|---|---|
| `POST /` | `{client_request_id, text 1–5000, title?, module?, page_path?, finance_related?, attachment_ids? ≤5}`；附件必须是本人上传且未删除；201 |
| `GET /` | `scope=mine|all|action_required`、`status`、`module`、`q`、`cursor`、`limit ≤50`；按 `updated_at,id` 倒序的游标 |
| `GET /summary` | `{action_required, worker:{online,last_seen_at,current_ticket_no,queue_length}, enabled, can_create}` |
| `GET /:id` | 详情、消息、附件、可用操作 `actions[]`、最近一次撤销预览 |
| `POST /:id/messages` | `{client_request_id, body 1–5000, attachment_ids?}` → `append` |
| `POST /:id/actions` | `{client_request_id, action, preview_command_id?}`；返回 `{command_id}` |
| `GET /:id/commands/:commandId` | 命令结果，用于等待撤销预览 |
| `POST /:id/acceptance` | `{client_request_id, verdict:"ok"|"not_ok", body?}` |

规则：
- 标题缺省取正文首行前 40 字。`module` 只能是 `sales procurement production warehouse finance hr qc home reports other`。
- `finance_related`、`module=finance` 或 `page_path` 以 `/finance` 开头时，`visibility=finance`。
- 普通工单：所有有角色的用户可读。财务工单：提单人、`laoban`、`caiwu` 可读全部；`administrator` 只读编号、状态、时间和执行阶段，标题显示「财务工单」，正文、消息、附件、`result.summary`、`notice`、预览文件名都不返回；其余用户在列表看不到，直接访问返回 404。
- 搜索不得让管理员通过 `q` 猜出财务工单正文。
- 操作权限（同时要求状态允许）：`cancel kill continue retry redeploy revert_preview revert_confirm` 限提单人、`laoban`、`administrator`；补充对可读正文者开放；验收限提单人（记 `user`），`laoban`、`administrator` 记 `delegate`。
- `revert_confirm` 必须引用本工单 15 分钟内、已接受的 `revert_preview`，由服务端取其 `main_sha`；同一事务新建撤销单（`revert_of_ticket_id`、提单人为操作者、`visibility` 继承原单）。已有未结束撤销单时返回 409。
- `not_ok` 必须带 `body`，写 `acceptance` 消息并发 `append`；验收只允许 `awaiting_acceptance`。
- 被取消的工单不接受补充。撤销单不接受补充。
- 工单还没有编号时，允许补充和取消；取消排在 `submit` 之后由机器人处理。
- 开关关闭时按契约第 7 节处理。执行服务离线时照常接受写入，由页面说明在排队。

## 4. 步骤
1. 读五处，复述任务。
2. 先写 `ticket-policy` 的全矩阵失败测试：4 种角色 × 是否提单人 × 是否财务 × 每个操作。
3. 实现创建和详情，用内部接口走通用例 1。
4. 实现其余接口，先红后绿。
5. 跑全部命令，提交。

## 5. 用例
| 用例 | 输入 | 期望 | 测试缝 |
|---|---|---|---|
| 1 | 提单 → 机器人执行到 `done` → `ok` | `completed`，`acceptance_kind=user` | HTTP |
| 2 | 同一 `client_request_id` 并发提交 10 次 | 1 张工单、1 条命令 | HTTP |
| 3 | 其他普通用户终止、撤销、验收 | 403，无命令写入 | HTTP |
| 4 | 管理员读财务工单：详情、列表、搜索、命令结果 | 响应全文不含正文中的标记字符串 | HTTP |
| 5 | 普通用户读他人财务工单 | 404 | HTTP |
| 6 | `not_ok` | 原单多一轮，状态回到 `queued` | HTTP |
| 7 | 过期预览、别的工单的预览、被拒绝的预览 | 均拒绝，不建撤销单 | HTTP |
| 8 | 使用他人上传的附件 | 400 | HTTP |
| 9 | 翻页时有工单更新 | 不出现重复行 | HTTP |
| 10 | 开关关闭 | 写 503，读 200，内部接口可用 | HTTP |
