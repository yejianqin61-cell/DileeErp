# 工单桥接契约 v1

日期：2026-12-30｜版本：1.0｜读者：T3–T12 的开发者｜上游：[AI 大治理 v1.1](../../design/dilee-ai-governance-2026-12-30.md) 第 4–6 节

两端以本文为准。发现矛盾或缺口时**停下并上报**，不自行补一个字段。

## 1. 总则

- API 前缀 `/api/v1`。响应用现有信封 `{data, meta}`，错误用现有异常过滤器格式，带稳定的 `code`。
- 字段用 `snake_case`，时间用 ISO 8601 UTC。
- 数据库是需求、消息、验收的权威；机器人文件是执行状态的权威。
- 工单号只由机器人分配。

## 2. 内部接口的防护

- 环境变量 `TICKET_WORKER_KEY`，两端相同，至少 32 字符。API 未配置或过短时，内部接口一律返回 404。
- 请求头 `x-worker-key`，用定长哈希后的 `timingSafeEqual` 比较。错误返回 404，不说明原因。
- 请求带有 `x-forwarded-for` 时返回 404：nginx 转发的请求都带这个头，机器人直连不带。
- 日志不打印密钥和命令正文。

## 3. 命令

`POST /internal/ticket-worker/claim`
- 请求 `{worker_id, version, wait_ms}`，`wait_ms` 取 0–20000。
- 响应 `{data:{command:null}}`，或：

```json
{"command_id":"uuid","type":"submit","ticket_id":"uuid","ticket_no":null,
 "payload":{},"attempt":1,"lease_until":"2026-12-30T12:00:00.000Z"}
```

- 租约 60 秒。到期未确认可再次领取，`attempt` 加一。
- 同一工单的命令按创建顺序领取；前一条未结束时，后一条不可领取。不同工单互不阻塞。
- 长等待期间不占用数据库事务；客户端断开时立即停止等待。

`POST /internal/ticket-worker/commands/:command_id/ack`
- 请求 `{status:"accepted"|"rejected", ticket_no?, code?, message?, data?}`。
- `accepted` 表示机器人**已持久接收**，不表示工单执行完。
- 重复确认：内容相同返回 200；内容不同返回 409 `COMMAND_ALREADY_SETTLED`。

命令状态：`pending` → `leased` → `accepted` | `rejected`。

| type | payload | accepted 时的 data |
|---|---|---|
| `submit` | `{text, brief?, title?, page_path?, attachments:[{id,file_name}]}` | `{bot_ticket_id}`，外层必带 `ticket_no` |
| `append` | `{text, message_id, attachments}` | `{}` |
| `cancel` | `{}` | `{}`，只允许 `received`、`queued`、`needs_info` |
| `kill` | `{}` | `{}`，只对当前执行的工单 |
| `continue` | `{}` | `{}`，只对疑似卡住的工单 |
| `retry` | `{}` | `{}`，只允许 `failed`、`needs_info` |
| `redeploy` | `{}` | `{}`，只允许部署失败的 `gated` 和 `rolled_back` |
| `revert_preview` | `{}` | 见下 |
| `revert_confirm` | `{target_ticket_no, preview_main_sha}` | `{bot_ticket_id}`，外层必带新单的 `ticket_no` |

`revert_preview` 的 data：`{main_sha, merges, files, later_overlaps, touches_database, already_reverted_by}`。
`revert_confirm` 的 `ticket_id` 是**新建的撤销单**。当前主干提交与 `preview_main_sha` 不同则拒绝。

拒绝码：`TICKET_NOT_FOUND`、`INVALID_STATE`、`NOT_ACTIVE`、`PREVIEW_STALE`、`NOTHING_TO_REVERT`、`REVERT_BLOCKED`、`WORKSPACE_UNAVAILABLE`、`INVALID_PAYLOAD`、`INTERNAL_ERROR`。

## 4. 事件

`POST /internal/ticket-worker/events`，请求 `{events:[…]}`，1–100 条：

```json
{"bot_ticket_id":"tk_x","web_ticket_id":"uuid 或 null","ticket_no":"T-0065",
 "seq":1,"type":"snapshot","at":"2026-12-30T12:00:00.000Z","data":{}}
```

- 响应 `{data:{accepted:n, duplicates:n, behind:[{bot_ticket_id, last_seq}]}}`。整批在一个事务内。
- `behind` 列出序号落后的工单，用于机器人从旧备份恢复之后。判定：事件的 `seq` 小于处理前的 `last_seq`；或 `(ticket, seq)` 已存在，但已存事件的 `type`、`at` 或 `data` 与本次不同。正常重发同一条事件不算落后。`last_seq` 取该工单处理后的值，同一工单只列一次，没有则为空数组。
- 机器人收到 `behind` 后，把本地 `seq` 提高到不低于 `last_seq`，再补发一次当前快照。
- `seq` 每张工单从 1 递增，由机器人持久保存。`(ticket, seq)` 唯一，重复的静默计入 `duplicates`。
- 找不到工单时：`web_ticket_id` 非空则返回 409 `TICKET_UNKNOWN`；为空则新建 `source=feishu`、`requester_id=null` 的工单。
- 只有 `seq` 大于 `last_seq` 的事件才更新投影。

类型与 data：
- `snapshot`：完整执行快照，见下。状态每次变化都要发。
- `progress`：`{phase, files_changed}`，只在阶段变化时发。
- `notice`：`{text}`，机器人原本要发给用户的提示。只对 `web:` 会话的工单发送，飞书工单的提示仍只发飞书。

快照字段：

