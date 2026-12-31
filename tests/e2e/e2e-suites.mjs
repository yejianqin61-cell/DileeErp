import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const SCRIPTED_API_SPECS = [
  "agent-chat-ticket.spec.mjs",
  "agent-ui-layout.spec.mjs",
  "agent-tickets.spec.mjs",
];

export function partitionE2eSpecs(e2eDir = __dirname, scriptedList = SCRIPTED_API_SPECS) {
  const allSpecs = readdirSync(e2eDir)
    .filter((name) => name.endsWith(".spec.mjs"))
    .sort();
  const allSet = new Set(allSpecs);
  const scriptedSet = new Set(scriptedList);

  const missing = scriptedList.filter((name) => !allSet.has(name));
  if (missing.length > 0) {
    throw new Error(`Missing scripted e2e spec(s): ${missing.join(", ")}`);
  }
  if (scriptedSet.size !== scriptedList.length) {
    throw new Error("Duplicate entries in SCRIPTED_API_SPECS");
  }

  const scripted = [...scriptedList];
  const shared = allSpecs.filter((name) => !scriptedSet.has(name));
  return { scripted, shared };
}

function main() {
  const mode = process.argv[2] ?? "shared";
  const extraArgs = process.argv.slice(3);

  if (!["scripted", "shared", "check"].includes(mode)) {
    console.error(`Unknown e2e suite mode: ${mode}`);
    process.exit(2);
  }

  const { scripted, shared } = partitionE2eSpecs(__dirname);

  if (mode === "check") {
    console.log(JSON.stringify({ scripted, shared }, null, 2));
    return;
  }

  if (!process.env.PLAYWRIGHT_BASE_URL) {
    console.error("TEST_BLOCKED: PLAYWRIGHT_BASE_URL is required for browser tests");
    process.exit(3);
  }

  const selected = (mode === "scripted" ? scripted : shared).map((name) => `tests/e2e/${name}`);
  if (selected.length === 0) {
    console.error(`No e2e spec files selected for mode: ${mode}`);
    process.exit(1);
  }

  const args = ["playwright", "test", ...selected, ...extraArgs];
  const result = spawnSync("npx", args, {
    stdio: "inherit",
    shell: process.platform === "win32",
    env: process.env,
  });
  process.exit(result.status ?? 1);
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main();
}
