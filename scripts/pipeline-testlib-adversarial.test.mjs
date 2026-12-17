// Wave 3 Step 1 对抗回归测试：
//   1. 后端构建管线迁移（apps/api: nest build -> tsc -p tsconfig.json 增量编译 + build:clean）
//   2. 前端 lib 纯逻辑/守卫单测剥离（apps/web/lib/*.test.mjs -> apps/web/test-lib/**/*.test.mjs + ticket-agent prompt 同步）
//
// 运行（仓库根目录或任意目录均可）：
//   node --test scripts/pipeline-testlib-adversarial.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

function resolveRepoRoot() {
  const candidates = [
    fileURLToPath(new URL("..", import.meta.url)),
    fileURLToPath(new URL("../..", import.meta.url)),
    process.cwd(),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, "apps", "api", "tsconfig.json")) && existsSync(join(dir, "apps", "web", "package.json"))) {
      return resolve(dir);
    }
  }
  throw new Error("无法定位 Dilee 仓库根目录");
}

const REPO_ROOT = resolveRepoRoot();
const API_DIR = join(REPO_ROOT, "apps", "api");
const WEB_DIR = join(REPO_ROOT, "apps", "web");
const SHARED_DIR = join(REPO_ROOT, "packages", "shared");
const TICKET_AGENT_DIR = join(REPO_ROOT, "tools", "ticket-agent");
const requireFromApi = createRequire(join(API_DIR, "package.json"));

let apiDistEnsured = false;
function ensureBuiltForColdCheckout() {
  if (apiDistEnsured) return;
  const hasSharedDist = existsSync(join(SHARED_DIR, "dist", "index.js"));
  const hasApiDist = existsSync(join(API_DIR, "dist", "main.js"));
  if (!hasSharedDist || !hasApiDist) {
    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    execFileSync(npmCmd, ["run", "build", "--workspace=@dilee/api"], {
      cwd: REPO_ROOT,
      stdio: "inherit",
    });
  }
  apiDistEnsured = true;
}

function walkFiles(dir, predicate = () => true) {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".next" || entry.name === "dist") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkFiles(full, predicate));
    else if (predicate(full, entry.name)) results.push(full);
  }
  return results;
}

// ---------------------------------------------------------------------------
// 一、后端 tsc 增量编译配置、非 TS 资产与 .gitignore 防泄漏契约
// ---------------------------------------------------------------------------

