# 分支监控与选择性自动部署（运维手册）

> **2026-12-01 修订（与下文冲突时以本节和代码为准）**
>
> - 生产只保留这一条管线。工单机器人只负责推送 `main` 并调用 `dilee-deployctl deploy`；旧的整包脚本在切换稳定后删除。
> - auto 模式只部署 GitHub 检查 `Fast gate` 通过的提交（`impact-map.json` 的 `gate.check`）。未出结论 → 本轮不部署；未通过 → 退出码 **7**。
> - 顺序改为：构建 → 复查远端 → observe 止步 → cutover 自检 → 敏感路径探测 → 迁移 → 切换。observe **不碰生产库**。
> - 迁移按生产库实际状态自动执行，执行前整库备份到 `db-snapshots/`（保留 5 份）。
> - 构建、门禁、探测、迁移失败都记 `failed_commit` 与退避；回滚失败后停止自动重试。
> - systemd 单轮上限 60 分钟。
> - 服务器上的定时器已于 2026-12-01 停用，切换时由 `dil-install.sh --cutover` 重新启用。

> 读者：半年后的自己 + 一个没有上下文的运维。
> 需求与实现契约：[`partial-auto-deploy-contract-2026-11-30.md`](../design/partial-auto-deploy-contract-2026-11-30.md)（下称「契约」）。
> **当前状态（2026-11-30）：生产机只装了 observe 模式，尚未 cutover。** 线上仍是旧布局 `/opt/dilee/app`，
> 人工整包部署仍是主路径（见
> [`server-incremental-deployment-standard.md`](../../.agent/deployment/server-incremental-deployment-standard.md)）。

## 0. 一句话

服务器定时看 GitHub `main`：有新提交就按改动文件算出受影响的服务，只构建、只重启这些服务；
探针不过就把这个服务的软链切回上一个 release 并重启，失败提交记录后延迟重试。

## 1. 为什么不是 `docker compose`

外部参考方案（**不在本仓库内**，契约头部记的路径是
`docs/deployment/通用Git分支监控与选择性自动部署方案.md`）是 **Docker Compose 口径**：
用「服务 = 容器」这个前提，靠 `docker compose up -d --no-deps <svc>` 只替换选中的服务。

本项目现网不是纯 Compose。2026-11-30 实测（契约 §0）：

| 组件 | 实际形态 |
|---|---|
| API | PM2 进程 `dilee-api`，:3001，`scripts/pm2-api-start.sh`，cwd `/opt/dilee/app` |
| Web | PM2 进程 `dilee-web`，:3000，`scripts/pm2-web-start.sh`，cwd `/opt/dilee/app` |
| 另一个 PM2 进程 | `dilee-ticket-bot`（cwd `/opt/dilee/agent/ticket-agent`），**不是部署对象** |
| 数据库 | Docker 容器 `app-postgres-1`，宿主机端口 `15432`，**不在自动重建范围内** |
| 边缘 | 宿主机 nginx：`/api/` → 127.0.0.1:3001，`/` → 127.0.0.1:3000 |

所以本项目不复刻 `--no-deps`，而是用三个机制拼出**同样的效果**：

1. **不可变 release 目录** `/opt/dilee/releases/<sha>/`：一个提交一份，永不原地修改；
2. **每服务一个 current 软链** `/opt/dilee/current/{api,web}` → 某个 release；
3. PM2 的 cwd 指向 `current/<svc>`；切换 = 改软链 + **只对该服务** `pm2 delete` + `pm2 start`。

未选中的服务继续跑在它自己的旧 release 上（旧目录不复用、不清理），因此「部分部署」在效果上等价于
Compose 的 `--no-deps`，而**不需要**容器化改造（契约 §2）。

### 1.1 等价对照

