// 自动部署引擎守卫测试：「main 分支监控 + 选择性自动部署」的硬约束。
//
// 契约：docs/design/partial-auto-deploy-contract-2026-11-30.md（下称"契约"）。
//
// 为什么这些断言值得钉：这套引擎的失败代价是**不对称**的。
// - 服务选漏了：用户继续看到旧页面，没有任何报警（静默漏建）——比多建一次危险得多；
// - 步骤顺序错了：构建没过就切流量、迁移没做就切新版、没复查远端就切换（把别人的提交盖掉）；
// - 红线破了：docker rm / docker compose down 删掉生产库与附件卷，或 restart 掉不属于本方案的
//   dilee-ticket-bot，都是「一条命令毁掉别人半天」的量级。
// 所以下面每条断言都对应契约的一节，或一次可预期的故障形态，而不是假想的风险。
//
// 运行：node --test scripts/deploy-autodeploy.test.mjs
// 本机（Windows 沙箱）没有 bash、没有服务器：选服务与状态直接 import 同一份 .mjs 实现，
// 脚本类断言只读文件文本，不 spawn 任何子进程。
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

// 引擎实现（契约 §11 指定测试与调用方共用这些导出；这里直接 import，绝不复刻一份逻辑）。
import { selectServices, matchPath } from "../scripts/deploy/autodeploy/lib/plan.mjs";
import { emptyState, readState, writeState, setPath } from "../scripts/deploy/autodeploy/lib/state.mjs";

import { judgeCheckRuns, buildGateHeaders } from "../scripts/deploy/autodeploy/lib/gate.mjs";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("..", import.meta.url));
const abs = (rel) => join(root, rel);
const read = (rel) => readFileSync(abs(rel), "utf8");
const bytes = (rel) => readFileSync(abs(rel));
const exists = (rel) => existsSync(abs(rel));

// 脚本断言一律看「代码行」：注释里为了说明"为什么不能这么写"会**引用**被禁掉的老写法，
// 直接匹配全文会自我误伤（deploy-scripts.test.mjs 第一版就是这么红的）。
const codeOnly = (text) => text.split("\n").filter((line) => !line.trimStart().startsWith("#")).join("\n");

const ENGINE_DIR = "scripts/deploy/autodeploy";

/** 递归列出引擎目录下的文件（仓库相对路径，正斜杠）。 */
function walk(relDir) {
  const absDir = abs(relDir);
  if (!existsSync(absDir)) return [];
  const out = [];
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walk(rel));
    else out.push(rel);
  }
  return out;
}

// impact-map 在多条用例里复用，懒读一次；文件缺失时让用例红在"读不到"上，而不是模块加载期崩掉。
let cachedMap;
const impactMap = () => (cachedMap ??= JSON.parse(read("scripts/deploy/autodeploy/impact-map.json")));

// ---------------------------------------------------------------------------
// 一、影响映射结构（契约 §4）
// ---------------------------------------------------------------------------

test("impact-map.json 是合法 JSON，schema/branch 与契约一致", () => {
  const map = impactMap();
  assert.equal(map.schema, 1, "schema 必须是 1：引擎按 schema 判断映射是否可读，升级时要显式改版本");
  assert.equal(map.branch, "main", "只监听 main（契约 §1 第 1 条）；写成别的分支等于部署一条没人推的分支");
  assert.equal(typeof map.repository, "string", "repository 用于日志与状态里的溯源");
});

test("api/web 各自声明 pm2 名与 watch 规则（选错一个就是重启错进程）", () => {
  const map = impactMap();
  assert.equal(typeof map.services, "object", "services 必须存在，否则选不出任何服务");
  for (const svc of ["api", "web"]) {
    const s = map.services[svc];
    assert.ok(s, `services.${svc} 必须存在（契约 §4 只定义了 api 与 web 两个服务）`);
    assert.equal(typeof s.pm2, "string", `${svc}.pm2 必填：切换时要用它做 pm2 delete/start --only`);
    assert.ok(s.pm2.length > 0, `${svc}.pm2 不能为空串`);
    assert.ok(Array.isArray(s.watch) && s.watch.length > 0, `${svc}.watch 必须是非空数组，否则该服务永远不会被单独选中`);
    for (const p of s.watch) {
      assert.equal(typeof p, "string", `${svc}.watch 里只能是字符串模式`);
      assert.ok(!p.includes("\\"), `${svc}.watch 模式必须用正斜杠（git diff 输出是正斜杠）：${p}`);
    }
  }
  // PM2 进程名是现网实测值（契约 §0）；写错就 delete/start 不到目标进程，切换"成功"但服务没换版。
  assert.equal(map.services.api.pm2, "dilee-api", "api 的 PM2 进程名必须是 dilee-api");
  assert.equal(map.services.web.pm2, "dilee-web", "web 的 PM2 进程名必须是 dilee-web");
});

test("all 必须含 package.json 与 package-lock.json（依赖变化影响两个服务）", () => {
  const map = impactMap();
  assert.ok(Array.isArray(map.all) && map.all.length > 0, "all 必须是非空数组");
  // 契约 §4：依赖变化会同时影响 api 与 web。漏掉 lock 文件 → 只重建一个服务 →
  // 另一个服务的 node_modules 与新代码不匹配，运行期才炸（构建期看不出来）。
  assert.ok(map.all.includes("package.json"), "all 必须含 package.json");
  assert.ok(map.all.includes("package-lock.json"), "all 必须含 package-lock.json");
  // 契约 §4：ecosystem.config.cjs 决定 PM2 定义（两个服务），改了它必须两个都重建。
  assert.ok(map.all.includes("ecosystem.config.cjs"), "all 必须含 ecosystem.config.cjs（PM2 定义变化影响两个服务）");
  assert.ok(map.all.includes("packages/shared/**"), "all 必须含 packages/shared/**（共享包变化同时影响 api 与 web）");
});

