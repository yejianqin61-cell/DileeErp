# T9 实时事件、通知与自动完成

## 1. 位置
- 阶段二「用户能在 Web 走完全程」。本任务推进 R-9 上线后验收 7 天自动完成、R-10 站内通知。
- 前置：T8 提供公开接口与权限。等它的：T10 工单列表与详情页面。

## 2. 要知道的

**先读**
- `docs/task/ai-governance-2026-12-30/contract.md` 第 4、6 节。
- `apps/api/src/modules/agent-tickets/`：投影、权限函数、控制器。
- `apps/api/src/modules/business-query-agent/stream-transport.ts`：现有 SSE 的响应头、心跳与断开处理。
- `docs/design/dilee-ai-governance-2026-12-30.md` 第 7.1 节：通知谁、通知什么。

**已定**
- `GET /business-query/tickets/events` 必须声明在 `/:id` 之前。
- 流只发「哪张工单变了」：`{ticket_id, ticket_no, display_status, updated_at}`，不发正文和提示内容。页面收到后重新读取详情。
- 事件编号用 `agent_ticket_events.order_no`。带 `Last-Event-ID` 从其后续发；没有时从当前最大值开始。
- 工单事件由内存通知唤醒，每 5 秒查一次数据库兜底。不沿用 200 毫秒轮询。
- 每批发送前用权限函数过滤，角色缓存最长 30 秒。每用户最多 5 条连接，超出时关闭最旧的一条。心跳 15 秒。
- 自动完成：每小时检查一次，`live_at` 早于 7 天且待验收的工单写 `acceptance_kind=timeout`。用条件更新，保证多次运行结果相同。时间可注入。不加新依赖，用 `setInterval` 并在关闭时清除。
- 自增编号在并发事务中可能乱序提交。查询时回看最近 100 个编号并按已发集合去重，避免漏发。

**通知规则**
- 类型：`needs_info`、`stalled`（`watch` 非空且未决定）、`awaiting_acceptance`、`failed`、`not_live`。都发给提单人。
- `not_live` 另发给所有有效的 `administrator`，其内容按财务规则隐藏标题。
- 去重键 `<ticket_id>:<kind>:<seq>`；在投影的同一事务内写入；只有 `seq` 推进投影且显示状态变化时才产生。
- 导入与飞书工单没有提单人，不产生提单人通知。
- 工单离开该状态后，对应未读通知自动标为已读。
- `GET /notifications?unread=1&limit=20`、`POST /notifications/read`（`{ids}` 或 `{ticket_id}`，只影响本人）。`GET /summary` 增加 `unread`。

**边界与测试缝**
- 测试缝：真实 HTTP 加真实 PostgreSQL；自动完成用注入时间的服务。

**运行**
- 与 T8 相同

**可能卡住**
- 若信封拦截器影响 SSE，参照现有查询流的做法；仍不行则停下上报。

## 3. 步骤
1. 读四处，复述任务。
2. 写用例 1 的失败测试，打通事件流。
3. 实现通知，再实现自动完成。
4. 跑全部命令，提交。

## 4. 用例
| 用例 | 输入 | 期望 | 测试缝 |
|---|---|---|---|
| 1 | 订阅后机器人上报状态 | 2 秒内收到一条，不含正文 | HTTP |
| 2 | 断开期间产生 3 次变化，带编号重连 | 恰好补到这 3 条 | HTTP |
| 3 | 普通用户订阅，他人的财务工单变化 | 收不到 | HTTP |
| 4 | 同一事件上报两次 | 通知 1 条 | HTTP |
| 5 | 疑似卡住 → 继续 | 通知产生，随后变已读 | HTTP |
| 6 | `live_at` 为 6 天 23 小时 / 7 天 1 分钟前 | 前者不变，后者 `timeout` | 服务 |
| 7 | 用户验收与自动完成同时发生 | 只有一个生效，`kind` 与生效者一致 | 服务 |
| 8 | 标记他人的通知 | 不生效 | HTTP |
| 9 | 客户端断开 | 定时器与监听器被清除 | 服务 |
