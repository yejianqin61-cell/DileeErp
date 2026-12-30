# T7 导入历史与安全更新机器人

## 1. 位置
- 阶段一「两端能通话，重启不丢单」。本任务推进 R-5 历史工单导入且编号连续、R-6 机器人能安全更新。
- 前置：T6 接通领取、确认、上报与补发。等它的：生产切换。

## 2. 要知道的

**先读**
- `docs/task/ai-governance-2026-12-30/contract.md` 第 5 节：导入接口。
- `tools/ticket-agent/src/ticket-store.ts`：历史文件的字段。
- `tools/ticket-agent/src/bridge-client.ts`、`bridge-outbox.ts`：复用请求与快照构造。
- `scripts/deploy/ticket-bot/backup-tickets.sh`：本目录脚本的写法与测试方法。

**已定**
- 导入：`tools/ticket-agent/scripts/import-history.ts`，参数 `--tickets-dir`、`--dry-run`。**默认只预览**，加 `--apply` 才写入。只读工单目录，绝不修改。
- 导入跳过 `webTicketId` 非空的工单。损坏的文件列出文件名，并以非 0 结束，不静默跳过。
- 导入后核对：数量、最大编号、各状态数量。不一致则非 0。输出不打印工单正文。
- 更新：`scripts/deploy/ticket-bot/update-bot.sh`，参数 `--source <仓库内 tools/ticket-agent>`、`--target /opt/dilee/agent/ticket-agent`、`--tickets`、`--pm2-name dilee-ticket-bot`。
- 更新前检查：任何工单处于 `received`、`queued`、`building`、`gated`、`deploying` 则拒绝；`gated` 且 `deploy.ok=false` 不算占用。没有强制参数。
- 切换方式：在同级目录装好并类型检查新版，停机器人，再次检查占用，把旧目录改名为 `<target>.previous`，新目录改名就位，启动。30 秒内进程不稳定就换回旧版并启动。
- 目标目录中的 `.env*` 必须带到新版；`--tickets` 不得位于目标目录内，否则拒绝。
- 启动方式沿用现有 pm2 记录：只用 `pm2 stop` 与 `pm2 restart --update-env`，不用 `pm2 delete`。

**边界与测试缝**
- 只新增脚本、测试、文档。不连接任何真实服务器。
- 测试缝：导入对本地假 API；更新用 `PATH` 里的假 `pm2`、假 `npm` 在临时目录真实运行。

**运行**
- `cd tools/ticket-agent && npm test && npm run typecheck`
- `node --test scripts/deploy-ticket-bot.test.mjs && npm run test:deploy`

**可能卡住**
- 若仓库中找不到机器人在 pm2 里的启动方式，在文档写明「首次使用前人工核对」，不要臆造命令。

## 3. 步骤
1. 读四处，复述任务。
2. 先写导入的失败测试，再实现。
3. 先写更新的失败测试，再实现。
4. 在 `docs/deployment/` 新增 `ticket-bot-runbook.md`：前置条件、导入、更新、回退、紧急命令；注明「尚未在生产执行」。
5. 跑全部测试，提交。

## 4. 用例
| 用例 | 输入 | 期望 | 测试缝 |
|---|---|---|---|
| 1 | 不带参数运行导入 | 只输出统计，假 API 收到 0 次写请求 | 导入脚本 |
| 2 | 60 张工单，`--apply` | 分批不超过 50；核对通过 | 导入脚本 |
| 3 | 一个损坏 JSON | 非 0，输出文件名 | 导入脚本 |
| 4 | 运行前后 | 工单目录逐文件校验和不变 | 导入脚本 |
| 5 | 有 `building` 工单时更新 | 非 0，旧版未停 | 更新脚本 |
| 6 | 新版启动失败 | 旧版回到原位并在运行 | 更新脚本 |
| 7 | 更新成功 | `.env` 内容保留，`.previous` 存在 | 更新脚本 |
| 8 | 停机后出现新占用 | 放弃切换，重启旧版 | 更新脚本 |
