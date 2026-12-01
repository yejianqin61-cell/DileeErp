# 分支监控 + 选择性自动部署：实现契约（2026-11-30）

> **2026-12-01 修订（与下文冲突时以本节和代码为准）**
>
> - 生产只保留这一条管线。工单机器人只负责推送 `main` 并调用 `dilee-deployctl deploy`；旧的整包脚本在切换稳定后删除。
> - auto 模式只部署 GitHub 检查 `Fast gate` 通过的提交（`impact-map.json` 的 `gate.check`）。未出结论 → 本轮不部署；未通过 → 退出码 **7**。
> - 顺序改为：构建 → 复查远端 → observe 止步 → cutover 自检 → 敏感路径探测 → 迁移 → 切换。observe **不碰生产库**。
> - 迁移按生产库实际状态自动执行，执行前整库备份到 `db-snapshots/`（保留 5 份）。
> - 构建、门禁、探测、迁移失败都记 `failed_commit` 与退避；回滚失败后停止自动重试。
> - systemd 单轮上限 60 分钟。
> - 服务器上的定时器已于 2026-12-01 停用，切换时由 `dil-install.sh --cutover` 重新启用。

> 本文是「把现有整包人工部署改成 main 分支自动监听 + 只重建/只重启改动服务」的**实现契约**。
> 参考方案：`docs/deployment/通用Git分支监控与选择性自动部署方案.md`（外部通用文档，Docker Compose 口径）。
> 本文记录**本项目落地的差异与理由**：现网不是纯 Compose，而是 **PM2 跑 API/Web + Docker 只跑 PostgreSQL + 宿主机 nginx**。

## 0. 现状（2026-11-30 实测，勿凭记忆改动）

| 项 | 实测值 |
|---|---|
| 生产机 | `ubuntu@118.178.95.156`（2 vCPU / 1740MB 内存 + 4G swap / 40G 盘，剩余约 19G） |
| 应用运行时 | PM2：`dilee-api`（:3001，`scripts/pm2-api-start.sh`）、`dilee-web`（:3000，`scripts/pm2-web-start.sh`），**cwd 都是 `/opt/dilee/app`** |
| 另一个 PM2 进程 | `dilee-ticket-bot`（cwd `/opt/dilee/agent/ticket-agent`），**不属于本方案的部署对象，任何脚本都不得 restart/delete 它** |
| 数据库 | Docker 容器 `app-postgres-1`，宿主机端口 `15432`，**不在本方案的自动重建范围内** |
| 边缘 | 宿主机 nginx，`/api/` → 127.0.0.1:3001，`/` → 127.0.0.1:3000 |
| 现网版本 | `/opt/dilee/app/RELEASE_VERSION` = `a6096482ed53…`（落后 `origin/main` 5 个提交） |
| 现有部署 | `scripts/deploy-incremental.ps1`（Windows 驱动）→ `scripts/deploy/remote-{build,migrate,switch,verify,nginx,rollback}.sh`：**整包重建、两个服务一起重启** |
| 服务器 Git 能力 | `ubuntu` 用户已有 GitHub deploy key（`~/.ssh/dilee_github`），`/opt/dilee/agent/repo` 可 fetch/push；`git archive` 可用；`sudo -n` 免密可用 |
| 可用工具 | `git 2.43`、`node v22.23.2`、`npm 10.9.8`、`pm2`、`flock`、`rsync`、`curl`、`systemd 255` |

## 1. 目标（用户 2026-11-30 决策）

1. 自动监听 GitHub **`main`** 分支，有新提交即触发一轮部署。
2. **部分部署**：按变更文件选出受影响的服务，只构建这些服务。
3. **只重启需要改动的服务**：未变更的服务进程不重启、不中断。
4. 不依赖外部 CI 平台，不引入云厂商服务。
5. 失败自动回滚；失败提交记录后延迟重试，不每分钟重复烧构建。
6. 先 **observe（观察）模式** 上线（只规划、只构建、不切换），人工确认后切 **auto**。
7. 通知仅落日志与状态文件（不加 webhook）。

## 2. 关键差异：为什么不是 `docker compose up -d --no-deps <svc>`

参考方案的第 6 节用 Compose 的服务选择做「部分替换」。本项目 API/Web 是宿主机 Node 进程，
能等价达成「只替换选中服务」的最小机制是：

- **不可变 release 目录** `/opt/dilee/releases/<sha>/`（一次提交一份，永不修改）；
- **每服务一个 current 软链** `/opt/dilee/current/{api,web}` → 某个 release；
- PM2 的 `cwd` 指向 `current/<svc>`；切换 = 改软链 + **只 delete/start 该服务**。

