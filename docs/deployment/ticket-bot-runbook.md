# 工单机器人导入与安全更新手册

> **状态说明：尚未在生产执行。** 本手册与对应脚本目前仅在本地临时目录与假 `pm2` / 假 `npm` / 假 API 下验证通过。

## 1. 前置条件

1. 已先运行工单备份脚本 `scripts/deploy/ticket-bot/backup-tickets.sh`，并确认最新备份包存在。
2. 已核对环境变量（两端 `TICKET_WORKER_KEY` 相同且长度 >= 32 字符；`TICKET_API_URL` 指向本机回环地址，不带账号密码）。
3. 仓库中 `scripts/agent/start-ticket-bot.sh` 通过 `pm2 start "$APP_DIR/scripts/run-bot.sh" --name dilee-ticket-bot --interpreter /bin/bash --cwd "$APP_DIR"` 启动进程；**首次使用前人工核对**线上实际 `pm2 show dilee-ticket-bot` 的 `cwd`、`script`、`exec_interpreter` 与本手册一致。
4. 确认工单目录（`--tickets`）**不位于**目标目录 `/opt/dilee/agent/ticket-agent` 内；否则更新脚本会拒绝执行。
5. 确认当前 `pm2` 记录 `dilee-ticket-bot` 存在且状态为 `online`。
6. 确认当前没有被占用工单（状态为 `received`、`queued`、`building`、`gated` 且非 `deploy.ok=false`、`deploying`），也没有损坏的 `tk_*.json` 文件。

## 2. 环境变量

| 变量 | 适用脚本 | 说明 |
|---|---|---|
| `TICKET_API_URL` | `import-history.ts` | 本机回环 API 地址，默认 `http://127.0.0.1:3001/api/v1` |
| `TICKET_WORKER_KEY` | `import-history.ts` | 内部接口密钥（>= 32 字符）。**只从环境变量读取**，已删除 `--worker-key` 参数 |
| `UPDATE_BOT_HEALTH_WAIT_SEC` | `update-bot.sh` | 切换后的稳定观察秒数，默认 `30` |
| `UPDATE_BOT_POLL_SEC` | `update-bot.sh` | 观察期间轮询间隔秒数，默认 `1` |

## 3. 历史工单导入

脚本：`tools/ticket-agent/scripts/import-history.ts`。全程只读工单目录，绝不修改任何工单文件。

### 3.1 预览（默认，不写入）

```bash
cd /opt/dilee/agent/ticket-agent
PATH=/opt/node24/bin:$PATH \
node --import tsx scripts/import-history.ts \
  --tickets-dir /opt/dilee/agent/tickets
```

检查输出中的 `count`、`skipped_web`、`max_ticket_no`、`by_state`（输出不打印工单正文）。若存在损坏 JSON 或字段不符合 `worker.dto.ts` 约束的工单，脚本会列出文件名和原因并以非 0 退出，不会发送任何请求。

### 3.2 正式导入

密钥从 `.env` 读取，**不要写进命令行**：

```bash
cd /opt/dilee/agent/ticket-agent
set -a
source /opt/dilee/agent/ticket-agent/.env
set +a
PATH=/opt/node24/bin:$PATH \
node --import tsx scripts/import-history.ts \
  --tickets-dir /opt/dilee/agent/tickets \
  --apply
```

- 按每批最多 50 条调用 `POST /internal/ticket-worker/import`。
- 自动跳过 `webTicketId` 非空的工单。
- 每张工单的 `last_seq` 取工单文件 `eventSeq` 与 `outbox-seq.json` 中记录的较大者，均无则为 `0`。
- 若接口返回 400，会输出校验信息与对应工单编号，不输出正文。
- 导入后自动核对 `created + updated + skipped === count`；不一致则非 0 退出。

## 4. 安全更新

脚本：`scripts/deploy/ticket-bot/update-bot.sh`。没有强制参数。

