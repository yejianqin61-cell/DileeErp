import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import argon2 from "argon2";
import { expect } from "playwright/test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(__dirname, "../..");
export const serverEntry = path.join(__dirname, "agent-chat-ticket-server.cjs");

export function resolveEnv() {
  return {
    baseURL: process.env.PLAYWRIGHT_BASE_URL || "http://127.0.0.1:3000",
    apiBaseURL: process.env.API_BASE_URL || "http://127.0.0.1:3001",
    dbUrl: process.env.TEST_DATABASE_URL || process.env.DATABASE_URL,
    workerKey: process.env.TICKET_WORKER_KEY || randomBytes(24).toString("hex"),
  };
}

export function assertTestDatabase(url) {
  if (!url) {
    throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
  }
  const parsed = new URL(url);
  const dbName = parsed.pathname.replace(/^\//, "").split("?")[0];
  if (!dbName.toLowerCase().includes("test")) {
    throw new Error(`Refusing to run e2e tests against non-test database: ${dbName}`);
  }
}

function latestMtimeMs(targetPath, ignoredNames = new Set(["node_modules", ".next", "dist", "test", "test-lib"])) {
  if (!existsSync(targetPath)) return 0;
  const stat = statSync(targetPath);
  if (!stat.isDirectory()) return stat.mtimeMs;
  let latest = 0;
  for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
    if (ignoredNames.has(entry.name)) continue;
    const full = path.join(targetPath, entry.name);
    const mtime = entry.isDirectory() ? latestMtimeMs(full, ignoredNames) : statSync(full).mtimeMs;
    if (mtime > latest) latest = mtime;
  }
  return latest;
}

export function assertBuildFreshness() {
  const apiDistDir = path.join(repoRoot, "apps/api/dist");
  const apiDistEntry = path.join(apiDistDir, "app.module.js");
  const apiSrcDir = path.join(repoRoot, "apps/api/src");
  if (!existsSync(apiDistEntry)) {
    throw new Error("apps/api/dist/app.module.js is missing. Rebuild with: npm run build --workspace @dilee/api");
  }
  const apiBuildMtime = latestMtimeMs(apiDistDir, new Set());
  const apiSrcMtime = latestMtimeMs(apiSrcDir);
  if (apiBuildMtime < apiSrcMtime) {
    throw new Error("apps/api/dist is older than apps/api/src. Rebuild with: npm run build --workspace @dilee/api");
  }

  const webBuildId = path.join(repoRoot, "apps/web/.next/BUILD_ID");
  if (!existsSync(webBuildId)) {
    throw new Error("apps/web/.next/BUILD_ID is missing. Rebuild with: npm run build --workspace @dilee/web");
  }
  const webBuildMtime = statSync(webBuildId).mtimeMs;
  const webSrcDirs = ["apps/web/app", "apps/web/components", "apps/web/features", "apps/web/lib"].map((rel) => path.join(repoRoot, rel));
  const webSrcMtime = Math.max(...webSrcDirs.map((dir) => latestMtimeMs(dir)));
  if (webBuildMtime < webSrcMtime) {
    throw new Error("apps/web/.next is older than apps/web source files. Rebuild with: npm run build --workspace @dilee/web");
  }
}

export async function startScriptedApi({ port, dbUrl, workerKey, tempStorageDir }) {
  return new Promise((resolveStart, rejectStart) => {
    const child = spawn(process.execPath, [serverEntry], {
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH,
        HOME: tempStorageDir,
        NODE_ENV: "test",
        PORT: String(port),
        DATABASE_URL: dbUrl,
        TEST_DATABASE_URL: dbUrl,
        AGENT_STATE_DATABASE_URL: dbUrl,
        AGENT_READ_DATABASE_URL: dbUrl,
        AGENT_TICKETS_ENABLED: "true",
        AGENT_LLM_PROVIDER: "fake",
        TICKET_WORKER_KEY: workerKey,
        ATTACHMENT_STORAGE_PATH: tempStorageDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      rejectStart(new Error(`scripted API startup timeout: ${stderr}`));
    }, 30_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (!settled && chunk.includes("READY:")) {
        settled = true;
        clearTimeout(timer);
        resolveStart(child);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectStart(new Error(`scripted API exited early (${code}): ${stderr}`));
      }
    });
  });
}

