import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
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
  const dir = mkdtempSync(join(tmpdir(), "dilee-update-audit-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function listLeftoverDirs(target) {
  const parent = join(target, "..");
  const base = target.split("/").pop();
  return readdirSync(parent).filter(
    (name) =>
      name.startsWith(`${base}.new-`) ||
      name.startsWith(`${base}.failed-`) ||
      name.startsWith(`${base}.previous.bak-`),
  );
}

function listStageMarkers(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.startsWith(".dilee-update-stage-"));
}

function setupFixture(tmp) {
  const source = join(tmp, "source");
  const target = join(tmp, "target");
  const tickets = join(tmp, "tickets");
  const fakeBin = join(tmp, "bin");
  const pm2Log = join(tmp, "pm2.log");
  const pm2State = join(tmp, "pm2-state.json");
  const npmLog = join(tmp, "npm.log");
  const restartVersions = join(tmp, "restart-versions.log");

  mkdirSync(source, { recursive: true });
  mkdirSync(target, { recursive: true });
  mkdirSync(tickets, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });

  writeFileSync(join(source, "VERSION"), "v2\n", "utf8");
  writeFileSync(join(source, "package.json"), JSON.stringify({ name: "bot" }), "utf8");
  writeFileSync(join(target, "VERSION"), "v1\n", "utf8");
  writeFileSync(join(target, ".env"), "TICKET_WORKER_KEY=01234567890123456789012345678901\n", "utf8");
  writeFileSync(
    join(tickets, "tk_1.json"),
    JSON.stringify({ id: "tk_1", no: "T-0001", state: "done" }),
    "utf8",
  );
  writeFileSync(pm2State, JSON.stringify({ status: "online", restarts: 0, restartCount: 0 }), "utf8");

  const fakeNpm = join(fakeBin, "npm");
  writeFileSync(
    fakeNpm,
    `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${npmLog}"
if [ "\${1:-}" = "ci" ]; then
  if [ "\${FAKE_NPM_CI_FAIL:-0}" = "1" ]; then
    exit 1
  fi
  mkdir -p node_modules
fi
`,
    "utf8",
  );
  chmodSync(fakeNpm, 0o755);

  const fakePm2 = join(fakeBin, "pm2");
  writeFileSync(
    fakePm2,
    `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${pm2Log}"
cmd="\${1:-}"
case "$cmd" in
  stop)
    if [ "\${FAKE_PM2_STOP_FAIL:-0}" = "1" ]; then
      exit 1
    fi
    node -e 'const fs=require("fs");const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));s.status="stopped";fs.writeFileSync(process.argv[1],JSON.stringify(s));' "${pm2State}"
    ;;
  restart)
    ver="MISSING"
    if [ -f "${target}/VERSION" ]; then
      ver="$(tr -d '\\n' < "${target}/VERSION")"
    fi
    echo "$ver" >> "${restartVersions}"
    count="$(node -e '
      const fs=require("fs");
      const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
      s.restartCount=(s.restartCount||0)+1;
      if (process.env.FAKE_FAIL_FIRST_RESTART==="1" && s.restartCount===1) {
        s.status="errored";
      } else {
        s.status="online";
      }
      fs.writeFileSync(process.argv[1],JSON.stringify(s));
      console.log(s.restartCount);
    ' "${pm2State}")"
    if [ "\${FAKE_FAIL_FIRST_RESTART:-0}" = "1" ] && [ "$count" -eq 1 ]; then
      exit 1
    fi
    ;;
  jlist)
    node -e '
      const fs=require("fs");
      const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
      console.log(JSON.stringify([{name:"dilee-ticket-bot",pm2_env:{status:s.status,restart_time:s.restarts}}]));
    ' "${pm2State}"
    ;;
  delete)
    echo "DELETE_CALLED" >> "${pm2Log}"
    exit 99
    ;;
esac
`,
    "utf8",
  );
  chmodSync(fakePm2, 0o755);

  const env = {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    UPDATE_BOT_HEALTH_WAIT_SEC: "0",
    UPDATE_BOT_POLL_SEC: "0.05",
  };
  return { source, target, tickets, pm2Log, pm2State, npmLog, restartVersions, env };
}