```bash
PATH=/opt/node24/bin:$PATH \
bash scripts/deploy/ticket-bot/update-bot.sh \
  --source /path/to/repo/tools/ticket-agent \
  --target /opt/dilee/agent/ticket-agent \
  --tickets /opt/dilee/agent/tickets \
  --pm2-name dilee-ticket-bot
```

### 互斥锁

- 更新脚本在目标目录同级创建锁文件 `<target>.update.lock` 并使用 `flock -n` 加锁（无 `flock` 时退化为原子 `mkdir <target>.update.lock.d`）。
- 第二个更新进程会立即失败且不产生任何改动。
- 使用 `flock` 时进程异常退出（含 `SIGKILL`）由内核自动释放锁，不会永久残留。

### 退出码

| 退出码 | 含义 |
|---|---|
| `0` | 更新成功 |
| `1` | 校验失败、锁被占用、pm2 状态非 `online`、工单占用或失败后已自动回滚 |
| `2` | 命令行参数错误 |
| `3` | 自动回滚失败，需要人工按 stderr 打印的目录状态与命令处理 |
| `143` | 切换或观察期间收到信号中断，并已自动回滚 |

### 执行顺序

1. 获取互斥锁，校验 `--tickets` 不在 `--target` 内，检查 `pm2` 记录存在且状态为 `online`，检查所有 `tk_*.json` 无损坏且无占用。
2. 在同级暂存目录复制源码（排除 `node_modules`、`.env*`、`test` 及 `*.test.*`）。
3. 将目标目录的 `.env*` 复制到暂存目录，并在暂存目录内运行 `npm ci` 与 `npm run typecheck`。
4. 从 `pm2 stop` 之前开始延迟处理 `INT`/`TERM`/`HUP`（只置标志，每一步之间检查），停止机器人并**再次检查**占用；若停机后出现新占用或损坏文件，放弃切换并重启旧版。
5. 将旧目录改名为 `/opt/dilee/agent/ticket-agent.previous`，暂存目录改名就位，执行 `pm2 restart dilee-ticket-bot --update-env`。
6. 在 30 秒健康观察窗口内轮询 `pm2 jlist`（必须保持 `online` 且重启次数未增加）；若失败或收到信号，自动回滚（回滚全程忽略 `INT`/`TERM`/`HUP`，依据目录实际状态恢复旧版并重启）。若回滚中任一步失败，输出「自动回滚失败，需要人工处理」、各目录位置和恢复命令，并以退出码 `3` 结束。

脚本只使用 `pm2 stop` 和 `pm2 restart --update-env`，绝不使用 `pm2 delete`。

## 5. 手动回退

若上线后发现业务问题需要回退到上一版本（`.previous`）：

```bash
PATH=/opt/node24/bin:$PATH pm2 stop dilee-ticket-bot
mv /opt/dilee/agent/ticket-agent /opt/dilee/agent/ticket-agent.bad-$(date +%Y%m%d-%H%M%S)
mv /opt/dilee/agent/ticket-agent.previous /opt/dilee/agent/ticket-agent
PATH=/opt/node24/bin:$PATH pm2 restart dilee-ticket-bot --update-env
PATH=/opt/node24/bin:$PATH pm2 show dilee-ticket-bot
```

## 6. 紧急命令

- 查看状态与日志：`PATH=/opt/node24/bin:$PATH pm2 list`、`PATH=/opt/node24/bin:$PATH pm2 show dilee-ticket-bot`、`PATH=/opt/node24/bin:$PATH pm2 logs dilee-ticket-bot --lines 50`
- 停止机器人（不删除记录）：`PATH=/opt/node24/bin:$PATH pm2 stop dilee-ticket-bot`
- 重启机器人并重载环境变量：`PATH=/opt/node24/bin:$PATH pm2 restart dilee-ticket-bot --update-env`
- 若工单文件受损，按 `docs/deployment/backup-and-restore.md` 使用 `restore-tickets.sh` 恢复到空目录后人工核对。
