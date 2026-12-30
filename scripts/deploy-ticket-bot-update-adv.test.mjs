import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("..", import.meta.url));
const updateScript = join(root, "scripts/deploy/ticket-bot/update-bot.sh");

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "dilee-update-adv-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function setupFixture(tmp, opts = {}) {
  const source = join(tmp, opts.withSpaces ? "src dir" : "source");
  const target = join(tmp, opts.withSpaces ? "tgt dir" : "target");
  const tickets = join(tmp, opts.withSpaces ? "tkt dir" : "tickets");
  const fakeBin = join(tmp, "fake-bin");
  const pm2State = join(tmp, "pm2-state.json");

  mkdirSync(join(source, "src"), { recursive: true });
  writeFileSync(join(source, "package.json"), "{}\n", "utf8");
  writeFileSync(join(source, "VERSION"), "v2\n", "utf8");
  writeFileSync(join(source, "src", "main.ts"), "export const v = 2;\n", "utf8");

  mkdirSync(join(target, "src"), { recursive: true });
  writeFileSync(join(target, "VERSION"), "v1\n", "utf8");
  writeFileSync(join(target, "src", "main.ts"), "export const v = 1;\n", "utf8");
  writeFileSync(join(target, ".env"), "KEY=KEEP\n", "utf8");

  mkdirSync(tickets, { recursive: true });
  writeFileSync(join(tickets, "tk_1.json"), JSON.stringify({ id: "tk_1", no: "T-0001", state: "done" }), "utf8");

  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(pm2State, JSON.stringify({ status: opts.initialStatus ?? "online", restarts: 0 }), "utf8");

  const fakePm2 = join(fakeBin, "pm2");
  writeFileSync(
    fakePm2,
    `#!/usr/bin/env bash
set -euo pipefail
case "\${1:-}" in
  stop)
    node -e 'const fs=require("fs");const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));s.status="stopped";fs.writeFileSync(process.argv[1],JSON.stringify(s));' "${pm2State}"
    ;;
  restart)
    node -e 'const fs=require("fs");const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));s.status="online";fs.writeFileSync(process.argv[1],JSON.stringify(s));' "${pm2State}"
    ;;
  jlist)
    node -e 'const fs=require("fs");const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));console.log(JSON.stringify([{name:"dilee-ticket-bot",pm2_env:{status:s.status,restart_time:s.restarts}}]));' "${pm2State}"
    ;;
esac
`,
    "utf8",
  );
  chmodSync(fakePm2, 0o755);

  const fakeNpm = join(fakeBin, "npm");
  writeFileSync(fakeNpm, "#!/usr/bin/env bash\nexit 0\n", "utf8");
  chmodSync(fakeNpm, 0o755);

  return {
    source,
    target,
    tickets,
    pm2State,
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH}`,
      UPDATE_BOT_HEALTH_WAIT_SEC: "0",
      UPDATE_BOT_POLL_SEC: "0.05",
    },
  };
}

test("update-bot succeeds with spaces in paths", () => {
  withTempDir((tmp) => {
    const f = setupFixture(tmp, { withSpaces: true });
    const r = spawnSync(
      "bash",
      [updateScript, "--source", f.source, "--target", f.target, "--tickets", f.tickets, "--pm2-name", "dilee-ticket-bot"],
      { encoding: "utf8", env: f.env },
    );
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.equal(readFileSync(join(f.target, "VERSION"), "utf8"), "v2\n");
    assert.equal(readFileSync(join(f.target, ".env"), "utf8"), "KEY=KEEP\n");
  });
});

test("update-bot does not delete target when .previous is a symlink", () => {
  withTempDir((tmp) => {
    const f = setupFixture(tmp);
    const victim = join(tmp, "victim");
    mkdirSync(victim, { recursive: true });
    writeFileSync(join(victim, "keep.txt"), "KEEP", "utf8");
    symlinkSync(victim, `${f.target}.previous`);

    const r = spawnSync(
      "bash",
      [updateScript, "--source", f.source, "--target", f.target, "--tickets", f.tickets, "--pm2-name", "dilee-ticket-bot"],
      { encoding: "utf8", env: f.env },
    );
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.equal(existsSync(join(victim, "keep.txt")), true);
    assert.equal(lstatSync(`${f.target}.previous`).isSymbolicLink(), false);
  });
});
