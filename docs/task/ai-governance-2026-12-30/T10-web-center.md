# T10 工单列表与详情页面

## 1. 位置
- 阶段二「用户能在 Web 走完全程」。本任务推进 R-7 Web 能操作工单全程、R-8 权限和财务可见性。
- 前置：T8 提供公开接口与权限、T9 实时事件、通知与自动完成。等它的：T11 提单表单、附件、角标与手机布局。

## 2. 要知道的

**先读**
- `docs/task/ai-governance-2026-12-30/T8-public-api.md`、`T9-events-notifications.md`：接口与规则。
- `docs/design/dilee-ai-governance-2026-12-30.md` 第 7 节：页面布局。
- `apps/web/components/agent/agent-toolbar.tsx`、`agent-history-dialog.tsx`：样式与组件习惯。
- `apps/web/lib/api-client.ts`、`apps/web/lib/business-query-stream.ts`：请求和 SSE 重连。
- `apps/web/test/agent-history-actions.test.tsx`、`apps/web/test/testid-contract.test.tsx`：测试写法和 `data-testid` 要求。

**已定**
- 新路由 `/agent/tickets`（列表）与 `/agent/tickets/[id]`（详情）。`/agent` 对话页除工具栏增加「工单」入口外不改行为。
- 使用现有 `components/ui` 与 CSS Module、现有颜色变量。不引入 Tailwind 和新依赖。
- 类型与文案集中在 `apps/web/lib/agent-tickets.ts`；状态文案用服务端给的 `display_status` 映射，未知状态显示「状态未知」。
- 可用按钮只取自服务端 `actions[]`，前端不判断角色。
- 用户看到的文字用日常中文，不出现 gated、merge、runner 等词。分支、提交、版本放在默认折叠的「技术信息」里。
- 文案写在组件里即可，不扩充对话页的多语言表。
- 新代码不写解释性注释。

**页面要求**
- 列表：默认「等我处理」，另有「我的」「全部」；状态、模块筛选，关键字搜索；每行显示编号、标题、状态、提单人、更新时间；游标「加载更多」。
- 没有编号时显示「等待编号」。执行服务离线时顶部提示「执行服务离线，需求已保存，恢复后会自动开始」。
- 详情：顶部是状态和下一步说明；其下为需求原话、消息时间线、执行结果、操作区。
- 超时完成写「7 天未反馈，系统自动完成」，代验收写「由××代为验收」。
- 撤销：点「撤销」→ 等待预览 → 对话框显示影响 → 「确认撤销」。预览过期时提示重新预览。预览等待超过 60 秒显示「执行服务暂未响应」，不得一直转圈。
- 终止、撤销、取消使用现有确认对话框。提交中的按钮禁用；失败后保留输入内容，重试沿用同一个 `client_request_id`。
- 收到 SSE 后重新读取；断线自动重连，重连期间保留旧内容并提示。

**边界与测试缝**
- 不做提单表单、附件上传、导航角标（T11）。不改 API。
- 测试缝：Vitest 组件测试，用 msw 模拟接口；`lib` 纯函数测试。

**运行**
- `npm run test:unit --workspace=@dilee/web`、`npm run typecheck --workspace=@dilee/web`、`npm run build --workspace=@dilee/web`

**可能卡住**
- 接口返回与简报不一致时，以 `apps/api/src/modules/agent-tickets/` 的实际返回为准，并在报告里列出差异。

## 3. 步骤
1. 读五处，复述任务。
2. 写用例 1 的失败测试，打通列表。
3. 实现详情与操作，再实现撤销。
4. 接入 SSE。
5. 跑全部命令，提交。

## 4. 用例
| 用例 | 输入 | 期望 | 测试缝 |
|---|---|---|---|
| 1 | 列表返回三种状态 | 编号、标题、中文状态正确 | 页面 |
| 2 | `actions=[]` | 没有任何操作按钮 | 详情 |
| 3 | 点「可以了」 | 发送 `ok`，成功后显示已完成 | 详情 |
| 4 | 点「还不对」不填说明 | 不发送，提示填写 | 详情 |
| 5 | 撤销全程 | 预览请求 1 次；确认前没有 `revert_confirm` 请求 | 详情 |
| 6 | 提交超时后重试 | 两次 `client_request_id` 相同，输入仍在 | 详情 |
| 7 | 财务工单的受限返回 | 显示「正文仅提单人、老板和财务可见」 | 详情 |
| 8 | 离线 | 显示离线提示 | 列表 |
| 9 | 正文含 `<img onerror>` | 按文字显示，不执行 | 详情 |
| 10 | SSE 推送 | 重新读取并更新状态 | 列表 |
