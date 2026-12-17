// CI 门禁：只部署 GitHub 上指定检查通过的提交。
// 支持通过 DIL_GITHUB_TOKEN / GITHUB_TOKEN 鉴权（兼容私有仓库与 5000 次/小时高配额；未配置时回退匿名请求）。
// 退出码：0 通过；10 还没结论（含查询失败，下一轮再问）；11 明确未通过。
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

export const GATE_EXIT = { pass: 0, pending: 10, fail: 11 };

/** 构造 GitHub Checks API 请求头：有 token 时带 Bearer 鉴权，无 token 保持匿名头。 */
export function buildGateHeaders(token) {
  const trimmed =
    token !== undefined
      ? String(token ?? "").trim()
      : String(process.env.DIL_GITHUB_TOKEN ?? "").trim() ||
        String(process.env.GITHUB_TOKEN ?? "").trim();
  const headers = {
    accept: "application/vnd.github+json",
    "user-agent": "deploy-gate",
  };
  if (trimmed) headers.authorization = `Bearer ${trimmed}`;
  return headers;
}

/** 同名检查可能被重跑多次：以最新那次为准。 */
export function judgeCheckRuns(runs, name) {
  const latest = (runs ?? [])
    .filter((run) => run.name === name)
    .sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0];
  if (!latest || latest.status !== "completed") return "pending";
  return latest.conclusion === "success" ? "pass" : "fail";
}

/** 日志用：门禁卡在 pending 时能看出 GitHub 当时返回了什么。 */
export function describeCheckRuns(runs) {
  if (!runs?.length) return "无匹配检查";
  return runs.map((run) => `#${run.id} ${run.status}/${run.conclusion ?? "-"} 完成于 ${run.completed_at ?? "-"}`).join("; ");
}

async function main(sha) {
  const mapPath = fileURLToPath(new URL("../impact-map.json", import.meta.url));
  const map = JSON.parse(readFileSync(mapPath, "utf8"));
  const name = map.gate?.check;
  if (!name || !sha) {
    console.error("gate: 缺少 gate.check 配置或 sha");
    return 2;
  }
  const base = process.env.DIL_GATE_API || "https://api.github.com";
  const url = `${base}/repos/${map.repository}/commits/${sha}/check-runs?per_page=100&check_name=${encodeURIComponent(name)}`;
  const headers = buildGateHeaders();
  const authMode = headers.authorization ? "token额度" : "匿名额度";
  try {
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      const remaining = response.headers.get("x-ratelimit-remaining");
      console.error(`gate: GitHub 返回 ${response.status}（${authMode}剩余 ${remaining ?? "?"}）`);
      return GATE_EXIT.pending;
    }
    const runs = (await response.json()).check_runs;
    const verdict = judgeCheckRuns(runs, name);
    console.log(`gate: ${name} -> ${verdict}（查到：${describeCheckRuns(runs)}）`);
    return GATE_EXIT[verdict];
  } catch (error) {
    console.error(`gate: 查询失败 ${error.message}`);
    return GATE_EXIT.pending;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv[2]);
}
