import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("..", import.meta.url));
const backupScript = join(root, "scripts/deploy/ticket-bot/backup-tickets.sh");
const restoreScript = join(root, "scripts/deploy/ticket-bot/restore-tickets.sh");

function sha256(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function runBash(script, args, env = {}) {
  return spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "dilee-ticket-backup-test-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function seedTickets(dir) {
  mkdirSync(dir, { recursive: true });
  const files = {
    "index.json": JSON.stringify({ nextNo: 4 }, null, 2) + "\n",
    "by-card.json": JSON.stringify({ om_1: "tk_1", om_2: "tk_2", om_3: "tk_3" }, null, 2) + "\n",
    "tk_1.json": JSON.stringify({ id: "tk_1", no: "T-0001", text: "first ticket" }, null, 2) + "\n",
    "tk_2.json": JSON.stringify({ id: "tk_2", no: "T-0002", text: "second ticket" }, null, 2) + "\n",
    "tk_3.json": JSON.stringify({ id: "tk_3", no: "T-0003", text: "third ticket" }, null, 2) + "\n",
  };
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content, "utf8");
  }
  return files;
}

test("用例1: 备份 3 张工单加索引文件并恢复后逐文件 sha256 一致且权限为 700/600", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const restored = join(tmp, "restored");
    const logFile = join(tmp, "backup.log");
    const files = seedTickets(src);

    const b = runBash(backupScript, ["--source", src, "--dest", backups, "--keep-days", "7"], {
      TICKET_BACKUP_LOG: logFile,
    });
    assert.equal(b.status, 0, b.stderr || b.stdout);

    const archives = readdirSync(backups).filter((f) => /^tickets-\d{8}-\d{6}\.tar\.gz$/.test(f));
    assert.equal(archives.length, 1);
    const archivePath = join(backups, archives[0]);

    assert.equal(statSync(backups).mode & 0o777, 0o700);
    assert.equal(statSync(archivePath).mode & 0o777, 0o600);

    const list = spawnSync("tar", ["-tzf", archivePath], { encoding: "utf8" });
    assert.equal(list.status, 0, list.stderr);
    assert.ok(list.stdout.split("\n").includes("MANIFEST.sha256"));

    const r = runBash(restoreScript, ["--source", archivePath, "--dest", restored]);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.equal(statSync(restored).mode & 0o777, 0o700);

    const restoredNames = readdirSync(restored).sort();
    assert.deepEqual(restoredNames, Object.keys(files).sort());
    for (const name of restoredNames) {
      assert.equal(sha256(join(restored, name)), sha256(join(src, name)));
      assert.equal(statSync(join(restored, name)).mode & 0o777, 0o600);
    }
  });
});

test("用例2: 改坏包内一个字节时恢复非 0 且目标目录不出现文件", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const restoredRaw = join(tmp, "restored-raw");
    const restoredTampered = join(tmp, "restored-tampered");
    const unpack = join(tmp, "unpack");
    const logFile = join(tmp, "backup.log");
    seedTickets(src);

    const b = runBash(backupScript, ["--source", src, "--dest", backups, "--keep-days", "7"], {
      TICKET_BACKUP_LOG: logFile,
    });
    assert.equal(b.status, 0, b.stderr || b.stdout);
    const archiveName = readdirSync(backups).find((f) => /^tickets-\d{8}-\d{6}\.tar\.gz$/.test(f));
    const archivePath = join(backups, archiveName);

    const rawCorrupt = join(tmp, "corrupt-raw.tar.gz");
    const buf = readFileSync(archivePath);
    buf[Math.floor(buf.length / 2)] ^= 0xff;
    writeFileSync(rawCorrupt, buf);

    const r1 = runBash(restoreScript, ["--source", rawCorrupt, "--dest", restoredRaw]);
    assert.notEqual(r1.status, 0);
    assert.equal(existsSync(restoredRaw), false);

    mkdirSync(unpack, { recursive: true });
    const x = spawnSync("tar", ["-xzf", archivePath, "-C", unpack], { encoding: "utf8" });
    assert.equal(x.status, 0, x.stderr);
    const ticketFile = join(unpack, "data", "tk_1.json");
    const ticketBuf = readFileSync(ticketFile);
    ticketBuf[ticketBuf.indexOf("first")] ^= 0x01;
    writeFileSync(ticketFile, ticketBuf);
    const tampered = join(tmp, "tampered.tar.gz");
    const c = spawnSync("tar", ["-czf", tampered, "-C", unpack, "MANIFEST.sha256", "data"], {
      encoding: "utf8",
    });
    assert.equal(c.status, 0, c.stderr);

    const r2 = runBash(restoreScript, ["--source", tampered, "--dest", restoredTampered]);
    assert.notEqual(r2.status, 0);
    assert.equal(existsSync(restoredTampered), false);
  });
});

