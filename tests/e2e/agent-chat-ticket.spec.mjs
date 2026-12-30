import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import argon2 from "argon2";
import { PrismaClient } from "@prisma/client";
import { expect, test } from "playwright/test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const serverEntry = path.join(__dirname, "agent-chat-ticket-server.cjs");

const baseURL = process.env.PLAYWRIGHT_BASE_URL || "http://127.0.0.1:3000";
const apiBaseURL = process.env.API_BASE_URL || "http://127.0.0.1:3001";
const dbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const workerKey = process.env.TICKET_WORKER_KEY || randomBytes(24).toString("hex");
const shotsDirIsTemp = !process.env.E2E_SHOTS_DIR;
const shotsDir =
  process.env.E2E_SHOTS_DIR || mkdtempSync(path.join(tmpdir(), "dilee-chat-e2e-shots-"));
const tempStorageDir = mkdtempSync(path.join(tmpdir(), "dilee-chat-e2e-att-"));

function assertTestDatabase(url) {
  if (!url) {
    throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
  }
  const parsed = new URL(url);
  const dbName = parsed.pathname.replace(/^\//, "").split("?")[0];
  if (!dbName.toLowerCase().includes("test")) {
    throw new Error(`Refusing to run e2e tests against non-test database: ${dbName}`);
  }
}

assertTestDatabase(dbUrl);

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

function assertBuildFreshness() {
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

if (process.env.PLAYWRIGHT_CHANNEL) {
  test.use({ channel: process.env.PLAYWRIGHT_CHANNEL });
}

test.use({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
test.setTimeout(120_000);

const workerId = `e2e-chat-worker-${randomUUID().slice(0, 8)}`;
const workerVersion = "e2e-chat-1.0.0";
let ticketSeqCounter = 9500 + Math.floor(Math.random() * 400);

function nextTicketNo() {
  ticketSeqCounter += 1;
  return `T-${String(ticketSeqCounter).padStart(4, "0")}`;
}

function makeSnapshot(state, overrides = {}) {
  const now = new Date().toISOString();
  return {
    state,
    turns_count: 1,
    original_text: "虚构工单正文",
    created_at: now,
    updated_at: now,
    branch: "feat/e2e-chat-ticket",
    base_sha: "0000000",
    revert_of: null,
    reverted_by: null,
    watch: null,
    result: null,
    deploy: null,
    ...overrides,
  };
}

class FakeWorkerClient {
  constructor(url, key) {
    this.url = url.replace(/\/$/, "");
    this.key = key;
  }

  async post(route, body) {
    const response = await fetch(`${this.url}/api/v1/internal/ticket-worker${route}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-worker-key": this.key,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`worker ${route} failed with ${response.status}: ${text}`);
    }
    return text ? JSON.parse(text) : {};
  }

  async heartbeat(queueLength = 0, currentTicketNo = null) {
    return this.post("/heartbeat", {
      worker_id: workerId,
      version: workerVersion,
      queue_length: queueLength,
      current_ticket_no: currentTicketNo,
    });
  }

  async claim(waitMs = 0) {
    const res = await this.post("/claim", {
      worker_id: workerId,
      version: workerVersion,
      wait_ms: waitMs,
    });
    return res?.data?.command ?? null;
  }

  async waitForCommand(ticketId, expectedType, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const cmd = await this.claim(500);
      if (!cmd) continue;
      if (cmd.ticket_id === ticketId && cmd.type === expectedType) {
        return cmd;
      }
      await this.ack(cmd.command_id, {
        status: "rejected",
        code: "INVALID_STATE",
        message: `unexpected command ${cmd.type} for ${cmd.ticket_id}`,
      });
    }
    throw new Error(`timed out waiting for ${expectedType} command on ${ticketId}`);
  }

  async ack(commandId, body) {
    return this.post(`/commands/${commandId}/ack`, body);
  }

  async events(items) {
    return this.post("/events", { events: items });
  }
}

async function startScriptedApi(port) {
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

async function stopChild(child) {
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

async function apiLogin(username, password) {
  const response = await fetch(`${apiBaseURL.replace(/\/$/, "")}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`api login failed for ${username}: ${response.status}`);
  }
  return response.headers.getSetCookie().map((item) => item.split(";")[0]).join("; ");
}

async function uiLogin(page, username, password) {
  await page.goto(`${baseURL}/login`);
  await page.getByTestId("login-username").fill(username);
  await page.getByTestId("login-password").fill(password);
  await page.getByTestId("login-submit").click();
  await expect(page).toHaveURL(/^(?!.*\/login).*/, { timeout: 15_000 });
}

async function sendChatMessage(page, text) {
  const input = page.getByTestId("agent-input");
  await expect(input).toBeVisible({ timeout: 15_000 });
  await input.fill(text);
  const submit = page.getByTestId("business-query-submit");
  await expect(submit).toBeEnabled({ timeout: 15_000 });
  await submit.click();
  await expect(page.getByTestId("business-query-submit")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("business-query-cancel")).toHaveCount(0, { timeout: 20_000 });
}

async function saveShot(page, name) {
  mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({
    path: path.join(shotsDir, name),
    fullPage: false,
  });
}

function attachErrorCollector(page) {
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

let prisma;
let apiChild;
let worker;
const createdUserIds = [];
const createdRoleIds = [];
const createdTicketIds = [];

async function ensureRole(key) {
  const existing = await prisma.role.findFirst({ where: { key, deletedAt: null } });
  if (existing) return existing.id;
  const created = await prisma.role.create({
    data: {
      key,
      name: `e2e_chat_${key}`,
      createdBy: "00000000-0000-0000-0000-000000000000",
      updatedBy: "00000000-0000-0000-0000-000000000000",
    },
  });
  createdRoleIds.push(created.id);
  return created.id;
}

async function createUser(roleKey, label) {
  const suffix = randomUUID().slice(0, 8);
  const id = randomUUID();
  const username = `e2e_chat_${roleKey}_${suffix}`;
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
  const roleId = await ensureRole(roleKey);
  await prisma.userRole.create({ data: { userId: id, roleId } });
  return { id, username, password, roleKey, label };
}

async function cleanupUserAgentData(userIds) {
  if (userIds.length === 0) return;
  const sessions = await prisma.agentSession.findMany({
    where: { userId: { in: userIds } },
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
    where: { requesterId: { in: userIds } },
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
}

async function cleanupAll() {
  if (!prisma) return;
  await cleanupUserAgentData(createdUserIds);
  await prisma.agentTicketWorker.deleteMany({ where: { workerId } });
  if (createdUserIds.length > 0) {
    await prisma.session.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.userRole.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
  }
  if (createdRoleIds.length > 0) {
    await prisma.role.deleteMany({ where: { id: { in: createdRoleIds } } });
  }
}

test.describe("agent-chat-ticket e2e", () => {
  test.beforeAll(async () => {
    assertBuildFreshness();
    prisma = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    const apiPort = Number(new URL(apiBaseURL).port || 3001);
    apiChild = await startScriptedApi(apiPort);
    worker = new FakeWorkerClient(apiBaseURL, workerKey);
    await worker.heartbeat(0, null);
  });

  test.afterAll(async () => {
    try {
      await cleanupAll();
    } finally {
      await stopChild(apiChild);
      if (prisma) await prisma.$disconnect();
      rmSync(tempStorageDir, { recursive: true, force: true });
      if (shotsDirIsTemp) {
        rmSync(shotsDir, { recursive: true, force: true });
      }
    }
  });

  test("case1.ask_draft_edit_submit_edit_before_claim_and_refresh", async ({ browser }) => {
    const user = await createUser("qita", "演练甲");
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
    const page = await context.newPage();
    const collector = attachErrorCollector(page);
    try {
      await worker.heartbeat(0, null);
      await uiLogin(page, user.username, user.password);
      await page.goto(`${baseURL}/agent`);
      await expect(page.getByTestId("agent-input")).toBeVisible({ timeout: 15_000 });

      await sendChatMessage(page, "筛选栏有点难用");
      await expect(page.getByText(/请补充.*哪个页面/)).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("agent-tool-step-toggle").last()).toHaveText("需要你补充信息");
      await expect(page.getByTestId("ticket-draft-card")).toHaveCount(0);
      await saveShot(page, "chat-ask.png");

      await sendChatMessage(page, "销售订单列表的筛选栏间距太挤，改成 12px");
      await expect(page.getByTestId("ticket-draft-card")).toBeVisible({ timeout: 15_000 });
      await page.getByTestId("ticket-draft-edit").click();
      await page.getByTestId("ticket-draft-goal").fill("将销售订单列表筛选栏间距统一调整为 12px");
      await saveShot(page, "chat-draft.png");

      await page.getByTestId("ticket-draft-submit").click();
      await expect(page.getByTestId("ticket-draft-submitted")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("ticket-draft-submitted")).toContainText("排队中");
      await saveShot(page, "chat-submitted.png");

      const ticketsInDb = await prisma.agentTicket.findMany({ where: { requesterId: user.id } });
      expect(ticketsInDb).toHaveLength(1);
      const ticketId = ticketsInDb[0].id;
      createdTicketIds.push(ticketId);

      const initialSubmitCmd = await prisma.agentTicketCommand.findFirstOrThrow({
        where: { ticketId, type: "submit" },
      });
      const initialBrief = String(initialSubmitCmd.payload?.brief ?? "");
      expect(initialBrief).toContain("将销售订单列表筛选栏间距统一调整为 12px");
      expect(initialBrief).toContain("销售订单列表筛选栏间距为 12px");
      expect(initialBrief).not.toContain("把筛选栏间距调宽");

      await page.goto(`${baseURL}/agent/tickets`);
      await page.getByTestId("ticket-scope-mine").click();
      await expect(page.getByTestId("ticket-row").first()).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("ticket-row").first()).toContainText("调整销售订单筛选栏间距");
      await saveShot(page, "chat-tickets-center.png");

      await page.goto(`${baseURL}/agent/tickets/${ticketId}`);
      await expect(page.getByTestId("ticket-edit-button")).toBeVisible({ timeout: 15_000 });
      await page.getByTestId("ticket-edit-button").click();
      await expect(page.getByTestId("ticket-edit-dialog")).toBeVisible({ timeout: 15_000 });
      await saveShot(page, "chat-edit-dialog.png");

      const updatedTitle = "销售订单筛选栏间距优化（终版）";
      const updatedBrief = "最终整理稿：筛选栏间距调整为 12px 并对齐标签";
      await page.getByTestId("ticket-edit-title").fill(updatedTitle);
      await page.getByTestId("ticket-edit-brief").fill(updatedBrief);
      await page.getByTestId("ticket-edit-save").click();
      await expect(page.getByTestId("ticket-edit-dialog")).toHaveCount(0, { timeout: 15_000 });

      const submitCmd = await worker.waitForCommand(ticketId, "submit");
      expect(submitCmd.payload.text).toContain("筛选栏有点难用");
      expect(submitCmd.payload.text).toContain("销售订单列表的筛选栏间距太挤，改成 12px");
      expect(submitCmd.payload.brief).toBe(updatedBrief);
      expect(submitCmd.payload.title).toBe(updatedTitle);

      const ticketNo = nextTicketNo();
      const botTicketId = `tk_${randomUUID().slice(0, 12)}`;
      await worker.ack(submitCmd.command_id, {
        status: "accepted",
        ticket_no: ticketNo,
        data: { bot_ticket_id: botTicketId },
      });
      await worker.events([
        {
          bot_ticket_id: botTicketId,
          web_ticket_id: ticketId,
          ticket_no: ticketNo,
          seq: 1,
          type: "snapshot",
          at: new Date().toISOString(),
          data: makeSnapshot("building", { original_text: submitCmd.payload.text }),
        },
      ]);

      await page.goto(`${baseURL}/agent`);
      await expect(page.getByTestId("ticket-draft-submitted")).toBeVisible({ timeout: 15_000 });
      await page.reload();
      await expect(page.getByTestId("ticket-draft-submitted")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("ticket-draft-ticket-no")).toContainText(ticketNo);
      await expect(page.getByTestId("ticket-draft-submitted-title")).toHaveText(updatedTitle);
      await expect(page.getByTestId("ticket-draft-submitted")).toContainText("修改中");

      collector.assertNone();
    } finally {
      await context.close();
    }
  });

  test("case2.reply_ok_without_confirm_creates_zero_tickets", async ({ browser }) => {
    const user = await createUser("qita", "演练乙");
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
    const page = await context.newPage();
    const collector = attachErrorCollector(page);
    try {
      await uiLogin(page, user.username, user.password);
      await page.goto(`${baseURL}/agent`);
      await sendChatMessage(page, "请给采购列表增加按供应商筛选的快捷按钮");
      await expect(page.getByTestId("ticket-draft-card")).toBeVisible({ timeout: 15_000 });

      await sendChatMessage(page, "可以");
      await expect(page.getByText(/不会代你提交/)).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("ticket-draft-submitted")).toHaveCount(0);

      const count = await prisma.agentTicket.count({ where: { requesterId: user.id } });
      expect(count).toBe(0);
      collector.assertNone();
    } finally {
      await context.close();
    }
  });

  test("case3.five_turn_requirement_keeps_only_one_submittable_draft", async ({ browser }) => {
    const user = await createUser("qita", "演练丙");
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
    const page = await context.newPage();
    const collector = attachErrorCollector(page);
    try {
      await uiLogin(page, user.username, user.password);
      await page.goto(`${baseURL}/agent`);

      await sendChatMessage(page, "采购入库导出报表有问题");
      await sendChatMessage(page, "导出 Excel 里缺了备注列");
      await sendChatMessage(page, "页面在采购入库详情页");
      await expect(page.getByTestId("ticket-draft-card")).toHaveCount(1, { timeout: 15_000 });

      await sendChatMessage(page, "补充一下，备注列放在最后一列");
      await expect(page.getByTestId("ticket-draft-card")).toHaveCount(1, { timeout: 15_000 });
      await expect(page.getByTestId("ticket-draft-superseded")).toHaveCount(1, { timeout: 15_000 });

      await sendChatMessage(page, "还有表头文字就叫“入库备注”");
      await expect(page.getByTestId("ticket-draft-card")).toHaveCount(1, { timeout: 15_000 });
      await expect(page.getByTestId("ticket-draft-superseded")).toHaveCount(2, { timeout: 15_000 });
      await expect(page.getByTestId("ticket-draft-card")).toContainText("采购入库导出补齐入库备注列");

      collector.assertNone();
    } finally {
      await context.close();
    }
  });

  test("case4.similar_ticket_warning_shown_on_draft_card", async ({ browser }) => {
    const user = await createUser("qita", "演练丁");
    const cookie = await apiLogin(user.username, user.password);
    const seedRes = await fetch(`${apiBaseURL.replace(/\/$/, "")}/api/v1/business-query/tickets`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        client_request_id: randomUUID(),
        title: "销售订单列表增加导出 Excel 按钮",
        text: "销售订单列表增加导出 Excel 按钮",
        module: "sales",
        finance_related: false,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const seedBody = await seedRes.json();
    expect(seedRes.ok).toBe(true);
    createdTicketIds.push(seedBody.data.id);

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
    const page = await context.newPage();
    const collector = attachErrorCollector(page);
    try {
      await uiLogin(page, user.username, user.password);
      await page.goto(`${baseURL}/agent`);
      await sendChatMessage(page, "销售订单列表增加导出 Excel 按钮");
      await expect(page.getByTestId("ticket-draft-card")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("ticket-draft-similar")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("ticket-draft-similar")).toContainText("销售订单列表增加导出 Excel 按钮");
      collector.assertNone();
    } finally {
      await context.close();
    }
  });

  test("case5.reload_after_submit_keeps_submitted_card_and_latest_status", async ({ browser }) => {
    const user = await createUser("qita", "演练戊");
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
    const page = await context.newPage();
    const collector = attachErrorCollector(page);
    try {
      await worker.heartbeat(0, null);
      await uiLogin(page, user.username, user.password);
      await page.goto(`${baseURL}/agent`);
      await sendChatMessage(page, "刷新状态验证：优化列表分页文案");
      await expect(page.getByTestId("ticket-draft-card")).toBeVisible({ timeout: 15_000 });
      await page.getByTestId("ticket-draft-submit").click();
      await expect(page.getByTestId("ticket-draft-submitted")).toBeVisible({ timeout: 15_000 });

      const ticket = await prisma.agentTicket.findFirstOrThrow({ where: { requesterId: user.id } });
      createdTicketIds.push(ticket.id);
      const submitCmd = await worker.waitForCommand(ticket.id, "submit");
      const ticketNo = nextTicketNo();
      const botTicketId = `tk_${randomUUID().slice(0, 12)}`;
      await worker.ack(submitCmd.command_id, {
        status: "accepted",
        ticket_no: ticketNo,
        data: { bot_ticket_id: botTicketId },
      });
      const now = new Date().toISOString();
      await worker.events([
        {
          bot_ticket_id: botTicketId,
          web_ticket_id: ticket.id,
          ticket_no: ticketNo,
          seq: 1,
          type: "snapshot",
          at: now,
          data: makeSnapshot("done", {
            result: { outcome: "completed", summary: "已完成分页文案优化", duration_ms: 1000, at: now },
            deploy: { ok: true, rolled_back: false, release: "e2e01", failure: null, warning: null, at: now },
          }),
        },
      ]);

      await page.reload();
      await expect(page.getByTestId("ticket-draft-submitted")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("ticket-draft-ticket-no")).toContainText(ticketNo);
      await expect(page.getByTestId("ticket-draft-submitted")).toContainText("待验收");
      collector.assertNone();
    } finally {
      await context.close();
    }
  });

  test("case6.normal_query_answers_without_draft_card", async ({ browser }) => {
    const user = await createUser("qita", "演练己");
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
    const page = await context.newPage();
    const collector = attachErrorCollector(page);
    try {
      await uiLogin(page, user.username, user.password);
      await page.goto(`${baseURL}/agent`);
      await sendChatMessage(page, "查询销售单 SO-2026-DEMO 的进度");
      await expect(page.getByText(/已收到你的普通查询/)).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("ticket-draft-card")).toHaveCount(0);
      await expect(page.getByTestId("ticket-draft-submitted")).toHaveCount(0);
      collector.assertNone();
    } finally {
      await context.close();
    }
  });

  test("case7.toolbar_ticket_intent_starts_new_chat_focuses_input_and_persists", async ({ browser }) => {
    const user = await createUser("qita", "演练庚");
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
    const page = await context.newPage();
    const collector = attachErrorCollector(page);
    try {
      await uiLogin(page, user.username, user.password);
      await page.goto(`${baseURL}/agent`);
      await sendChatMessage(page, "先聊一条旧消息");
      await expect(page.getByTestId("agent-question").filter({ hasText: "先聊一条旧消息" })).toBeVisible({ timeout: 15_000 });

      await page.getByTestId("agent-tickets-new-link").click();
      await expect(page.getByTestId("agent-input")).toBeFocused({ timeout: 15_000 });
      await expect(page.getByTestId("agent-question").filter({ hasText: "先聊一条旧消息" })).toHaveCount(0, { timeout: 15_000 });

      await sendChatMessage(page, "新对话里的需求消息");
      await expect(page.getByTestId("agent-question").filter({ hasText: "新对话里的需求消息" })).toBeVisible({ timeout: 15_000 });

      await page.reload();
      await expect(page.getByTestId("agent-question").filter({ hasText: "新对话里的需求消息" })).toBeVisible({ timeout: 15_000 });
      collector.assertNone();
    } finally {
      await context.close();
    }
  });

  test("case8.logout_and_switch_user_hides_previous_user_draft", async ({ browser }) => {
    const userA = await createUser("qita", "演练隔离甲");
    const userB = await createUser("qita", "演练隔离乙");
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
    const page = await context.newPage();
    const collector = attachErrorCollector(page);
    try {
      await uiLogin(page, userA.username, userA.password);
      await page.goto(`${baseURL}/agent`);
      await sendChatMessage(page, "隔离测试：仅甲可见的草稿需求");
      await expect(page.getByTestId("ticket-draft-card")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("ticket-draft-card")).toContainText("仅甲可见的私密草稿");

      await page.getByTestId("logout-button").click();
      await expect(page).toHaveURL(/\/login/, { timeout: 15_000 });

      await uiLogin(page, userB.username, userB.password);
      await page.goto(`${baseURL}/agent`);
      await expect(page.getByTestId("agent-input")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("ticket-draft-card")).toHaveCount(0);
      await expect(page.getByText("仅甲可见的私密草稿")).toHaveCount(0);
      await expect(page.getByText("隔离测试：仅甲可见的草稿需求")).toHaveCount(0);

      await expect(page.getByTestId("agent-sidebar")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("agent-sidebar")).not.toContainText("隔离测试");
      await page.setViewportSize({ width: 900, height: 800 });
      await page.getByTestId("agent-history-open").click();
      await expect(page.getByTestId("agent-history-dialog")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("agent-history-dialog")).not.toContainText("隔离测试");
      collector.assertNone();
    } finally {
      await context.close();
    }
  });
});