这样未选中的服务进程仍跑在它自己的旧 release 上（旧目录不被复用、不被清理），
「部分部署」在效果上等价于 Compose 的 `--no-deps`，且**不需要**容器化改造。

## 3. 目录布局（服务器）

```text
/opt/dilee/
  deploy/
    mirror.git/                  # GitHub 的裸镜像（只 fetch main，不检出工作区）
    engine/                      # 部署引擎（来自仓库 scripts/deploy/autodeploy/，安装后只读）
    bin/dilee-autodeploy         # 稳定入口（shim）→ engine/bin/dil-poll.sh
    bin/dilee-deployctl          # 稳定入口（shim）→ engine/bin/dil-status.sh 等子命令
  config/
    production.env               # 生产环境变量（从 /opt/dilee/app/.env 一次性播种，权限 600，绝不进仓库）
    engine.conf                  # MODE=observe|auto、轮询与保留策略
  releases/<sha>/                # 不可变：完整检出 + node_modules + 两个服务的运行产物 + RELEASE_VERSION
  current/
    api -> ../releases/<sha>     # 由引擎原子替换（ln -sfn + mv）
    web -> ../releases/<sha>
  state/
    deploy-state.json            # 状态（见 §7）
    deploy.lock                  # flock 互斥
  logs/
    autodeploy-YYYY-MM-DD.log
  artifacts/attachments/         # 附件存储（跨 release 共享，绝不随 release 删除）
  app/                           # 旧布局（在 cutover 之前仍是线上；cutover 后保留为回滚证据）
```

**铁律**

- 引擎在 auto 模式下**不得修改** `/opt/dilee/app`；observe 模式**不得**切软链、不得 restart PM2。
- `releases/` 下任何目录都不可原地修改；切换只改软链。
- 脚本不得 `docker rm` / `docker volume rm` / `docker compose down`；不得 `pm2 delete dilee-ticket-bot`。

## 4. 影响映射（`scripts/deploy/autodeploy/impact-map.json`）

```json
{
  "schema": 1,
  "repository": "yejianqin61-cell/DileeErp",
  "branch": "main",
  "services": {
    "api": {
      "pm2": "dilee-api",
      "watch": ["apps/api/**", "scripts/pm2-api-start.sh", "tsconfig.base.json"],
      "health": { "url": "http://127.0.0.1:3001/api/v1/health", "buildField": "data.build" }
    },
    "web": {
      "pm2": "dilee-web",
      "watch": ["apps/web/**", "scripts/pm2-web-start.sh", "tsconfig.base.json"],
      "health": { "url": "http://127.0.0.1:3000/version.json", "buildField": "sha" }
    }
  },
  "all": ["package.json", "package-lock.json", "ecosystem.config.cjs", "scripts/deploy/**"],
  "ignore": ["docs/**", "tests/**", "example/**", "ERP_Map/**", ".github/**", "**/*.md", "tools/ticket-agent/**", "scripts/agent/**", "playwright.config.mjs"],
  "deny": [".env", "**/*.pem", "**/*.key"]
}
```

判定顺序（**必须按此顺序**，且 `deny` 优先）：

1. 命中 `deny` → **中止整轮**，不部署，写 `last_error`，不推进 `last_processed`；
2. 命中 `services.<x>.watch` → 选中该服务（可多选）；
3. 命中 `all` → 选中**全部**服务；
4. 命中 `ignore` → 不选任何服务（该提交只推进 `last_processed`）；
5. **未命中任何规则 → 选中全部服务**（安全默认：宁可多建，不许静默漏建。参考方案 §4.3）。

匹配语义：`*` 只匹配单段（不跨 `/`），`**` 匹配任意深度，`**/*.md` 匹配任意层级的 md。
实现必须用**确定性**匹配（不接受 `fnmatch` 的 `*` 跨目录语义），并在 README 与测试里钉住。

**`all` 必须包含 `package-lock.json` 与 `package.json`**：依赖变化会同时影响两个服务；
`ecosystem.config.cjs` 变化影响 PM2 定义（两个服务）。

## 5. 一轮的流程（`dil-poll.sh`）