| Compose 口径 | 本项目机制 | 取舍 |
|---|---|---|
| 工作区 `git pull` | `git archive <sha> \| tar -x` 到 `releases/<sha>/` | 服务器没有可编辑工作区，改文件必须走提交 |
| `up -d --no-deps <svc>` | 换 `current/<svc>` 软链 + 单服务 `pm2 delete/start` | 单实例，**有秒级中断，不是零停机** |
| 镜像层缓存 | lockfile 未变 → `cp -al` 复用 `node_modules`，只 `rm -rf node_modules/.prisma` | 依赖变了才 `npm ci --include=dev` |
| 容器 healthcheck | `curl` 探针：api `/api/v1/health` 取 `data.build`，web `/version.json` 取 `sha` | 探针不过即回滚 |
| volume | `/opt/dilee/artifacts/attachments/` 跨 release 共享，**绝不随 release 删除** | 附件不在 release 里 |
| 回滚到旧镜像 | 软链指回 `previous` release + 重启该服务 | release 目录就是「镜像」，不需要镜像仓库 |

**明确不做**（契约 §12）：不迁移到 Compose 全容器化、不做蓝绿或多副本、不自动重建 PostgreSQL。
单实例 `pm2 delete/start` 的秒级中断是这套方案的已知代价，参考方案 §11.2 的局限在这里同样成立。

## 2. 服务器目录布局

```text
/opt/dilee/
  deploy/
    mirror.git/                  # GitHub 裸镜像（只 fetch main，不检出工作区）
    engine/                      # 部署引擎（来自仓库 scripts/deploy/autodeploy/，安装后只读）
    bin/dilee-autodeploy         # 稳定入口（shim）→ engine/bin/dil-poll.sh
    bin/dilee-deployctl          # 稳定入口（shim）→ engine/bin/dil-status.sh 等子命令
  config/
    production.env               # 生产环境变量（从 /opt/dilee/app/.env 一次性播种，权限 600，绝不进仓库）
    engine.conf                  # MODE=observe|auto、轮询与保留策略
  releases/<sha>/                # 不可变：完整检出 + node_modules + 运行产物 + RELEASE_VERSION
  current/
    api -> ../releases/<sha>     # 引擎原子替换（ln -sfn + mv）
    web -> ../releases/<sha>
  state/
    deploy-state.json            # 状态（见 §6）
    deploy.lock                  # flock 互斥
  logs/
    autodeploy-YYYY-MM-DD.log
  artifacts/attachments/         # 附件存储（跨 release 共享，绝不随 release 删除）
  app/                           # 旧布局：cutover 前是线上；cutover 后保留为回滚证据
```

### 2.1 铁律（违反就会出事，别试探）

| 铁律 | 为什么 |
|---|---|
| `releases/` 下任何目录**不可原地修改**；切换只改软链 | release 是回滚目标，改一次就让「回滚」变成「回滚到未知状态」 |
| auto 模式下引擎**不得修改** `/opt/dilee/app` | 旧布局是 cutover 前的线上与回滚证据，两边同时被改就说不清线上是哪份代码 |
| observe 模式**不得**切软链、**不得** restart PM2、**不得**改 PM2 定义 | observe 的全部价值就是「只看不动」；动了就不再是观察 |
| 脚本**不得** `pm2 delete/restart dilee-ticket-bot` | 它是另一个产品（`/opt/dilee/agent/ticket-agent`），不属于本方案的部署对象 |
| 脚本**不得** `docker rm` / `docker volume rm` / `docker compose down` | 数据库是有状态基础设施，删了就没了 |
| `artifacts/attachments/` 永不随 release 清理 | 附件是业务数据，不是构建产物 |

## 3. 影响映射：改了什么文件，就选哪个服务

映射是数据文件 `scripts/deploy/autodeploy/impact-map.json`，改判定逻辑不用改它（契约 §4）。

