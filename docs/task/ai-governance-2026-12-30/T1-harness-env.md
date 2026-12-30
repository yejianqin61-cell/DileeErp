# T1 限定执行进程的环境变量

## 1. 位置
- 阶段一「两端能通话，重启不丢单」。本任务推进 R-1 执行进程只拿必需的环境变量。
- 前置：无。等它的：T5 让机器人接受确定的命令。

## 2. 要知道的

**先读**
- `tools/ticket-agent/src/harness-runner.ts` 410–430 行：现在怎样把全部环境交给子进程。
- `tools/ticket-agent/src/run-janitor.ts`：`RUN_TAG_ENV` 为什么必须保留。
- `tools/ticket-agent/test/harness-runner.test.ts`：怎样用假 DSH 测试。
- `tools/ticket-agent/src/main.ts`：`childEnv` 里放了什么。

**已定**
- 用允许名单，不用禁止名单（设计 8.2）。
- 允许的名称：`PATH HOME USER LOGNAME SHELL LANG LANGUAGE TZ TERM TMPDIR XDG_CACHE_HOME XDG_CONFIG_HOME XDG_DATA_HOME HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy SSL_CERT_FILE SSL_CERT_DIR NODE_EXTRA_CA_CERTS NODE_OPTIONS VITEST_MAX_WORKERS DEEPSEEK_BASE_URL DEEPSEEK_MODEL`，以及前缀 `LC_`、`npm_config_`、`DSH_`。
- 额外名称可由 `DSH_ENV_ALLOW`（逗号分隔）加入；但 `FEISHU_*`、`TICKET_WORKER_KEY`、`*DATABASE_URL` 即使写进去也拒绝。
- 优先级：`VITEST_MAX_WORKERS` 默认 `1` < 允许的父环境 < `options.env` < 运行标记。`options.env` 是调用方明确给的，不过滤。

**边界与测试缝**
- 只改执行器；新文件 `src/child-env.ts` 放纯函数 `buildChildEnv(parent, extra)`。不改 `deploy.ts`。
- 测试缝：`runHarness` 加假 DSH；`buildChildEnv` 直接测。

**运行**
- `cd tools/ticket-agent && npm test`，再 `npm run typecheck`

**可能卡住**
- 若现有测试依赖某个不在名单里的变量，停下上报，不要自行加名单。

## 3. 步骤
1. 读上面四处，用一句话复述任务。
2. 写用例 1 的失败测试：假 DSH 把 `Object.keys(process.env)` 写到文件。
3. 实现 `buildChildEnv` 并接入 `spawn`。
4. 补其余用例，先红后绿。
5. 启动日志加一行，只列出**名称**，不列值。
6. 跑全部测试和类型检查，提交。

## 4. 用例
| 用例 | 输入 | 期望 | 测试缝 |
|---|---|---|---|
| 1 | 父环境含 `FEISHU_APP_SECRET`、`DATABASE_URL`、`TICKET_WORKER_KEY` | 子进程中都不存在 | `runHarness` |
| 2 | 父环境含 `PATH`、`HOME`、`HTTPS_PROXY` | 原值传入 | `runHarness` |
| 3 | `options.env.DEEPSEEK_API_KEY=k` | 子进程得到 `k` | `runHarness` |
| 4 | `DSH_ENV_ALLOW=FOO,FEISHU_APP_ID,AGENT_READ_DATABASE_URL` | 只有 `FOO` 传入 | `buildChildEnv` |
| 5 | 父环境无 `VITEST_MAX_WORKERS` / 有值 `2` | `1` / `2` | `buildChildEnv` |
