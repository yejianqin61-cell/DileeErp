import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { expect, test } from "playwright/test";
import { assertBuildFreshness, resolveEnv, startScriptedApi, stopChild } from "./agent-e2e-harness.mjs";

const resolved = resolveEnv();
const baseURL = resolved.baseURL;
const apiBaseURL = resolved.apiBaseURL;
const workerKey = resolved.workerKey;
const adminUsername = process.env.INITIAL_ADMIN_USERNAME;
const adminPassword = process.env.INITIAL_ADMIN_PASSWORD;
const dbUrl = resolved.dbUrl;
const tempStorageDir = mkdtempSync(path.join(tmpdir(), "dilee-e2e-attachments-"));
const attachmentStorageRoot = tempStorageDir;
const shotsDirIsTemp = !process.env.E2E_SHOTS_DIR;
const shotsDir =
  process.env.E2E_SHOTS_DIR || mkdtempSync(path.join(tmpdir(), "dilee-e2e-shots-"));

test.skip(
  !baseURL || !apiBaseURL || !adminUsername || !adminPassword,
  "TEST_BLOCKED: PLAYWRIGHT_BASE_URL, API_BASE_URL, INITIAL_ADMIN_USERNAME, INITIAL_ADMIN_PASSWORD are required",
);

if (process.env.PLAYWRIGHT_CHANNEL) {
  test.use({ channel: process.env.PLAYWRIGHT_CHANNEL });
}

test.use({ colorScheme: "light" });
test.setTimeout(180_000);

const VIEWPORTS = [
  { name: "1280", width: 1280, height: 800, mobile: false },
  { name: "390", width: 390, height: 844, mobile: true },
  { name: "375", width: 375, height: 667, mobile: true },
];

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const workerId = `e2e-worker-${randomUUID().slice(0, 8)}`;
const workerVersion = "e2e-1.0.0";
let ticketSeqCounter = 9000 + Math.floor(Math.random() * 500);
const createdUserIds = [];
const createdTicketIds = [];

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
    branch: "feat/e2e-ticket",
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
  const cookie = response.headers.getSetCookie().map((item) => item.split(";")[0]).join("; ");
  return cookie;
}

async function createTestUser(adminCookie, roleKey, label) {
  const suffix = randomUUID().slice(0, 8);
  const username = `e2e_${roleKey}_${suffix}`;
  const password = `E2ePass${suffix}1A`;
  const response = await fetch(`${apiBaseURL.replace(/\/$/, "")}/api/v1/admin/users`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: adminCookie,
    },
    body: JSON.stringify({
      username,
      password,
      display_name: label,
      role_keys: [roleKey],
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`create user ${roleKey} failed: ${response.status} ${JSON.stringify(body)}`);
  }
  const id = body?.data?.id ?? body?.id;
  if (id) createdUserIds.push(id);
  return { id, username, password, roleKey, label };
}

function attachErrorCollector(page) {
  const errors = [];
  const state = { allowResourceError: false };
  page.on("pageerror", (err) => {
    errors.push(`pageerror: ${err.message}`);
  });
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    if (state.allowResourceError && /Failed to load resource: the server responded with a status of (403|404)/.test(text)) {
      return;
    }
    errors.push(`console.error: ${text}`);
  });
  return {
    errors,
    setAllowResourceError(flag) {
      state.allowResourceError = flag;
    },
    assertNone() {
      expect(errors, `unexpected browser errors:\n${errors.join("\n")}`).toEqual([]);
    },
  };
}

async function uiLogin(page, username, password) {
  await page.goto("/login");
  await page.getByTestId("login-username").fill(username);
  await page.getByTestId("login-password").fill(password);
  await page.getByTestId("login-submit").click();
  await expect(page).toHaveURL(/^(?!.*\/login).*/, { timeout: 15_000 });
}

