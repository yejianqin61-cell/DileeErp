import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
  rmSync,
  statSync,
  lstatSync,
  utimesSync,
  symlinkSync,
  linkSync,
  chmodSync,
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

test("反例: 包内混入未登记在 MANIFEST 的文件时恢复非 0 且目标不存在", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const unpack = join(tmp, "unpack");
    const dest = join(tmp, "dest");
    seedTickets(src);

    const b = runBash(backupScript, ["--source", src, "--dest", backups], {
      TICKET_BACKUP_LOG: join(tmp, "backup.log"),
    });
    assert.equal(b.status, 0, b.stderr || b.stdout);
    const archivePath = join(backups, readdirSync(backups).find((f) => f.endsWith(".tar.gz")));

    mkdirSync(unpack, { recursive: true });
    assert.equal(spawnSync("tar", ["-xzf", archivePath, "-C", unpack]).status, 0);
    writeFileSync(join(unpack, "data", "injected.json"), '{"injected":true}\n', "utf8");
    const tampered = join(tmp, "injected.tar.gz");
    assert.equal(spawnSync("tar", ["-czf", tampered, "-C", unpack, "MANIFEST.sha256", "data"]).status, 0);

    const r = runBash(restoreScript, ["--source", tampered, "--dest", dest]);
    assert.notEqual(r.status, 0);
    assert.equal(existsSync(dest), false);
  });
});

test("反例: MANIFEST 被清空但 data 非空时恢复非 0 且目标不存在", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const unpack = join(tmp, "unpack");
    const dest = join(tmp, "dest");
    seedTickets(src);

    const b = runBash(backupScript, ["--source", src, "--dest", backups], {
      TICKET_BACKUP_LOG: join(tmp, "backup.log"),
    });
    assert.equal(b.status, 0, b.stderr || b.stdout);
    const archivePath = join(backups, readdirSync(backups).find((f) => f.endsWith(".tar.gz")));

    mkdirSync(unpack, { recursive: true });
    assert.equal(spawnSync("tar", ["-xzf", archivePath, "-C", unpack]).status, 0);
    writeFileSync(join(unpack, "MANIFEST.sha256"), "", "utf8");
    const tampered = join(tmp, "empty-manifest.tar.gz");
    assert.equal(spawnSync("tar", ["-czf", tampered, "-C", unpack, "MANIFEST.sha256", "data"]).status, 0);

    const r = runBash(restoreScript, ["--source", tampered, "--dest", dest]);
    assert.notEqual(r.status, 0);
    assert.equal(existsSync(dest), false);
  });
});

test("反例: 源目录存在损坏的原子写临时文件 (*.tmp-*) 时备份成功且排除该文件", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const dest = join(tmp, "dest");
    const files = seedTickets(src);
    writeFileSync(join(src, "tk_1.json.tmp-12345-99999"), "{half written", "utf8");

    const b = runBash(backupScript, ["--source", src, "--dest", backups], {
      TICKET_BACKUP_LOG: join(tmp, "backup.log"),
    });
    assert.equal(b.status, 0, b.stderr || b.stdout);
    const archivePath = join(backups, readdirSync(backups).find((f) => f.endsWith(".tar.gz")));

    const r = runBash(restoreScript, ["--source", archivePath, "--dest", dest]);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.deepEqual(readdirSync(dest).sort(), Object.keys(files).sort());
  });
});

test("反例: 日志路径不可写时不中断备份", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    seedTickets(src);

    const b = runBash(backupScript, ["--source", src, "--dest", backups], {
      TICKET_BACKUP_LOG: join(tmp, "no-such-dir", "backup.log"),
    });
    assert.equal(b.status, 0, b.stderr || b.stdout);
    assert.equal(readdirSync(backups).filter((f) => f.endsWith(".tar.gz")).length, 1);
  });
});

test("反例: 目标目录仅含隐藏文件 .keep 时恢复非 0 且原文件不变", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const dest = join(tmp, "dest");
    seedTickets(src);

    const b = runBash(backupScript, ["--source", src, "--dest", backups], {
      TICKET_BACKUP_LOG: join(tmp, "backup.log"),
    });
    assert.equal(b.status, 0, b.stderr || b.stdout);
    const archivePath = join(backups, readdirSync(backups).find((f) => f.endsWith(".tar.gz")));

    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, ".keep"), "secret", "utf8");

    const r = runBash(restoreScript, ["--source", archivePath, "--dest", dest]);
    assert.notEqual(r.status, 0);
    assert.deepEqual(readdirSync(dest), [".keep"]);
    assert.equal(readFileSync(join(dest, ".keep"), "utf8"), "secret");
  });
});

test("反例: 目标为已存在空目录时恢复成功并收敛权限为 700/600", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const dest = join(tmp, "dest");
    const files = seedTickets(src);

    const b = runBash(backupScript, ["--source", src, "--dest", backups], {
      TICKET_BACKUP_LOG: join(tmp, "backup.log"),
    });
    assert.equal(b.status, 0, b.stderr || b.stdout);
    const archivePath = join(backups, readdirSync(backups).find((f) => f.endsWith(".tar.gz")));

    mkdirSync(dest, { recursive: true });
    const r = runBash(restoreScript, ["--source", archivePath, "--dest", dest]);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.equal(statSync(dest).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(dest).sort(), Object.keys(files).sort());
    for (const name of Object.keys(files)) {
      assert.equal(statSync(join(dest, name)).mode & 0o777, 0o600);
    }
  });
});

test("反例: 含空格文件名可正常备份与恢复", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const dest = join(tmp, "dest");
    seedTickets(src);
    writeFileSync(join(src, "my ticket.json"), '{"space":true}\n', "utf8");

    const b = runBash(backupScript, ["--source", src, "--dest", backups], {
      TICKET_BACKUP_LOG: join(tmp, "backup.log"),
    });
    assert.equal(b.status, 0, b.stderr || b.stdout);
    const archivePath = join(backups, readdirSync(backups).find((f) => f.endsWith(".tar.gz")));

    const r = runBash(restoreScript, ["--source", archivePath, "--dest", dest]);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.equal(sha256(join(dest, "my ticket.json")), sha256(join(src, "my ticket.json")));
  });
});

test("反例: 非法 --keep-days 被拒绝且不产生备份", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    seedTickets(src);

    for (const bad of ["-1", "abc", ""]) {
      const r = runBash(backupScript, ["--source", src, "--dest", backups, "--keep-days", bad], {
        TICKET_BACKUP_LOG: join(tmp, "backup.log"),
      });
      assert.notEqual(r.status, 0);
    }
    assert.equal(existsSync(backups), false);
  });
});

test("反例: --dest 为普通文件时恢复非 0 且原文件不变", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const dest = join(tmp, "existing-file");
    seedTickets(src);

    const b = runBash(backupScript, ["--source", src, "--dest", backups], {
      TICKET_BACKUP_LOG: join(tmp, "backup.log"),
    });
    assert.equal(b.status, 0, b.stderr || b.stdout);
    const archivePath = join(backups, readdirSync(backups).find((f) => f.endsWith(".tar.gz")));
    writeFileSync(dest, "do-not-touch", "utf8");

    const r = runBash(restoreScript, ["--source", archivePath, "--dest", dest]);
    assert.notEqual(r.status, 0);
    assert.equal(readFileSync(dest, "utf8"), "do-not-touch");
  });
});

function createValidArchive(tmp, src, backups) {
  const b = runBash(backupScript, ["--source", src, "--dest", backups], {
    TICKET_BACKUP_LOG: join(tmp, "backup.log"),
  });
  assert.equal(b.status, 0, b.stderr || b.stdout);
  const name = readdirSync(backups).find((f) => f.endsWith(".tar.gz"));
  return join(backups, name);
}