```json
{"state":"building","turns_count":1,"original_text":"…","created_at":"…","updated_at":"…",
 "branch":null,"base_sha":null,"revert_of":null,"reverted_by":null,
 "watch":{"asked_at":"…","detail":"…","decided":null},
 "result":{"outcome":"completed","summary":"…","duration_ms":1,"at":"…"},
 "deploy":{"ok":true,"rolled_back":false,"release":"sha","failure":null,"warning":null,"at":"…"}}
```

`watch`、`result`、`deploy` 可为 `null`。`deploy` 取自部署引擎的结论，引擎已用健康接口核对过版本。

## 5. 心跳与导入

- `POST /internal/ticket-worker/heartbeat`：`{worker_id, version, queue_length, current_ticket_no}`，每 30 秒一次。90 秒内有心跳或领取即为在线。
- `POST /internal/ticket-worker/import`：`{tickets:[{bot_ticket_id, ticket_no, last_seq, turns:[{text,at,kind}], snapshot}]}`，1–50 条。
  - 新建为 `source=import`；终态工单 `acceptance_kind=import`，不产生通知。
  - 已存在且 `source` 不是 `import` 的跳过。响应 `{created, updated, skipped}`。

## 6. 用户看到的状态

纯函数，输入投影和验收字段，按顺序取第一个匹配：

| 条件 | `display_status` | 文案 |
|---|---|---|
| 已取消 | `cancelled` | 已取消 |
| 还没有 `exec_state` | `queued` | 排队中 |
| `received`、`queued` | `queued` | 排队中 |
| `needs_info` | `needs_info` | 需要补充 |
| `building` | `building` | 修改中 |
| `deploying`，或 `gated` 且没有失败的 deploy | `deploying` | 上线中 |
| `gated` 且 `deploy.ok=false`，或 `rolled_back` | `not_live` | 未上线 |
| `done` 且 `accepted_at` 为空 | `awaiting_acceptance` | 待验收 |
| `done` 且 `accepted_at` 非空 | `completed` | 已完成 |
| `failed` | `failed` | 未成功 |

未知的 `exec_state` 显示为 `unknown`「状态未知」，不得猜测。
「已撤销」由 `reverted_by_ticket_no` 另行标出，不改变上面的状态。

## 7. 开关

`AGENT_TICKETS_ENABLED` 只有等于 `true` 才开启，默认关闭。关闭后公开写接口返回 503 `AGENT_TICKETS_DISABLED`；公开读接口和内部接口照常，让进行中的工单走完。

## 8. 对话草稿提交的分支语义

`POST /business-query/tickets/from-draft` 可选接收 `context_run_ids`。若提供，必须非空、包含 `run_id` 自身，且全部属于当前用户的同一会话，否则返回 400 `CONTEXT_INVALID`。分支由客户端选择是产品设计（用户可以编辑旧消息重来），合法的旧分支允许提交；服务端仅在提供的分支里检查是否存在更新且当前用户可见的草稿，存在时返回 409 `DRAFT_SUPERSEDED`。

## 9. 工单编辑

`PATCH /business-query/tickets/:id`
- 请求 `{title?, module?, brief?, expected:{title?, module?, brief?}}`，至少提供一个可改字段；`title` ≤120 字且非空，`brief` ≤8000 字且非空，`module` 取枚举值。`expected` 为用户打开编辑框时看到的旧值（`module`、`brief` 可为 `null`），提交了哪个字段就必须带哪个字段的旧值，否则 400；加锁后逐字段比较，未提交字段不比较。原话不可修改。
- 权限：提单人、`laoban`、`administrator`。加锁后重读角色并用最新的可见性与归属重算权限和可读级别，再决定能否写入。不可见工单返回 404 `TICKET_NOT_FOUND`；其他普通用户返回 403 `FORBIDDEN`。看不到正文的管理员（`redacted`）仅可修改 `module`，修改 `title` 或 `brief` 返回 403 `FORBIDDEN` 且响应不含正文。
- 财务可见的工单，非财务提单人仍可编辑自己的工单。
- 状态：未取消且未完成验收时可修改 `title` 与 `module`；模块改为 `finance` 时可见性升为 `finance`，从 `finance` 改走不自动降低可见性。`brief` 仅在 `submit` 命令仍为 `pending` 且从未被领取（`attempt = 0`）时可改，并同一事务更新命令 payload 的 `brief`（手动建单无 `brief` 时允许补写）。
- 同步：`submit` 命令仍为 `pending` 且未被领取时，修改 `title` 会同步更新命令 payload 中已存在的 `title`；payload 中原本没有的字段（如 `module`）不新增。
- 响应：更新后的工单详情（与 `GET /business-query/tickets/:id` 一致，`redacted` 时不含正文）。提交内容与当前值全部相同时返回 200 与当前详情，不写审计、不更新时间、不唤醒机器人与推送；部分相同则审计只记真正变化的字段。`available_actions`（响应字段 `actions`）包含服务端计算的 `edit` 与 `edit_brief`。
- 错误码：
  - 400 `VALIDATION_ERROR`：缺少可改字段、字段为空或超长、缺少 `expected` 或提交字段对应的旧值无效。
  - 403 `FORBIDDEN`：无权编辑或无权修改脱敏工单正文。
  - 404 `TICKET_NOT_FOUND`：工单不存在或当前用户不可见。
  - 409 `INVALID_STATE`：工单已取消或已完成验收。
  - 409 `TICKET_CHANGED`：任一提交字段的 `expected` 旧值与当前值不一致；响应不得带出对方改后的内容。
  - 409 `TICKET_ALREADY_STARTED`：整理稿对应的 `submit` 命令不存在、已被领取或已处理，提示「已开始处理，请用补充说明」。
  - 503 `AGENT_TICKETS_DISABLED`：工单开关关闭。
