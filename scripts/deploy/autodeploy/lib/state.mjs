#!/usr/bin/env node
// 状态文件读写（契约 §7、§11）。纯函数 + CLI，node:test 直接 import。
//
// 为什么写入必须是「同目录临时文件 + rename」：这个文件在切换中途被读、被杀进程打断的概率
// 最高（flock 只防并发，不防 SIGKILL/断电）。直接 writeFileSync 会在那一刻留下半截 JSON，
// 下一轮读到坏状态就只能人工介入 —— 而坏状态恰好发生在「切换了但没核验完」这种最需要它的时刻。
// 临时文件必须与目标同目录：跨文件系统的 rename 会退化成复制+删除，原子性就没了。
//
// 为什么这里不用 bash 拼 JSON：状态有嵌套（services.<svc>.release、previous.<svc>），
// bash 侧拼一次就多一处「引号没转义 → 状态文件坏」的可能。
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const DEFAULT_STATE = "/opt/dilee/state/deploy-state.json";
const MISSING = Symbol("missing");

/** 契约 §7 的全部字段。首次运行、状态文件损坏、被清空时都回落到它。 */
export function emptyState() {
  return {
    schema: 1,
    mode: "observe",
    last_checked_at: null,
    observed_commit: null,
    last_processed: null,
    last_deployed: null,
    last_success_at: null,
    services: {
      api: { release: null, deployed_at: null },
      web: { release: null, deployed_at: null },
    },
    previous: { api: null, web: null },
    last_plan: null,
    failed_commit: null,
    retry_after: null,
    last_error: null,
    pending_transaction: null,
  };
}

/** 读状态。文件不存在/为空/坏 JSON 一律回落空状态：首轮没有文件，不能因此让引擎起不来。 */
export function readState(filePath) {
  const empty = emptyState();
  if (!filePath || !existsSync(filePath)) return empty;
  let text;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return empty;
  }
  if (!text.trim()) return empty;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return empty;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return empty;
  // 缺键（老版本状态文件 / 手工编辑）按空状态补齐，避免调用方到处判 undefined。
  // services 要**逐服务**合并：整体 `{...empty.services, ...parsed.services}` 会把某个
  // 只写了 release 的服务条目整块替换掉，于是 deployed_at 变 undefined，dil-status 显示成
  // 「部署过但没时间」的脏状态。
  const services = {};
  for (const svc of Object.keys({ ...empty.services, ...(parsed.services ?? {}) })) {
    services[svc] = {
      ...(empty.services[svc] ?? { release: null, deployed_at: null }),
      ...((parsed.services ?? {})[svc] ?? {}),
    };
  }
  return {
    ...empty,
    ...parsed,
    services,
    previous: { ...empty.previous, ...(parsed.previous ?? {}) },
  };
}

export function writeState(filePath, state) {
  const target = resolve(filePath);
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true });
  const body = `${JSON.stringify(state, null, 2)}\n`;
  // 临时名带 pid 与随机后缀：并发写（锁失效、手工执行）时两个进程不能撞同一个临时文件。
  const tmp = join(dir, `.${target.split(/[\\/]/).pop()}.${process.pid}.${Date.now().toString(36)}.tmp`);
  const fd = openSync(tmp, "w", 0o644);
  try {
    writeSync(fd, body);
    // fsync 必须在 rename 之前：否则掉电后可能出现「新文件名 + 空内容」的状态文件。
    // 用 try 包住是因为部分文件系统（某些 overlay / 网络盘）会拒绝 fsync，
    // 而那里宁可退化成「不保证掉电安全」也不要让整轮部署因为 fsync 失败而中止。
    try {
      fsyncSync(fd);
    } catch {
      /* 忽略 */
    }
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, target);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      /* 临时文件可能已不存在 */
    }
    throw error;
  }
  return target;
}

function splitPath(dotPath) {
  return String(dotPath ?? "")
    .split(".")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function getPath(root, dotPath) {
  let cur = root;
  for (const key of splitPath(dotPath)) {
    if (cur === null || typeof cur !== "object" || !(key in cur)) return MISSING;
    cur = cur[key];
  }
  return cur;
}

/**
 * 设置嵌套路径。只对**中间层**按需建对象：叶子写什么就是什么，
 * 不顺手给兄弟字段补 `undefined` —— 那会被 JSON.stringify 掉，但 `deployed_at: undefined`
 * 这类半成品在内存里存在时，dil-status 会显示「有 release 没时间」的脏状态。
 */
export function setPath(root, dotPath, value) {
  const keys = splitPath(dotPath);
  if (keys.length === 0) throw new Error("setPath 需要非空的点分路径");
  let cur = root;
  for (let i = 0; i < keys.length - 1; i += 1) {
    const key = keys[i];
    const next = cur[key];
    if (next === null || typeof next !== "object" || Array.isArray(next)) cur[key] = {};
    cur = cur[key];
  }
  cur[keys[keys.length - 1]] = value;
  return root;
}

/** CLI 的 set 语义：能按 JSON 解析就当 JSON（null/数字/布尔/对象），否则当字符串。 */
export function parseValue(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function print(value) {
  if (value === MISSING) return "";
  if (value === null) return "null";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function statePathFromEnv() {
  return process.env.DIL_STATE && process.env.DIL_STATE.trim() ? process.env.DIL_STATE : DEFAULT_STATE;
}

function usage() {
  return [
    "用法：node lib/state.mjs <get|show|set|clear-failure> [...]",
    "  get <dot.path>          打印值（不存在 → 空行，退出 0）",
    "  show                    打印整份 JSON",
    "  set <dot.path>=<value>  原子更新（value 先按 JSON 解析，失败当字符串）",
    "  clear-failure           清掉 failed_commit / retry_after / last_error",
    "  环境：DIL_STATE 覆盖状态文件路径（默认 /opt/dilee/state/deploy-state.json）",
  ].join("\n");
}

function main(argv) {
  const command = argv[0];
  const statePath = statePathFromEnv();
  if (!command || command === "-h" || command === "--help") {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }

  if (command === "show") {
    process.stdout.write(`${JSON.stringify(readState(statePath), null, 2)}\n`);
    return 0;
  }

  if (command === "get") {
    const dotPath = argv[1];
    if (!dotPath) {
      process.stderr.write(`get 需要点分路径\n${usage()}\n`);
      return 2;
    }
    process.stdout.write(`${print(getPath(readState(statePath), dotPath))}\n`);
    return 0;
  }

  if (command === "set") {
    const assignment = argv[1] ?? "";
    const at = assignment.indexOf("=");
    if (at <= 0) {
      process.stderr.write(`set 需要 <dot.path>=<value>\n${usage()}\n`);
      return 2;
    }
    const dotPath = assignment.slice(0, at).trim();
    const raw = assignment.slice(at + 1);
    const state = readState(statePath);
    setPath(state, dotPath, parseValue(raw));
    writeState(statePath, state);
    return 0;
  }

  if (command === "clear-failure") {
    const state = readState(statePath);
    state.failed_commit = null;
    state.retry_after = null;
    state.last_error = null;
    writeState(statePath, state);
    return 0;
  }

  process.stderr.write(`未知子命令：${command}\n${usage()}\n`);
  return 2;
}

// 入口判定按文件名后缀而不是路径相等：调用方可能用相对路径或经软链调用，
// 路径比较在那些情况下不相等，main() 不执行 → `set` 静默什么都没写。
const invokedDirectly = Boolean(process.argv[1]) && /(^|[\\/])state\.mjs$/.test(process.argv[1]);
if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2));
}