test("返工1: 恢复拒绝包内符号链接、硬链接、管道及 MANIFEST/data 本身为符号链接", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    seedTickets(src);
    const archivePath = createValidArchive(tmp, src, backups);

    const cases = [
      {
        name: "data-symlink-entry",
        build: (unpack, out) => {
          symlinkSync("/etc/passwd", join(unpack, "data", "evil-link"));
          const c = spawnSync("tar", ["-czf", out, "-C", unpack, "MANIFEST.sha256", "data"], {
            encoding: "utf8",
          });
          assert.equal(c.status, 0, c.stderr);
        },
      },
      {
        name: "data-dir-is-symlink",
        build: (unpack, out) => {
          const realData = join(unpack, "real-data");
          spawnSync("mv", [join(unpack, "data"), realData]);
          symlinkSync("real-data", join(unpack, "data"));
          const c = spawnSync(
            "tar",
            ["-czf", out, "-C", unpack, "MANIFEST.sha256", "real-data", "data"],
            { encoding: "utf8" },
          );
          assert.equal(c.status, 0, c.stderr);
        },
      },
      {
        name: "manifest-is-symlink",
        build: (unpack, out) => {
          const realManifest = join(unpack, "real-manifest");
          spawnSync("mv", [join(unpack, "MANIFEST.sha256"), realManifest]);
          symlinkSync("real-manifest", join(unpack, "MANIFEST.sha256"));
          const c = spawnSync(
            "tar",
            ["-czf", out, "-C", unpack, "real-manifest", "MANIFEST.sha256", "data"],
            { encoding: "utf8" },
          );
          assert.equal(c.status, 0, c.stderr);
        },
      },
      {
        name: "data-hardlink-entry",
        build: (unpack, out) => {
          linkSync(join(unpack, "data", "tk_1.json"), join(unpack, "data", "hard.json"));
          const c = spawnSync("tar", ["-czf", out, "-C", unpack, "MANIFEST.sha256", "data"], {
            encoding: "utf8",
          });
          assert.equal(c.status, 0, c.stderr);
        },
      },
      {
        name: "data-fifo-entry",
        build: (unpack, out) => {
          const mk = spawnSync("mkfifo", [join(unpack, "data", "pipe.fifo")], { encoding: "utf8" });
          assert.equal(mk.status, 0, mk.stderr);
          const c = spawnSync("tar", ["-czf", out, "-C", unpack, "MANIFEST.sha256", "data"], {
            encoding: "utf8",
          });
          assert.equal(c.status, 0, c.stderr);
        },
      },
    ];

    for (const tc of cases) {
      const unpack = join(tmp, `unpack-${tc.name}`);
      const out = join(tmp, `${tc.name}.tar.gz`);
      const dest = join(tmp, `dest-${tc.name}`);
      mkdirSync(unpack, { recursive: true });
      assert.equal(spawnSync("tar", ["-xzf", archivePath, "-C", unpack]).status, 0);
      tc.build(unpack, out);

      const r = runBash(restoreScript, ["--source", out, "--dest", dest]);
      assert.notEqual(r.status, 0, `${tc.name} should be rejected`);
      assert.equal(existsSync(dest), false, `${tc.name} should not create dest`);
    }
  });
});

test("返工1: 恢复在解包前拒绝绝对路径和含 .. 的条目", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    seedTickets(src);
    const archivePath = createValidArchive(tmp, src, backups);

    const unpack = join(tmp, "unpack-abs");
    mkdirSync(unpack, { recursive: true });
    assert.equal(spawnSync("tar", ["-xzf", archivePath, "-C", unpack]).status, 0);
    const absArchive = join(tmp, "abs.tar.gz");
    const c1 = spawnSync(
      "tar",
      ["-P", "-czf", absArchive, join(unpack, "MANIFEST.sha256"), join(unpack, "data")],
      { encoding: "utf8" },
    );
    assert.equal(c1.status, 0, c1.stderr);

    const dest1 = join(tmp, "dest-abs");
    const r1 = runBash(restoreScript, ["--source", absArchive, "--dest", dest1]);
    assert.notEqual(r1.status, 0);
    assert.equal(existsSync(dest1), false);

    const dotdotSrc = join(tmp, "dotdot-src");
    mkdirSync(join(dotdotSrc, "sub"), { recursive: true });
    writeFileSync(join(dotdotSrc, "escape.txt"), "x", "utf8");
    const dotdotArchive = join(tmp, "dotdot.tar.gz");
    const c2 = spawnSync(
      "tar",
      ["-P", "-czf", dotdotArchive, "-C", join(dotdotSrc, "sub"), "../escape.txt"],
      { encoding: "utf8" },
    );
    assert.equal(c2.status, 0, c2.stderr);

    const dest2 = join(tmp, "dest-dotdot");
    const r2 = runBash(restoreScript, ["--source", dotdotArchive, "--dest", dest2]);
    assert.notEqual(r2.status, 0);
    assert.equal(existsSync(dest2), false);
  });
});

test("返工1: 备份拒绝源目录里的符号链接并指出文件名", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const logFile = join(tmp, "backup.log");
    seedTickets(src);
    symlinkSync("/etc/hosts", join(src, "evil-sym.json"));

    const b = runBash(backupScript, ["--source", src, "--dest", backups], {
      TICKET_BACKUP_LOG: logFile,
    });
    assert.notEqual(b.status, 0);
    assert.match(b.stderr, /evil-sym\.json/);
    assert.equal(existsSync(backups) ? readdirSync(backups).length : 0, 0);
    assert.match(readFileSync(logFile, "utf8"), /ERROR.*evil-sym\.json/);
  });
});

test("返工2: PATH=/usr/bin:/bin 加 TICKET_BACKUP_NODE 时备份与恢复均成功", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const dest = join(tmp, "dest");
    const logFile = join(tmp, "backup.log");
    const files = seedTickets(src);

    const b = runBash(backupScript, ["--source", src, "--dest", backups], {
      PATH: "/usr/bin:/bin",
      TICKET_BACKUP_NODE: process.execPath,
      TICKET_BACKUP_LOG: logFile,
    });
    assert.equal(b.status, 0, b.stderr || b.stdout);
    const archivePath = join(backups, readdirSync(backups).find((f) => f.endsWith(".tar.gz")));

    const r = runBash(restoreScript, ["--source", archivePath, "--dest", dest], {
      PATH: "/usr/bin:/bin",
      TICKET_BACKUP_NODE: process.execPath,
    });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.deepEqual(readdirSync(dest).sort(), Object.keys(files).sort());
  });
});

test("返工2: 完全找不到 node 时备份与恢复非 0 并提示找不到 node", () => {
  const nodeCandidates = ["/usr/bin/node", "/usr/local/bin/node", "/opt/node24/bin/node"];
  const copyWithoutNodeCandidates = (scriptPath, dir, prefix) => {
    let content = readFileSync(scriptPath, "utf8");
    let replaced = 0;
    for (let i = 0; i < nodeCandidates.length; i += 1) {
      const candidate = nodeCandidates[i];
      const matches = content.split(candidate).length - 1;
      assert.equal(matches, 1, `expected 1 occurrence of ${candidate} in ${scriptPath}`);
      content = content.replace(candidate, join(dir, `${prefix}-missing-node-${i}`));
      replaced += 1;
    }
    assert.equal(replaced, 3);
    const outPath = join(dir, `${prefix}.sh`);
    writeFileSync(outPath, content, { encoding: "utf8", mode: 0o755 });
    return outPath;
  };
  const createBinWithoutNode = (dir) => {
    const binDir = join(dir, "bin");
    mkdirSync(binDir, { recursive: true });
    const cmds = [
      "bash",
      "sh",
      "date",
      "find",
      "ls",
      "rm",
      "mkdir",
      "chmod",
      "mktemp",
      "cp",
      "mv",
      "tar",
      "cat",
      "dirname",
      "basename",
    ];
    for (const cmd of cmds) {
      for (const sysDir of ["/usr/bin", "/bin"]) {
        const full = join(sysDir, cmd);
        if (existsSync(full)) {
          symlinkSync(full, join(binDir, cmd));
          break;
        }
      }
    }
    assert.equal(existsSync(join(binDir, "node")), false);
    return binDir;
  };

  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const dest = join(tmp, "dest");
    const logFile = join(tmp, "backup.log");
    seedTickets(src);
    const archivePath = createValidArchive(tmp, src, backups);

    const noNodeBackup = copyWithoutNodeCandidates(backupScript, tmp, "backup-nonode");
    const noNodeRestore = copyWithoutNodeCandidates(restoreScript, tmp, "restore-nonode");
    const binDir = createBinWithoutNode(tmp);

    const backups2 = join(tmp, "backups-nonode");
    const b = spawnSync("bash", [noNodeBackup, "--source", src, "--dest", backups2], {
      encoding: "utf8",
      env: { PATH: binDir, TICKET_BACKUP_LOG: logFile },
    });
    assert.notEqual(b.status, 0);
    assert.match(b.stderr, /找不到 node/);
    assert.doesNotMatch(b.stderr, /json validation failed/i);
    assert.match(readFileSync(logFile, "utf8"), /ERROR.*找不到 node/);

    const r = spawnSync("bash", [noNodeRestore, "--source", archivePath, "--dest", dest], {
      encoding: "utf8",
      env: { PATH: binDir },
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /找不到 node/);
    assert.equal(existsSync(dest), false);
  });
});