test("audit: npm ci failure leaves online target untouched and pm2 never stopped", () => {
  withTempDir((tmp) => {
    const f = setupFixture(tmp);
    const r = spawnSync(
      "bash",
      [updateScript, "--source", f.source, "--target", f.target, "--tickets", f.tickets, "--pm2-name", "dilee-ticket-bot"],
      { encoding: "utf8", env: { ...f.env, FAKE_NPM_CI_FAIL: "1" }, timeout: 15000 },
    );
    assert.notEqual(r.status, 0);
    assert.equal(readFileSync(join(f.target, "VERSION"), "utf8"), "v1\n");
    assert.equal(existsSync(`${f.target}.previous`), false);
    assert.deepEqual(listLeftoverDirs(f.target), []);
    assert.deepEqual(listStageMarkers(f.target), []);
    const pm2Log = existsSync(f.pm2Log) ? readFileSync(f.pm2Log, "utf8") : "";
    assert.doesNotMatch(pm2Log, /^stop /m);
    assert.doesNotMatch(pm2Log, /^restart /m);
    assert.equal(statSync(`${f.target}.update.lock`).mode & 0o777, 0o600);
  });
});

test("audit: pm2 stop failure keeps v1, restarts old version, and leaves no staging dirs or markers", () => {
  withTempDir((tmp) => {
    const f = setupFixture(tmp);
    const r = spawnSync(
      "bash",
      [updateScript, "--source", f.source, "--target", f.target, "--tickets", f.tickets, "--pm2-name", "dilee-ticket-bot"],
      { encoding: "utf8", env: { ...f.env, FAKE_PM2_STOP_FAIL: "1" }, timeout: 15000 },
    );
    assert.notEqual(r.status, 0);
    assert.equal(readFileSync(join(f.target, "VERSION"), "utf8"), "v1\n");
    assert.equal(existsSync(`${f.target}.previous`), false);
    assert.deepEqual(listLeftoverDirs(f.target), []);
    assert.deepEqual(listStageMarkers(f.target), []);
    const restartVersions = readFileSync(f.restartVersions, "utf8").trim().split("\n");
    assert.deepEqual(restartVersions, ["v1"]);
  });
});

test("audit: successful update leaves no stage marker in target or previous and lock file is 0600", () => {
  withTempDir((tmp) => {
    const f = setupFixture(tmp);
    const r = spawnSync(
      "bash",
      [updateScript, "--source", f.source, "--target", f.target, "--tickets", f.tickets, "--pm2-name", "dilee-ticket-bot"],
      { encoding: "utf8", env: f.env, timeout: 15000 },
    );
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.equal(readFileSync(join(f.target, "VERSION"), "utf8"), "v2\n");
    assert.equal(readFileSync(join(`${f.target}.previous`, "VERSION"), "utf8"), "v1\n");
    assert.deepEqual(listStageMarkers(f.target), []);
    assert.deepEqual(listStageMarkers(`${f.target}.previous`), []);
    assert.deepEqual(listLeftoverDirs(f.target), []);
    assert.equal(statSync(`${f.target}.update.lock`).mode & 0o777, 0o600);
  });
});

test("audit: rollback restarts the old v1 directory rather than the failed v2 directory", () => {
  withTempDir((tmp) => {
    const f = setupFixture(tmp);
    const r = spawnSync(
      "bash",
      [updateScript, "--source", f.source, "--target", f.target, "--tickets", f.tickets, "--pm2-name", "dilee-ticket-bot"],
      { encoding: "utf8", env: { ...f.env, FAKE_FAIL_FIRST_RESTART: "1" }, timeout: 15000 },
    );
    assert.notEqual(r.status, 0);
    assert.equal(readFileSync(join(f.target, "VERSION"), "utf8"), "v1\n");
    const restartVersions = readFileSync(f.restartVersions, "utf8").trim().split("\n");
    assert.deepEqual(restartVersions, ["v2", "v1"]);
    assert.deepEqual(listStageMarkers(f.target), []);
    assert.deepEqual(listLeftoverDirs(f.target), []);
  });
});
