#!/usr/bin/env node
// 变更文件 → 受影响服务（契约 §4、§11）。纯函数 + CLI，node:test 可直接 import。
//
// 为什么这块用 .mjs 而不是 bash：判定顺序有 5 条分支、匹配语义还有单/多段之分，
// 是整条部署链上唯一「纯逻辑」的部分；本机沙箱里 bash 不可用，只有在 node 里实现，
// 才能让 `node --test` 直接 import 同一份代码断言，而不是在测试里复刻一份逻辑。
//
// 为什么不用 fnmatch / minimatch 的默认语义：fnmatch 的 `*` 跨 `/`，
// 于是 `apps/*` 会把 `apps/api/src/main.ts` 也算命中 —— 「只改 web 却把 api 一起重建」
// 这类事故就是这么来的，而且没人会去看日志确认。这里自己编译成确定性正则。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DEFAULT_MAP = fileURLToPath(new URL("../impact-map.json", import.meta.url));

// 单段 `*`、任意深度 `**`、单字符 `?`。大小写敏感（仓库路径是 Linux 语义，
// 在 Windows 上开发也不能因为大小写不敏感而误命中）。
const cache = new Map();

function compile(pattern) {
  const hit = cache.get(pattern);
  if (hit) return hit;
  let out = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i += 1;
        if (pattern[i + 1] === "/") {
          // `**/` 必须能吃掉**零层**目录，否则 `**/*.md` 匹配不到根目录下的 `README.md`。
          i += 1;
          out += "(?:[^/]+/)*";
        } else {
          // 末尾或中段的裸 `**`：任意深度、任意字符。
          out += ".*";
        }
      } else {
        // 关键差异点：`*` 不能跨 `/`，写 `[^/]*` 而不是 `.*`。
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  const re = new RegExp(`${out}$`);
  cache.set(pattern, re);
  return re;
}

function normalize(path) {
  return String(path).replace(/\\/g, "/").replace(/^\.\//, "");
}

/** 单个 pattern 是否命中仓库相对路径（`*` 不跨 `/`，`**` 任意深度）。 */
export function matchPath(pattern, path) {
  if (typeof pattern !== "string" || typeof path !== "string") return false;
  return compile(pattern).test(normalize(path));
}

function matchAny(patterns, path) {
  for (const pattern of patterns ?? []) if (matchPath(pattern, path)) return true;
  return false;
}

function matched(patterns, path) {
  return (patterns ?? []).filter((pattern) => matchPath(pattern, path));
}

/**
 * 按契约 §4 的**固定顺序**逐文件判定：deny → services.<x>.watch → all → ignore → 未命中默认全选。
 *
 * 为什么是「逐文件」而不是「整轮集合级」：一个提交里可能既有 `docs/x.md`（应忽略）
 * 又有 `apps/web/a.tsx`（应选 web）。集合级判定会让 ignore 把整轮吃掉，
 * 表现为「改了 web 却没部署」——静默漏建比多建危险得多。
 */
export function selectServices(files, map) {
  if (!map || typeof map !== "object") throw new TypeError("selectServices 需要 impact-map 对象");
  const services = Object.keys(map.services ?? {});
  const out = { services: [], reasons: {}, denied: [], unknown: [] };
  const denied = [];
  const picked = new Set();
  const reasons = new Map(services.map((svc) => [svc, []]));

  for (const raw of files ?? []) {
    const path = normalize(raw).trim();
    if (!path) continue;

    // 1) deny 优先于一切：命中即整轮中止（调用方转成退出码 3），绝不「只跳过这个文件」——
    //    密钥类文件出现在 diff 里说明有人的提交流程出了问题，此时自动部署必须停手。
    if (matchAny(map.deny, path)) {
      denied.push(path);
      continue;
    }

    // 2) 服务自己的 watch 列表，可多选（`tsconfig.base.json` 同时命中两个服务）。
    const hits = services.filter((svc) => matchAny(map.services[svc]?.watch, path));
    if (hits.length > 0) {
      for (const svc of hits) {
        picked.add(svc);
        reasons.get(svc).push(path);
      }
      continue;
    }

    // 3) all：依赖/PM2 定义一变，两个服务的运行产物都得重建。
    if (matchAny(map.all, path)) {
      for (const svc of services) {
        picked.add(svc);
        reasons.get(svc).push(path);
      }
      continue;
    }

    // 4) ignore：只推进 last_processed，不重启任何进程。
    if (matchAny(map.ignore, path)) continue;

    // 5) 未命中任何规则 → 全选。安全默认：宁可多建一次，也不许静默漏建（契约 §4.5）。
    out.unknown.push(path);
    for (const svc of services) {
      picked.add(svc);
      reasons.get(svc).push(path);
    }
  }

  if (denied.length > 0) {
    // 中止整轮：服务集清空、不给理由，避免调用方「顺手」用 reasons 里的东西继续走。
    out.denied = denied;
    out.services = [];
    out.reasons = {};
    return out;
  }

  out.services = services.filter((svc) => picked.has(svc));
  out.reasons = Object.fromEntries(
    out.services.map((svc) => [svc, reasons.get(svc)]),
  );
  return out;
}

export function loadMap(filePath = DEFAULT_MAP) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function usage() {
  return [
    "用法：node lib/plan.mjs [--from-file <path>] [--map <path>] [--pretty]",
    "  stdin 逐行一个变更文件（仓库相对路径，正斜杠）",
    "  退出：0 正常（服务集可为空）；3 命中 deny",
  ].join("\n");
}

function parseArgs(argv) {
  const opts = { fromFile: null, map: DEFAULT_MAP, pretty: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--from-file") opts.fromFile = argv[++i];
    else if (arg === "--map") opts.map = argv[++i];
    else if (arg === "--pretty") opts.pretty = true;
    else if (arg === "-h" || arg === "--help") opts.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return opts;
}

function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n${usage()}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }

  const text = opts.fromFile
    ? readFileSync(opts.fromFile, "utf8")
    : readFileSync(0, "utf8");
  const files = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const result = selectServices(files, loadMap(opts.map));
  // 单行 JSON：bash 侧用 node 取字段，不做正则解析（契约 §11）。
  process.stdout.write(`${JSON.stringify(result, null, opts.pretty ? 2 : 0)}\n`);
  return result.denied.length > 0 ? 3 : 0;
}

// 入口判定按**文件名后缀**而不是路径相等：调用方可能用相对路径、经软链、
// 或从别的 cwd 调用，`fileURLToPath(import.meta.url) === process.argv[1]` 在那些情况下不相等，
// main() 不会执行，stdout 为空 —— 调用方会把「空输出」读成「0 个服务受影响」，
// 于是这一轮静默不部署。这是最难发现的一类失败。
const invokedDirectly = Boolean(process.argv[1]) && /(^|[\\/])plan\.mjs$/.test(process.argv[1]);
if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2));
}