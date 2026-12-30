# T11b 站内通知入口

## 1. 位置
- 阶段二「用户能在 Web 走完全程」。本任务推进 R-10 站内通知。
- 前置：T9 实时事件、通知与自动完成；T11 提单表单、附件、角标与手机布局。等它的：T12 端到端演练。
- 来由：T10、T11 的简报只写了角标，漏了查看通知的地方。

## 2. 要知道的

**先读**
- `apps/api/src/modules/agent-tickets/notifications.controller.ts`、`ticket-notifications.service.ts`：真实字段。
- `apps/web/components/agent/agent-tickets-list.tsx`、`agent-ticket-detail.tsx`：放置位置与样式。
- `app-shell` 提供工单概况的 context（T11 返工）：`unread` 从这里取。

**已定**
- 工单中心标题旁加「通知」按钮，未读数大于 0 时显示数字，超过 99 显示 `99+`。
- 点开显示最近 20 条：一句中文说明、编号、标题、时间；未读有文字标识，不只靠颜色。点一条进入对应工单。
- 说明文案：`needs_info`「需要你补充」、`stalled`「处理时间较长，请决定继续或终止」、`awaiting_acceptance`「已上线，请验收」、`failed`「未成功」、`not_live`「未上线」；未知类型显示「有新动态」。
- 打开工单详情成功后，用 `POST /notifications/read` 的 `{ticket_id}` 标为已读，并刷新概况；失败静默。
- 提供「全部标为已读」：把列表中未读的 id 传给 `POST /notifications/read`。
- 收到实时推送时刷新未读数；面板打开时同时刷新列表。
- 不加新依赖；新代码不写解释性注释；不改 `apps/api`。

**边界与测试缝**
- 只有能进入 `/agent` 的用户才请求。测试缝：Vitest 组件测试加 msw。

**运行**
- `npm run test:unit --workspace=@dilee/web`、`npm run typecheck --workspace=@dilee/web`、`npm run build --workspace=@dilee/web`，三条都要全量通过。

**可能卡住**
- 既有测试因新请求失败时，只能减少请求或在新增测试里补模拟，不得改原断言。

## 3. 步骤
1. 读三处，复述任务。
2. 写用例 1 的失败测试并实现面板。
3. 实现已读，再接实时刷新。
4. 跑全部命令，提交。

## 4. 用例
| 用例 | 输入 | 期望 | 测试缝 |
|---|---|---|---|
| 1 | 五种类型各一条 | 文案正确，点击进入对应工单 | 面板 |
| 2 | 未读 0、3、120 | 无、`3`、`99+` | 按钮 |
| 3 | 打开详情 | 发送一次 `{ticket_id}`，未读数刷新 | 详情 |
| 4 | 全部标为已读 | 只传未读 id | 面板 |
| 5 | 读取失败 | 显示中文提示，可重试，不影响列表 | 面板 |
| 6 | 受限财务工单 | 标题显示服务端给的「财务工单」 | 面板 |
| 7 | 无通知 | 显示「暂无通知」 | 面板 |
| 8 | Esc 关闭 | 焦点回到按钮 | 面板 |
