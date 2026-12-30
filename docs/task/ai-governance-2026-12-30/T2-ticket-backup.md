# T2 备份与恢复工单文件

## 1. 位置
- 阶段一「两端能通话，重启不丢单」。本任务推进 R-2 工单文件可备份、可恢复。
- 前置：无。等它的：生产切换前的演练。

## 2. 要知道的

**先读**
- `docs/deployment/backup-and-restore.md`：数据库备份的位置、保留天数，以及「日志失败不能中断备份」的教训。
- `tools/ticket-agent/src/ticket-store.ts` 120–220 行：目录里有哪些文件、怎样原子写。
- `scripts/deploy-autodeploy.test.mjs`：仓库怎样测试 shell 脚本。

**已定**
- 脚本：`scripts/deploy/ticket-bot/backup-tickets.sh`、`restore-tickets.sh`，用 `bash` 和 `set -euo pipefail`。
- 参数：`--source`（默认 `/opt/dilee/agent/tickets`）、`--dest`（默认 `/opt/dilee/ticket-backups`）、`--keep-days`（默认 7）。
- 产物：`tickets-<YYYYmmdd-HHMMSS>.tar.gz`，内含 `MANIFEST.sha256`；目录权限 700，文件 600，因为工单含业务原话。
- 恢复只写入不存在或为空的目录，绝不覆盖现有工单。

**边界与测试缝**
- 只新增脚本、测试和文档。不改机器人源码，不登录任何服务器。
- 测试缝：在 `mkdtemp` 目录里真实运行脚本。

**运行**
- `node --test scripts/deploy-ticket-bot.test.mjs`；并把该文件加入 `package.json` 的 `test:deploy`，再跑 `npm run test:deploy`

**可能卡住**
- 复制期间文件会被 `rename` 替换。先复制到临时目录，再对副本算校验和、打包；副本中的每个 JSON 必须能解析，解析失败重试一次，仍失败则非 0 退出。

## 3. 步骤
1. 读上面三处，复述任务。
2. 写用例 1 的失败测试。
3. 实现备份：复制、解析检查、清单、打包、重新打开包核对，再清理过期包。
4. 实现恢复：先在临时目录解包并核对清单，全部通过再移入目标目录。
5. 补其余用例。
6. 在备份文档新增一节：安装命令、root crontab 行（03:40）、恢复步骤；注明「尚未在生产安装」。
7. 跑测试，提交。

## 4. 用例
| 用例 | 输入 | 期望 | 测试缝 |
|---|---|---|---|
| 1 | 3 张工单加 `index.json`、`by-card.json` | 恢复后逐文件 sha256 相同 | 两个脚本 |
| 2 | 改坏包内一个字节 | 恢复非 0，目标目录不出现文件 | 恢复脚本 |
| 3 | 目标目录已有文件 | 恢复非 0，原文件不变 | 恢复脚本 |
| 4 | 源目录有一个损坏 JSON | 备份非 0，不留下产物 | 备份脚本 |
| 5 | 已有 8 天前和 6 天前的包 | 前者删除，后者保留；目录里其他文件不动 | 备份脚本 |
| 6 | 本次备份失败，且有过期包 | 过期包不删除 | 备份脚本 |