```text
1  取锁（flock -n；占用 → 退出码 2，日志 busy）
2  读状态、读 engine.conf（MODE、保留数、重试间隔）
3  git -C mirror.git fetch --prune origin +refs/heads/main:refs/heads/main
4  observed = mirror.git rev-parse refs/heads/main
5  observed == last_processed → 记录 unchanged，退出 0
6  若 failed_commit == observed 且 now < retry_after → 记录 skipped，退出 0
7  连续性：last_processed 非空时 merge-base --is-ancestor last_processed observed
    └ 不成立（强推/改写）→ 中止，last_error 写明，退出 3，**不推进 last_processed**
8  变更文件 = git diff --name-only <from> <to>（from 为空时用 ls-tree 全量）
9  按 §4 选出服务；deny → 中止（退出 3）；空集 → last_processed=to，退出 0
10 构建（只在 releases/<to> 内新增文件）：
    a. git archive <to> | tar -x -C releases/<to>
    b. 写 RELEASE_VERSION（sha，无 BOM、无换行）
    c. 依赖：lockfile 与上一 release 相同 → cp -al 复用 node_modules 并 rm -rf node_modules/.prisma；
       不同 → npm ci --include=dev
    d. 仅对选中的服务构建；未选中的服务从 current 指向的 release **真实复制**运行产物（cp -a，不用硬链，
       避免运行期写入污染旧 release）
    e. prisma generate（选 api 时必做）；api 产物 apps/api/dist
    f. web：next build → 拷 static/public 进 standalone → 写 standalone/apps/web/public/version.json = sha
11 迁移：仅当「api 选中」且「apps/api/prisma/migrations/** 有变更」→ prisma migrate deploy + 计数校验
12 复查远端：再次 fetch，若 refs/heads/main != <to> → 记录 deferred，**不切换**，退出 0（下一轮处理新头）
13 切换（仅选中服务）：记录旧目标 → 原子换软链 → pm2 delete <name> && pm2 start ecosystem --only <name>
    └ 未选中服务的软链与进程**一律不动**
14 就绪检查：逐服务轮询探针（api ≤120s，web ≤60s），全部通过才算成功
15 成功：更新 state（last_processed=to、last_deployed=to、services.<x>.release=to、清 failed_*）
16 清理：只删 releases/ 中既非 current、也非 previous_release 的旧目录，且保留最近 N 个
17 失败：任一服务就绪检查不过 → 该服务软链切回 previous → 重启该服务 → 复检；
    复检通过 → 退出 5（已回滚）；复检失败 → 退出 6（**严重**，写 last_error 并停止后续轮）
```

observe 模式：执行 1–12 与 10（构建到 `releases/<to>`）后**在第 13 步前停止**，
写 `last_plan`（sha、服务、理由、文件数）并把 `last_processed` 推进到 `to`；
**不切软链、不 restart PM2、不动 PM2 定义**。第 16 步的清理在 observe 模式下必须只清理
本轮之前遗留的候选（保留最近 N 个），避免磁盘被观察轮次撑满。

## 6. 回滚

- 「回滚」在本方案里只有一种含义：**把选中服务的 current 软链指回 previous release 并重启该服务**。
- 不做数据库逆向迁移（参考方案 §8）：迁移失败即中止整轮，人工按
  `.agent/deployment/server-incremental-deployment-standard.md` §迁移失败恢复（P3018）处理。
- `previous_release` 必须作为清理豁免（否则回滚目标被删就无法回滚）。
- 手工入口：`dilee-deployctl rollback --service api`（默认取该服务上一次的 release）。

## 7. 状态文件（`/opt/dilee/state/deploy-state.json`）

```json
{
  "schema": 1,
  "mode": "observe",
  "last_checked_at": "2026-11-30T05:30:00Z",
  "observed_commit": "f2b99cf…",
  "last_processed": "f2b99cf…",
  "last_deployed": "a609648…",
  "last_success_at": "2026-11-27T12:00:00Z",
  "services": { "api": { "release": "a609648…", "deployed_at": "…" }, "web": { "release": "a609648…", "deployed_at": "…" } },
  "previous": { "api": null, "web": null },
  "last_plan": { "sha": "f2b99cf…", "services": ["web"], "reasons": { "web": ["apps/web/app/x.tsx"] }, "changed_files": 5, "at": "…" },
  "failed_commit": null,
  "retry_after": null,
  "last_error": null,
  "pending_transaction": null
}
```

写入必须**原子**（写临时文件 + `mv`），且 `pending_transaction` 在切换前写入、
成功或回滚完成后清除 —— 用于「进程被杀在中途」时下一轮能识别未完成事务。

## 8. 引擎文件清单（仓库侧）

```text
scripts/deploy/autodeploy/
  impact-map.json           # §4 的映射（数据）
  lib/plan.mjs              # 纯函数：变更文件 → 服务选择（可被 node:test 直接 import）
  lib/state.mjs             # 纯函数 + CLI：状态读写（原子写）
  lib/common.sh             # 路径/日志/fail/JSON 取值/原子写
  lib/switch.sh             # 软链原子切换 + PM2 单服务重启
  lib/verify.sh             # 探针（api/web/edge）
  bin/dil-poll.sh           # 一轮（§5）
  bin/dil-deploy-now.sh     # 手工：部署指定 sha（可指定服务）
  bin/dil-status.sh         # 只读状态（供 dil-status / 运维）
  bin/dil-rollback.sh       # 手工回滚
  bin/dil-install.sh        # 安装/升级引擎 + systemd（--observe 默认 / --cutover / --no-systemd）
  systemd/dilee-autodeploy.service
  systemd/dilee-autodeploy.timer
```