async function scrollMainContainer(page, scrollTarget) {
  await page.evaluate((target) => {
    const scroller = document.querySelector("main");
    if (!scroller) return;
    if (target === "bottom") {
      scroller.scrollTop = scroller.scrollHeight;
      return;
    }
    if (target && typeof target === "object" && target.heading) {
      const headings = Array.from(scroller.querySelectorAll("h1, h2, h3"));
      const match = headings.find((el) => (el.textContent || "").trim() === target.heading);
      if (match) {
        match.scrollIntoView({ block: "start", behavior: "instant" });
      }
    }
  }, scrollTarget);
}

async function assertLayoutAndShot(page, viewport, shotName, options = {}) {
  if (options.scrollTarget) {
    await scrollMainContainer(page, options.scrollTarget);
  }

  const metrics = await page.evaluate(() => {
    const overflow = document.documentElement.scrollWidth - window.innerWidth;
    const roots = [];
    const mainEl = document.querySelector("main");
    if (mainEl) roots.push(mainEl);
    const notifPanel = document.querySelector("[data-testid='ticket-notifications-panel']");
    if (notifPanel) roots.push(notifPanel);

    const smallControls = [];
    const seen = new Set();
    for (const root of roots) {
      for (const el of root.querySelectorAll("button, select, input, a[role='button'], a.ui-button")) {
        if (seen.has(el)) continue;
        seen.add(el);
        if (el.getAttribute("aria-hidden") === "true") continue;
        const tag = el.tagName.toLowerCase();
        if (tag === "input") {
          const type = (el.getAttribute("type") || "text").toLowerCase();
          if (type === "checkbox" || type === "file" || type === "radio" || type === "hidden") continue;
        }
        if (tag === "a") {
          const href = el.getAttribute("href") || "";
          const text = (el.textContent || "").trim();
          if (href.includes("/attachments/")) continue;
          if (href === "/agent" || href === "/agent/tickets" || text.startsWith("返回")) continue;
        }
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") continue;
        if (rect.width === 0 || rect.height === 0) continue;
        if (rect.height < 44) {
          smallControls.push({
            tag,
            text: (el.textContent || el.getAttribute("aria-label") || el.getAttribute("id") || "").trim().slice(0, 40),
            height: Math.round(rect.height * 10) / 10,
            width: Math.round(rect.width * 10) / 10,
          });
        }
      }
    }
    return {
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      overflow,
      smallControls,
    };
  });

  mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({
    path: path.join(shotsDir, `${shotName}-${viewport.name}.png`),
    fullPage: options.fullPage ?? !options.scrollTarget,
  });

  expect
    .soft(metrics.scrollWidth, `${shotName}@${viewport.name} horizontal overflow (scrollWidth=${metrics.scrollWidth}, innerWidth=${metrics.innerWidth})`)
    .toBeLessThanOrEqual(viewport.width);

  if (viewport.mobile) {
    expect
      .soft(
        metrics.smallControls,
        `${shotName}@${viewport.name} mobile controls smaller than 44px: ${JSON.stringify(metrics.smallControls)}`,
      )
      .toEqual([]);
  }
}

async function runWorkerToDone(worker, ticketId, ticketText, seqStart = 1) {
  const submitCmd = await worker.waitForCommand(ticketId, "submit");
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
      web_ticket_id: ticketId,
      ticket_no: ticketNo,
      seq: seqStart,
      type: "snapshot",
      at: now,
      data: makeSnapshot("done", {
        original_text: ticketText,
        result: {
          outcome: "completed",
          summary: "已完成虚构改动并验证通过",
          duration_ms: 1500,
          at: now,
        },
        deploy: {
          ok: true,
          rolled_back: false,
          release: "e2e0001",
          failure: null,
          warning: null,
          at: now,
        },
      }),
    },
  ]);
  return { ticketNo, botTicketId };
}