export async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolveStop) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      resolveStop();
    }, 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveStop();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolveStop();
    }
  });
}

export async function uiLogin(page, baseURL, username, password) {
  await page.goto(`${baseURL}/login`);
  await page.getByTestId("login-username").fill(username);
  await page.getByTestId("login-password").fill(password);
  await page.getByTestId("login-submit").click();
  await expect(page).toHaveURL(/^(?!.*\/login).*/, { timeout: 15_000 });
}

export function attachErrorCollector(page) {
  const errors = [];
  page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      errors.push(`console.error: ${msg.text()}`);
    }
  });
  return {
    assertNone() {
      expect(errors, `unexpected browser errors:\n${errors.join("\n")}`).toEqual([]);
    },
  };
}

export async function ensureRole(prisma, roleKey, createdRoleIds) {
  const existing = await prisma.role.findFirst({ where: { key: roleKey, deletedAt: null } });
  if (existing) return existing.id;
  const created = await prisma.role.create({
    data: {
      key: roleKey,
      name: `e2e_chat_${roleKey}`,
      createdBy: "00000000-0000-0000-0000-000000000000",
      updatedBy: "00000000-0000-0000-0000-000000000000",
    },
  });
  createdRoleIds.push(created.id);
  return created.id;
}

export async function createTestUser(prisma, roleKey, label, createdUserIds, createdRoleIds, prefix = "e2e_ui") {
  const suffix = randomUUID().slice(0, 8);
  const id = randomUUID();
  const username = `${prefix}_${roleKey}_${suffix}`;
  const password = `ChatE2e${suffix}1A`;
  const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
  await prisma.user.create({
    data: {
      id,
      username,
      passwordHash,
      displayName: label,
      isActive: true,
      createdBy: id,
      updatedBy: id,
    },
  });
  createdUserIds.push(id);
  const roleId = await ensureRole(prisma, roleKey, createdRoleIds);
  await prisma.userRole.create({ data: { userId: id, roleId } });
  return { id, username, password, roleKey, label };
}

export async function cleanupTestUsers(prisma, createdUserIds, createdRoleIds, createdTicketIds = []) {
  if (!prisma) return;
  if (createdUserIds.length > 0) {
    const sessions = await prisma.agentSession.findMany({
      where: { userId: { in: createdUserIds } },
      select: { id: true },
    });
    const sessionIds = sessions.map((s) => s.id);
    if (sessionIds.length > 0) {
      const runs = await prisma.agentRun.findMany({
        where: { sessionId: { in: sessionIds } },
        select: { id: true },
      });
      const runIds = runs.map((r) => r.id);
      if (runIds.length > 0) {
        await prisma.agentRunEvent.deleteMany({ where: { runId: { in: runIds } } });
        await prisma.agentRun.deleteMany({ where: { id: { in: runIds } } });
      }
      await prisma.agentSession.deleteMany({ where: { id: { in: sessionIds } } });
    }
    const tickets = await prisma.agentTicket.findMany({
      where: { requesterId: { in: createdUserIds } },
      select: { id: true },
    });
    const ticketIds = [...new Set([...createdTicketIds, ...tickets.map((t) => t.id)])];
    if (ticketIds.length > 0) {
      await prisma.agentNotification.deleteMany({ where: { ticketId: { in: ticketIds } } });
      await prisma.agentTicketEvent.deleteMany({ where: { ticketId: { in: ticketIds } } });
      await prisma.agentTicketCommand.deleteMany({ where: { ticketId: { in: ticketIds } } });
      await prisma.agentTicketMessage.deleteMany({ where: { ticketId: { in: ticketIds } } });
      await prisma.agentTicket.updateMany({
        where: { id: { in: ticketIds }, revertOfTicketId: { not: null } },
        data: { revertOfTicketId: null },
      });
      await prisma.agentTicket.deleteMany({ where: { id: { in: ticketIds } } });
      await prisma.auditEvent.deleteMany({
        where: { entityType: "agent_ticket", entityId: { in: ticketIds } },
      });
    }
    await prisma.session.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.userRole.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
  }
  if (createdRoleIds.length > 0) {
    await prisma.role.deleteMany({ where: { id: { in: createdRoleIds } } });
  }
}