| 规则 | 内容 | 命中后 |
|---|---|---|
| `services.api.watch` | `apps/api/**`、`scripts/pm2-api-start.sh`、`tsconfig.base.json` | 选 **api** |
| `services.web.watch` | `apps/web/**`、`scripts/pm2-web-start.sh`、`tsconfig.base.json` | 选 **web** |
| `all` | `package.json`、`package-lock.json`、`ecosystem.config.cjs`、`scripts/deploy/**` | 选 **全部服务** |
| `ignore` | `docs/**`、`tests/**`、`example/**`、`ERP_Map/**`、`.github/**`、`**/*.md`、`tools/ticket-agent/**`、`scripts/agent/**`、`playwright.config.mjs` | **不选任何服务**，只把 `last_processed` 推到该提交 |
| `deny` | `.env`、`**/*.pem`、`**/*.key` | **中止整轮**，不部署 |

判定顺序必须固定，且 `deny` 优先（契约 §4）：

1. 命中 `deny` → 中止整轮，写 `last_error`，**不推进** `last_processed`；
2. 命中某服务 `watch` → 选中该服务（可多选）；
3. 命中 `all` → 选中全部服务；
4. 命中 `ignore` → 不选任何服务（该提交只推进 `last_processed`）；
5. **什么都没命中 → 选中全部服务。**

匹配语义：`*` 只匹配单段（不跨 `/`），`**` 匹配任意深度，`**/*.md` 匹配任意层级的 md。
实现必须是确定性匹配，**不接受** `fnmatch` 那种 `*` 跨目录的语义 —— 否则每条规则的边界都依赖
具体实现，判定结果钉不住，单测也就钉不住（契约 §4 要求 README 与测试里写死这套语义）。

### 3.1 为什么这些规则是这样

- **`package.json` / `package-lock.json` 必须进 `all`**：依赖变化同时影响 api 和 web，只重建一个必然漏。
- **`ecosystem.config.cjs` 必须进 `all`**：它定义两个服务的 PM2 参数，改了就是两个服务都变。
- **`scripts/deploy/**` 在 `all` 里**：它本身就是部署引擎，改了它按最保守的方式处理，两个服务都重建一遍。
  契约只规定了「进 `all`」，没有解释更多细节，别在这里加自己的猜测。
- **`ignore` 里是 docs / tests / example / ERP_Map / `.github` / `**/*.md`**：不影响运行时产物。
  `tools/ticket-agent/**` 与 `scripts/agent/**` 属于 ticket-bot，本来就**不是**部署对象（契约 §0）。
  `playwright.config.mjs` 只影响 e2e。
- **未知路径默认全选**：这是安全默认 —— **宁多建，不漏建**。
  漏建的后果是线上跑着旧代码、界面却显示「已部署」，这种静默错误没人会去查；
  多建的代价只是多花一轮构建时间（契约 §4 判定顺序第 5 条，源自参考方案 §4.3）。
- **`deny` 中止而不是跳过**：`.env` 或私钥出现在提交里本身就是事故，这时候**不该**继续部署，
  应该让人看到 `last_error` 并处理。

## 4. 一轮的完整流程（17 步）

对应 `dil-poll.sh`（契约 §5）。每步写「做什么 + 失败会怎样」。