**为什么选服务与状态用 Node 而不是 bash**（2026-11-30 决策）：这两块是纯逻辑，最需要单元测试；
而本机 Windows 沙箱里没有可用的 bash（Git bash 起不来），bash 逻辑只能在服务器上验。
用 `.mjs` 实现后 `node:test` 可以直接 import 同一份实现跑用例，**不需要**在测试里复刻一份逻辑，
本地与服务器（node v22）都能跑。bash 只负责编排 git / 文件 / pm2 / curl。

**编码与行尾**（仓库已有守卫测试会检查）：`.sh` 必须 LF；`.ps1` 必须 UTF-8 BOM；
新增 `.sh` 一律 `#!/usr/bin/env bash` + `set -euo pipefail`；注释用中文，写「为什么」而不是「是什么」。

## 9. 与现有部署的关系

| 阶段 | 人工部署（`npm run deploy` / 飞书 ticket-bot） | 自动部署 |
|---|---|---|
| A（现在） | 原样可用（`/opt/dilee/app` 整包切换） | **observe 模式**：只规划 + 构建，不切换 |
| B（cutover，人工确认后执行 `dil-install.sh --cutover`） | 改为调用引擎 `dil-deploy-now.sh <sha>` | auto 模式 |
| C | —— | 定时器每 5 分钟轮询 |

**A 阶段的硬约束**：引擎在 auto 模式启动时必须自检「PM2 cwd 已经指向 `current/<svc>`」，
不满足就拒绝切换（退出码 3）。这样即使在 cutover 之前误把 MODE 改成 auto，也不会出现
「一半服务跑新布局、一半跑旧布局」的半切状态。

## 10. 验收

1. `node --test scripts/deploy-autodeploy.test.mjs` 全绿（新增守卫）。
2. `npm run test:deploy` 全绿（既有守卫不被破坏）。
3. 服务器以 observe 模式跑通至少一轮，状态文件出现 `last_plan` 且 **PM2 未重启、软链未变更**：
   `pm2 jlist` 的 `restart_time` 保持 0，`current/*` 不存在或未改动。
4. `dil-status.sh` 能只读打印：模式、observed/last_deployed、每服务当前 release、探针结果、磁盘。
5. 文档写明 cutover 与回滚的人工步骤。

## 11. 引擎对外接口（测试与调用方共用，实现与守卫测试都以此为准）

```text
node lib/plan.mjs                  # CLI：stdin 逐行变更文件 → stdout 单行 JSON
  输出：{"services":[...],"reasons":{...},"denied":[...],"unknown":[...]}
  退出：0 正常（含服务集为空）；3 命中 deny
  可选参数：--from-file <path>（改成从文件读，省管道）；--map <path>；--pretty
  导入：import { selectServices, matchPath } from './lib/plan.mjs'

node lib/state.mjs <get|show|set|clear-failure> [...]
  get <dot.path>        打印值（不存在 → 空行，退出 0）
  show                  打印整份 JSON
  set <dot.path>=<value>  原子更新（value 按 JSON 解析，失败则当字符串）
  clear-failure         删除 failed_commit / retry_after / last_error
  环境：DIL_STATE 覆盖状态文件路径（默认 /opt/dilee/state/deploy-state.json）
  导入：import { emptyState, readState, writeState, setPath } from './lib/state.mjs'

bash bin/dil-poll.sh [--once] [--dry-run]
  环境：DIL_MODE=observe|auto 覆盖 engine.conf；DILEE_ROOT 覆盖 /opt/dilee
  退出：0 成功/无变化/已推迟；2 锁占用；3 配置或连续性错误；4 构建失败；5 就绪失败已回滚；6 回滚失败

bash bin/dil-status.sh [--json]
  只读；退出 0

bash bin/dil-rollback.sh --service <api|web> [--release <sha>]
  退出：0 成功；1 无可用目标；5 回滚后就绪检查失败

bash bin/dil-install.sh [--observe|--cutover] [--no-systemd] [--engine-only]
```

## 12. 不做（明确排除）

- 不迁移到 Docker Compose 全容器化（用户 2026-11-30 决策）。
- 不自动执行数据库逆向迁移。
- 不自动重建 PostgreSQL / Redis / 消息队列等有状态基础设施。
- 不引入飞书/邮件通知（仅日志与状态文件）。
- 不做蓝绿或多副本（参考方案 §11.2 的局限仍然成立：单实例 `pm2 delete/start` 有秒级中断）。