test("返工2/3: 备份文档 crontab 行显式设置 PATH 且不把错误丢进 /dev/null", () => {
  const doc = readFileSync(join(root, "docs/deployment/backup-and-restore.md"), "utf8");
  const sectionIdx = doc.indexOf("## 工单文件备份与恢复");
  assert.ok(sectionIdx >= 0, "missing ticket backup section");
  const section = doc.slice(sectionIdx);
  assert.match(
    section,
    /PATH=\/usr\/local\/sbin:\/usr\/local\/bin:\/usr\/sbin:\/usr\/bin:\/sbin:\/bin/,
  );
  const cronLine = section.split("\n").find((line) => line.includes("40 3 * * *"));
  assert.ok(cronLine, "missing crontab line");
  assert.doesNotMatch(cronLine, /\/dev\/null/);
  assert.match(cronLine, /dilee-ticket-backup\.log/);
});

test("返工3: 备份脚本参数错误等失败路径也写入 ERROR 日志", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const logFile = join(tmp, "backup.log");
    seedTickets(src);

    const b = runBash(backupScript, ["--source", src, "--dest", backups, "--keep-days", "abc"], {
      TICKET_BACKUP_LOG: logFile,
    });
    assert.notEqual(b.status, 0);
    assert.match(readFileSync(logFile, "utf8"), /ERROR/);

    const logFile2 = join(tmp, "backup2.log");
    const b2 = runBash(backupScript, ["--unknown-flag"], {
      TICKET_BACKUP_LOG: logFile2,
    });
    assert.notEqual(b2.status, 0);
    assert.match(readFileSync(logFile2, "utf8"), /ERROR/);
  });
});

test("返工4: 同一秒重复备份追加 -1、-2 不覆盖且清理规则识别后缀名", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const fakeBin = join(tmp, "bin");
    const logFile = join(tmp, "backup.log");
    seedTickets(src);
    mkdirSync(fakeBin, { recursive: true });
    const fakeDate = join(fakeBin, "date");
    writeFileSync(
      fakeDate,
      `#!/usr/bin/env bash
if [ "\${1:-}" = "+%Y%m%d-%H%M%S" ]; then
  echo "20261230-034000"
else
  exec /bin/date "$@"
fi
`,
      "utf8",
    );
    chmodSync(fakeDate, 0o755);

    const env = { PATH: `${fakeBin}:${process.env.PATH}`, TICKET_BACKUP_LOG: logFile };
    assert.equal(runBash(backupScript, ["--source", src, "--dest", backups], env).status, 0);
    writeFileSync(join(src, "tk_4.json"), '{"id":"tk_4"}\n', "utf8");
    assert.equal(runBash(backupScript, ["--source", src, "--dest", backups], env).status, 0);
    writeFileSync(join(src, "tk_5.json"), '{"id":"tk_5"}\n', "utf8");
    assert.equal(runBash(backupScript, ["--source", src, "--dest", backups], env).status, 0);

    const names = readdirSync(backups).sort();
    assert.deepEqual(names, [
      "tickets-20261230-034000-1.tar.gz",
      "tickets-20261230-034000-2.tar.gz",
      "tickets-20261230-034000.tar.gz",
    ]);
    const h0 = sha256(join(backups, "tickets-20261230-034000.tar.gz"));
    const h1 = sha256(join(backups, "tickets-20261230-034000-1.tar.gz"));
    const h2 = sha256(join(backups, "tickets-20261230-034000-2.tar.gz"));
    assert.notEqual(h0, h1);
    assert.notEqual(h1, h2);

    const oldSuffixed = join(backups, "tickets-20261220-034000-1.tar.gz");
    const oldSuffixed2 = join(backups, "tickets-20261220-034000-12.tar.gz");
    const recentSuffixed = join(backups, "tickets-20261224-034000-1.tar.gz");
    const nonMatching = join(backups, "tickets-20261220-034000-extra.tar.gz");
    for (const f of [oldSuffixed, oldSuffixed2, recentSuffixed, nonMatching]) {
      writeFileSync(f, "x", "utf8");
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const eightDaysAgo = new Date((nowSec - 8 * 86400 - 60) * 1000);
    const sixDaysAgo = new Date((nowSec - 6 * 86400) * 1000);
    utimesSync(oldSuffixed, eightDaysAgo, eightDaysAgo);
    utimesSync(oldSuffixed2, eightDaysAgo, eightDaysAgo);
    utimesSync(nonMatching, eightDaysAgo, eightDaysAgo);
    utimesSync(recentSuffixed, sixDaysAgo, sixDaysAgo);

    assert.equal(runBash(backupScript, ["--source", src, "--dest", backups, "--keep-days", "7"], env).status, 0);
    assert.equal(existsSync(oldSuffixed), false);
    assert.equal(existsSync(oldSuffixed2), false);
    assert.equal(existsSync(recentSuffixed), true);
    assert.equal(existsSync(nonMatching), true);
  });
});

test("返工5: 源目录含反斜杠或换行文件名时备份直接拒绝并指出文件名", () => {
  withTempDir((tmp) => {
    for (const badName of ["bad\\name.json", "bad\nname.json"]) {
      const src = join(tmp, badName.includes("\\") ? "src-bs" : "src-nl");
      const backups = join(tmp, badName.includes("\\") ? "bak-bs" : "bak-nl");
      const logFile = join(tmp, badName.includes("\\") ? "bs.log" : "nl.log");
      seedTickets(src);
      writeFileSync(join(src, badName), '{"ok":true}\n', "utf8");

      const b = runBash(backupScript, ["--source", src, "--dest", backups], {
        TICKET_BACKUP_LOG: logFile,
      });
      assert.notEqual(b.status, 0);
      assert.ok(
        b.stderr.includes(badName) || b.stderr.includes("bad"),
        `expected stderr to mention filename, got: ${b.stderr}`,
      );
      assert.equal(existsSync(backups) ? readdirSync(backups).length : 0, 0);
      assert.match(readFileSync(logFile, "utf8"), /ERROR/);
    }
  });
});

test("返工6: --dest 是悬空符号链接时恢复给出明确错误", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const dest = join(tmp, "dangling-dest");
    seedTickets(src);
    const archivePath = createValidArchive(tmp, src, backups);

    symlinkSync(join(tmp, "does-not-exist"), dest);
    assert.equal(lstatSync(dest).isSymbolicLink(), true);

    const r = runBash(restoreScript, ["--source", archivePath, "--dest", dest]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /symlink|符号链接/i);
    assert.equal(lstatSync(dest).isSymbolicLink(), true);
  });
});

test("返工7: JSON 校验第一次失败、第二次成功时备份通过（重试机制生效）", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const fakeBin = join(tmp, "bin");
    const counterFile = join(tmp, "cp-count");
    const logFile = join(tmp, "backup.log");
    seedTickets(src);
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(counterFile, "0", "utf8");

    const fakeCp = join(fakeBin, "cp");
    writeFileSync(
      fakeCp,
      `#!/usr/bin/env bash
count=$(cat "${counterFile}")
count=$((count + 1))
echo "$count" > "${counterFile}"
/bin/cp "$@"
if [ "$count" -eq 1 ]; then
  dest="\${@: -1}"
  echo "{broken" > "$dest/tk_1.json"
fi
`,
      "utf8",
    );
    chmodSync(fakeCp, 0o755);

    const b = runBash(backupScript, ["--source", src, "--dest", backups], {
      PATH: `${fakeBin}:${process.env.PATH}`,
      TICKET_BACKUP_LOG: logFile,
    });
    assert.equal(b.status, 0, b.stderr || b.stdout);
    assert.equal(readFileSync(counterFile, "utf8").trim(), "2");
    assert.equal(readdirSync(backups).filter((f) => f.endsWith(".tar.gz")).length, 1);
  });
});

