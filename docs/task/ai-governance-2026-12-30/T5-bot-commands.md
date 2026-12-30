# T5 让机器人接受确定的命令

## 1. 位置
- 阶段一「两端能通话，重启不丢单」。本任务推进 R-4 两端重启不丢命令、不重复执行。
- 前置：T1 限定执行进程的环境变量。等它的：T6 接通领取、确认、上报与补发。

## 2. 要知道的

**先读**
- `docs/task/ai-governance-2026-12-30/contract.md` 第 3、4 节：命令、拒绝码、快照字段。
- `tools/ticket-agent/src/coordinator.ts`：`createTicket`、`appendTicket`、`startRun`、`checkRevert`、`confirmRevert`、`enqueueDeploy`、`recoverOnStartup`。
- `tools/ticket-agent/src/coordinator-watchdog.ts`：`handleKillRun`、`handleContinueRun` 的条件。
- `tools/ticket-agent/src/coordinator-deploy.ts`：部署结论怎样落到工单。
- `tools/ticket-agent/src/ticket-store.ts`：所有写入都经过哪些方法。

**已定**
- 新增公开方法 `Coordinator.executeCommand(command): Promise<CommandOutcome>`，不经过 `dispatch` 模型。`CommandOutcome` 为 `{status, ticketNo?, code?, message?, data?}`。
- 幂等靠现有去重：`messageId = web:<command_id>`。同一命令再次执行，返回第一次的结果，不新建、不追加、不重复排队。
- 网页工单的 `chatId = web:<ticket_id>`，工单新增 `webTicketId`、`deploy` 两个可选字段；旧文件没有它们也要能读。
- 新文件 `src/channel-router.ts` 实现 `FeishuTransport`：`web:` 开头的目标不发飞书，`replyText`、`sendText` 转成 `notice` 回调，卡片方法返回 `web-card:<uuid>`；其余原样交给飞书实现。飞书实现可以为 `null`，此时非网页目标只记日志。
- `TicketStore` 增加 `onChange(listener)`，在每次成功落盘后同步通知；监听器抛错不得影响写入。
- 部署批次结束时，对每张涉及的工单先写 `deploy` 结论，再改状态。
- 附件只把文件名写进提示词，并说明「附件内容未提供」；不下载。
- 新代码不写解释性注释。飞书的现有行为和文案一律不变。

**边界与测试缝**
- 不发网络请求，不改 `main.ts`（T6 做）。
- 测试缝：`Coordinator.executeCommand`，用假 DSH、假部署和临时目录，与现有测试相同。

**运行**
- `cd tools/ticket-agent && npm test && npm run typecheck`

**可能卡住**
- `submit` 的持久化分两步：写工单、改为 `queued`。若进程在两步之间退出，重复执行同一命令必须能补上排队，而不是只返回「重复」。`append`、`retry`、`redeploy` 同理。
- 若必须改变飞书侧行为才能实现，停下上报。

## 3. 命令规则
- `submit`：正文取 `text`；有 `brief` 时附加在后，标明「助手整理，仅供参考，与原话冲突时以原话为准」。两者在工单里分开保存。
- `append`：撤销单拒绝 `INVALID_STATE`。`deploying` 中允许，沿用现有「部署后重新排队」逻辑。
- `cancel`：只对未开工的工单；状态改为 `failed`，结果写「用户已取消」，并确保排队任务轮到它时跳过。
- `kill`、`continue`：不是当前执行的工单返回 `NOT_ACTIVE`；没有疑似卡住的询问时，`continue` 返回 `INVALID_STATE`。
- `redeploy`：触发一次部署批次。`rolled_back` 的工单先改回 `gated`，否则批次不会选中它。
- `revert_preview`：返回主干提交和影响，不改任何东西。
- `revert_confirm`：再次检查主干提交，不同则 `PREVIEW_STALE`；通过则建撤销单并排队。

## 4. 步骤
1. 读五处，复述任务。
2. 写用例 1 的失败测试。
3. 实现存储字段、`onChange`、路由传输。
4. 逐个实现命令，每个先写失败测试。
5. 跑全部测试（现有测试不得修改预期）和类型检查，提交。

## 5. 用例
| 用例 | 输入 | 期望 | 测试缝 |
|---|---|---|---|
| 1 | `submit` | 建单、执行、合并、部署到 `done`；飞书实现收到 0 次调用；模型分诊 0 次 | `executeCommand` |
| 2 | 同一 `submit` 执行两次 | 1 张工单，执行 1 次，两次返回同一编号 | 同上 |
| 3 | 工单停在 `received`，重发 `submit` | 继续执行到终态 | 同上 |
| 4 | 执行中 `append` 一次，重复发 | 只多一轮，执行共 2 次 | 同上 |
| 5 | `cancel` 排队中的工单 | 不执行；执行中的工单取消返回 `INVALID_STATE` | 同上 |
| 6 | 对未执行的工单 `kill` | `NOT_ACTIVE` | 同上 |
| 7 | 预览后主干前进，再确认撤销 | `PREVIEW_STALE`，主干不变 | 同上，真实临时 git 仓库 |
| 8 | 部署失败、自动回滚各一次 | `deploy` 字段正确；`redeploy` 后到 `done` | 同上 |
| 9 | 读取没有新字段的旧工单 | 正常 | `TicketStore` |