| # | 做什么 | 失败会怎样 |
|---|---|---|
| 1 | 取锁 `flock -n` | 锁被占 → 退出码 **2**，日志写 `busy`，本轮什么都不做 |
| 2 | 读状态文件、读 `engine.conf`（MODE、保留数、重试间隔） | 配置缺失/非法 → 退出码 **3** |
| 3 | `git -C mirror.git fetch --prune origin +refs/heads/main:refs/heads/main` | fetch 失败（网络 / deploy key）→ 本轮中止，不切换（契约未给这一项单独定退出码，看日志里的 `last_error`） |
| 4 | `observed = rev-parse refs/heads/main` | — |
| 5 | `observed == last_processed` → 记 `unchanged` | 退出码 **0**（没有新提交，正常） |
| 6 | `failed_commit == observed` 且 `now < retry_after` → 记 `skipped` | 退出码 **0**（同一个坏提交不每分钟重烧构建） |
| 7 | 连续性检查：`merge-base --is-ancestor last_processed observed` | 不成立（强推/改写历史）→ 退出码 **3**，`last_error` 写明，**不推进** `last_processed` |
| 8 | 变更文件 = `git diff --name-only <from> <to>`（`from` 为空时用 `ls-tree` 全量） | — |
| 9 | 按 §3 选服务 | 命中 `deny` → 退出码 **3**；服务集为空 → `last_processed=to`，退出码 **0** |
| 10 | 构建，只在 `releases/<to>/` 内新增文件：a) `git archive` 解包；b) 写 `RELEASE_VERSION`（sha，无 BOM 无换行）；c) 依赖：lockfile 与上一 release 相同 → `cp -al` 复用 `node_modules` 并 `rm -rf node_modules/.prisma`，不同 → `npm ci --include=dev`；d) 只构建选中服务，未选中服务从 current 指向的 release **真实复制**运行产物（`cp -a`，不用硬链）；e) 选 api 时必做 `prisma generate`，api 产物 `apps/api/dist`；f) web：`next build` → 拷 static/public 进 standalone → 写 `standalone/apps/web/public/version.json` = sha | 构建失败 → 退出码 **4**，本轮不切换，旧服务继续跑 |
| 11 | 迁移：**仅当** api 选中且 `apps/api/prisma/migrations/**` 有变更 → `prisma migrate deploy` + 迁移计数校验 | 失败 → 本轮中止、不切换。**不做逆向迁移**，按 P3018 人工处理（见 §5.2） |
| 12 | 复查远端：再 fetch 一次，比对 `refs/heads/main` 是否还是 `<to>` | 变了 → 记 `deferred`，**不切换**，退出码 **0**（下一轮处理新的头） |
| 13 | 切换（只对选中服务）：记录旧目标 → 原子换软链 → `pm2 delete <name> && pm2 start ecosystem --only <name>` | 未选中服务的软链与进程一律不动 |
| 14 | 就绪检查：逐服务轮询探针（api ≤120s，web ≤60s） | 全部通过才算成功 |
| 15 | 成功：更新状态（`last_processed`、`last_deployed`、`services.<x>.release`、清 `failed_*`） | — |
| 16 | 清理：只删 `releases/` 中既非 `current` 也非 `previous_release` 的旧目录，且保留最近 N 个（N 见 `engine.conf`） | 删错就丢掉回滚目标，所以 `previous_release` 是清理豁免 |
| 17 | 失败（任一服务就绪检查不过）：该服务软链切回 `previous` → 重启该服务 → 复检 | 复检通过 → 退出码 **5**（已回滚）；复检失败 → 退出码 **6**（**严重**，写 `last_error` 并停止后续轮） |

第 10 步的 `d` 项要用 `cp -a` 真实复制而不是硬链，是因为运行期会往产物目录写东西，
硬链会污染旧 release —— 而旧 release 是回滚目标。

**observe 模式**：照样跑 1–12 和第 10 步（真的构建到 `releases/<to>`），然后在**第 13 步之前停止**，
写 `last_plan`（sha、选中的服务、选择理由、变更文件数），并把 `last_processed` 推进到 `to`。
**不切软链、不 restart PM2、不动 PM2 定义**（契约 §5 末段）。第 16 步的清理在 observe 下
只清本轮之前遗留的候选，避免观察轮次把磁盘撑满。

## 5. 回滚

### 5.1 语义

「回滚」在这套方案里**只有一种含义**：把选中服务的 `current` 软链指回 `previous` release，并重启该服务（契约 §6）。

```bash
# 默认取该服务上一次的 release
/opt/dilee/deploy/bin/dilee-deployctl rollback --service api

# 指定 release
/opt/dilee/deploy/bin/dilee-deployctl rollback --service web --release <sha>
```

`dilee-deployctl rollback` 走的正是引擎里的 `bin/dil-rollback.sh`（契约 §8 文件清单 + §11 接口：
`dil-rollback.sh --service <api|web> [--release <sha>]`）。用 `deploy/bin` 的稳定 shim 还是
`engine/bin` 的源脚本，看你习惯哪个。

退出码：`0` 成功；`1` 没有可用目标；`5` 回滚后就绪检查失败。
`previous_release` 必须作为清理豁免，否则回滚目标会在第 16 步被删掉，回滚就没得回。