test("[Scope 1] apps/api tsconfig 与 package.json 锁定增量编译、装饰器元数据与 build:clean 契约", () => {
  const apiPkg = JSON.parse(readFileSync(join(API_DIR, "package.json"), "utf8"));
  const apiTsconfig = JSON.parse(readFileSync(join(API_DIR, "tsconfig.json"), "utf8"));
  const co = apiTsconfig.compilerOptions ?? {};

  assert.equal(apiPkg.scripts.build, "tsc -p tsconfig.json", "api build 必须走 tsc -p tsconfig.json");
  assert.match(apiPkg.scripts["build:clean"] ?? "", /rmSync\(['"]dist['"]/, "build:clean 必须先彻底移除 dist 目录");
  assert.match(apiPkg.scripts["build:clean"] ?? "", /&&\s*tsc -p tsconfig\.json$/, "build:clean 清理后必须重跑 tsc -p tsconfig.json");
  assert.equal(apiPkg.scripts.prebuild, "npm run build --prefix ../../packages/shared", "prebuild 必须先编译 @dilee/shared");
  assert.equal(apiPkg.scripts.pretypecheck, "npm run build --prefix ../../packages/shared", "pretypecheck 必须先编译 @dilee/shared");

  assert.equal(co.experimentalDecorators, true, "NestJS 依赖 experimentalDecorators: true");
  assert.equal(co.emitDecoratorMetadata, true, "NestJS DI 与 DTO 校验依赖 emitDecoratorMetadata: true");
  assert.equal(co.incremental, true, "必须开启 incremental: true");
  assert.equal(co.tsBuildInfoFile, "./dist/.tsbuildinfo", "tsBuildInfoFile 必须位于 ./dist/.tsbuildinfo，防止 rm -rf dist 后增量缓存假绿跳过产包");
});

test("[Scope 1] apps/api/src 下不存在需要 nest-cli assets 复制的非 TS 运行时资源，且 .tsbuildinfo 被 git 忽略", () => {
  const nestCli = JSON.parse(readFileSync(join(API_DIR, "nest-cli.json"), "utf8"));
  assert.equal(nestCli.compilerOptions?.assets, undefined, "nest-cli.json 若配置了 assets，纯 tsc 不会自动复制");
  assert.equal(nestCli.compilerOptions?.plugins, undefined, "nest-cli.json 若配置了 CLI plugins（如 swagger），纯 tsc 不会加载");

  const nonTsFiles = walkFiles(join(API_DIR, "src"), (_full, name) => !name.endsWith(".ts"))
    .map((f) => relative(API_DIR, f).replaceAll("\\", "/"));
  const runtimeAssets = nonTsFiles.filter((rel) => !rel.endsWith(".md"));
  assert.deepEqual(
    runtimeAssets,
    [],
    `apps/api/src 中出现非 TS 运行时资源文件（纯 tsc 不会复制到 dist）：${runtimeAssets.join(", ")}`,
  );

  const gitignore = readFileSync(join(REPO_ROOT, ".gitignore"), "utf8");
  assert.match(gitignore, /^dist\/$/m, ".gitignore 必须忽略 dist/");
  assert.match(gitignore, /^\*\.tsbuildinfo$/m, ".gitignore 必须忽略 *.tsbuildinfo");
});

// ---------------------------------------------------------------------------
// 二、tsc 产物上的真实 NestJS DI 反射元数据、@Optional()、路由与 class-validator 校验
// ---------------------------------------------------------------------------

test("[Scope 1] tsc 产出的 dist 完整保留 design:paramtypes、optional/self:paramtypes、路由元数据、DTO 校验与真实 Nest DI 实例化", async () => {
  ensureBuiltForColdCheckout();
  assert.ok(
    existsSync(join(API_DIR, "dist", "main.js")),
    "运行本测试前需已构建 apps/api/dist（npm run build --workspace=@dilee/api）",
  );

  requireFromApi("reflect-metadata");
  const { Test } = requireFromApi("@nestjs/testing");
  const { validateSync } = requireFromApi("class-validator");
  const { plainToInstance } = requireFromApi("class-transformer");
  const {
    PATH_METADATA,
    METHOD_METADATA,
    OPTIONAL_DEPS_METADATA,
    SELF_DECLARED_DEPS_METADATA,
  } = requireFromApi("@nestjs/common/constants");

  const { HealthController } = requireFromApi(join(API_DIR, "dist", "health.controller.js"));
  const { PrismaService } = requireFromApi(join(API_DIR, "dist", "platform", "database", "prisma.service.js"));
  const { PurchaseOrdersService } = requireFromApi(
    join(API_DIR, "dist", "modules", "procurement", "purchase-orders.service.js"),
  );
  const { IncomingInspectionsService } = requireFromApi(
    join(API_DIR, "dist", "modules", "procurement", "incoming-inspections.service.js"),
  );
  const { MaterialDto } = requireFromApi(
    join(API_DIR, "dist", "modules", "procurement", "procurement-master-data.controller.js"),
  );

  // 1) design:paramtypes
  const healthParams = Reflect.getMetadata("design:paramtypes", HealthController);
  assert.ok(Array.isArray(healthParams) && healthParams[0] === PrismaService, "HealthController 的 design:paramtypes 必须指向 PrismaService");

  const poParams = Reflect.getMetadata("design:paramtypes", PurchaseOrdersService);
  assert.equal(poParams?.length, 3, "PurchaseOrdersService 构造函数应有 3 个参数类型元数据");

  // 2) @Optional() 与 @Inject(forwardRef(...)) 的构造参数元数据，以及直接 new Service(...) 兼容
  const poOptionals = Reflect.getMetadata(OPTIONAL_DEPS_METADATA, PurchaseOrdersService);
  assert.deepEqual(poOptionals, [2], "PurchaseOrdersService 第 3 个构造参数必须带 @Optional() 元数据索引 2");
  const directPoInstance = new PurchaseOrdersService({}, {});
  assert.ok(directPoInstance, "直接 new PurchaseOrdersService(prisma, audit) 省略 @Optional 参数不得报错");

  const qcSelfDeps = Reflect.getMetadata(SELF_DECLARED_DEPS_METADATA, IncomingInspectionsService);
  assert.ok(Array.isArray(qcSelfDeps) && qcSelfDeps.some((d) => d.index === 2), "IncomingInspectionsService 的 @Inject(forwardRef) 元数据必须保留");

  // 3) Controller / Route 元数据
  assert.equal(Reflect.getMetadata(PATH_METADATA, HealthController), "health");
  assert.ok(
    Reflect.getMetadata(METHOD_METADATA, HealthController.prototype.check) !== undefined,
    "HealthController.prototype.check 必须保留 HTTP METHOD_METADATA",
  );

  // 4) class-validator DTO 装饰器元数据
  const invalidErrors = validateSync(plainToInstance(MaterialDto, {}));
  const invalidProps = invalidErrors.map((e) => e.property);
  assert.ok(invalidProps.includes("name") && invalidProps.includes("default_unit_id"), "MaterialDto 必填字段校验元数据必须生效");

  const validErrors = validateSync(
    plainToInstance(MaterialDto, {
      code_mode: "auto",
      name: "测试伞布",
      default_unit_id: "550e8400-e29b-41d4-a716-446655440000",
    }),
  );
  assert.deepEqual(validErrors, [], "合法 MaterialDto 应零错误通过 class-validator");

  // 5) 真实 NestJS TestingModule DI 容器组装与调用
  const moduleRef = await Test.createTestingModule({
    controllers: [HealthController],
    providers: [
      {
        provide: PrismaService,
        useValue: { $queryRaw: async () => [{ timezone: "UTC" }] },
      },
    ],
  }).compile();
  const controller = moduleRef.get(HealthController);
  const response = await controller.check();
  assert.equal(response.data.status, "ok");
  assert.equal(response.data.database, "ok");
});

// ---------------------------------------------------------------------------
// 三、增量 tsc 沙箱探针：tsc --noEmit 交织交互 & 删改文件残留清理（build:clean）
// ---------------------------------------------------------------------------

test("[Scope 1] 沙箱实测：tsc --noEmit 写入 .tsbuildinfo 后不会阻断后续 tsc 产包，且 build:clean 能清除删改文件遗留的孤儿产物", () => {
  const tscCli = join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
  const sandbox = mkdtempSync(join(tmpdir(), "dilee-tsc-incremental-qa-"));
  try {
    mkdirSync(join(sandbox, "src"), { recursive: true });
    writeFileSync(
      join(sandbox, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "commonjs",
          moduleResolution: "node",
          declaration: true,
          sourceMap: true,
          experimentalDecorators: true,
          emitDecoratorMetadata: true,
          rootDir: "./src",
          outDir: "./dist",
          incremental: true,
          tsBuildInfoFile: "./dist/.tsbuildinfo",
        },
        include: ["src/**/*.ts"],
        exclude: ["node_modules", "dist"],
      }),
    );
    writeFileSync(join(sandbox, "src", "keep.ts"), 'export const KEEP = "v1";\n');
    writeFileSync(join(sandbox, "src", "ephemeral.ts"), "export const GONE = 1;\n");

    // 1) 冷态先跑 tsc --noEmit：生成 dist/.tsbuildinfo 但不出 .js；随后跑 tsc -p tsconfig.json 必须补齐所有 .js
    execFileSync(process.execPath, [tscCli, "--noEmit", "-p", "tsconfig.json"], { cwd: sandbox });
    assert.equal(existsSync(join(sandbox, "dist", ".tsbuildinfo")), true);
    assert.equal(existsSync(join(sandbox, "dist", "keep.js")), false);

    execFileSync(process.execPath, [tscCli, "-p", "tsconfig.json"], { cwd: sandbox });
    assert.equal(existsSync(join(sandbox, "dist", "keep.js")), true, "tsc --noEmit 后跑增量 tsc 必须正常落盘 keep.js");
    assert.equal(existsSync(join(sandbox, "dist", "ephemeral.js")), true);

    // 2) 编辑源码后先跑 tsc --noEmit，再跑 tsc -p tsconfig.json：必须更新 keep.js 为 v2
    writeFileSync(join(sandbox, "src", "keep.ts"), 'export const KEEP = "v2";\n');
    execFileSync(process.execPath, [tscCli, "--noEmit", "-p", "tsconfig.json"], { cwd: sandbox });
    assert.match(readFileSync(join(sandbox, "dist", "keep.js"), "utf8"), /"v1"/);

    execFileSync(process.execPath, [tscCli, "-p", "tsconfig.json"], { cwd: sandbox });
    assert.match(readFileSync(join(sandbox, "dist", "keep.js"), "utf8"), /"v2"/, "编辑后先 --noEmit 再 build 必须重编最新产物");

    // 3) 删除 src/ephemeral.ts 后：裸增量 tsc 会遗留孤儿 dist/ephemeral.js，而 build:clean 语义必须彻底清零孤儿文件
    rmSync(join(sandbox, "src", "ephemeral.ts"));
    execFileSync(process.execPath, [tscCli, "-p", "tsconfig.json"], { cwd: sandbox });
    assert.equal(existsSync(join(sandbox, "dist", "ephemeral.js")), true, "基线事实：裸 tsc 增量编译不会自动清理已删除源码的旧 dist 文件");

    rmSync(join(sandbox, "dist"), { recursive: true, force: true });
    execFileSync(process.execPath, [tscCli, "-p", "tsconfig.json"], { cwd: sandbox });
    assert.equal(existsSync(join(sandbox, "dist", "ephemeral.js")), false, "build:clean 后已删源码的孤儿产物必须彻底消失");
    assert.equal(existsSync(join(sandbox, "dist", "keep.js")), true);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 四、前端 apps/web/lib -> apps/web/test-lib 隔离边界与多工作目录（CWD）执行探针
// ---------------------------------------------------------------------------

test("[Scope 2] apps/web/lib 零测试残留、test-lib 禁放 .ts/.tsx 防止污染 Next typecheck、生产源码零反向引用 test-lib", () => {
  const remainingInLib = walkFiles(join(WEB_DIR, "lib"), (_full, name) => /\.(test|spec)\./.test(name))
    .map((f) => relative(WEB_DIR, f).replaceAll("\\", "/"));
  assert.deepEqual(remainingInLib, [], `apps/web/lib 内不得残留任何测试文件：${remainingInLib.join(", ")}`);

  const testLibAll = walkFiles(join(WEB_DIR, "test-lib"));
  const testLibMjs = testLibAll.filter((f) => f.endsWith(".test.mjs"));
  assert.ok(testLibMjs.length >= 66, `apps/web/test-lib 预期至少 66 个 .test.mjs 文件，实际 ${testLibMjs.length}`);
  assert.ok(
    existsSync(join(WEB_DIR, "test-lib", "production", "daily-report-view.test.mjs")),
    "嵌套子目录测试 test-lib/production/daily-report-view.test.mjs 必须存在",
  );

  // apps/web/tsconfig.json 包含 **/*.ts 与 **/*.tsx 且未开启 allowImportingTsExtensions；
  // 若有人在 test-lib 下放 .ts/.tsx 并沿用 `import ... from "../lib/foo.ts"`，typecheck 与 next build 会报错。
  const tsFilesInTestLib = testLibAll
    .filter((f) => /\.(ts|tsx|mts|cts)$/.test(f))
    .map((f) => relative(WEB_DIR, f).replaceAll("\\", "/"));
  assert.deepEqual(
    tsFilesInTestLib,
    [],
    `apps/web/test-lib 只应存放 node:test 直跑的 .mjs 文件（放 .ts/.tsx 会被 apps/web/tsconfig.json 纳入编译）：${tsFilesInTestLib.join(", ")}`,
  );

  // 关键陷阱防回归：test:lib 的 glob 必须加引号，否则 POSIX /bin/sh 会把未加引号的 test-lib/**/*.test.mjs
  // 展开成仅含一级子目录（只跑 1 个文件而静默漏掉顶层 65 个文件）！
  const webPkg = JSON.parse(readFileSync(join(WEB_DIR, "package.json"), "utf8"));
  assert.equal(
    webPkg.scripts["test:lib"],
    'node --test "test-lib/**/*.test.mjs"',
    'test:lib 脚本必须用双引号包裹 "test-lib/**/*.test.mjs"，防止 shell 提前展开 ** 漏跑顶层测试',
  );

  // 生产目录 app / components / lib 严禁反向 import test-lib
  const prodDirs = ["app", "components", "lib"].map((d) => join(WEB_DIR, d));
  const badImports = [];
  for (const dir of prodDirs) {
    for (const file of walkFiles(dir, (_f, name) => /\.(ts|tsx|js|mjs)$/.test(name))) {
      const content = readFileSync(file, "utf8");
      if (/from\s+["'][^"']*test-lib\b/.test(content) || /import\(["'][^"']*test-lib\b/.test(content)) {
        badImports.push(relative(WEB_DIR, file).replaceAll("\\", "/"));
      }
    }
  }
  assert.deepEqual(badImports, [], `前端生产代码严禁反向引用 test-lib：${badImports.join(", ")}`);

  // 所有 test-lib 文件不得使用 process.cwd() 定位源码（否则从仓库根 vs apps/web 调用结果不一致）
  const cwdUsers = [];
  for (const file of testLibMjs) {
    const content = readFileSync(file, "utf8");
    if (/\bprocess\.cwd\s*\(/.test(content)) {
      cwdUsers.push(relative(WEB_DIR, file).replaceAll("\\", "/"));
    }
  }
  assert.deepEqual(
    cwdUsers,
    [],
    `test-lib 测试必须用 import.meta.url 定位文件，不得依赖 process.cwd()：${cwdUsers.join(", ")}`,
  );
});

test("[Scope 2] 从仓库根、apps/web 与系统临时目录三种 CWD 跨目录执行代表性 test-lib 套件均全绿", () => {
  ensureBuiltForColdCheckout();
  const representativeSuites = [
    join(WEB_DIR, "test-lib", "audit-time.test.mjs"), // 依赖 @dilee/shared
    join(WEB_DIR, "test-lib", "collapsible-panel.test.mjs"), // 依赖 react + 读 ../components/**
    join(WEB_DIR, "test-lib", "production", "daily-report-view.test.mjs"), // 二级子目录 ../../lib/production/**
    join(WEB_DIR, "test-lib", "agent-tool-labels.test.mjs"), // 跨 workspace 读取 ../../api/src/**
    join(WEB_DIR, "test-lib", "audit-columns-coverage.test.mjs"), // 全站扫 ../app + ../components
    join(WEB_DIR, "test-lib", "table-width-coverage.test.mjs"), // 全站扫表格与 ../app/globals.css
    join(WEB_DIR, "test-lib", "server-client-boundary.test.mjs"), // 全站扫 RSC 边界
    join(WEB_DIR, "test-lib", "page-data-alignment.test.mjs"), // 全站扫 Promise.all 绑定
  ];

  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;

  for (const cwd of [REPO_ROOT, WEB_DIR, tmpdir()]) {
    const out = execFileSync(
      process.execPath,
      ["--test", "--test-reporter=spec", ...representativeSuites],
      {
        cwd,
        env: childEnv,
        encoding: "utf8",
      },
    );
    assert.doesNotMatch(out, /✖ failing tests:|^not ok /m, `在 cwd=${cwd} 下执行 test-lib 代表套件失败`);
    assert.match(out, /(?:ℹ|#) fail 0/, `在 cwd=${cwd} 下执行 test-lib 代表套件未产出 0 fail 汇总`);
  }
});

// ---------------------------------------------------------------------------
// 五、tools/ticket-agent 提示词守卫路径一致性（防陈旧 lib/*.test.mjs 复活）
// ---------------------------------------------------------------------------

test("[Scope 2] tools/ticket-agent 彻底清除旧 apps/web/lib/*.test.mjs 指令，且点名的每个守卫文件真实存在", () => {
  const ticketFiles = [
    ...walkFiles(join(TICKET_AGENT_DIR, "src"), (_f, name) => name.endsWith(".ts")),
    ...walkFiles(join(TICKET_AGENT_DIR, "test"), (_f, name) => name.endsWith(".ts")),
  ];
  assert.ok(ticketFiles.length > 0, "未找到 tools/ticket-agent 源码文件");

  for (const file of ticketFiles) {
    const text = readFileSync(file, "utf8");
    const rel = relative(REPO_ROOT, file).replaceAll("\\", "/");
    assert.doesNotMatch(text, /apps\/web\/lib\/[^\s`'"]*\.test\.mjs/, `${rel} 仍残留旧路径 apps/web/lib/*.test.mjs`);
    assert.doesNotMatch(text, /node --test\s+"lib\/\*\*\/\*\.test\.mjs"/, `${rel} 仍残留旧命令 node --test "lib/**/*.test.mjs"`);
  }

  const promptSource = readFileSync(join(TICKET_AGENT_DIR, "src", "prompt-builder.ts"), "utf8");
  assert.match(promptSource, /cd apps\/web && node --test "test-lib\/\*\*\/\*\.test\.mjs"/);

  // 提取 prompt-builder.ts 中明确点名的所有具体前端测试文件路径（排除泛指示例 `某个.test.mjs`），逐一核验磁盘上真实存在
  const namedPaths = [
    ...promptSource.matchAll(/apps\/web\/(?:test-lib|test)\/[A-Za-z0-9_./-]+\.test\.(?:tsx|mjs|ts)\b/g),
  ].map((m) => m[0]);

  assert.ok(namedPaths.length >= 6, `prompt-builder.ts 应点名至少 6 个全仓守卫测试路径，实际提取到 ${namedPaths.length}`);
  for (const relPath of new Set(namedPaths)) {
    assert.equal(
      existsSync(join(REPO_ROOT, relPath)),
      true,
      `prompt-builder.ts 点名的守卫测试在磁盘上不存在（移动或改名后必须同步更新 prompt）：${relPath}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 六、对抗修复封板：postbuild 孤儿产物自动清理、Docker 深度忽略与 test-lib 边界围栏
// ---------------------------------------------------------------------------

test("[Fix Seal] postbuild prune-dist 自动清除已删源码的孤儿 dist 产物，且 Docker/门禁/前端配置加固到位", () => {
  ensureBuiltForColdCheckout();
  const apiPkg = JSON.parse(readFileSync(join(API_DIR, "package.json"), "utf8"));
  assert.equal(apiPkg.scripts.postbuild, "node scripts/prune-dist.mjs", "api build 后必须执行 prune-dist.mjs 清理孤儿产物");

  // 实测 prune-dist.mjs：在真实 apps/api/dist 中塞入一个不存在对应 src/*.ts 的孤儿文件与空目录，执行后必须被清理且保留 .tsbuildinfo 与合法产物
  const orphanDir = join(API_DIR, "dist", "__qa_orphan_dir__");
  const orphanJs = join(orphanDir, "deleted-module.js");
  const orphanDts = join(orphanDir, "deleted-module.d.ts");
  const orphanMap = join(orphanDir, "deleted-module.js.map");
  mkdirSync(orphanDir, { recursive: true });
  writeFileSync(orphanJs, "exports.STALE = 1;\n");
  writeFileSync(orphanDts, "export declare const STALE = 1;\n");
  writeFileSync(orphanMap, "{}\n");
  try {
    execFileSync(process.execPath, [join(API_DIR, "scripts", "prune-dist.mjs")], { cwd: API_DIR });
    assert.equal(existsSync(orphanJs), false, "prune-dist 必须删除无对应 src/*.ts 的孤儿 .js");
    assert.equal(existsSync(orphanDts), false, "prune-dist 必须删除无对应 src/*.ts 的孤儿 .d.ts");
    assert.equal(existsSync(orphanMap), false, "prune-dist 必须删除无对应 src/*.ts 的孤儿 .js.map");
    assert.equal(existsSync(orphanDir), false, "prune-dist 必须顺带移除腾空后的孤儿目录");
    assert.equal(existsSync(join(API_DIR, "dist", "main.js")), true, "合法编译产物必须保留");
  } finally {
    rmSync(orphanDir, { recursive: true, force: true });
  }

  const dockerignore = readFileSync(join(REPO_ROOT, ".dockerignore"), "utf8");
  assert.match(dockerignore, /^\*\*\/dist$/m, ".dockerignore 必须用 **/dist 忽略子包 dist 目录");
  assert.match(dockerignore, /^\*\*\/\.next$/m, ".dockerignore 必须用 **/.next 忽略前端构建目录");
  assert.match(dockerignore, /^\*\*\/\*\.tsbuildinfo$/m, ".dockerignore 必须忽略所有 .tsbuildinfo");

  const apiDockerfile = readFileSync(join(API_DIR, "Dockerfile"), "utf8");
  assert.match(apiDockerfile, /npm run build:clean --workspace=@dilee\/api/, "Dockerfile 必须执行冷态 build:clean");
  assert.match(apiDockerfile, /rm -f apps\/api\/dist\/\.tsbuildinfo/, "Dockerfile 必须在落入 runtime 层前剥离 .tsbuildinfo");

  const verifyQuality = readFileSync(join(REPO_ROOT, "scripts", "verify-quality.mjs"), "utf8");
  assert.match(verifyQuality, /"build:clean",\s*"--workspace=@dilee\/api"/, "verify-quality 快速门禁必须跑 build:clean");

  const vitestCfg = readFileSync(join(WEB_DIR, "vitest.config.mts"), "utf8");
  assert.match(vitestCfg, /"test-lib\/\*\*"/, "vitest.config.mts exclude 必须显式围栏隔离 test-lib/**");

  const webTsconfig = JSON.parse(readFileSync(join(WEB_DIR, "tsconfig.json"), "utf8"));
  assert.ok(Array.isArray(webTsconfig.exclude) && webTsconfig.exclude.includes("test-lib"), "apps/web/tsconfig.json exclude 必须隔离 test-lib");
});