test("返工7: 假 tar 产出坏包时备份因打包后重新核对而失败且不留下产物", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const fakeBin = join(tmp, "bin");
    const logFile = join(tmp, "backup.log");
    seedTickets(src);
    mkdirSync(fakeBin, { recursive: true });

    const realTar = spawnSync("which", ["tar"], { encoding: "utf8" }).stdout.trim();
    const fakeTar = join(fakeBin, "tar");
    writeFileSync(
      fakeTar,
      `#!/usr/bin/env bash
if [ "\${1:-}" = "-czf" ]; then
  out="$2"
  "${realTar}" "$@"
  python3 - "$out" <<'PY'
import sys
p = sys.argv[1]
data = bytearray(open(p, "rb").read())
data[len(data)//2] ^= 0xff
open(p, "wb").write(data)
PY
  exit 0
fi
exec "${realTar}" "$@"
`,
      "utf8",
    );
    chmodSync(fakeTar, 0o755);

    const b = runBash(backupScript, ["--source", src, "--dest", backups], {
      PATH: `${fakeBin}:${process.env.PATH}`,
      TICKET_BACKUP_LOG: logFile,
    });
    assert.notEqual(b.status, 0);
    assert.deepEqual(readdirSync(backups), []);
    assert.match(readFileSync(logFile, "utf8"), /ERROR/);
  });
});

test("对抗: 同秒并发 5 个备份进程全部成功且生成 5 个不同文件", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const fakeBin = join(tmp, "bin");
    const logFile = join(tmp, "backup.log");
    seedTickets(src);
    mkdirSync(fakeBin, { recursive: true });
    const fakeDate = join(fakeBin, "date");
    writeFileSync(
      fakeDate,
      `#!/usr/bin/env bash
if [ "\${1:-}" = "+%Y%m%d-%H%M%S" ]; then
  echo "20261230-120000"
else
  exec /bin/date "$@"
fi
`,
      "utf8",
    );
    chmodSync(fakeDate, 0o755);

    const runner = join(tmp, "run-conc.mjs");
    writeFileSync(
      runner,
      `import { spawn } from "node:child_process";
const script = process.argv[2];
const src = process.argv[3];
const dest = process.argv[4];
const results = await Promise.all(
  Array.from({ length: 5 }, () =>
    new Promise((resolve) => {
      const p = spawn("bash", [script, "--source", src, "--dest", dest], { stdio: "ignore" });
      p.on("close", (code) => resolve(code));
    })
  )
);
if (results.some((c) => c !== 0)) {
  console.error("codes:", results);
  process.exit(1);
}
`,
      "utf8",
    );

    const res = spawnSync(process.execPath, [runner, backupScript, src, backups], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, TICKET_BACKUP_LOG: logFile },
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.deepEqual(readdirSync(backups).sort(), [
      "tickets-20261230-120000-1.tar.gz",
      "tickets-20261230-120000-2.tar.gz",
      "tickets-20261230-120000-3.tar.gz",
      "tickets-20261230-120000-4.tar.gz",
      "tickets-20261230-120000.tar.gz",
    ]);
  });
});

test("对抗: 空源目录可正常备份与恢复", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "empty-tickets");
    const backups = join(tmp, "backups");
    const dest = join(tmp, "restored");
    mkdirSync(src, { recursive: true });

    const b = runBash(backupScript, ["--source", src, "--dest", backups], {
      TICKET_BACKUP_LOG: join(tmp, "backup.log"),
    });
    assert.equal(b.status, 0, b.stderr || b.stdout);
    const archivePath = join(backups, readdirSync(backups).find((f) => f.endsWith(".tar.gz")));

    const r = runBash(restoreScript, ["--source", archivePath, "--dest", dest]);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.equal(existsSync(dest), true);
    assert.deepEqual(readdirSync(dest), []);
    assert.equal(statSync(dest).mode & 0o777, 0o700);
  });
});

test("对抗: 恢复拒绝 ./../ 形式的路径遍历条目", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "rd-src");
    const dest = join(tmp, "rd-dest");
    mkdirSync(join(src, "a"), { recursive: true });
    writeFileSync(join(src, "evil.txt"), "x", "utf8");
    const archivePath = join(tmp, "rd.tar.gz");
    const c = spawnSync("tar", ["-P", "-czf", archivePath, "-C", join(src, "a"), "./../evil.txt"], {
      encoding: "utf8",
    });
    assert.equal(c.status, 0, c.stderr);

    const r = runBash(restoreScript, ["--source", archivePath, "--dest", dest]);
    assert.notEqual(r.status, 0);
    assert.equal(existsSync(dest), false);
  });
});

test("对抗: 打包后复核在压缩包完好但文件内容与 MANIFEST 不一致时失败", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const fakeBin = join(tmp, "bin");
    const logFile = join(tmp, "backup.log");
    seedTickets(src);
    mkdirSync(fakeBin, { recursive: true });

    const realTar = spawnSync("which", ["tar"], { encoding: "utf8" }).stdout.trim();
    const fakeTar = join(fakeBin, "tar");
    writeFileSync(
      fakeTar,
      `#!/usr/bin/env bash
if [ "\${1:-}" = "-xzf" ]; then
  "${realTar}" "$@"
  echo '{"id":"tk_1","no":"T-0001","text":"tampered"}' > "$4/data/tk_1.json"
  exit 0
fi
exec "${realTar}" "$@"
`,
      "utf8",
    );
    chmodSync(fakeTar, 0o755);

    const b = runBash(backupScript, ["--source", src, "--dest", backups], {
      PATH: `${fakeBin}:${process.env.PATH}`,
      TICKET_BACKUP_LOG: logFile,
    });
    assert.notEqual(b.status, 0);
    assert.deepEqual(readdirSync(backups), []);
    assert.match(readFileSync(logFile, "utf8"), /ERROR/);
  });
});

test("返工8: DEST 为只读空目录(0500)时恢复非 0 且 DEST 保持空目录和原权限 0500", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const parent = join(tmp, "parent");
    const dest = join(parent, "dest");
    seedTickets(src);
    const archivePath = createValidArchive(tmp, src, backups);

    mkdirSync(parent, { recursive: true });
    mkdirSync(dest, { mode: 0o500 });
    chmodSync(dest, 0o500);
    try {
      const r = runBash(restoreScript, ["--source", archivePath, "--dest", dest]);
      assert.notEqual(r.status, 0);
      assert.equal(existsSync(dest), true);
      assert.equal(statSync(dest).mode & 0o777, 0o500);
      assert.deepEqual(readdirSync(dest), []);
      assert.deepEqual(readdirSync(parent), ["dest"]);
    } finally {
      chmodSync(dest, 0o700);
    }
  });
});

test("返工8: DEST 父目录不可写时恢复非 0 且 DEST 保持原样不留半成品", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const parentAbsent = join(tmp, "ro-parent-absent");
    const destAbsent = join(parentAbsent, "dest");
    const parentEmpty = join(tmp, "ro-parent-empty");
    const destEmpty = join(parentEmpty, "dest");
    seedTickets(src);
    const archivePath = createValidArchive(tmp, src, backups);

    mkdirSync(parentAbsent, { recursive: true });
    chmodSync(parentAbsent, 0o500);
    try {
      const r1 = runBash(restoreScript, ["--source", archivePath, "--dest", destAbsent]);
      assert.notEqual(r1.status, 0);
      assert.equal(existsSync(destAbsent), false);
      assert.deepEqual(readdirSync(parentAbsent), []);
    } finally {
      chmodSync(parentAbsent, 0o700);
    }

    mkdirSync(destEmpty, { recursive: true });
    chmodSync(destEmpty, 0o755);
    chmodSync(parentEmpty, 0o500);
    try {
      const r2 = runBash(restoreScript, ["--source", archivePath, "--dest", destEmpty]);
      assert.notEqual(r2.status, 0);
      assert.equal(existsSync(destEmpty), true);
      assert.equal(statSync(destEmpty).mode & 0o777, 0o755);
      assert.deepEqual(readdirSync(destEmpty), []);
      assert.deepEqual(readdirSync(parentEmpty), ["dest"]);
    } finally {
      chmodSync(parentEmpty, 0o700);
    }
  });
});