### 5.2 红线：应用回滚 ≠ 数据库回滚

| 事情 | 能不能自动做 |
|---|---|
| 把服务软链切回旧 release、重启该服务 | **能**，这就是本方案的回滚 |
| 把已执行的数据库迁移**倒回去** | **不能，永远不自动做** |

迁移失败即中止整轮，**人工**按
[`.agent/deployment/server-incremental-deployment-standard.md` 的「迁移失败恢复（P3018）」章节](../../.agent/deployment/server-incremental-deployment-standard.md#迁移失败恢复p3018)
处理。原因是数据迁移不可逆：代码回到旧版本可以，数据被迁过之后回不到「没迁过」的状态。
需要人判断「目标表/列有没有被改、失败行是否存在、已应用计数是否变」。

## 6. 状态文件

`/opt/dilee/state/deploy-state.json`，写入必须原子（写临时文件 + `mv`）。运维最常看这几个字段：

| 字段 | 含义 |
|---|---|
| `mode` | `observe` 或 `auto` |
| `observed_commit` | 最近一次看到的 `main` 头 |
| `last_processed` | 已处理到的提交（`ignore` 命中也会推进它） |
| `last_deployed` | 最近一次**真正切换**成功的提交 |
| `services.api/web.release` | 每个服务当前指向的 release |
| `previous.api/web` | 回滚目标 |
| `last_plan` | observe 模式的产出：sha、选中的服务、理由、变更文件数 |
| `failed_commit` / `retry_after` | 坏提交与延迟重试时间 |
| `last_error` | 最近一次错误文本 |
| `pending_transaction` | 切换前写入、成功或回滚后清除；非空说明「有进程被杀在切换中途」，下一轮靠它识别未完成事务 |

## 7. 常见故障速查

先 `dilee-deployctl status` 看模式与各服务 release，再按退出码对表。

| 现象 | 怎么查 | 怎么处理 |
|---|---|---|
| **锁占用（退出码 2）**：日志只有 `busy` | `ls -l /opt/dilee/state/deploy.lock`；`ps -ef \| grep dil-poll` | 通常只是上一轮还在跑，等下一轮即可。若确认没有进程在跑而锁还在，说明上一轮被杀在中途：先看 `pending_transaction` 与 `current/*` 指向是否一致，再决定是否手工清锁重跑 |
| **连续性失败（退出码 3）**：`last_error` 提到 `merge-base`/`is-ancestor` | `git -C /opt/dilee/deploy/mirror.git log --oneline -1 refs/heads/main`；对比 `last_processed` | 有人强推/改写了 `main`。**不要**直接改 `last_processed` 糊过去：先确认线上实际版本，再人工决定重新部署哪个 sha |
| **构建失败（退出码 4）**：日志有构建错误，线上未变 | `journalctl -u dilee-autodeploy.service --since today`；`/opt/dilee/logs/autodeploy-<日期>.log` | 旧服务继续跑，没有影响面。修代码重新提交即可；同一坏提交会在 `retry_after` 之前被判 `skipped`，不会每分钟重烧 |
| **就绪失败已回滚（退出码 5）**：服务已被切回上一 release | 看被回滚服务的进程日志与探针 URL：`curl -fsS http://127.0.0.1:3001/api/v1/health`、`curl -fsS http://127.0.0.1:3000/version.json` | 线上已恢复旧版本，**不需要**再手工回滚。查新版本为什么起不来（产物缺文件、环境变量、迁移未跑） |
| **回滚失败（退出码 6）**：`last_error` 有值，且后续轮不再推进 | `dilee-deployctl status`；`pm2 jlist`；`curl` 两个探针 | **最高优先级**：这是「新版本起不来、旧版本也没起来」。查 `previous` 是否存在、软链指向、PM2 进程状态，必要时按部署标准的手工回滚步骤兜底 |
| **磁盘不足**：构建/解包报 `No space left on device` | `df -h /opt/dilee`；`du -sh /opt/dilee/releases/*`（`dil-status` 会打印磁盘） | 确认 `current` / `previous` 之外的旧 release 无保留价值后手工删。**不要**删 `artifacts/attachments/`，也不要删 `state/` 与镜像。注意 observe 模式**也会真的构建**，观察期同样吃磁盘 |

## 8. 运维命令

```bash
# 定时器是否在跑
systemctl status dilee-autodeploy.timer
systemctl list-timers --all | grep dilee

# 今天的轮次日志（推荐先看这个）
journalctl -u dilee-autodeploy.service --since today
journalctl -u dilee-autodeploy.service -f          # 跟着看

# 只读状态：模式、observed/last_deployed、每服务 release、探针结果、磁盘
/opt/dilee/deploy/bin/dilee-deployctl status

# 手工回滚一个服务
/opt/dilee/deploy/bin/dilee-deployctl rollback --service web
```

| 命令 | 作用 | 会不会改线上 |
|---|---|---|
| `systemctl status dilee-autodeploy.timer` | 看定时器是否 active、下次触发时间 | 不会 |
| `journalctl -u dilee-autodeploy.service --since today` | 看每一轮走到哪一步、退出码 | 不会 |
| `dilee-deployctl status` | 只读状态汇总（`dil-status.sh --json` 可拿机器可读输出） | 不会 |
| `dilee-deployctl rollback --service web` | 把 web 软链切回上一 release 并重启 web | **会**（仅该服务） |

引擎自带的手工入口还有 `bin/dil-deploy-now.sh <sha>`（可指定服务），cutover 之后的「人工发一版」
走它，而不是再手工打包上传（见契约 §9 的 B 阶段）。

## 9. observe 与 auto 的区别

| 能力 | observe | auto |
|---|---|---|
| fetch + 算变更 + 选服务 | 做 | 做 |
| 真的构建到 `releases/<to>/` | 做 | 做 |
| 写 `last_plan`、推进 `last_processed` | 做 | 做（成功后写 `last_deployed`） |
| 切 `current/*` 软链 | **绝对不做** | 做（仅选中服务） |
| restart / delete PM2 进程 | **绝对不做** | 做（仅选中服务） |
| 动 PM2 定义 | **绝对不做** | 不动（只有 `delete`/`start`，不改 `ecosystem.config.cjs`） |
| 清理旧 release | 只清本轮之前遗留的候选 | 按保留数清理 |

### 9.1 从 observe 切到 auto（cutover）

命令是 `dil-install.sh --cutover`（仓库源：`scripts/deploy/autodeploy/bin/dil-install.sh`；
装到服务器后在 `engine/bin/` 下）。不带参数时的默认是 `--observe`。

**`--cutover` 实际做的事**（照 `bin/dil-install.sh` 的 `do_cutover` 读，不是猜的）：

1. 用 `/opt/dilee/app` 生成基线 release `releases/<线上 sha>/`（优先 `cp -al` 硬链，跨文件系统才退回 `cp -a`），
   把它的 `.env` 换成指向 `config/production.env` 的软链，并补写 web 的 `public/version.json`；
2. 建 `current/api`、`current/web` → 基线 release；
3. 按新布局重启两个服务（`pm2 delete` + `pm2 start <release>/ecosystem.config.cjs --only <name>`，
   此时 `DIL_CURRENT=/opt/dilee/current`，PM2 的 `pm_cwd` 才真正变成 `current/<svc>`）；
4. 对两个服务各跑一次就绪探针；
5. 全绿才把 `engine.conf` 的 `MODE` 改成 `auto`，并把状态里的两个服务 release 记为基线版本、`previous` 留空。

**任一步失败会自动回退旧布局**：摘掉 `current/*` 软链 → 在 `/opt/dilee/app` 下用 `env -u DIL_CURRENT`
按旧 ecosystem 重启两个服务 → `MODE` 退回 `observe`。`/opt/dilee/app` 不删、不改名。

**人工前置条件**（不满足就别切）：

1. observe 至少跑通一轮，`deploy-state.json` 里出现 `last_plan`；
2. 该轮 **PM2 没被重启、软链没被改**：`pm2 jlist` 的 `restart_time` 保持 0，`current/*` 未被改动（契约 §10 验收第 3 条）；
3. **线上 `/opt/dilee/app/ecosystem.config.cjs` 必须已经支持 `DIL_CURRENT`** —— 这是最容易漏的一条：
   基线 release 是从 `app/` 硬链出来的，它带着**线上当时那一版** ecosystem。若那版还是旧的
   （`cwd: __dirname`），第 3 步重启后 `pm_cwd` 会落成 `releases/<sha>` 而不是 `current/<svc>`，
   软链形同虚设。**正确顺序是「先按老流程把本仓库这次的改动部署上线，再跑 `--cutover`」**；
   `dil-install.sh` 会 grep 这一条，不满足直接拒绝（不会替你写一份 ecosystem 副本 —— 那会养出两个定义、早晚漂移）。
4. 人工确认这次要上线的 sha 是想要的（观察期会把 `last_processed` 推进到最新头，cutover 后不会自动补发历史提交）。

**回退方式**：cutover 后要停下来，把 `engine.conf` 的 `MODE` 改回 `observe`，
再用 `dil-install.sh --observe`（默认值）重装一遍；之后想恢复旧布局，按 `do_cutover` 失败分支的做法
（摘 `current/*` + 在 `/opt/dilee/app` 下 `env -u DIL_CURRENT` 重启）。
回退时**不要**删 `/opt/dilee/app` —— 它是旧布局的线上与回滚证据。

## 10. 未决假设与已知局限（契约里明确的，别当成已解决）

1. **不是零停机**：单实例 `pm2 delete/start` 有秒级中断，本方案不做蓝绿、不做多副本（契约 §12）。
2. **影响映射是显式近似**：它靠一份手写规则表，不是构建图。新增共享目录（被两个服务共用的包、公共配置）
   必须同步补规则，否则那个目录的改动会走「未知路径 → 全选」（安全但不精确），或者更糟 ——
   被某条 `ignore` 吞掉。
3. **没有通知通道**：结果只落日志与状态文件，没人会收到推送。观察期与 auto 初期都要靠人工看
   `journalctl` / `dilee-deployctl status`（契约 §1 第 7 条、§12）。
4. **保留份数、重试间隔的具体数值**：契约只写了「定时器每 5 分钟轮询」这一项（§9 表 C 行），
   其余策略值（release 保留数 N、坏提交的重试间隔）契约**没有给数字**，只说在 `engine.conf`。
   想知道就去看 `engine.conf`，本手册不猜。
5. **cutover 只在本轮做了代码审查，没有真跑过**：`--cutover` 的失败分支（摘软链 + `env -u DIL_CURRENT`
   重启旧布局）是按代码路径静态确认的，未在真机上演练。第一次执行 cutover 要有人在现场看着
   `pm2 jlist` 的 `pm_cwd` 与 `dilee-deployctl status`（§9.1 已给出它实际做的五步与手工前置条件）。
6. **基线 release 与 `/opt/dilee/app` 共享 inode**：`--cutover` 用 `cp -al` 硬链生成基线，
   所以两者是同一份文件。若某个服务在运行期**往 release 目录里写东西**，改动会同时出现在旧布局副本里。
   本项目的两个服务只写 `artifacts/attachments`（在 release 之外），所以当前成立；
   以后若引入「运行期写 release 内文件」的依赖，必须先改掉这个硬链假设。
7. **构建与线上服务抢内存**：1740MB 的机器上整轮构建实测 36 分钟（`npm ci` 8 + `nest build` 15 + `next build` 8），
   构建期可用内存一度只剩 219MB、swap 用满。定时器 5 分钟的间隔靠 `flock` 兜住（不会重叠），
   但「单轮 36 分钟」是常态。要缩短只有两条路：加内存，或把构建挪到别的机器/CI 上只上传产物。