test("deny 必须含 .env（命中即中止整轮，不能把密钥布局当普通代码部署）", () => {
  const map = impactMap();
  assert.ok(Array.isArray(map.deny) && map.deny.length > 0, "deny 必须是非空数组");
  assert.ok(map.deny.includes(".env"), "deny 必须含 .env（契约 §4）");
  for (const p of map.deny) assert.equal(typeof p, "string", "deny 里只能是字符串模式");
});

test("ignore 非空且覆盖文档/测试类路径（文档提交不许触发重建）", () => {
  const map = impactMap();
  assert.ok(Array.isArray(map.ignore) && map.ignore.length > 0, "ignore 必须是非空数组");
  assert.ok(map.ignore.includes("docs/**"), "ignore 必须含 docs/**（契约 §4）");
  assert.ok(map.ignore.includes("**/*.md"), "ignore 必须含 **/*.md（任意层级的 md）");
});

// ---------------------------------------------------------------------------
// 二、判定顺序与匹配语义（契约 §4，真跑 plan.mjs）
//
// 用一份**构造的** map 跑边界用例：真实 map 的 pattern 以后会变，
// 而「deny 优先 / all 全选 / ignore 空集 / 未知默认全选」这四条顺序是不能变的语义。
// 构造 map 刻意与真实 map 同构（同样的四个桶），这样用例验证的是实现而不是数据。
// ---------------------------------------------------------------------------

const sandboxMap = {
  schema: 1,
  services: {
    api: { pm2: "dilee-api", watch: ["apps/api/**"] },
    web: { pm2: "dilee-web", watch: ["apps/web/**"] },
  },
  all: ["package.json", "package-lock.json"],
  ignore: ["docs/**", "**/*.md"],
  deny: [".env", "**/*.pem"],
};
const allServices = ["api", "web"];

test("deny 命中优先于 watch：同时命中时 denied 非空、services 为空（契约 §4 第 1 条）", () => {
  // 事故形态：一次提交里既有 .env 又有正常代码。若 watch 先命中，就会把新代码部署上去、
  // 而 .env 里可能刚换过密钥 —— 部署本身"成功"，但线上凭据与配置已经错位，且没人知道。
  const out = selectServices([".env", "apps/web/app/page.tsx"], sandboxMap);
  assert.ok(out.denied.length > 0, "deny 命中必须体现在 denied 上（不能静默忽略）");
  assert.ok(out.denied.includes(".env"), "denied 必须列出命中的文件，便于日志定位");
  assert.deepEqual(out.services, [], "deny 命中时不得选中任何服务：这一轮必须整轮中止");
});

test("只命中 web 的 watch → 只选 web（部分部署的最小要求）", () => {
  const out = selectServices(["apps/web/app/settings/page.tsx"], sandboxMap);
  assert.deepEqual([...out.services].sort(), ["web"], "只改了 web 就只部署 web");
  assert.deepEqual(out.denied, [], "不是 deny 命中就不该报 deny");
  assert.ok(out.reasons.web?.length > 0, "reasons 必须记下「为什么选它」，否则 observe 模式没法人工复核");
});

test("命中 all → 全选（依赖/PM2 定义变化影响两个服务）", () => {
  const out = selectServices(["package-lock.json"], sandboxMap);
  assert.deepEqual([...out.services].sort(), allServices, "all 命中时两个服务都要重建");
});

test("命中 ignore → 空集（文档提交只推进 last_processed）", () => {
  const out = selectServices(["docs/design/some-design.md"], sandboxMap);
  assert.deepEqual(out.services, [], "忽略类路径不得选中任何服务");
  assert.deepEqual(out.denied, [], "ignore 不是错误，不得报 deny");
});

test("未命中任何规则 → 全选（安全默认，契约 §4 第 5 条）", () => {
  // 这是最容易被"优化"掉的一条：把未知路径当 ignore 更省构建。但那样一旦映射漏写一个目录，
  // 表现是「提交已合并、线上永远是旧版」，而且日志里一切正常。宁可多建，不许静默漏建。
  const out = selectServices(["some/new/top-level-dir/thing.bin"], sandboxMap);
  assert.deepEqual([...out.services].sort(), allServices, "未命中任何规则必须选中全部服务");
  assert.ok(out.unknown.includes("some/new/top-level-dir/thing.bin"), "未知路径必须记进 unknown，供人工补映射");
});

test("* 只匹配单段（不跨 /），** 才跨目录（契约 §4 的确定性匹配要求）", () => {
  // 若 * 跨目录，`apps/web/*.tsx` 会把 apps/web/a/b.tsx 也算进来 —— 这条本身不算灾难；
  // 但反过来，若 ** 只当单段（很多手写实现的默认），`apps/web/**` 就漏掉子目录，
  // 结果是「页面确实改了、但服务没被选中、线上还是旧构建」。两种错法必须同时钉住。
  assert.equal(matchPath("apps/web/*.tsx", "apps/web/page.tsx"), true, "* 必须匹配同一级文件");
  assert.equal(matchPath("apps/web/*.tsx", "apps/web/a/b.tsx"), false, "* 不得跨目录");
  assert.equal(matchPath("apps/web/**", "apps/web/a/b/page.tsx"), true, "** 必须跨任意深度");
  assert.equal(matchPath("*.md", "docs/x.md"), false, "裸 * 不得跨目录（否则 ignore 会误伤一切）");
  assert.equal(matchPath("package.json", "sub/package.json"), false, "无通配的模式是精确路径，不得按后缀匹配");
});

