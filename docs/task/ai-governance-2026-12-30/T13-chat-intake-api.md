# T13 AI 质询、起草与确认建单的服务端

## 1. 位置
- 阶段三「用户和 AI 说清楚就能建单」。本任务推进 R-11 AI 质询后起草工单、R-12 用户确认后建单。
- 前置：T8 公开接口、T9 实时事件。等它的：T14 草稿卡、T16 演练。

## 2. 要知道的

**先读**（均在 `apps/api/src/modules/`）
- `business-query-agent/agent-orchestrator.ts`：`declareGap` 是新工具接入循环的样板。
- `business-query-agent/tools/{tool-registry,report-gap,gap-check,system-prompt}.ts`、`deepseek-llm-provider.ts`：工具定义、参数校验、提示词。
- `business-query-agent/{state-manager,stream-transport,context-manager}.ts`、控制器的 `sessionSnapshot`：事件、历史、快照。
- `agent-tickets/tickets.service.ts` 的 `createTicket`、`matchExistingCreate`、`validateOwnedAttachments`。
- `contract.md` 的 `submit`：已支持 `brief`，机器人已会把原话与整理稿分开交给执行模型。

**已定**
- 不改表，不加依赖。草稿存为 `agent_run_events` 的事件，每个 run 最多 1 张，用 `run_id` 标识。
- 新工具 `ticket_intake`，两个 operation。未知字段、超长一律返回可自纠错误：
  - `ask`：`{questions: 1–3 条，每条 ≤100 字}`。写内部事件 `ticket_ask`，传输层不推送。工具结果告诉模型：把这些问题用自然语言问用户，然后结束本轮。
  - `draft`：`{title ≤60, goal ≤1000, acceptance: 1–5 条各 ≤200, module?, page_path?, finance_related?, open_questions?: ≤5 条各 ≤200, quotes?: ≤10 条}`。写公开事件 `ticket_draft`。
- **质询计数由服务端做**：同一会话中，从最近一次草稿之后算起，已有 2 个 run 出现过 `ticket_ask` 时，再调用 `ask` 返回错误 `TICKET_ASK_LIMIT`，提示直接起草并把不清楚处写进 `open_questions`。同一 run 只允许 1 次 `ask`；`ask` 与 `draft` 不得在同一 run 都成功。
- **原话逐字可查**：`quotes` 每条必须是当前上下文内用户问题的连续子串（去首尾空白后精确比较），否则返回 `TICKET_QUOTE_INVALID`。当前 run 的问题总是自动加入。原话按发言顺序去重拼成 `original_text`，总长超过 5000 时返回错误。上下文只含本人本会话、当前档位可读的 run，并遵守 `contextRunIds`。
- `ticket_draft` 事件内容：`{title, goal, acceptance, module, page_path, finance_related, open_questions, original_text, similar:[{ticket_id,ticket_no,title,display_status}]}`。
- `finance_related`：模型给 true，或原话、目标命中 `gap-check.ts` 的 `MONEY_TERMS`（导出复用）时默认为 true；用户可在提交时改。`module=finance` 或路径以 `/finance` 开头时，仍由 `resolveTicketVisibility` 强制。
- **相似工单**：服务端计算，不经模型。范围为用户能看到正文的工单（`resolveTicketReadLevel` 为 `full`），最近 60 天或未结束，最多取 500 张；标题与原话的字符二元组 Dice 系数不低于 0.35，取前 3。计算失败不影响起草。
- `page_path` 校验：以单个 `/` 开头，不含反斜杠、控制字符、连续斜杠、协议，≤300；不合法置空，不报错。`module` 必须在 `TICKET_MODULES` 内，否则返回可自纠错误。
- 提交接口：`POST /business-query/tickets/from-draft`，`{run_id, title, goal, acceptance[], open_questions?[], module?, page_path?, finance_related?, attachment_ids?}`，长度限制同上，`goal` 放宽到 3000。
  - `run_id` 必须属于本人且有 `ticket_draft`，否则 404。
  - 原话取自事件，客户端不能传。整理稿 `brief` 由服务端拼成固定格式：目标、验收方法、待确认，写入 `agent_tickets.brief` 和 `submit` 命令的 `brief`。
  - 幂等键由服务端生成 `run:<run_id>`。同一草稿已建单时，无论内容是否不同，都返回原工单并带 `already_submitted: true`，不再建第二张。并发提交同理。
  - 同一会话有更新的草稿且本草稿未提交时，返回 409 `DRAFT_SUPERSEDED`。
  - 审计 details 记录 `source: "chat"`、`session_id`、`run_id`，不含正文。