test("返工8: 中途 mv 失败时恢复非 0 且 DEST 保持原样不留半成品目录", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const fakeBin = join(tmp, "bin");
    seedTickets(src);
    const archivePath = createValidArchive(tmp, src, backups);

    mkdirSync(fakeBin, { recursive: true });
    const fakeMv = join(fakeBin, "mv");
    writeFileSync(
      fakeMv,
      `#!/usr/bin/env bash
echo "simulated mv failure" >&2
exit 1
`,
      "utf8",
    );
    chmodSync(fakeMv, 0o755);
    const env = { PATH: `${fakeBin}:${process.env.PATH}` };

    const parentAbsent = join(tmp, "mv-parent-absent");
    const destAbsent = join(parentAbsent, "dest");
    mkdirSync(parentAbsent, { recursive: true });
    const r1 = runBash(restoreScript, ["--source", archivePath, "--dest", destAbsent], env);
    assert.notEqual(r1.status, 0);
    assert.equal(existsSync(destAbsent), false);
    assert.deepEqual(readdirSync(parentAbsent), []);

    const parentEmpty = join(tmp, "mv-parent-empty");
    const destEmpty = join(parentEmpty, "dest");
    mkdirSync(destEmpty, { recursive: true });
    chmodSync(destEmpty, 0o755);
    const r2 = runBash(restoreScript, ["--source", archivePath, "--dest", destEmpty], env);
    assert.notEqual(r2.status, 0);
    assert.equal(existsSync(destEmpty), true);
    assert.equal(statSync(destEmpty).mode & 0o777, 0o755);
    assert.deepEqual(readdirSync(destEmpty), []);
    assert.deepEqual(readdirSync(parentEmpty), ["dest"]);
  });
});

test("返工8: 父目录名含反斜杠且 --source 带尾斜杠时备份成功", () => {
  withTempDir((tmp) => {
    const parentWithBackslash = join(tmp, "dir\\with-bs");
    const src = join(parentWithBackslash, "tickets");
    const backups = join(tmp, "backups");
    const dest = join(tmp, "restored");
    const logFile = join(tmp, "backup.log");
    const files = seedTickets(src);

    const b = runBash(backupScript, ["--source", `${src}/`, "--dest", backups], {
      TICKET_BACKUP_LOG: logFile,
    });
    assert.equal(b.status, 0, b.stderr || b.stdout);
    const archivePath = join(backups, readdirSync(backups).find((f) => f.endsWith(".tar.gz")));

    const r = runBash(restoreScript, ["--source", archivePath, "--dest", dest]);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.deepEqual(readdirSync(dest).sort(), Object.keys(files).sort());
  });
});

test("对抗: cp 暂存期间收到 SIGTERM 时不残留 .tickets-restore-* 目录", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const parent = join(tmp, "sigterm-parent");
    const dest = join(parent, "dest");
    const fakeBin = join(tmp, "bin");
    seedTickets(src);
    const archivePath = createValidArchive(tmp, src, backups);

    mkdirSync(parent, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    const fakeCp = join(fakeBin, "cp");
    writeFileSync(
      fakeCp,
      `#!/usr/bin/env bash
/bin/cp "$@"
kill -TERM "$PPID"
sleep 1
`,
      "utf8",
    );
    chmodSync(fakeCp, 0o755);

    const r = runBash(restoreScript, ["--source", archivePath, "--dest", dest], {
      PATH: `${fakeBin}:${process.env.PATH}`,
    });
    assert.equal(r.signal, "SIGTERM");
    assert.deepEqual(readdirSync(parent), []);
  });
});

test("对抗: 空目标目录在校验后 rmdir 前被写入时恢复非 0 且原文件不变不留暂存目录", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const parent = join(tmp, "race-parent");
    const dest = join(parent, "dest");
    const fakeBin = join(tmp, "bin");
    seedTickets(src);
    const archivePath = createValidArchive(tmp, src, backups);

    mkdirSync(dest, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    const fakeRmdir = join(fakeBin, "rmdir");
    writeFileSync(
      fakeRmdir,
      `#!/usr/bin/env bash
echo '{"concurrent":true}' > "${dest}/concurrent.json"
exec /bin/rmdir "$@"
`,
      "utf8",
    );
    chmodSync(fakeRmdir, 0o755);

    const r = runBash(restoreScript, ["--source", archivePath, "--dest", dest], {
      PATH: `${fakeBin}:${process.env.PATH}`,
    });
    assert.notEqual(r.status, 0);
    assert.deepEqual(readdirSync(parent), ["dest"]);
    assert.deepEqual(readdirSync(dest), ["concurrent.json"]);
    assert.equal(readFileSync(join(dest, "concurrent.json"), "utf8"), '{"concurrent":true}\n');
  });
});

test("返工9: mv 前一刻目标被创建并写入 live.json 时恢复非 0 且清理暂存目录", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const parent = join(tmp, "mv-race-parent");
    const dest = join(parent, "dest");
    const fakeBin = join(tmp, "bin");
    seedTickets(src);
    const archivePath = createValidArchive(tmp, src, backups);

    mkdirSync(parent, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    const realMv = spawnSync("which", ["mv"], { encoding: "utf8" }).stdout.trim();
    const fakeMv = join(fakeBin, "mv");
    writeFileSync(
      fakeMv,
      `#!/usr/bin/env bash
mkdir -p "${dest}"
echo '{"live":true}' > "${dest}/live.json"
exec "${realMv}" "$@"
`,
      "utf8",
    );
    chmodSync(fakeMv, 0o755);

    const r = runBash(restoreScript, ["--source", archivePath, "--dest", dest], {
      PATH: `${fakeBin}:${process.env.PATH}`,
    });
    assert.notEqual(r.status, 0);
    assert.deepEqual(readdirSync(parent), ["dest"]);
    assert.deepEqual(readdirSync(dest), ["live.json"]);
    assert.equal(readFileSync(join(dest, "live.json"), "utf8"), '{"live":true}\n');
  });
});

test("对抗: mv 前一刻目标被创建为普通文件时恢复非 0 且保留文件并清理暂存目录", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const parent = join(tmp, "mv-file-race-parent");
    const dest = join(parent, "dest");
    const fakeBin = join(tmp, "bin");
    seedTickets(src);
    const archivePath = createValidArchive(tmp, src, backups);

    mkdirSync(parent, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    const realMv = spawnSync("which", ["mv"], { encoding: "utf8" }).stdout.trim();
    const fakeMv = join(fakeBin, "mv");
    writeFileSync(
      fakeMv,
      `#!/usr/bin/env bash
printf "keep-me\\n" > "${dest}"
exec "${realMv}" "$@"
`,
      "utf8",
    );
    chmodSync(fakeMv, 0o755);

    const r = runBash(restoreScript, ["--source", archivePath, "--dest", dest], {
      PATH: `${fakeBin}:${process.env.PATH}`,
    });
    assert.notEqual(r.status, 0);
    assert.deepEqual(readdirSync(parent), ["dest"]);
    assert.equal(readFileSync(dest, "utf8"), "keep-me\n");
  });
});

test("对抗: mv 前一刻目标被创建为指向目录的符号链接时恢复非 0 且不写入目标并清理暂存目录", () => {
  withTempDir((tmp) => {
    const src = join(tmp, "tickets");
    const backups = join(tmp, "backups");
    const parent = join(tmp, "mv-symlink-race-parent");
    const liveDir = join(tmp, "real-live");
    const dest = join(parent, "dest");
    const fakeBin = join(tmp, "bin");
    seedTickets(src);
    const archivePath = createValidArchive(tmp, src, backups);

    mkdirSync(parent, { recursive: true });
    mkdirSync(liveDir, { recursive: true });
    writeFileSync(join(liveDir, "live.json"), '{"real":true}\n', "utf8");
    mkdirSync(fakeBin, { recursive: true });
    const realMv = spawnSync("which", ["mv"], { encoding: "utf8" }).stdout.trim();
    const fakeMv = join(fakeBin, "mv");
    writeFileSync(
      fakeMv,
      `#!/usr/bin/env bash
ln -s "${liveDir}" "${dest}"
exec "${realMv}" "$@"
`,
      "utf8",
    );
    chmodSync(fakeMv, 0o755);

    const r = runBash(restoreScript, ["--source", archivePath, "--dest", dest], {
      PATH: `${fakeBin}:${process.env.PATH}`,
    });
    assert.notEqual(r.status, 0);
    assert.deepEqual(readdirSync(parent), ["dest"]);
    assert.deepEqual(readdirSync(liveDir), ["live.json"]);
    assert.equal(readFileSync(join(liveDir, "live.json"), "utf8"), '{"real":true}\n');
  });
});

const updateScript = join(root, "scripts/deploy/ticket-bot/update-bot.sh");