function assertTestDatabase(url) {
  if (!url) {
    throw new Error("TEST_DATABASE_URL or DATABASE_URL is required for e2e tests");
  }
  const parsed = new URL(url);
  const dbName = parsed.pathname.replace(/^\//, "").split("?")[0];
  if (!dbName.toLowerCase().includes("test")) {
    throw new Error(`Refusing to run e2e tests against non-test database: ${dbName}`);
  }
}

async function cleanupE2eData() {
  assertTestDatabase(dbUrl);
  const prisma = new PrismaClient({ datasources: { db: { url: dbUrl } } });
  try {
    const ownedTickets =
      createdUserIds.length > 0
        ? await prisma.agentTicket.findMany({
            where: { requesterId: { in: createdUserIds } },
            select: { id: true },
          })
        : [];
    const ticketIds = [...new Set([...createdTicketIds, ...ownedTickets.map((t) => t.id)])];
    const messageIds =
      ticketIds.length > 0
        ? (
            await prisma.agentTicketMessage.findMany({
              where: { ticketId: { in: ticketIds } },
              select: { id: true },
            })
          ).map((m) => m.id)
        : [];

    const attachmentLinks =
      ticketIds.length > 0 || messageIds.length > 0
        ? await prisma.attachmentLink.findMany({
            where: {
              OR: [
                ...(ticketIds.length > 0
                  ? [{ entityType: "agent_ticket", entityId: { in: ticketIds } }]
                  : []),
                ...(messageIds.length > 0
                  ? [{ entityType: "agent_ticket_message", entityId: { in: messageIds } }]
                  : []),
              ],
            },
            select: { id: true, attachmentId: true },
          })
        : [];
    const userAttachments =
      createdUserIds.length > 0
        ? await prisma.attachment.findMany({
            where: { createdBy: { in: createdUserIds } },
            select: { id: true, storageKey: true },
          })
        : [];
    const attachmentIds = [
      ...new Set([
        ...attachmentLinks.map((l) => l.attachmentId),
        ...userAttachments.map((a) => a.id),
      ]),
    ];
    const attachmentRows =
      attachmentIds.length > 0
        ? await prisma.attachment.findMany({
            where: { id: { in: attachmentIds } },
            select: { id: true, storageKey: true },
          })
        : [];

    if (attachmentLinks.length > 0) {
      await prisma.attachmentLink.deleteMany({
        where: { id: { in: attachmentLinks.map((l) => l.id) } },
      });
    }
    if (attachmentIds.length > 0) {
      await prisma.attachmentLink.deleteMany({
        where: { attachmentId: { in: attachmentIds } },
      });
      await prisma.attachment.deleteMany({
        where: { id: { in: attachmentIds } },
      });
      for (const att of attachmentRows) {
        if (att.storageKey) {
          rmSync(path.resolve(attachmentStorageRoot, att.storageKey), { force: true });
        }
      }
    }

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

    await prisma.agentTicketWorker.deleteMany({ where: { workerId } });

    if (createdUserIds.length > 0) {
      await prisma.session.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.userRole.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    return true;
  } finally {
    await prisma.$disconnect();
  }
}

test.describe("agent-tickets e2e", () => {
  let adminCookie;
  let worker;
  let apiChild;
  let users = {};

  test.beforeAll(async () => {
    assertBuildFreshness();
    assertTestDatabase(dbUrl);
    mkdirSync(shotsDir, { recursive: true });
    const apiPort = Number(new URL(apiBaseURL).port || 3001);
    apiChild = await startScriptedApi({ port: apiPort, dbUrl, workerKey, tempStorageDir });
    worker = new FakeWorkerClient(apiBaseURL, workerKey);
    await worker.heartbeat(0, null);
    adminCookie = await apiLogin(adminUsername, adminPassword);
    users.requester = await createTestUser(adminCookie, "qita", "虚构提单人");
    users.ordinary = await createTestUser(adminCookie, "qita", "虚构普通同事");
    users.finance = await createTestUser(adminCookie, "caiwu", "虚构财务");
    users.boss = await createTestUser(adminCookie, "laoban", "虚构老板");
    users.admin = { username: adminUsername, password: adminPassword, roleKey: "administrator", label: "管理员" };
  });

  test.afterAll(async () => {
    const cleaned = await cleanupE2eData().catch((err) => {
      console.error("cleanupE2eData failed:", err);
      return false;
    });
    await stopChild(apiChild);
    rmSync(tempStorageDir, { recursive: true, force: true });
    if (shotsDirIsTemp) {
      rmSync(shotsDir, { recursive: true, force: true });
    }
    if (cleaned || !adminCookie) return;
    for (const id of createdUserIds) {
      await fetch(`${apiBaseURL.replace(/\/$/, "")}/api/v1/admin/users/${id}/active`, {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie: adminCookie },
        body: JSON.stringify({ is_active: false }),
        signal: AbortSignal.timeout(10_000),
      }).catch(() => {});
    }
  });

  for (const vp of VIEWPORTS) {
    test(`case7.full_lifecycle_and_not_ok_${vp.name}`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, colorScheme: "light" });
      const page = await context.newPage();
      const collector = attachErrorCollector(page);
      try {
        await worker.heartbeat(0, null);
        await uiLogin(page, users.requester.username, users.requester.password);

        await page.goto("/agent/tickets");
        await expect(page.getByRole("heading", { name: "工单" })).toBeVisible({ timeout: 15_000 });
        const createLink = page.getByTestId("ticket-create-link");
        await expect(createLink).toBeVisible({ timeout: 15_000 });
        const createLinkDeco = await createLink.evaluate((el) => window.getComputedStyle(el).textDecorationLine);
        expect.soft(createLinkDeco, `list@${vp.name} create link text-decoration`).toBe("none");

        await page.goto("/agent/tickets/new");
        await expect(page.getByLabel("需求描述")).toBeVisible({ timeout: 15_000 });
        const formHeights = await page.evaluate(() => {
          const select = document.querySelector("#ticket-new-module");
          const input = document.querySelector("#ticket-new-page-path");
          return {
            selectHeight: select ? select.getBoundingClientRect().height : 0,
            inputHeight: input ? input.getBoundingClientRect().height : 0,
          };
        });
        expect
          .soft(
            Math.abs(formHeights.selectHeight - formHeights.inputHeight),
            `new-form@${vp.name} module select height (${formHeights.selectHeight}) should match input height (${formHeights.inputHeight})`,
          )
          .toBeLessThanOrEqual(4);
        await assertLayoutAndShot(page, vp, "new-form");
        if (vp.mobile) {
          await assertLayoutAndShot(page, vp, "new-form-bottom", { scrollTarget: "bottom", fullPage: false });
        }

        const ticketText = `虚构需求（${vp.name}）：调整演示列表的筛选栏间距`;
        await page.getByLabel("需求描述").fill(ticketText);
        await page.getByLabel("模块").click();
        await page.getByRole("option", { name: "销售" }).click();
        await page.getByTestId("ticket-attachment-input").setInputFiles({
          name: `demo-${vp.name}.png`,
          mimeType: "image/png",
          buffer: TINY_PNG,
        });
        await expect(page.getByText("已上传")).toBeVisible({ timeout: 15_000 });

        await page.getByTestId("ticket-submit-btn").click();
        await page.waitForURL(/\/agent\/tickets\/[0-9a-f-]+$/i, { timeout: 15_000 });
        const ticketId = page.url().split("/").pop();
        createdTicketIds.push(ticketId);

        const submitCmd = await worker.waitForCommand(ticketId, "submit");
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
            data: makeSnapshot("building", { original_text: ticketText }),
          },
        ]);
        await page.reload();
        await expect(page.getByTestId("ticket-status-badge")).toHaveText("修改中", { timeout: 15_000 });
        await assertLayoutAndShot(page, vp, "detail-building");
        await assertLayoutAndShot(page, vp, "detail-building-timeline", { scrollTarget: { heading: "消息时间线" }, fullPage: false });

        await worker.events([
          {
            bot_ticket_id: botTicketId,
            web_ticket_id: ticketId,
            ticket_no: ticketNo,
            seq: 2,
            type: "snapshot",
            at: new Date().toISOString(),
            data: makeSnapshot("needs_info", { original_text: ticketText }),
          },
          {
            bot_ticket_id: botTicketId,
            web_ticket_id: ticketId,
            ticket_no: ticketNo,
            seq: 3,
            type: "notice",
            at: new Date().toISOString(),
            data: { text: "请补充需要调整的字段名称", kind: "question" },
          },
        ]);
        await page.reload();
        await expect(page.getByTestId("ticket-status-badge")).toHaveText("需要补充", { timeout: 15_000 });
        await expect(page.getByTestId("ticket-primary-question")).toHaveText("请补充需要调整的字段名称", { timeout: 15_000 });
        await expect(page.getByTestId("ticket-detail-main").getByText("请补充需要调整的字段名称")).toBeVisible({ timeout: 15_000 });
        await assertLayoutAndShot(page, vp, "detail-needs-info");
        await assertLayoutAndShot(page, vp, "detail-needs-info-timeline", { scrollTarget: { heading: "消息时间线" }, fullPage: false });

        await page.locator("#ticket-append-input").fill("请把筛选栏间距调整为 12px");
        await page.getByRole("button", { name: "发送补充" }).click();
        const appendCmd = await worker.waitForCommand(ticketId, "append");
        await worker.ack(appendCmd.command_id, { status: "accepted", data: {} });

        const doneAt = new Date().toISOString();
        await worker.events([
          {
            bot_ticket_id: botTicketId,
            web_ticket_id: ticketId,
            ticket_no: ticketNo,
            seq: 4,
            type: "snapshot",
            at: doneAt,
            data: makeSnapshot("done", {
              turns_count: 2,
              original_text: ticketText,
              result: {
                outcome: "completed",
                summary: "已按 12px 间距完成调整",
                duration_ms: 2100,
                at: doneAt,
              },
              deploy: {
                ok: true,
                rolled_back: false,
                release: "e2e0002",
                failure: null,
                warning: null,
                at: doneAt,
              },
            }),
          },
        ]);
        await page.goto("/agent/tickets");
        await expect(page.getByTestId("ticket-row").first()).toBeVisible({ timeout: 15_000 });
        await assertLayoutAndShot(page, vp, "list");
        await expect(page.getByTestId("ticket-notifications-badge")).toBeVisible({ timeout: 15_000 });
        await page.getByTestId("ticket-notifications-button").click();
        await expect(page.getByTestId("ticket-notifications-panel")).toBeVisible({ timeout: 15_000 });
        await expect(
          page.getByTestId("ticket-notifications-panel").getByRole("link", { name: new RegExp(`已上线，请验收.*${ticketNo}`) }),
        ).toBeVisible({ timeout: 15_000 });
        await assertLayoutAndShot(page, vp, "notifications");

        await page.goto(`/agent/tickets/${ticketId}`);
        await expect(page.getByTestId("ticket-status-badge")).toHaveText("待验收", { timeout: 15_000 });
        const timelineOrder = await page.evaluate(() => {
          const headings = Array.from(document.querySelectorAll("h2"));
          const h = headings.find((el) => (el.textContent || "").trim() === "进展");
          const list = h?.parentElement?.querySelector("ul");
          if (!list) return { questionIdx: -1, answerIdx: -1, texts: [] };
          const texts = Array.from(list.querySelectorAll("li")).map((el) => el.textContent || "");
          return {
            questionIdx: texts.findIndex((t) => t.includes("请补充需要调整的字段名称")),
            answerIdx: texts.findIndex((t) => t.includes("请把筛选栏间距调整为 12px")),
            texts,
          };
        });
        expect.soft(timelineOrder.questionIdx, `timeline question should exist: ${JSON.stringify(timelineOrder.texts)}`).toBeGreaterThanOrEqual(0);
        expect.soft(timelineOrder.answerIdx, `timeline answer should exist: ${JSON.stringify(timelineOrder.texts)}`).toBeGreaterThanOrEqual(0);
        expect.soft(timelineOrder.answerIdx, `timeline should show answer before question (descending): ${JSON.stringify(timelineOrder.texts)}`).toBeLessThan(timelineOrder.questionIdx);
        await assertLayoutAndShot(page, vp, "detail-awaiting-acceptance");
        await assertLayoutAndShot(page, vp, "detail-awaiting-acceptance-timeline", { scrollTarget: { heading: "进展" }, fullPage: false });

        await page.getByRole("button", { name: "可以了" }).click();
        await expect(page.getByTestId("ticket-status-badge")).toHaveText("已完成", { timeout: 15_000 });
        await assertLayoutAndShot(page, vp, "detail-completed");
        await assertLayoutAndShot(page, vp, "detail-completed-timeline", { scrollTarget: { heading: "进展" }, fullPage: false });

        await page.goto("/agent/tickets/new");
        const rejectText = `虚构退回需求（${vp.name}）：调整导出按钮位置`;
        await page.getByLabel("需求描述").fill(rejectText);
        await page.getByTestId("ticket-submit-btn").click();
        await page.waitForURL(/\/agent\/tickets\/[0-9a-f-]+$/i, { timeout: 15_000 });
        const rejectTicketId = page.url().split("/").pop();
        createdTicketIds.push(rejectTicketId);
        await runWorkerToDone(worker, rejectTicketId, rejectText, 1);

        await page.reload();
        await expect(page.getByTestId("ticket-status-badge")).toHaveText("待验收", { timeout: 15_000 });
        await page.locator("#ticket-accept-input").fill("按钮位置仍然偏右，请调整");
        await page.getByRole("button", { name: "还不对" }).click();
        const notOkCmd = await worker.waitForCommand(rejectTicketId, "append");
        expect(notOkCmd.payload?.text).toContain("按钮位置仍然偏右，请调整");
        await worker.ack(notOkCmd.command_id, { status: "accepted", data: {} });
        await page.reload();
        await expect(page.getByText("按钮位置仍然偏右，请调整")).toBeVisible({ timeout: 15_000 });

        collector.assertNone();
      } finally {
        await context.close();
      }
    });
  }

  test("case8.role_visibility_matrix_matches_design_8_1", async ({ browser }) => {
    await worker.heartbeat(0, null);
    const requesterCookie = await apiLogin(users.requester.username, users.requester.password);
    const normalText = "虚构普通工单正文：优化列表筛选文案";
    const financeText = "虚构财务工单正文：核对演示金额 98765.43";

    const createViaApi = async (payload) => {
      const res = await fetch(`${apiBaseURL.replace(/\/$/, "")}/api/v1/business-query/tickets`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: requesterCookie },
        body: JSON.stringify({ client_request_id: randomUUID(), ...payload }),
        signal: AbortSignal.timeout(15_000),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`seed ticket failed: ${res.status} ${JSON.stringify(body)}`);
      createdTicketIds.push(body.data.id);
      return body.data.id;
    };

    const normalTicketId = await createViaApi({ text: normalText, module: "sales", finance_related: false });
    await runWorkerToDone(worker, normalTicketId, normalText, 1);

    const financeTicketId = await createViaApi({ text: financeText, module: "finance", finance_related: true });
    await runWorkerToDone(worker, financeTicketId, financeText, 1);

    const matrix = [
      {
        user: users.ordinary,
        normal: { bodyVisible: true, redacted: false, append: true, accept: false, revert: false },
        finance: { inaccessible: true },
      },
      {
        user: users.finance,
        normal: { bodyVisible: true, redacted: false, append: true, accept: false, revert: false },
        finance: { bodyVisible: true, redacted: false, append: true, accept: false, revert: false },
      },
      {
        user: users.boss,
        normal: { bodyVisible: true, redacted: false, append: true, accept: true, revert: true },
        finance: { bodyVisible: true, redacted: false, append: true, accept: true, revert: true },
      },
      {
        user: users.admin,
        normal: { bodyVisible: true, redacted: false, append: true, accept: true, revert: true },
        finance: { bodyVisible: false, redacted: true, append: false, accept: true, revert: true },
      },
    ];

    for (const entry of matrix) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
      const page = await context.newPage();
      const collector = attachErrorCollector(page);
      try {
        await uiLogin(page, entry.user.username, entry.user.password);

        await page.goto(`/agent/tickets/${normalTicketId}`);
        await expect(page.getByRole("paragraph").filter({ hasText: normalText })).toBeVisible({ timeout: 15_000 });
        const normalAppendSummary = page.locator("summary", { hasText: "补充说明" });
        if (await normalAppendSummary.count()) {
          await normalAppendSummary.click();
        }
        await expect(page.getByRole("button", { name: "发送补充" })).toHaveCount(entry.normal.append ? 1 : 0);
        await expect(page.getByRole("button", { name: "可以了" })).toHaveCount(entry.normal.accept ? 1 : 0);
        await expect(page.getByRole("button", { name: "还不对" })).toHaveCount(entry.normal.accept ? 1 : 0);
        await expect(page.getByRole("button", { name: "撤销" })).toHaveCount(entry.normal.revert ? 1 : 0);

        if (entry.finance.inaccessible) {
          collector.setAllowResourceError(true);
          await page.goto(`/agent/tickets/${financeTicketId}`);
          await expect(page.getByText(financeText)).toHaveCount(0);
          await expect(page.getByTestId("ticket-status-badge")).toHaveCount(0);
          collector.setAllowResourceError(false);
        } else {
          await page.goto(`/agent/tickets/${financeTicketId}`);
          if (entry.finance.redacted) {
            await expect(page.getByTestId("ticket-redacted-notice")).toBeVisible({ timeout: 15_000 });
            await expect(page.getByText("98765.43")).toHaveCount(0);
            await assertLayoutAndShot(page, VIEWPORTS[0], "finance-redacted");
          } else {
            await expect(page.getByRole("paragraph").filter({ hasText: financeText })).toBeVisible({ timeout: 15_000 });
          }
          const financeAppendSummary = page.locator("summary", { hasText: "补充说明" });
          if (await financeAppendSummary.count()) {
            await financeAppendSummary.click();
          }
          await expect(page.getByRole("button", { name: "发送补充" })).toHaveCount(entry.finance.append ? 1 : 0);
          await expect(page.getByRole("button", { name: "可以了" })).toHaveCount(entry.finance.accept ? 1 : 0);
          await expect(page.getByRole("button", { name: "还不对" })).toHaveCount(entry.finance.accept ? 1 : 0);
          await expect(page.getByRole("button", { name: "撤销" })).toHaveCount(entry.finance.revert ? 1 : 0);
        }

        collector.assertNone();
      } finally {
        await context.close();
      }
    }

    for (const vp of VIEWPORTS.slice(1)) {
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, colorScheme: "light" });
      const page = await context.newPage();
      const collector = attachErrorCollector(page);
      try {
        await uiLogin(page, users.admin.username, users.admin.password);
        await page.goto(`/agent/tickets/${financeTicketId}`);
        await expect(page.getByTestId("ticket-redacted-notice")).toBeVisible({ timeout: 15_000 });
        await expect(page.getByText("98765.43")).toHaveCount(0);
        await assertLayoutAndShot(page, vp, "finance-redacted");
        collector.assertNone();
      } finally {
        await context.close();
      }
    }
  });
});