test("**/*.md 匹配任意层级的 md，包括仓库根目录的文件", () => {
  // 契约 §4 写的是「**/*.md 匹配任意层级的 md」。根目录的 README.md 如果漏掉，
  // 一次纯文档提交就会落到「未命中任何规则 → 全选」，白白重建两个服务（在 2 vCPU 机器上是分钟级）。
  assert.equal(matchPath("**/*.md", "README.md"), true, "根目录 md 也必须被 **/*.md 覆盖");
  assert.equal(matchPath("**/*.md", "docs/a/b/c.md"), true, "任意深度的 md 必须被覆盖");
});

// ---------------------------------------------------------------------------
// 三、真实 impact-map 的行为（数据与实现接得上才算数）
// ---------------------------------------------------------------------------

test("真实 map：改 apps/api 源码只选 api，改 apps/web 源码只选 web", () => {
  const map = impactMap();
  const apiOnly = selectServices(["apps/api/src/modules/production/foo.ts"], map);
  assert.ok(apiOnly.services.includes("api"), "apps/api 下的变更必须选中 api");
  assert.ok(!apiOnly.services.includes("web"), "改 api 不许顺带重启 web（否则「部分部署」名存实亡）");

  const webOnly = selectServices(["apps/web/app/dashboard/page.tsx"], map);
  assert.ok(webOnly.services.includes("web"), "apps/web 下的变更必须选中 web");
  assert.ok(!webOnly.services.includes("api"), "改 web 不许顺带重启 api");
});

test("真实 map：.env 命中 deny，docs 提交为空集（两个方向都要钉）", () => {
  const map = impactMap();
  const denied = selectServices([".env"], map);
  assert.ok(denied.denied.includes(".env"), "真实 map 的 deny 必须能拦住 .env");
  assert.deepEqual(denied.services, [], "命中 deny 时不得选中服务");

  const ignored = selectServices(["docs/deployment/partial-auto-deploy.md"], map);
  assert.deepEqual(ignored.services, [], "文档提交必须为空集，不能触发整包重建");
});

test("真实 map：未知路径回落到全选（安全默认在真实数据上成立）", () => {
  const map = impactMap();
  const out = selectServices(["brand-new-unmapped/whatever.xyz"], map);
  assert.deepEqual(
    [...out.services].sort(),
    Object.keys(map.services).sort(),
    "映射没覆盖的新目录必须回落到全部服务",
  );
  assert.ok(out.unknown.length > 0, "未知路径要记进 unknown，方便回头补 map");
});

// ---------------------------------------------------------------------------
// 四、状态文件（契约 §7，原子写）
// ---------------------------------------------------------------------------

test("emptyState() 含契约 §7 的全部键", () => {
  const state = emptyState();
  // 少一个键，`dil-status` / 下一轮的读取逻辑就会拿到 undefined 并静默走默认分支，
  // 表现是「状态文件看着正常，但 last_processed 从来没被推进」这类查很久的怪现象。
  const keys = [
    "schema",
    "mode",
    "last_checked_at",
    "observed_commit",
    "last_processed",
    "last_deployed",
    "last_success_at",
    "services",
    "previous",
    "last_plan",
    "failed_commit",
    "retry_after",
    "last_error",
    "pending_transaction",
  ];
  for (const key of keys) {
    assert.ok(Object.prototype.hasOwnProperty.call(state, key), `emptyState() 缺契约 §7 的键：${key}`);
  }
  assert.equal(state.schema, 1, "状态 schema 必须是 1");
  assert.equal(typeof state.services, "object", "services 必须是对象（每服务一个 release/deployed_at）");
  assert.equal(typeof state.previous, "object", "previous 必须是对象：它是回滚目标，清理时必须豁免");
});