function setupUpdateFixture(tmp, opts = {}) {
  const source = join(tmp, "source");
  const target = join(tmp, "target");
  const tickets = opts.ticketsDir ?? join(tmp, "tickets");
  const fakeBin = join(tmp, "fake-bin");
  const pm2Log = join(tmp, "pm2.log");
  const npmLog = join(tmp, "npm.log");
  const pm2State = join(tmp, "pm2-state.json");

  mkdirSync(join(source, "src"), { recursive: true });
  mkdirSync(join(source, "node_modules", "leftover"), { recursive: true });
  mkdirSync(join(source, "test"), { recursive: true });
  writeFileSync(join(source, "package.json"), '{"name":"fake-bot"}\n', "utf8");
  writeFileSync(join(source, "package-lock.json"), '{"lockfileVersion":3}\n', "utf8");
  writeFileSync(join(source, "VERSION"), "v2\n", "utf8");
  writeFileSync(join(source, "src", "main.ts"), "export const v = 2;\n", "utf8");
  writeFileSync(join(source, ".env"), "SOURCE_ENV=SHOULD_NOT_COPY\n", "utf8");
  writeFileSync(join(source, ".env.local"), "SOURCE_LOCAL=NO\n", "utf8");
  writeFileSync(join(source, "node_modules", "leftover", "index.js"), "bad\n", "utf8");
  writeFileSync(join(source, "test", "dummy.test.ts"), "test\n", "utf8");

  mkdirSync(join(target, "src"), { recursive: true });
  writeFileSync(join(target, "VERSION"), "v1\n", "utf8");
  writeFileSync(join(target, "src", "main.ts"), "export const v = 1;\n", "utf8");
  writeFileSync(join(target, ".env"), "BOT_SECRET=TARGET_KEEP\n", "utf8");
  writeFileSync(join(target, ".env.bridge"), "BRIDGE_KEEP=1\n", "utf8");

  mkdirSync(tickets, { recursive: true });
  if (opts.ticket) {
    writeFileSync(join(tickets, "tk_1.json"), JSON.stringify(opts.ticket), "utf8");
  }

  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(pm2State, JSON.stringify({ status: "online", restarts: 0, restartCount: 0 }), "utf8");

  const failFirstStart = opts.failFirstStart ? "1" : "0";
  const injectBuildingOnStop = opts.injectBuildingOnStop ? "1" : "0";
  const fakePm2 = join(fakeBin, "pm2");
  writeFileSync(
    fakePm2,
    `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${pm2Log}"
cmd="\${1:-}"
case "$cmd" in
  stop)
    if [ "${injectBuildingOnStop}" = "1" ]; then
      printf '%s\n' '{"id":"tk_new","no":"T-0099","state":"building"}' > "${tickets}/tk_new.json"
    fi
    node -e 'const fs=require("fs");const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));s.status="stopped";fs.writeFileSync(process.argv[1],JSON.stringify(s));' "${pm2State}"
    ;;
  restart)
    restart_rc="$(node -e '
      const fs=require("fs");
      const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
      s.restartCount=(s.restartCount||0)+1;
      if (process.argv[2]==="1" && s.restartCount===1) {
        s.status="errored";
        fs.writeFileSync(process.argv[1],JSON.stringify(s));
        console.log("0");
      } else {
        s.status="online";
        fs.writeFileSync(process.argv[1],JSON.stringify(s));
        console.log("0");
      }
    ' "${pm2State}" "${failFirstStart}")"
    exit "$restart_rc"
    ;;
  jlist)
    node -e '
      const fs=require("fs");
      const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
      console.log(JSON.stringify([{name:process.argv[2],pm2_env:{status:s.status,restart_time:s.restarts}}]));
    ' "${pm2State}" "${opts.pm2Name ?? "dilee-ticket-bot"}"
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

  const fakeNpm = join(fakeBin, "npm");
  writeFileSync(
    fakeNpm,
    `#!/usr/bin/env bash
set -euo pipefail
echo "$PWD :: $*" >> "${npmLog}"
if [ "\${1:-}" = "ci" ]; then
  mkdir -p node_modules
  echo "installed-by-npm-ci" > node_modules/.marker
fi
`,
    "utf8",
  );
  chmodSync(fakeNpm, 0o755);

  return {
    source,
    target,
    tickets,
    fakeBin,
    pm2Log,
    npmLog,
    env: {
      PATH: `${fakeBin}:${process.env.PATH}`,
      UPDATE_BOT_HEALTH_WAIT_SEC: "1",
      UPDATE_BOT_POLL_SEC: "0.1",
    },
  };
}

test("用例5: 有 building 工单时更新非 0 且旧版未停", () => {
  withTempDir((tmp) => {
    const f = setupUpdateFixture(tmp, {
      ticket: { id: "tk_1", no: "T-0001", state: "building" },
    });
    const r = runBash(
      updateScript,
      ["--source", f.source, "--target", f.target, "--tickets", f.tickets, "--pm2-name", "dilee-ticket-bot"],
      f.env,
    );
    assert.notEqual(r.status, 0);
    assert.equal(existsSync(f.pm2Log), false);
    assert.equal(readFileSync(join(f.target, "VERSION"), "utf8"), "v1\n");
  });
});

test("用例6: 新版启动失败时旧版回到原位并重新启动", () => {
  withTempDir((tmp) => {
    const f = setupUpdateFixture(tmp, {
      ticket: { id: "tk_1", no: "T-0001", state: "done" },
      failFirstStart: true,
    });
    const r = runBash(
      updateScript,
      ["--source", f.source, "--target", f.target, "--tickets", f.tickets, "--pm2-name", "dilee-ticket-bot"],
      f.env,
    );
    assert.notEqual(r.status, 0);
    assert.equal(readFileSync(join(f.target, "VERSION"), "utf8"), "v1\n");
    const log = readFileSync(f.pm2Log, "utf8");
    const restarts = log.split("\n").filter((l) => l.startsWith("restart ")).length;
    assert.ok(restarts >= 2, `expected rollback restart, pm2 log:\n${log}`);
    assert.doesNotMatch(log, /DELETE_CALLED/);
  });
});

test("用例7: 更新成功时保留目标 .env*、不复制源目录 node_modules/.env*/test、运行 npm ci 且存在 .previous", () => {
  withTempDir((tmp) => {
    const f = setupUpdateFixture(tmp, {
      ticket: { id: "tk_1", no: "T-0001", state: "gated", deploy: { ok: false } },
    });
    const r = runBash(
      updateScript,
      ["--source", f.source, "--target", f.target, "--tickets", f.tickets, "--pm2-name", "dilee-ticket-bot"],
      f.env,
    );
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.equal(readFileSync(join(f.target, "VERSION"), "utf8"), "v2\n");
    assert.equal(readFileSync(join(f.target, ".env"), "utf8"), "BOT_SECRET=TARGET_KEEP\n");
    assert.equal(readFileSync(join(f.target, ".env.bridge"), "utf8"), "BRIDGE_KEEP=1\n");
    assert.equal(existsSync(join(f.target, ".env.local")), false);
    assert.equal(existsSync(join(f.target, "node_modules", "leftover")), false);
    assert.equal(existsSync(join(f.target, "node_modules", ".marker")), true);
    assert.equal(existsSync(join(f.target, "test")), false);
    assert.equal(readFileSync(join(`${f.target}.previous`, "VERSION"), "utf8"), "v1\n");

    const npmLog = readFileSync(f.npmLog, "utf8");
    assert.match(npmLog, /:: ci$/m);
    assert.match(npmLog, /:: run typecheck$/m);

    const pm2Log = readFileSync(f.pm2Log, "utf8");
    assert.match(pm2Log, /stop dilee-ticket-bot/);
    assert.match(pm2Log, /restart dilee-ticket-bot --update-env/);
    assert.doesNotMatch(pm2Log, /DELETE_CALLED/);
  });
});

test("用例8: 停机后出现新占用时放弃切换并重启旧版", () => {
  withTempDir((tmp) => {
    const f = setupUpdateFixture(tmp, {
      ticket: { id: "tk_1", no: "T-0001", state: "done" },
      injectBuildingOnStop: true,
    });
    const r = runBash(
      updateScript,
      ["--source", f.source, "--target", f.target, "--tickets", f.tickets, "--pm2-name", "dilee-ticket-bot"],
      f.env,
    );
    assert.notEqual(r.status, 0);
    assert.equal(readFileSync(join(f.target, "VERSION"), "utf8"), "v1\n");
    const pm2Log = readFileSync(f.pm2Log, "utf8");
    assert.match(pm2Log, /stop dilee-ticket-bot/);
    assert.match(pm2Log, /restart dilee-ticket-bot --update-env/);
    assert.doesNotMatch(pm2Log, /DELETE_CALLED/);
  });
});

test("更新拒绝损坏的工单 JSON 文件且不停止旧版", () => {
  withTempDir((tmp) => {
    const f = setupUpdateFixture(tmp);
    writeFileSync(join(f.tickets, "tk_bad.json"), "{broken json", "utf8");
    const r = runBash(
      updateScript,
      ["--source", f.source, "--target", f.target, "--tickets", f.tickets, "--pm2-name", "dilee-ticket-bot"],
      f.env,
    );
    assert.notEqual(r.status, 0);
    assert.equal(existsSync(f.pm2Log), false);
    assert.equal(readFileSync(join(f.target, "VERSION"), "utf8"), "v1\n");
  });
});

test("更新拒绝位于目标目录内的 --tickets 目录", () => {
  withTempDir((tmp) => {
    const innerTickets = join(tmp, "target", "tickets");
    const f = setupUpdateFixture(tmp, { ticketsDir: innerTickets });
    const r = runBash(
      updateScript,
      ["--source", f.source, "--target", f.target, "--tickets", f.tickets, "--pm2-name", "dilee-ticket-bot"],
      f.env,
    );
    assert.notEqual(r.status, 0);
    assert.equal(existsSync(f.pm2Log), false);
  });
});

function writePidWrapper(dir) {
  const wrapper = join(dir, "run-with-pid.sh");
  writeFileSync(
    wrapper,
    `#!/usr/bin/env bash
set -euo pipefail
pid_file="$1"
shift
echo "$$" > "$pid_file"
exec bash "$@"
`,
    "utf8",
  );
  chmodSync(wrapper, 0o755);
  return wrapper;
}

function writePidFileKillHelper(dir, pidFile, expectedScript) {
  const helper = join(dir, "kill-update.mjs");
  writeFileSync(
    helper,
    `import { readFileSync } from "node:fs";
const sig = process.argv[2] || "SIGTERM";
const pidFile = ${JSON.stringify(pidFile)};
const expectedScript = ${JSON.stringify(expectedScript)};
const rawPid = readFileSync(pidFile, "utf8").trim();
if (!/^\\d+$/.test(rawPid)) process.exit(1);
const pid = Number(rawPid);
if (!Number.isSafeInteger(pid) || pid <= 1) process.exit(1);
const cmdline = readFileSync("/proc/" + pid + "/cmdline", "utf8");
const parts = cmdline.split("\\0");
if (parts[1] !== expectedScript) process.exit(1);
process.kill(pid, sig);
`,
    "utf8",
  );
  return helper;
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

for (const point of [
  "stop",
  "first-mv",
  "second-mv",
  "restart",
  "health-wait",
  "during-rollback",
]) {
  test(`返工1: ${point} 期间收到 SIGTERM 时旧版在原位、pm2 online、无残留暂存目录且退出非 0`, () => {
    withTempDir((tmp) => {
      const f = setupUpdateFixture(tmp, {
        ticket: { id: "tk_1", no: "T-0001", state: "done" },
        failFirstStart: point === "during-rollback",
      });
      const pm2State = join(tmp, "pm2-state.json");
      const pidFile = join(tmp, "update.pid");
      const pidWrapper = writePidWrapper(tmp);
      const killHelper = writePidFileKillHelper(tmp, pidFile, updateScript);
      const firedFile = join(tmp, "term-fired");
      const realMv = spawnSync("which", ["mv"], { encoding: "utf8" }).stdout.trim();

      const fakePm2 = join(f.fakeBin, "pm2");
      writeFileSync(
        fakePm2,
        `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${f.pm2Log}"
cmd="\${1:-}"
case "$cmd" in
  stop)
    node -e 'const fs=require("fs");const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));s.status="stopped";fs.writeFileSync(process.argv[1],JSON.stringify(s));' "${pm2State}"
    if [ "${point}" = "stop" ] && [ ! -e "${firedFile}" ]; then
      touch "${firedFile}"
      node "${killHelper}" SIGTERM || true
    fi
    ;;
  restart)
    count="$(node -e '
      const fs=require("fs");
      const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
      s.restartCount=(s.restartCount||0)+1;
      if (process.argv[2]==="during-rollback" && s.restartCount===1) {
        s.status="errored";
      } else {
        s.status="online";
      }
      fs.writeFileSync(process.argv[1],JSON.stringify(s));
      console.log(s.restartCount);
    ' "${pm2State}" "${point}")"
    if [ "${point}" = "restart" ] && [ "$count" -eq 1 ] && [ ! -e "${firedFile}" ]; then
      touch "${firedFile}"
      node "${killHelper}" SIGTERM || true
    fi
    if [ "${point}" = "during-rollback" ] && [ "$count" -eq 2 ] && [ ! -e "${firedFile}" ]; then
      touch "${firedFile}"
      node "${killHelper}" SIGTERM || true
    fi
    ;;
  jlist)
    if [ "${point}" = "health-wait" ] && [ ! -e "${firedFile}" ]; then
      restarts="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).restartCount||0)' "${pm2State}")"
      if [ "$restarts" -ge 1 ]; then
        touch "${firedFile}"
        node "${killHelper}" SIGTERM || true
      fi
    fi
    node -e '
      const fs=require("fs");
      const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
      console.log(JSON.stringify([{name:"dilee-ticket-bot",pm2_env:{status:s.status,restart_time:s.restarts}}]));
    ' "${pm2State}"
    ;;
  delete)
    echo "DELETE_CALLED" >> "${f.pm2Log}"
    exit 99
    ;;