- 会话快照每个 run 增加 `ticket_draft`（或 null），含 `status: "open" | "superseded" | "submitted"` 与 `ticket: {id, ticket_no, display_status} | null`。批量查询，不逐条查。
- 提示词（`buildSystemPrompt`）加入：
  - 用户反馈问题、想改功能或要新功能时，先判断现有功能能否解决；能就直接说明怎么用，不起草。
  - 不清楚时用 `ask` 问：哪个页面、现在怎样、希望怎样、怎样算做好。已经说过的不再问。问题用业务语言，不提技术名词。
  - 清楚后调用 `draft`，然后请用户核对草稿并点「确认建单」。用户只回复「可以」时也提醒点按钮，绝不声称已经建单。
  - 同一段对话合并成一张草稿；用户补充或更正时重新起草。
  - 查询类问题照常回答，不起草。缺口被接受后，告诉用户可以说「帮我提需求」。
- 总开关 `AGENT_TICKETS_ENABLED` 不为 `true` 时：工具不提供给模型，提示词不含上述内容，提交接口按现有方式返回 404。查询行为与今天完全一致。
- 财务权限提示与缺口判断的既有行为不变。
- `/tickets/from-draft` 声明在 `/:id` 之前。新代码不写解释性注释。

**边界与测试缝**
- 不改 `apps/web`、`tools/ticket-agent`、表结构。
- 测试缝：编排循环用假模型 provider（仿 `agent-gap-orchestrator.test.cjs`）；提交与快照用 HTTP 集成测试（仿 `agent-tickets-public-api.test.cjs`）。

**运行**
- `npm run build -w @dilee/api && npm run typecheck -w @dilee/api`
- `npm run test:unit:api`
- `node --test --test-concurrency=1 apps/api/test/integration/agent-tickets-*.test.cjs`

**可能卡住**
- Agent 模块用独立的数据库账号，只能读写 `agent_*` 表。相似工单只读 `agent_tickets`，不得让 Agent 账号读写其他表。
- `business-query-agent` 与 `agent-tickets` 不能循环依赖。需要共用的纯函数放在 `agent-tickets` 并单向引用。
- 模型工具数变化会影响既有提示词和工具清单测试：只允许按「开关打开时多一个工具」更新期望，开关关闭时原断言必须原样通过。

## 3. 步骤
1. 读完，复述任务。
2. 参数校验与原话校验的单元测试，红变绿。
3. 接入编排循环，写用例 1 至 5。
4. 提交接口与快照，写用例 6 至 11。
5. 提示词与开关，写用例 12、13。
6. 跑全部命令，提交。

## 4. 用例
| 用例 | 输入 | 期望 | 测试缝 |
|---|---|---|---|
| 1 | 模型调用 `ask` | 内部事件 1 条，SSE 收不到，工单数 0 | 编排 |
| 2 | 第 3 轮仍 `ask` | `TICKET_ASK_LIMIT`，随后可 `draft` | 编排 |
| 3 | `draft` 的引文被改了一个字 | `TICKET_QUOTE_INVALID`，模型可改正 | 编排 |
| 4 | 正常 `draft` | SSE 收到草稿，原话逐字一致，工单数仍为 0 | 编排 |
| 5 | 原话含「应收金额」 | `finance_related=true` | 编排 |
| 6 | 改标题和目标后提交 | 工单 1 张，`brief` 为改后内容，原话未变，命令带 `brief` | HTTP |
| 7 | 同一草稿并发提交 5 次，内容各不同 | 工单 1 张，其余返回同一张 | HTTP |
| 8 | 提交他人的草稿 | 404 | HTTP |
| 9 | 有新草稿后提交旧草稿 | 409 `DRAFT_SUPERSEDED` | HTTP |
| 10 | 相似工单中有他人的财务工单 | 不出现在 `similar` | HTTP |
| 11 | 建单后取会话快照 | `status=submitted` 且带编号与状态 | HTTP |
| 12 | 开关关闭 | 工具清单与提示词和改动前逐字一致 | 单元 |
| 13 | 普通查询问题 | 不产生 `ticket_*` 事件 | 编排 |
