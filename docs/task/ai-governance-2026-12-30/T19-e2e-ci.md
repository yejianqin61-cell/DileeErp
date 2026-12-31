# T19 浏览器用例适配新界面，并能在 CI 中运行

## 1. 任务位置
- 新界面上线后，CI 的 `Browser E2E gate` 会有 8 条旧用例因界面改动失败，另有三套新用例与 CI 已启动的 API 抢 3001 端口。它不阻止部署，但必须恢复为有效的回归检查。

## 2. 须知
**先读**
- `.github/workflows/test.yml` 的 `chain` 任务：先启动 API（3001）和 Web（3000），再跑 `npm run test:e2e`。
- `tests/e2e/agent-e2e-harness.mjs`、`agent-chat-ticket.spec.mjs`、`agent-ui-layout.spec.mjs`、`agent-tickets.spec.mjs`：自己在 3001 启动脚本化 API。Web 的 `/api` 转发地址在构建时写死为 3001。
- `tests/e2e/agent-session.spec.mjs`、`agent-long-answer.spec.mjs`、`business-query-recovery.spec.mjs`：8 条失败用例。
- `apps/web/components/agent/agent-composer.tsx:105`：完成后不再显示阶段文字。
- `docs/task/ai-governance-2026-12-30/ui-plan.md`：界面改动的依据。

**已定**（PM 2026-12-31）
- 新界面是用户确认的，不改产品代码。只改 `tests/e2e/`、`package.json` 的脚本和 `.github/workflows/test.yml`。
- 旧用例里「等到已完成」改为等价而明确的完成条件：阶段提示消失、停止按钮消失、对应这一轮的回答可见且没有错误提示。不能只等提示消失，否则出错也会通过。
- 「新建对话」等入口改用新界面左侧列的真实可见入口。其余行为断言不得删除或放宽，尤其是「没有第二次提交」「刷新后恢复」「断线后恢复」。
- 三套自带 API 的用例与共享 API 的用例分成两次运行：在 `chain` 里，先跑自带 API 的三套，再启动共享 API 跑其余的。两次运行都必须计入结果。`npm run test:e2e` 仍运行共享 API 的那部分，新增脚本 `test:e2e:scripted` 运行三套。新增的用例文件不会被漏跑，需要有测试或检查保证。
- 不改 `deploy gate` 的组成。
- `raw-material-movement.spec.mjs` 在 `main` 上本来就失败（当前库存量期望 10，实际 -2），不在本任务范围，不要改也不要跳过。

**运行**
- 本机没有 Playwright 自带浏览器，用系统 Chrome。旧用例通过临时配置文件加 `channel: "chrome"` 运行，用完删除，不提交。
- 按 `chain` 的步骤完整演练一遍：新建库 → `db:test:prepare` → 种子数据 → 构建 → 两次运行。数据库只用容器 `dilee-gov-test-pg` 里自己新建的 `dilee_test_t19`（127.0.0.1:55439，用户 dilee，密码 dilee-gov-local），结束后删除这个库。
- 只停止自己启动的进程，按 PID。

**停止条件**：发现失败反映的是真实的产品缺陷，而不是用例过时：停下并报告，附证据。

## 3. 用例
| 编号 | 输入 | 期望 |
|---|---|---|
| 1 | 8 条旧用例在新界面运行 | 通过，行为断言完整 |
| 2 | 三套自带 API 的用例，按 CI 步骤运行 | 22 条通过，没有端口冲突 |
| 3 | 让回答以错误结束 | 完成条件不成立，用例失败 |
| 4 | 新增一个未归类的 `.spec.mjs` 文件 | 检查报错或自动归入其中一次运行 |

## 4. 修订记录
- 2026-12-31：首轮确认 `cold_start_shows_the_cached_answer_before_the_server` 反映真实退步：`apps/web/app/agent/page.tsx` 等共享会话列表加载完才读本地缓存。PM 准许在本任务内修它，产品改动只限该文件。
- 要求：共享列表未返回时，先显示本地缓存的回答，发送按钮保持不可用；列表返回后以服务端为准，不重复请求会话列表；列表失败时沿用现有离线提示与错误处理；`?new`、指定会话、提需求入口的行为不变；切换用户不显示他人缓存。
- 2026-12-31 首轮评审后补充：① 显示缓存会话期间用户已输入内容，列表返回后，只要该会话仍在列表里，就留在该会话并加载它的服务端内容，不切到最新会话；该会话已不在列表里时，切到最新会话并保留用户输入的文字。用户没有输入时仍切到最新会话。② 列表未返回期间缓存才就绪时，要补读缓存。