esac
`,
        "utf8",
      );
      chmodSync(fakePm2, 0o755);

      const fakeMv = join(f.fakeBin, "mv");
      writeFileSync(
        fakeMv,
        `#!/usr/bin/env bash
set -euo pipefail
src="\${1:-}"
dst="\${2:-}"
"${realMv}" "$@"
if [ "${point}" = "first-mv" ] && [ "$src" = "${f.target}" ] && [ "$dst" = "${f.target}.previous" ] && [ ! -e "${firedFile}" ]; then
  touch "${firedFile}"
  node "${killHelper}" SIGTERM || true
fi
if [ "${point}" = "second-mv" ] && [ "$dst" = "${f.target}" ] && [[ "$src" == "${f.target}.new-"* ]] && [ ! -e "${firedFile}" ]; then
  touch "${firedFile}"
  node "${killHelper}" SIGTERM || true
fi
`,
        "utf8",
      );
      chmodSync(fakeMv, 0o755);

      const r = runBash(
        pidWrapper,
        [pidFile, updateScript, "--source", f.source, "--target", f.target, "--tickets", f.tickets, "--pm2-name", "dilee-ticket-bot"],
        f.env,
      );
      assert.equal(existsSync(firedFile), true, `SIGTERM was not injected at ${point}`);
      assert.notEqual(r.status, 0, `expected non-zero exit at ${point}`);
      assert.equal(r.signal, null, `expected handled exit, not killed by ${r.signal} at ${point}`);
      assert.equal(readFileSync(join(f.target, "VERSION"), "utf8"), "v1\n", `old version not restored at ${point}`);
      const finalState = JSON.parse(readFileSync(pm2State, "utf8"));
      assert.equal(finalState.status, "online", `pm2 not online at ${point}`);
      assert.deepEqual(listLeftoverDirs(f.target), [], `leftover staging dirs at ${point}`);
      const pm2Log = readFileSync(f.pm2Log, "utf8");
      assert.doesNotMatch(pm2Log, /DELETE_CALLED/);
    });
  });
}

test("返工2: 回滚失败时 stderr 输出人工处理提示、目录位置与恢复命令且退出码为 3", () => {
  withTempDir((tmp) => {
    const f = setupUpdateFixture(tmp, {
      ticket: { id: "tk_1", no: "T-0001", state: "done" },
      failFirstStart: true,
    });
    const pm2State = join(tmp, "pm2-state.json");
    const fakePm2 = join(f.fakeBin, "pm2");
    writeFileSync(
      fakePm2,
      `#!/usr/bin/env bash
set -euo pipefail
case "\${1:-}" in
  stop)
    node -e 'const fs=require("fs");const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));s.status="stopped";fs.writeFileSync(process.argv[1],JSON.stringify(s));' "${pm2State}"
    ;;
  restart)
    count="$(node -e '
      const fs=require("fs");
      const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
      s.restartCount=(s.restartCount||0)+1;
      s.status="errored";
      fs.writeFileSync(process.argv[1],JSON.stringify(s));
      console.log(s.restartCount);
    ' "${pm2State}")"
    exit 1
    ;;
  jlist)
    node -e '
      const fs=require("fs");
      const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
      console.log(JSON.stringify([{name:"dilee-ticket-bot",pm2_env:{status:s.status,restart_time:s.restarts}}]));
    ' "${pm2State}"
    ;;