test("用例3: 目标目录已有文件时恢复非 0 且原文件不变", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const dest = join(tmp, "existing");
    const logFile = join(tmp, "backup.log");
    seedTickets(src);

    const b = runBash(backupScript, ["--source", src, "--dest", backups, "--keep-days", "7"], {
      TICKET_BACKUP_LOG: logFile,
    });
    assert.equal(b.status, 0, b.stderr || b.stdout);
    const archiveName = readdirSync(backups).find((f) => /^tickets-\d{8}-\d{6}\.tar\.gz$/.test(f));
    const archivePath = join(backups, archiveName);

    mkdirSync(dest, { recursive: true });
    const keepFile = join(dest, "keep.json");
    const keepContent = '{"keep":true}\n';
    writeFileSync(keepFile, keepContent, "utf8");

    const r = runBash(restoreScript, ["--source", archivePath, "--dest", dest]);
    assert.notEqual(r.status, 0);
    assert.deepEqual(readdirSync(dest), ["keep.json"]);
    assert.equal(readFileSync(keepFile, "utf8"), keepContent);
  });
});

test("用例4: 源目录有损坏 JSON 时备份非 0 且不留下产物", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const logFile = join(tmp, "backup.log");
    seedTickets(src);
    writeFileSync(join(src, "tk_bad.json"), "{broken json", "utf8");

    const b = runBash(backupScript, ["--source", src, "--dest", backups, "--keep-days", "7"], {
      TICKET_BACKUP_LOG: logFile,
    });
    assert.notEqual(b.status, 0);
    assert.deepEqual(readdirSync(backups), []);
  });
});

test("用例5: 清理 8 天前的包并保留 6 天前的包及其他文件", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const logFile = join(tmp, "backup.log");
    seedTickets(src);
    mkdirSync(backups, { recursive: true });

    const oldArchive = join(backups, "tickets-20261220-034000.tar.gz");
    const recentArchive = join(backups, "tickets-20261224-034000.tar.gz");
    const otherFile = join(backups, "notes.txt");
    writeFileSync(oldArchive, "old");
    writeFileSync(recentArchive, "recent");
    writeFileSync(otherFile, "keep");

    const nowSec = Math.floor(Date.now() / 1000);
    const eightDaysAgo = new Date((nowSec - 8 * 86400 - 60) * 1000);
    const sixDaysAgo = new Date((nowSec - 6 * 86400) * 1000);
    utimesSync(oldArchive, eightDaysAgo, eightDaysAgo);
    utimesSync(recentArchive, sixDaysAgo, sixDaysAgo);
    utimesSync(otherFile, eightDaysAgo, eightDaysAgo);

    const b = runBash(backupScript, ["--source", src, "--dest", backups, "--keep-days", "7"], {
      TICKET_BACKUP_LOG: logFile,
    });
    assert.equal(b.status, 0, b.stderr || b.stdout);

    assert.equal(existsSync(oldArchive), false);
    assert.equal(existsSync(recentArchive), true);
    assert.equal(existsSync(otherFile), true);
  });
});

test("用例6: 本次备份失败时过期包不删除", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const logFile = join(tmp, "backup.log");
    seedTickets(src);
    writeFileSync(join(src, "tk_bad.json"), "{broken json", "utf8");
    mkdirSync(backups, { recursive: true });

    const oldArchive = join(backups, "tickets-20261220-034000.tar.gz");
    writeFileSync(oldArchive, "old");
    const nowSec = Math.floor(Date.now() / 1000);
    const eightDaysAgo = new Date((nowSec - 8 * 86400 - 60) * 1000);
    utimesSync(oldArchive, eightDaysAgo, eightDaysAgo);

    const b = runBash(backupScript, ["--source", src, "--dest", backups, "--keep-days", "7"], {
      TICKET_BACKUP_LOG: logFile,
    });
    assert.notEqual(b.status, 0);
    assert.equal(existsSync(oldArchive), true);
    const left = readdirSync(backups);
    assert.deepEqual(left, ["tickets-20261220-034000.tar.gz"]);
  });
});
