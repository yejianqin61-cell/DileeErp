# T18 让「找不到 node」的测试不依赖机器环境

## 1. 任务位置
- 上线推送 c376274a 后，GitHub 部署门禁失败 1 条，生产没有部署。修好它才能上线。

## 2. 须知
**先读**
- `scripts/deploy-ticket-bot.test.mjs:612`「返工2: 完全找不到 node …」：失败的用例。
- `scripts/deploy/ticket-bot/backup-tickets.sh:48`、`restore-tickets.sh:8` 的 `find_node`：先查 PATH，再查 `/usr/bin/node`、`/usr/local/bin/node`、`/opt/node24/bin/node`。

**已定**（PM 2026-12-31）
- 原因：GitHub 机器的系统目录里有 node，脚本正确地找到了它，测试的前提不成立。
- 两个 `.sh` 产品脚本不改。
- 测试改为自己造出「没有 node」的条件：把脚本复制到临时目录，只把三个固定候选路径替换成临时目录里不存在的路径，并断言三处替换都确实发生；PATH 指向临时目录，里面放系统命令的符号链接，但不含 node。
- 不得按「机器上有没有 node」跳过用例。原有断言一条不少。
- 检查 `scripts/deploy-ticket-bot*.test.mjs` 三个文件里还有没有同类依赖（假设系统目录没有 node、npm、pm2 等），有就同样处理。

**运行**
- `timeout 300 npm run test:deploy`
- 在系统目录有 node 的环境里再跑一次，证明已修好：可用 `unshare -rm` 加 bind mount，或本机已有的 docker 镜像（不拉新镜像）；做不到就把脚本副本的一个候选路径临时指向真 node，说明旧写法会失败、新写法不受影响。

**停止条件**：必须改产品脚本才能通过时，停下并报告。

## 3. 用例
| 编号 | 输入 | 期望 |
|---|---|---|
| 1 | 系统目录有 node 的机器运行本测试 | 通过 |
| 2 | 系统目录没有 node 的机器运行本测试 | 通过 |
| 3 | 临时把脚本的「找不到 node」分支改坏 | 测试失败 |