esac
`,
      "utf8",
    );
    chmodSync(fakePm2, 0o755);

    const r = runBash(
      updateScript,
      ["--source", f.source, "--target", f.target, "--tickets", f.tickets, "--pm2-name", "dilee-ticket-bot"],
      f.env,
    );
    assert.equal(r.status, 3, `expected exit 3, got ${r.status}\nstderr:\n${r.stderr}`);
    assert.match(r.stderr, /自动回滚失败，需要人工处理/);
    assert.ok(r.stderr.includes(f.target), `missing target path in stderr:\n${r.stderr}`);
    assert.ok(r.stderr.includes(`${f.target}.previous`), `missing previous path in stderr:\n${r.stderr}`);
    assert.match(r.stderr, /pm2 restart dilee-ticket-bot --update-env/);
  });
});

test("返工3: 互斥锁阻止第二个更新进程且 SIGKILL 后锁不永久残留", () => {
  withTempDir((tmp) => {
    const f = setupUpdateFixture(tmp, {
      ticket: { id: "tk_1", no: "T-0001", state: "done" },
    });
    const readyFile = join(tmp, "npm-ready");
    const releaseFile = join(tmp, "npm-release");
    const npmPidFile = join(tmp, "npm.pid");
    const fakeNpm = join(f.fakeBin, "npm");
    writeFileSync(
      fakeNpm,
      `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "ci" ]; then
  mkdir -p node_modules
  if [ "\${TEST_RELEASE:-0}" != "1" ] && [ ! -e "${releaseFile}" ]; then
    echo "$$" > "${npmPidFile}"
    touch "${readyFile}"
    waited=0
    while [ ! -e "${releaseFile}" ] && [ "$waited" -lt 200 ]; do
      sleep 0.05
      waited=$((waited + 1))
    done
  fi
fi
`,
      "utf8",
    );
    chmodSync(fakeNpm, 0o755);

    const runner = join(tmp, "lock-test.mjs");
    writeFileSync(
      runner,
      `import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
const [script, source, target, tickets, readyFile, releaseFile, npmPidFile, pm2Log, fakeNpm] = process.argv.slice(2);
const args = ["--source", source, "--target", target, "--tickets", tickets, "--pm2-name", "dilee-ticket-bot"];
const parent = dirname(target);
const base = basename(target);
const listStageDirs = () =>
  readdirSync(parent)
    .filter(
      (name) =>
        name.startsWith(base + ".new-") ||
        name.startsWith(base + ".failed-") ||
        name.startsWith(base + ".previous.bak-"),
    )
    .sort();
const matchesCmdline = (pid, expected) => {
  try {
    const cmdline = readFileSync("/proc/" + pid + "/cmdline", "utf8");
    return cmdline.split("\\0").includes(expected);
  } catch {
    return false;
  }
};
const first = spawn("bash", [script, ...args], { stdio: "ignore" });
const firstClosed = new Promise((resolve) => first.once("close", resolve));
const cleanup = async () => {
  try { writeFileSync(releaseFile, "go", "utf8"); } catch {}
  if (first.exitCode === null && first.signalCode === null && first.pid > 1 && matchesCmdline(first.pid, script)) {
    try { process.kill(first.pid, "SIGKILL"); } catch {}
  }
  await Promise.race([firstClosed, new Promise((r) => setTimeout(r, 2000))]);
  if (existsSync(npmPidFile)) {
    const raw = readFileSync(npmPidFile, "utf8").trim();
    if (/^\\d+$/.test(raw)) {
      const pid = Number(raw);
      if (Number.isSafeInteger(pid) && pid > 1 && matchesCmdline(pid, fakeNpm)) {
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
    }
  }
};
try {
  const deadline = Date.now() + 10000;
  while (!existsSync(readyFile) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30));
  }
  if (!existsSync(readyFile)) {
    console.error("first process never reached ready");
    process.exitCode = 2;
  } else {
    const stageDirsBefore = listStageDirs();
    const pm2LogBefore = existsSync(pm2Log) ? readFileSync(pm2Log, "utf8") : "";
    const second = spawnSync("bash", [script, ...args], { encoding: "utf8", timeout: 5000 });
    const stageDirsAfter = listStageDirs();
    const pm2LogAfter = existsSync(pm2Log) ? readFileSync(pm2Log, "utf8") : "";
    const pm2Delta = pm2LogAfter.slice(pm2LogBefore.length);
    const createdStageDirs = stageDirsAfter.filter((name) => !stageDirsBefore.includes(name));
    if (second.status !== 1) {
      console.error("second process expected status 1:", JSON.stringify({ status: second.status, signal: second.signal, stderr: second.stderr }));
      process.exitCode = 3;
    } else if (!second.stderr.includes("already running")) {
      console.error("second process stderr missing already running:", JSON.stringify(second.stderr));
      process.exitCode = 5;
    } else if (createdStageDirs.length > 0) {
      console.error("second process created stage dirs:", JSON.stringify(createdStageDirs));
      process.exitCode = 6;
    } else if (/^(stop|restart)\\s/m.test(pm2Delta) || /^(stop|restart)\\s/m.test(pm2LogAfter)) {
      console.error("pm2 stop or restart called while locked:", JSON.stringify({ pm2Delta, pm2LogAfter }));
      process.exitCode = 7;
    } else {
      if (first.pid > 1 && matchesCmdline(first.pid, script)) {
        process.kill(first.pid, "SIGKILL");
      }
      await firstClosed;
      const third = spawnSync("bash", [script, ...args], { encoding: "utf8", timeout: 10000, env: { ...process.env, TEST_RELEASE: "1" } });
      if (third.status !== 0) {
        console.error("third process failed after SIGKILL:", third.status, third.stderr);
        process.exitCode = 4;
      } else {
        console.log(JSON.stringify({ secondStatus: second.status, secondStderr: second.stderr, createdStageDirs, pm2Delta }));
      }
    }
  }
} finally {
  await cleanup();
}
`,
      "utf8",
    );

    const res = spawnSync(
      process.execPath,
      [runner, updateScript, f.source, f.target, f.tickets, readyFile, releaseFile, npmPidFile, f.pm2Log, fakeNpm],
      { encoding: "utf8", env: { ...process.env, ...f.env }, timeout: 25000 },
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const out = JSON.parse(res.stdout.trim());
    assert.equal(out.secondStatus, 1);
    assert.match(out.secondStderr, /already running/);
    assert.deepEqual(out.createdStageDirs, []);
    assert.doesNotMatch(out.pm2Delta, /^(stop|restart)\s/m);
    assert.equal(readFileSync(join(f.target, "VERSION"), "utf8"), "v2\n");
  });
});

test("返工4: 更新前 pm2 记录不存在或状态不是 online 时在做任何改动前拒绝", () => {
  for (const mode of ["missing", "stopped"]) {
    withTempDir((tmp) => {
      const f = setupUpdateFixture(tmp, {
        ticket: { id: "tk_1", no: "T-0001", state: "done" },
      });
      const fakePm2 = join(f.fakeBin, "pm2");
      writeFileSync(
        fakePm2,
        `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${f.pm2Log}"
if [ "\${1:-}" = "jlist" ]; then
  if [ "${mode}" = "missing" ]; then
    echo '[]'
  else
    echo '[{"name":"dilee-ticket-bot","pm2_env":{"status":"stopped","restart_time":0}}]'
  fi
  exit 0
fi
exit 99
`,
        "utf8",
      );
      chmodSync(fakePm2, 0o755);

      const r = runBash(
        updateScript,
        ["--source", f.source, "--target", f.target, "--tickets", f.tickets, "--pm2-name", "dilee-ticket-bot"],
        f.env,
      );
      assert.notEqual(r.status, 0, `expected non-zero for ${mode}`);
      assert.equal(existsSync(f.npmLog), false, `npm should not run for ${mode}`);
      assert.deepEqual(listLeftoverDirs(f.target), [], `no staging dir should exist for ${mode}`);
      assert.equal(readFileSync(join(f.target, "VERSION"), "utf8"), "v1\n");
      if (existsSync(f.pm2Log)) {
        assert.doesNotMatch(readFileSync(f.pm2Log, "utf8"), /^stop /m);
      }
      if (mode === "missing") {
        assert.match(r.stderr, /not found|不存在/i);
      } else {
        assert.match(r.stderr, /not online|stopped/i);
      }
    });
  }
});
