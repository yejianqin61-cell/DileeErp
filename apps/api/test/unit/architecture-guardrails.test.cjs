const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync, readdirSync } = require("node:fs");
const { join, relative } = require("node:path");

const REPO_ROOT = join(__dirname, "..", "..", "..", "..");
const API_MODULES_DIR = join(REPO_ROOT, "apps", "api", "src", "modules");
const SHARED_PKG_PATH = join(REPO_ROOT, "packages", "shared", "package.json");

function walkTsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");
}

test("架构守卫：业务模块（apps/api/src/modules/**）严禁直接调用 $queryRawUnsafe / $executeRawUnsafe", () => {
  const offenders = [];
  for (const file of walkTsFiles(API_MODULES_DIR)) {
    const code = stripComments(readFileSync(file, "utf8"));
    if (/\$(queryRawUnsafe|executeRawUnsafe)\b/.test(code)) {
      offenders.push(relative(REPO_ROOT, file).replace(/\\/g, "/"));
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `业务模块不得裸调 Unsafe SQL，行锁与咨询锁请走 platform/database/pg-locks.ts：${offenders.join(", ")}`,
  );
});

test("架构守卫：@dilee/shared 必须保持零第三方运行时依赖，保持前后端同构纯净", () => {
  const pkg = JSON.parse(readFileSync(SHARED_PKG_PATH, "utf8"));
  const runtimeDeps = Object.keys(pkg.dependencies ?? {});
  assert.deepEqual(
    runtimeDeps,
    [],
    `packages/shared 不得引入运行时依赖（否则会污染浏览器打包或破坏同构）：${runtimeDeps.join(", ")}`,
  );
});

test("架构守卫：pg-locks 对非白名单表名必须立即拒绝，防止 SQL 拼接注入", async () => {
  const { lockRowForUpdate } = require("../../dist/platform/database/pg-locks");
  const fakeTx = {
    $queryRawUnsafe: async () => {
      throw new Error("should not execute SQL for disallowed table");
    },
    $executeRawUnsafe: async () => 1,
  };
  await assert.rejects(
    () => lockRowForUpdate(fakeTx, "users; DROP TABLE users;--" , "00000000-0000-0000-0000-000000000000"),
    /Disallowed table/,
  );
});

test("架构守卫：china-region 前后端门面必须完整重导出 @dilee/shared 的全部公开符号", () => {
  const shared = require("@dilee/shared");
  const apiRegion = require("../../dist/modules/production/china-region");
  const webFacade = readFileSync(join(REPO_ROOT, "apps", "web", "lib", "china-region.ts"), "utf8");
  for (const symbol of ["lookupRegion", "CHINA_REGION_COUNT", "regionLabel"]) {
    assert.equal(typeof apiRegion[symbol], typeof shared[symbol], `API china-region 缺少导出 ${symbol}`);
    assert.match(webFacade, new RegExp(`\\b${symbol}\\b`), `Web china-region 缺少重导出 ${symbol}`);
  }
});