test("writeState 写出的文件能被 readState 原样读回，且不残留临时文件", () => {
  // 契约 §7 要求原子写（临时文件 + mv）。用「同目录 + rename」时，进程被杀会留下 .tmp；
  // 留下也无害，但如果临时文件写在**另一个目录**，rename 就跨文件系统、不是原子操作了。
  // 这里同时钉两件事：能读回 + 写完目录里只剩状态文件本身。
  const dir = mkdtempSync(join(tmpdir(), "dil-autodeploy-state-"));
  try {
    const file = join(dir, "deploy-state.json");
    const state = emptyState();
    state.mode = "observe";
    state.last_processed = "f2b99cf0000000000000000000000000000000aa";
    state.observed_commit = state.last_processed;

    writeState(file, state);
    assert.ok(existsSync(file), "writeState 之后状态文件必须存在");
    assert.deepEqual(readdirSync(dir), ["deploy-state.json"], "写入后不得残留临时文件");

    const back = readState(file);
    assert.equal(back.mode, "observe", "readState 必须能读回 mode");
    assert.equal(back.last_processed, state.last_processed, "readState 必须能读回 last_processed");

    // 覆盖写一次：原子写的临时文件必须能被下一次写安全替换（不能因为残留同名 tmp 而失败）。
    state.last_processed = "a6096480000000000000000000000000000000bb";
    writeState(file, state);
    assert.equal(readState(file).last_processed, state.last_processed, "第二次写入必须覆盖成功");
    assert.deepEqual(readdirSync(dir), ["deploy-state.json"], "覆盖写之后同样不得残留临时文件");

    // 状态文件必须是合法 JSON（dil-status 与下一轮都直接 parse 它）。
    assert.doesNotThrow(() => JSON.parse(readFileSync(file, "utf8")), "状态文件必须是合法 JSON");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readState 对缺失文件不抛异常（新机首轮没有状态文件）", () => {
  // 首轮 /opt/dilee/state/deploy-state.json 还不存在，若抛异常则引擎在第一次轮询就死掉。
  const dir = mkdtempSync(join(tmpdir(), "dil-autodeploy-stateless-"));
  try {
    const missing = join(dir, "nope.json");
    let state;
    assert.doesNotThrow(() => {
      state = readState(missing);
    }, "readState 不得因文件缺失而抛异常");
    assert.equal(state.schema, 1, "缺失文件必须回落到一份可用的空状态");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setPath 支持 services.api.release 这种嵌套路径", () => {
  // dil-poll.sh 的「成功」分支按服务分别更新 release（契约 §5 第 15 步）。
  // 解析不出嵌套路径就只能整份重写状态，容易把别的服务的字段抹掉。
  const state = emptyState();
  const next = setPath(state, "services.api.release", "a6096480");
  assert.equal(next.services.api.release, "a6096480", "必须按点号路径写入嵌套字段");

  const deep = setPath({}, "services.web.release", "f2b99cf0");
  assert.equal(deep.services.web.release, "f2b99cf0", "中间层不存在时必须按需创建对象");
  // 只写一个叶子字段时不得顺手造出兄弟字段：造出来的 undefined 序列化成 null 后，
  // dil-status 会把它当成「这个服务部署过、但没有时间」的脏数据。
  assert.deepEqual(Object.keys(deep.services.web), ["release"], "不得顺手造出没写过的兄弟字段");
});

test("setPath 能更新标量叶子（failed_commit / last_processed 这类顶层字段）", () => {
  // 失败路径靠这两个字段做退避（契约 §5 第 6 步）。写不进去就会每轮重试同一个坏提交。
  const state = setPath(emptyState(), "failed_commit", "deadbeef");
  assert.equal(state.failed_commit, "deadbeef", "顶层标量字段必须能写");
  const cleared = setPath(state, "failed_commit", null);
  assert.equal(cleared.failed_commit, null, "必须能把字段清成 null（清除失败记录时用）");
});

// ---------------------------------------------------------------------------
// 五、脚本静态约束（契约 §8：.sh 一律 LF + set -euo pipefail + bash shebang）
//
// 为什么钉行尾：CRLF 的 .sh 在 Linux 上 shebang 会带上 \r，报 `bad interpreter: /usr/bin/env bash^M`，
// 表现是「脚本存在但一执行就退 127」，而 git 在 Windows 上默认 autocrlf 很容易把它带进仓库。
// 为什么钉 set -euo pipefail：少了 -e，构建失败后脚本会继续往下走，一路切到线上。
// ---------------------------------------------------------------------------

const engineScripts = walk(ENGINE_DIR).filter((p) => p.endsWith(".sh"));

test("引擎 .sh 清单完整（缺文件时后面的断言不能空转通过）", () => {
  // 没有这条，walk 返回空数组会让后面每一条 for 循环断言都"全部通过"——最典型的假绿。
  assert.ok(
    engineScripts.length >= 8,
    `契约 §8 要求 lib/{common,switch,verify}.sh + bin/dil-{poll,deploy-now,status,rollback,install}.sh，` +
      `实际只找到 ${engineScripts.length} 个 .sh：${engineScripts.join(", ")}`,
  );
  for (const required of [
    `${ENGINE_DIR}/lib/common.sh`,
    `${ENGINE_DIR}/lib/switch.sh`,
    `${ENGINE_DIR}/lib/verify.sh`,
    `${ENGINE_DIR}/bin/dil-poll.sh`,
  ]) {
    assert.ok(exists(required), `缺少契约 §8 列出的脚本：${required}`);
  }
});

test("引擎 .sh 全部是 LF、有 bash shebang、有 set -euo pipefail", () => {
  for (const rel of engineScripts) {
    const raw = bytes(rel);
    assert.equal(raw.includes(0x0d), false, `${rel} 含 CR，必须 LF（否则 shebang 变成 bash\\r，执行退 127）`);

    const text = raw.toString("utf8");
    const firstLine = text.split("\n", 1)[0];
    assert.equal(firstLine, "#!/usr/bin/env bash", `${rel} 首行必须是 #!/usr/bin/env bash（实际：${firstLine}）`);
    assert.match(text, /^set -euo pipefail$/m, `${rel} 缺 set -euo pipefail（少 -e 会在构建失败后继续切换）`);
  }
});

// ---------------------------------------------------------------------------
// 六、红线（契约 §3「铁律」/ §12）
//
// 每条都对应一种"一条命令毁掉生产"的形态：删数据库容器/卷、把数据库 compose 下线、
// restart 掉不属于本方案的 ticket-bot、rm -rf 掉仍在线上服务的旧布局 app/。
// ---------------------------------------------------------------------------

const deploySh = [...engineScripts, ...walk("scripts/deploy").filter((p) => p.endsWith(".sh"))];
const deployCode = new Map(deploySh.map((rel) => [rel, codeOnly(read(rel))]));

test("任何部署脚本都不得 docker rm / docker volume rm / docker compose down", () => {
  // 契约 §12：不重建 PostgreSQL。卷一删，生产数据没了，回滚也没得回。
  for (const [rel, code] of deployCode) {
    assert.doesNotMatch(code, /docker\s+rm\b/, `${rel} 出现 docker rm：容器/卷会被真的删掉`);
    assert.doesNotMatch(code, /docker\s+volume\s+rm\b/, `${rel} 出现 docker volume rm：生产数据卷会被删`);
    assert.doesNotMatch(code, /docker\s+compose\s+down\b/, `${rel} 出现 docker compose down：数据库会被下线`);
    assert.doesNotMatch(code, /docker\s+(?:container|system)\s+prune\b/, `${rel} 出现 docker prune：会扫到数据库容器`);
    assert.doesNotMatch(code, /docker\s+compose\s+rm\b/, `${rel} 出现 docker compose rm`);
  }
});

test("任何部署脚本都不得 restart/delete 掉 dilee-ticket-bot（不属于本方案）", () => {
  // 契约 §0/§3：dilee-ticket-bot 的 cwd 在 /opt/dilee/agent/ticket-agent，是另一个业务。
  // 一次 pm2 delete 会让飞书工单机器人静默掉线；因为不在本方案的探针里，没有人会发现。
  for (const [rel, code] of deployCode) {
    assert.doesNotMatch(
      code,
      /pm2\s+(?:restart|reload|delete|stop)\s+[^\n]*ticket-bot/,
      `${rel} 对 dilee-ticket-bot 执行了 pm2 restart/delete`,
    );
    assert.doesNotMatch(code, /ticket-bot[^\n]*\brm\s+-rf\b/, `${rel} 对 ticket-bot 目录 rm -rf`);
    // `all` 这类全量操作是"间接"碰 ticket-bot：它不在 ecosystem 里，却是同一个 daemon 下的进程，
    // 一条 `pm2 delete all` 就能把它清掉 —— 而且执行者看不到它的名字，根本不会想到。
    assert.doesNotMatch(code, /pm2\s+(?:restart|reload|delete|stop)\s+all\b/, `${rel} 出现 pm2 <verb> all`);
  }
});

test("切换引擎只重启选中的服务：必须 pm2 start … --only，不得裸起整个 ecosystem", () => {
  // 契约 §1 第 3 条（只重启需要改动的服务）与 §5 第 13 步（`pm2 start ecosystem --only <name>`）。
  // 裸 `pm2 start ecosystem.config.cjs` 会把两个服务一起拉起来：未变更的服务也被重启，
  // 于是"部分部署"在效果上和整包部署没差别，而且这种写法在日志里看起来完全正常。
  //
  // 只扫引擎（autodeploy）：旧的 remote-switch.sh / remote-rollback.sh 是整包部署，
  // 裸起 ecosystem 在那里是正确行为，不该被这条断言误伤。
  //
  // 不能匹配字面量 "pm2 start"：引擎把 PM2 走 `"$PM2_BIN" start …`（可配置绝对路径），
  // 写成 `pm2 start` 就什么都匹配不到 —— 这条断言会变成永真（变异自检抓出来的）。
  // 判定改成「这一行同时出现 ecosystem.config.cjs 和 start 动词」→ 必须带 --only。
  for (const rel of engineScripts) {
    const lines = read(rel).split("\n");
    lines.forEach((line, i) => {
      if (line.trimStart().startsWith("#")) return;
      if (!/ecosystem\.config\.cjs/.test(line)) return;
      if (!/\bstart\b/.test(line)) return;
      assert.match(
        line,
        /--only\b/,
        `${rel}:${i + 1} 裸起整个 ecosystem（缺 --only），会把未变更的服务一起重启：${line.trim()}`,
      );
    });
  }
  // 正向再钉一次：引擎里必须真的出现 `--only`，否则上面的循环在"根本没有这行"时也算通过。
  assert.match(
    engineScripts.map((rel) => codeOnly(read(rel))).join("\n"),
    /--only/,
    "引擎的 PM2 启动必须带 --only <name>",
  );
});

test("rm -rf 不得直接指向 /opt/dilee/app（只允许 releases/、tmp/ 等候选与临时目录）", () => {
  // 契约 §3：cutover 之前 /opt/dilee/app 仍是线上目录，cutover 之后它是回滚证据。
  // 一次 `rm -rf $APP_DIR` 就等于在线上删掉正在跑的代码：PM2 进程还持有旧 inode 直到重启，
  // 期间页面"能用"，一旦有进程被重启（内存回收、pm2 save/resurrect）就变成 404 —— 极难定位。
  //
  // 只看**指向**：不要求所有 rm -rf 都带 releases/ 字样（那会把 `rm -rf "$prev"` 这类
  // 正当写法判红，逼着改变量名而不是改行为），只禁止这些明确指向线上 app 根的字样。
  const APP_ROOT_TOKENS = /\/opt\/dilee\/app\b|\bAPP_DIR\b|\bAPP_ROOT\b|DILEE_ROOT\}\/app\b/;

  for (const rel of deploySh) {
    const lines = read(rel).split("\n");
    lines.forEach((line, i) => {
      if (line.trimStart().startsWith("#")) return; // 注释里会引用被禁的写法，跳过
      if (!/rm\s+-rf\b/.test(line)) return;
      assert.doesNotMatch(
        line,
        APP_ROOT_TOKENS,
        `${rel}:${i + 1} 的 rm -rf 直接指向线上 app 根目录：${line.trim()}`,
      );
    });
  }

  // 反向再钉一次：引擎确实只删 releases/ 下的候选（否则"清理"可能没实现，磁盘迟早满）。
  // 用「清理动作出现在 releases 语境里」这种松断言，不规定具体写法（rm -rf / find -delete 都行）。
  const cleanupCode = engineScripts.map((rel) => codeOnly(read(rel))).join("\n");
  assert.match(
    cleanupCode,
    /(?:rm\s+-rf|find)[^\n]*releases/i,
    "引擎的清理必须作用在 releases/ 里（契约 §5 第 16 步：只删既非 current 也非 previous 的旧目录）",
  );
});

// ---------------------------------------------------------------------------
// 七、一轮的步骤顺序（契约 §5 的 1→17）
//
// 顺序错了会怎样，每一处都写在下面：
// - 锁后移 → 两轮并发构建，抢同一个 releases/<sha> 目录，构建产物互相覆盖；
// - fetch 后移 → 比的是本地旧 ref，会漏掉刚推到 main 的提交（表现为"卡在上一版"）；
// - 比较/连续性后移 → 拿没校验祖先关系的 sha 去 diff，强推后 diff 出整棵树，等于整包重建；
// - 选服务后移到构建后 → 等于先建全部再挑，部分部署失效（2 vCPU 上每次全量构建数分钟）；
// - 迁移后移到切换后 → 新代码先跑在旧库结构上，运行期报错（且回滚只切软链，修不回来）；
// - 复查远端后移到切换后 → 切换期间别人又推了提交，这一轮把 newer 的 ref 盖成 older（丢提交）；
// - 就绪检查后移到状态提交后 → 状态已经写成功，下一轮认为部署完成，坏版本留在线上；
// - 状态提交后移到清理后 → 清理失败会连带状态没写，下一轮重复部署同一提交。
// ---------------------------------------------------------------------------

const pollRel = `${ENGINE_DIR}/bin/dil-poll.sh`;
const pollCode = () => codeOnly(read(pollRel));

// 切换 / 就绪 / 状态提交这三个标记必须落在**调用点**上，不能落在库文件 source 行或函数定义行：
// `. "$ENGINE_DIR/lib/switch.sh"` 与 `switch_selected() {` 都在就绪检查之前，
// 拿它们判定顺序等于没判（变异自检确认过：放宽到这套写法后，「切换搬到就绪之后」漏网）。
// 候选按"越具体越靠前"排，首个命中即用。
const SWITCH_NEEDLES = ["switch_selected ||", "do_switch ||", "switch_release ||", "apply_switch ||", "switch_selected", "do_switch"];
const VERIFY_NEEDLES = ["verify_services ||", "wait_ready ||", "verify_services", "verify.sh"];
const COMMIT_NEEDLES = ["write_success_state ||", "commit_success ||", "record_success ||", "services.$svc.release", "write_state"];

/**
 * 按顺序找到每一步在代码里的标记；找不到就把候选标记列进报错，便于对齐实现。
 *
 * 每一步取**首个**命中（needle 列表本身按"越具体越靠前"排）。
 * 为什么不用末次出现：末次只会命中回滚/失败分支，等于把真正的成功路径放过了。
 */
function orderedSteps(code, steps) {
  const found = steps.map((step) => {
    for (const needle of step.needles) {
      const at = code.indexOf(needle);
      if (at >= 0) return { ...step, needle, index: at };
    }
    assert.fail(`dil-poll.sh 里找不到「${step.name}」这一步的标记之一：${step.needles.join(" / ")}`);
  });
  for (let i = 1; i < found.length; i += 1) {
    const prev = found[i - 1];
    const cur = found[i];
    assert.ok(
      cur.index > prev.index,
      `步骤顺序错了：「${cur.name}」(${cur.needle}) 出现在「${prev.name}」(${prev.needle}) 之前；` +
        `契约 §5 要求 ${steps.map((s) => s.name).join(" → ")}`,
    );
  }
  return found;
}

test("dil-poll.sh 按 取锁→fetch→比较→连续性→选服务→门禁→构建→复查远端→observe停→探针→迁移→切换→就绪→状态 排列", () => {
  const steps = [
    { name: "取锁", needles: ["flock", "deploy.lock"] },
    { name: "fetch 远端", needles: ["fetch"] },
    { name: "比较 observed/last_processed", needles: ["rev-parse"] },
    { name: "连续性检查", needles: ["merge-base", "is-ancestor"] },
    { name: "选服务(plan)", needles: ["plan.mjs", "selectServices"] },
    { name: "CI 门禁", needles: ["check_gate ||"] },
    { name: "构建", needles: ["build_release ||"] },
    { name: "复查远端", needles: ["deferred"] },
    { name: "observe 停", needles: ['[ "$MODE" != "auto" ]'] },
    { name: "敏感路径探测", needles: ["probe_sensitive_paths ||"] },
    { name: "迁移", needles: ["run_migrations ||"] },
    { name: "切换", needles: SWITCH_NEEDLES },
    { name: "就绪检查", needles: VERIFY_NEEDLES },
    // 状态提交取调用点而不是函数定义：把 write_success_state 定义在文件顶部是正当重构，
    // 不该被判成"状态提交提前"。兜底才退回到内联写法（`services.$svc.release`）。
    { name: "状态提交", needles: COMMIT_NEEDLES },
  ];
  orderedSteps(pollCode(), steps);
});

test("observe 模式必须在切换之前停（契约 §5：不切软链、不 restart PM2）", () => {
  // A 阶段就是以 observe 上线的。若 MODE 判断落在切换之后，`MODE=observe` 会把新版本真的切上去 ——
  // 观察模式变成"每次轮询都上线一次"，而且因为界面显示 observe，没人会去查为什么线上变了。
  //
  // 注意不能直接搜 "MODE"：脚本开头就有 `MODE="${DIL_MODE:-$MODE}"` 这样的赋值，
  // 拿它的位置当"observe 判断"等于恒真。必须定位**分支条件**本身（`[ "$MODE" != "auto" ]`）。
  const code = pollCode();
  const branch = /\[\[\s*[^\n]*\bMODE\b[^\n]*(?:observe|auto)[^\n]*\]\]|\[\s*[^\n]*\bMODE\b[^\n]*(?:observe|auto)[^\n]*\]/.exec(code);
  assert.ok(branch, "dil-poll.sh 必须有 MODE==observe/auto 的分支判断（否则无法以观察模式上线）");
  const branchAt = branch.index;

  const switchAt = SWITCH_NEEDLES.map((n) => code.indexOf(n)).find((i) => i >= 0);
  assert.ok(switchAt !== undefined && switchAt >= 0, "dil-poll.sh 里必须有切换调用（否则引擎永远不会部署）");
  assert.ok(branchAt < switchAt, "MODE/observe 分支必须出现在切换调用之前，否则 observe 模式会真的切软链");

  // 光"判断在切换前"还不够：分支必须真的在这一轮里**写 last_plan 然后退出**。
  // 只看分支在前的写法挡不住「if 体是空的」这种假实现，所以直接切出 observe 段来验。
  const observeBlock = code.slice(branchAt, switchAt);
  assert.match(observeBlock, /last_plan/, "observe 分支必须写 last_plan（契约 §5：把这一轮的计划落盘供人工复核）");
  assert.match(observeBlock, /exit\s+0/, "observe 分支必须 exit 0 离开这一轮，不能顺着往下切");
});

// ---------------------------------------------------------------------------
// 八、systemd 单元（契约 §5 定时器 / §8 文件清单）
//
// 为什么钉：timer 用 OnBootSec + OnUnitActiveSec 才是"开机跑一次、之后每 N 分钟一次"；
// 只写 OnCalendar 会让 5 分钟的间隔在 systemd 里变成"整点对齐的一次"。
// Persistent=true 让机器关机期间错过的轮次在开机后补跑（否则故障恢复后要等下一轮）。
// ---------------------------------------------------------------------------

const unitDir = `${ENGINE_DIR}/systemd`;
const serviceRel = `${unitDir}/dilee-autodeploy.service`;
const timerRel = `${unitDir}/dilee-autodeploy.timer`;

test("systemd service/timer 文件存在（契约 §8 的文件清单）", () => {
  assert.ok(exists(serviceRel), `缺少 ${serviceRel}`);
  assert.ok(exists(timerRel), `缺少 ${timerRel}`);
});

test("service 是 Type=oneshot、以 ubuntu 运行、ExecStart 指向稳定入口 /opt/dilee/deploy/bin/dilee-autodeploy", () => {
  const service = read(serviceRel);
  assert.match(service, /^\[Unit\]$/m, "service 必须有 [Unit] 段");
  assert.match(service, /^\[Service\]$/m, "service 必须有 [Service] 段");
  // 一次性轮询任务：Type=simple 会让 systemd 认为"启动即成功"，失败退出码不再有意义。
  assert.match(service, /^Type=oneshot$/m, "必须是 Type=oneshot（一轮一段进程）");
  assert.match(service, /^User=ubuntu$/m, "必须以 ubuntu 运行（PM2/目录属主都在 ubuntu 下）");
  assert.match(
    service,
    /^ExecStart=\/opt\/dilee\/deploy\/bin\/dilee-autodeploy\b/m,
    "ExecStart 必须指向稳定入口 /opt/dilee/deploy/bin/dilee-autodeploy（引擎升级时 shim 不变，unit 不用改）",
  );
  // 2026-12-14：2 核 1.7GB 主机上 next build / npm ci 会与线上 dilee-api 争抢 CPU 与磁盘 IO，
  // 导致业务接口从 300ms 抖动到 20-30s；后台自动部署必须降权给线上请求让路。
  assert.match(service, /^Nice=1[0-9]$/m, "自动部署服务必须降低 CPU 调度优先级（Nice=10..19）");
  assert.match(service, /^CPUWeight=[12][0-9]$/m, "自动部署服务必须限制 CPUWeight（让路给线上 API）");
  assert.match(service, /^IOSchedulingClass=idle$/m, "自动部署服务必须使用 idle 级磁盘 IO 调度");
  const poll = codeOnly(read(`${ENGINE_DIR}/bin/dil-poll.sh`));
  assert.match(poll, /dilee-autodeploy\.service/, "dil-poll.sh 发版后必须幂等同步 dilee-autodeploy.service，防止宿主机单元漂移");
  assert.match(poll, /systemctl daemon-reload/, "dil-poll.sh 同步单元后必须执行 systemctl daemon-reload");
});

test("timer 用 OnBootSec + OnUnitActiveSec 触发，Persistent=true，并安装到 timers.target", () => {
  const timer = read(timerRel);
  assert.match(timer, /^\[Unit\]$/m, "timer 必须有 [Unit] 段");
  assert.match(timer, /^\[Timer\]$/m, "timer 必须有 [Timer] 段");
  assert.match(timer, /^OnBootSec=/m, "OnBootSec 必填：开机后先跑一次，不用等满一个间隔");
  assert.match(timer, /^OnUnitActiveSec=/m, "OnUnitActiveSec 必填：上一次运行结束后再排下一次（避免重叠）");
  assert.match(timer, /^Persistent=true$/m, "Persistent=true：关机期间错过的轮次开机后补跑");
  assert.match(timer, /^\[Install\]$/m, "timer 必须有 [Install] 段，否则 systemctl enable 不生效");
  assert.match(timer, /^WantedBy=timers\.target$/m, "WantedBy 必须是 timers.target");
  // 只写 OnCalendar 会变成「整点的一次」，5 分钟轮询语义就丢了。
  assert.doesNotMatch(timer, /^OnCalendar=/m, "不要用 OnCalendar 做轮询（会变成整点触发）");
});
// ---------------------------------------------------------------------------
// 九、CI 门禁与新布局约束
// ---------------------------------------------------------------------------

test("门禁只认最新一次同名检查，缺失或未完成都不放行", () => {
  const name = impactMap().gate.check;
  assert.ok(read(".github/workflows/test.yml").includes(`name: ${name}`), "gate.check 必须与 workflow 里的 job 名一致");
  assert.equal(judgeCheckRuns([], name), "pending");
  assert.equal(judgeCheckRuns([{ id: 1, name, status: "in_progress" }], name), "pending");
  assert.equal(judgeCheckRuns([{ id: 1, name: "other", status: "completed", conclusion: "success" }], name), "pending");
  const runs = [
    { id: 1, name, status: "completed", conclusion: "success" },
    { id: 2, name, status: "completed", conclusion: "failure" },
  ];
  assert.equal(judgeCheckRuns(runs, name), "fail");
  assert.equal(judgeCheckRuns([runs[0]], name), "pass");
});

test("ecosystem：带 DIL_CURRENT 时 cwd 走软链、附件在 release 之外；不带时保持旧行为", () => {
  const file = abs("ecosystem.config.cjs");
  const load = (value) => {
    const before = process.env.DIL_CURRENT;
    if (value === undefined) delete process.env.DIL_CURRENT;
    else process.env.DIL_CURRENT = value;
    delete require.cache[file];
    const apps = require(file).apps;
    if (before === undefined) delete process.env.DIL_CURRENT;
    else process.env.DIL_CURRENT = before;
    return apps;
  };
  const [api, web] = load("/opt/dilee/current");
  assert.equal(api.cwd, "/opt/dilee/current/api");
  assert.equal(web.cwd, "/opt/dilee/current/web");
  assert.equal(api.env.ATTACHMENT_STORAGE_PATH, "/opt/dilee/artifacts/attachments");
  const [legacy] = load(undefined);
  assert.equal(legacy.env.ATTACHMENT_STORAGE_PATH, undefined);
  assert.equal(legacy.cwd, dirname(file));
});

test("门禁请求头支持 DIL_GITHUB_TOKEN / GITHUB_TOKEN 鉴权（兼容私有仓库与高配额，且空白首选自动回退）", () => {
  const anon = buildGateHeaders("");
  assert.equal(anon.authorization, undefined, "无 token 时不发空 Authorization 头");
  const authed = buildGateHeaders("  ghp_example_token  ");
  assert.equal(authed.authorization, "Bearer ghp_example_token", "有 token 时必须带 Bearer 头并去除首尾空白");

  const prevDil = process.env.DIL_GITHUB_TOKEN;
  const prevGh = process.env.GITHUB_TOKEN;
  try {
    process.env.DIL_GITHUB_TOKEN = "   ";
    process.env.GITHUB_TOKEN = "  ghp_fallback_token  ";
    assert.equal(
      buildGateHeaders().authorization,
      "Bearer ghp_fallback_token",
      "DIL_GITHUB_TOKEN 为纯空白时必须回退到 GITHUB_TOKEN",
    );
  } finally {
    if (prevDil === undefined) delete process.env.DIL_GITHUB_TOKEN;
    else process.env.DIL_GITHUB_TOKEN = prevDil;
    if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGh;
  }
});

test("load_engine_conf：DIL_GITHUB_TOKEN 优先级始终高于 GITHUB_TOKEN，与书写先后无关", () => {
  const common = codeOnly(read(`${ENGINE_DIR}/lib/common.sh`));
  assert.match(common, /resolved_token="\$\{conf_dil_token:-\$conf_gh_token\}"/, "必须分别暂存并在结尾按 DIL_GITHUB_TOKEN > GITHUB_TOKEN 归并");
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "dil-conf-token-"));
  try {
    const conf = join(dir, "engine.conf");
    writeFileSync(conf, "GITHUB_TOKEN=ghp_generic\nDIL_GITHUB_TOKEN=ghp_deploy_specific\n", "utf8");
    const out = execFileSync(
      "bash",
      ["-c", 'unset DIL_GITHUB_TOKEN GITHUB_TOKEN; source "$1"; ENGINE_CONF="$2"; load_engine_conf; printf "%s" "${DIL_GITHUB_TOKEN:-}"', "--", abs(`${ENGINE_DIR}/lib/common.sh`), conf],
      { encoding: "utf8" },
    );
    assert.equal(out, "ghp_deploy_specific", "后写的 DIL_GITHUB_TOKEN 必须覆盖先写的 GITHUB_TOKEN");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("门禁汇总任务：总是运行、依赖全部发版前置任务（含真实 PG 迁移与接口契约）、逐个要求 success", () => {
  const workflow = read(".github/workflows/test.yml").replaceAll("\r\n", "\n");
  const jobs = [...workflow.slice(workflow.indexOf("\njobs:\n")).matchAll(/^  ([a-z][\w-]*):$/gm)].map((m) => m[1]);
  const gateEnd = workflow.indexOf("\n  gate-legacy-compat:\n") >= 0
    ? workflow.indexOf("\n  gate-legacy-compat:\n")
    : workflow.indexOf("\n  chain:\n");
  const gate = workflow.slice(workflow.indexOf("\n  gate:\n"), gateEnd);
  assert.ok(gate.includes(`name: ${impactMap().gate.check}`), "汇总任务名必须等于 gate.check");
  assert.match(gate, /^    if: always\(\)$/m, "缺 always()：上游失败时汇总任务会被跳过");
  assert.match(gate, /\[ "\$result" = "success" \] \|\| exit 1/, "必须逐个要求 success（skipped/cancelled 也不放行）");
  const needs = /needs: \[([^\]]+)\]/.exec(gate)[1].split(",").map((s) => s.trim());
  const requiredJobs = jobs.filter((job) => job !== "gate" && job !== "gate-legacy-compat" && job !== "chain");
  assert.deepEqual([...needs].sort(), [...requiredJobs].sort(), "新增的发版前置任务必须进 gate.needs，否则它失败也能部署");
  assert.ok(needs.includes("db-contract-tests"), "发版门禁必须包含真实 PostgreSQL 迁移与接口契约测试");
});

test("拆分后的门禁覆盖 test:unit 的每一项", () => {
  const scripts = JSON.parse(read("package.json")).scripts;
  const workflow = read(".github/workflows/test.yml");
  for (const [, name] of scripts["test:unit"].matchAll(/npm run (\S+)/g)) {
    if (name === "test:unit:web") continue;
    assert.ok(workflow.includes(`npm run ${name}`), `test:unit 里的 ${name} 没有出现在 workflow 里`);
  }
  // web 单测在 CI 里拆成 lib 与分片的组件测试；web 的 test:unit 若新增子项，这里要跟着改。
  const web = JSON.parse(read("apps/web/package.json")).scripts["test:unit"];
  assert.equal(web, "npm run test:lib && npm run test:components");
  assert.match(workflow, /npm run test:lib --workspace=@dilee\/web/);
  assert.match(workflow, /npm run test:components --workspace=@dilee\/web -- --shard=/);
});

test("定时器每分钟一轮", () => {
  const timer = read(timerRel);
  assert.match(timer, /^OnUnitActiveSec=1min$/m);
  assert.match(timer, /^AccuracySec=/m, "默认精度是 1 分钟，不设的话间隔会翻倍");
});
