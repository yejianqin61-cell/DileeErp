# 工单机器人导入与安全更新手册

> **状态说明：尚未在生产执行。** 本手册与对应脚本目前仅在本地临时目录与假 `pm2` / 假 `npm` / 假 API 下验证通过。

## 1. 前置条件

1. 已先运行工单备份脚本 `scripts/deploy/ticket-bot/backup-tickets.sh`，并确认最新备份包存在。
2. 已核对环境变量（两端 `TICKET_WORKER_KEY` 相同且长度 >= 32 字符；`TICKET_API_URL` 指向本机回环地址，不带账号密码）。
3. 仓库中 `scripts/agent/start-ticket-bot.sh` 通过 `pm2 start "$APP_DIR/scripts/run-bot.sh" --name dilee-ticket-bot --interpreter /bin/bash --cwd "$APP_DIR"` 启动进程；**首次使用前人工核对**线上实际 `pm2 show dilee-ticket-bot` 的 `cwd`、`script`、`exec_interpreter` 与本手册一致。
4. 确认工单目录（`--tickets`）**不位于**目标目录 `/opt/dilee/agent/ticket-agent` 内；否则更新脚本会拒绝执行。
5. 确认当前没有被占用工单（状态为 `received`、`queued`、`building`、`gated` 且非 `deploy.ok=false`、`deploying`），也没有损坏的 `tk_*.json` 文件。

## 2. 历史工单导入

脚本：`tools/ticket-agent/scripts/import-history.ts`。全程只读工单目录，绝不修改任何工单文件。

### 2.1 预览（默认，不写入）

```bash
cd /opt/dilee/agent/ticket-agent
node --import tsx scripts/import-history.ts \
  --tickets-dir /opt/dilee/agent/tickets
```

检查输出中的 `count`、`skipped_web`、`max_ticket_no`、`by_state`（输出不打印工单正文）。若存在损坏 JSON，脚本会列出文件名并以非 0 退出。

### 2.2 正式导入

```bash
cd /opt/dilee/agent/ticket-agent
TICKET_API_URL=http://127.0.0.1:3001/api/v1 \
TICKET_WORKER_KEY='<至少32位密钥>' \
node --import tsx scripts/import-history.ts \
  --tickets-dir /opt/dilee/agent/tickets \
  --apply
```

- 按每批最多 50 条调用 `POST /internal/ticket-worker/import`。
- 自动跳过 `webTicketId` 非空的工单。
- 每张工单的 `last_seq` 取文件中的 `eventSeq`，没有则为 `0`。
- 导入后自动核对 `created + updated + skipped === count`；不一致则非 0 退出。

## 3. 安全更新

脚本：`scripts/deploy/ticket-bot/update-bot.sh`。没有强制参数。

```bash
bash scripts/deploy/ticket-bot/update-bot.sh \
  --source /path/to/repo/tools/ticket-agent \
  --target /opt/dilee/agent/ticket-agent \
  --tickets /opt/dilee/agent/tickets \
  --pm2-name dilee-ticket-bot
```

执行顺序：
1. 校验 `--tickets` 不在 `--target` 内，检查所有 `tk_*.json` 无损坏且无占用。
2. 在同级暂存目录复制源码（排除 `node_modules`、`.env*`、`test` 及 `*.test.*`）。
3. 将目标目录的 `.env*` 复制到暂存目录，并在暂存目录内运行 `npm ci` 与 `npm run typecheck`。
4. 执行 `pm2 stop dilee-ticket-bot`，**再次检查**占用；若停机后出现新占用或损坏文件，放弃切换并重启旧版。
5. 将旧目录改名为 `/opt/dilee/agent/ticket-agent.previous`，暂存目录改名就位，执行 `pm2 restart dilee-ticket-bot --update-env`。
6. 在 30 秒健康观察窗口内检查 `pm2 jlist`（必须保持 `online` 且重启次数未增加）；若失败或收到中断信号，自动换回旧版并重启。

脚本只使用 `pm2 stop` 和 `pm2 restart --update-env`，绝不使用 `pm2 delete`。

## 4. 手动回退

若上线后发现业务问题需要回退到上一版本（`.previous`）：

```bash
pm2 stop dilee-ticket-bot
mv /opt/dilee/agent/ticket-agent /opt/dilee/agent/ticket-agent.bad-$(date +%Y%m%d-%H%M%S)
mv /opt/dilee/agent/ticket-agent.previous /opt/dilee/agent/ticket-agent
pm2 restart dilee-ticket-bot --update-env
pm2 show dilee-ticket-bot
```

## 5. 紧急命令

- 查看状态与日志：`pm2 list`、`pm2 show dilee-ticket-bot`、`pm2 logs dilee-ticket-bot --lines 50`
- 停止机器人（不删除记录）：`pm2 stop dilee-ticket-bot`
- 重启机器人并重载环境变量：`pm2 restart dilee-ticket-bot --update-env`
- 若工单文件受损，按 `docs/deployment/backup-and-restore.md` 使用 `restore-tickets.sh` 恢复到空目录后人工核对。
