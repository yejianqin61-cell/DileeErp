import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { expect, test } from "playwright/test";
import {
  assertBuildFreshness,
  assertTestDatabase,
  attachErrorCollector,
  cleanupTestUsers,
  createTestUser,
  resolveEnv,
  startScriptedApi,
  stopChild,
  uiLogin,
} from "./agent-e2e-harness.mjs";

const { baseURL, apiBaseURL, dbUrl, workerKey } = resolveEnv();
assertTestDatabase(dbUrl);

const tempStorageDir = mkdtempSync(path.join(tmpdir(), "dilee-ui-layout-e2e-"));

if (process.env.PLAYWRIGHT_CHANNEL) {
  test.use({ channel: process.env.PLAYWRIGHT_CHANNEL });
}

test.setTimeout(90_000);

let prisma;
let apiChild;
let user;
const createdUserIds = [];
const createdRoleIds = [];

async function expectNear(actual, expected, label) {
  expect(Math.abs(actual - expected), `${label}: actual=${actual}, expected=${expected}`).toBeLessThanOrEqual(1);
}

async function assertDesktopLayout(page, route, width, height) {
  await page.setViewportSize({ width, height });
  await page.goto(`${baseURL}${route}`);
  await expect(page.getByTestId("app-icon-rail")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("agent-sidebar")).toBeVisible({ timeout: 15_000 });
  const main = page.locator(".agent-layout-main");
  await expect(main).toBeVisible({ timeout: 15_000 });

  const metrics = await page.evaluate(() => {
    const rail = document.querySelector('[data-testid="app-icon-rail"]').getBoundingClientRect();
    const sidebar = document.querySelector('[data-testid="agent-sidebar"]').getBoundingClientRect();
    const mainRect = document.querySelector(".agent-layout-main").getBoundingClientRect();
    const doc = document.documentElement;
    return {
      railLeft: rail.left,
      railRight: rail.right,
      sidebarLeft: sidebar.left,
      sidebarRight: sidebar.right,
      mainLeft: mainRect.left,
      mainRight: mainRect.right,
      scrollWidth: doc.scrollWidth,
      innerWidth: window.innerWidth,
      scrollHeight: doc.scrollHeight,
      innerHeight: window.innerHeight,
    };
  });

  await expectNear(metrics.railLeft, 0, `${route} ${width}x${height} rail.left`);
  await expectNear(metrics.railRight, 56, `${route} ${width}x${height} rail.right`);
  await expectNear(metrics.sidebarLeft, 56, `${route} ${width}x${height} sidebar.left`);
  await expectNear(metrics.sidebarRight, 304, `${route} ${width}x${height} sidebar.right`);
  await expectNear(metrics.mainLeft, 304, `${route} ${width}x${height} main.left`);
  await expectNear(metrics.mainRight, width, `${route} ${width}x${height} main.right`);
  expect(metrics.scrollWidth, `${route} ${width}x${height} horizontal overflow`).toBeLessThanOrEqual(metrics.innerWidth + 1);
  expect(metrics.scrollHeight, `${route} ${width}x${height} vertical overflow`).toBeLessThanOrEqual(metrics.innerHeight + 1);
}

test.describe("agent-ui-layout e2e", () => {
  test.beforeAll(async () => {
    assertBuildFreshness();
    prisma = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    const apiPort = Number(new URL(apiBaseURL).port || 3001);
    apiChild = await startScriptedApi({ port: apiPort, dbUrl, workerKey, tempStorageDir });
    user = await createTestUser(prisma, "laoban", "布局验收林老板", createdUserIds, createdRoleIds);
  });

  test.afterAll(async () => {
    try {
      await cleanupTestUsers(prisma, createdUserIds, createdRoleIds);
    } finally {
      await stopChild(apiChild);
      if (prisma) await prisma.$disconnect();
      rmSync(tempStorageDir, { recursive: true, force: true });
    }
  });

  for (const [width, height] of [[1280, 800], [1440, 900]]) {
    test(`layout.${width}x${height}.agent_and_tickets`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width, height }, colorScheme: "light" });
      const page = await context.newPage();
      const collector = attachErrorCollector(page);
      try {
        await uiLogin(page, baseURL, user.username, user.password);
        await assertDesktopLayout(page, "/agent", width, height);
        await assertDesktopLayout(page, "/agent/tickets", width, height);
        collector.assertNone();
      } finally {
        await context.close();
      }
    });
  }

  test("layout.900px.sidebar_hidden_and_main_starts_at_56", async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 900, height: 800 }, colorScheme: "light" });
    const page = await context.newPage();
    const collector = attachErrorCollector(page);
    try {
      await uiLogin(page, baseURL, user.username, user.password);
      for (const route of ["/agent", "/agent/tickets"]) {
        await page.goto(`${baseURL}${route}`);
        await expect(page.getByTestId("app-icon-rail")).toBeVisible({ timeout: 15_000 });
        await expect(page.getByTestId("agent-sidebar")).toBeHidden({ timeout: 15_000 });
        const metrics = await page.evaluate(() => {
          const mainRect = document.querySelector(".agent-layout-main").getBoundingClientRect();
          const doc = document.documentElement;
          return {
            mainLeft: mainRect.left,
            mainRight: mainRect.right,
            scrollWidth: doc.scrollWidth,
            innerWidth: window.innerWidth,
          };
        });
        await expectNear(metrics.mainLeft, 56, `${route} 900px main.left`);
        await expectNear(metrics.mainRight, 900, `${route} 900px main.right`);
        expect(metrics.scrollWidth, `${route} 900px horizontal overflow`).toBeLessThanOrEqual(metrics.innerWidth + 1);
      }
      collector.assertNone();
    } finally {
      await context.close();
    }
  });

  test("tickets.list_geometry_centered_todo_above_and_right_aligned", async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
    const page = await context.newPage();
    const collector = attachErrorCollector(page);
    const createdTicketIds = [];
    try {
      const now = new Date();
      const rows = [
        {
          ticketNo: "T-U401",
          botTicketId: `tk_u4_layout_1_${Date.now()}`,
          title: "布局验收待验收工单",
          execState: "done",
          acceptedAt: null,
        },
        {
          ticketNo: "T-U402",
          botTicketId: `tk_u4_layout_2_${Date.now()}`,
          title: "布局验收需补充工单",
          execState: "needs_info",
          acceptedAt: null,
        },
        {
          ticketNo: "T-U403",
          botTicketId: `tk_u4_layout_3_${Date.now()}`,
          title: "布局验收进行中工单",
          execState: "building",
          acceptedAt: null,
        },
      ];
      for (const item of rows) {
        const created = await prisma.agentTicket.create({
          data: {
            source: "web",
            requesterId: user.id,
            ticketNo: item.ticketNo,
            botTicketId: item.botTicketId,
            title: item.title,
            originalText: item.title,
            module: "sales",
            visibility: "normal",
            execState: item.execState,
            acceptedAt: item.acceptedAt,
            createdAt: now,
            updatedAt: now,
          },
          select: { id: true },
        });
        createdTicketIds.push(created.id);
      }

      await uiLogin(page, baseURL, user.username, user.password);
      for (const [width, height] of [[1280, 800], [1440, 900]]) {
        await page.setViewportSize({ width, height });
        await page.goto(`${baseURL}/agent/tickets`);
        await expect(page.getByTestId("ticket-list-content")).toBeVisible({ timeout: 15_000 });
        await expect(page.getByTestId("ticket-action-required-section")).toBeVisible({ timeout: 15_000 });
        await expect(page.getByTestId("ticket-table")).toBeVisible({ timeout: 15_000 });
        const metrics = await page.evaluate(() => {
          const main = document.querySelector(".agent-layout-main").getBoundingClientRect();
          const content = document.querySelector('[data-testid="ticket-list-content"]').getBoundingClientRect();
          const header = document.querySelector('[data-testid="ticket-list-content"] header').getBoundingClientRect();
          const todo = document.querySelector('[data-testid="ticket-action-required-section"]').getBoundingClientRect();
          const table = document.querySelector('[data-testid="ticket-table"]').getBoundingClientRect();
          const createBtn = document.querySelector('[data-testid="ticket-create-link"]')?.getBoundingClientRect() ?? null;
          const doc = document.documentElement;
          return {
            mainCenterX: main.left + main.width / 2,
            contentCenterX: content.left + content.width / 2,
            headerRight: header.right,
            createBtnRight: createBtn ? createBtn.right : null,
            todoBottom: todo.bottom,
            tableTop: table.top,
            scrollWidth: doc.scrollWidth,
            innerWidth: window.innerWidth,
          };
        });
        expect(
          Math.abs(metrics.contentCenterX - metrics.mainCenterX),
          `${width}x${height} ticket-list-content center vs main center`,
        ).toBeLessThanOrEqual(2);
        expect(metrics.todoBottom, `${width}x${height} todo section above table`).toBeLessThanOrEqual(metrics.tableTop);
        if (metrics.createBtnRight !== null) {
          expect(
            Math.abs(metrics.createBtnRight - metrics.headerRight),
            `${width}x${height} create button aligned with header right`,
          ).toBeLessThanOrEqual(2);
        }
        expect(metrics.scrollWidth, `${width}x${height} horizontal overflow`).toBeLessThanOrEqual(metrics.innerWidth + 1);
      }
      collector.assertNone();
    } finally {
      if (createdTicketIds.length > 0) {
        await prisma.agentTicket.deleteMany({ where: { id: { in: createdTicketIds } } });
      }
      await context.close();
    }
  });

  test("tickets.detail_layout_sticky_buttons_and_single_column_1100px", async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
    const page = await context.newPage();
    const collector = attachErrorCollector(page);
    let ticketId = null;
    try {
      const now = new Date();
      const created = await prisma.agentTicket.create({
        data: {
          source: "web",
          requesterId: user.id,
          ticketNo: "T-U501",
          botTicketId: `tk_u5_layout_${Date.now()}`,
          title: "调宽销售订单列表的筛选栏间距",
          originalText: "销售订单列表，太挤了，间距改成 12px",
          brief: "把销售订单列表筛选栏各项之间的间距统一改为 12px，避免选项挤在一起。",
          module: "sales",
          pagePath: "/sales/orders",
          visibility: "normal",
          execState: "done",
          acceptedAt: null,
          execSnapshot: {
            state: "done",
            result: {
              outcome: "completed",
              summary: "筛选栏间距已统一为 12px，查询逻辑没有改动。",
              duration_ms: 12000,
              at: now.toISOString(),
            },
            deploy: {
              ok: true,
              rolled_back: false,
              release: "rel-u501",
              failure: null,
              warning: null,
              at: now.toISOString(),
            },
          },
          createdAt: now,
          updatedAt: now,
        },
        select: { id: true },
      });
      ticketId = created.id;

      const longMessages = [];
      for (let i = 0; i < 16; i += 1) {
        const at = new Date(now.getTime() - (16 - i) * 60_000);
        longMessages.push({
          ticketId,
          authorId: user.id,
          kind: "append",
          body: `第 ${i + 1} 条长进展记录：确认筛选栏在不同分辨率下的对齐与换行表现，确保表格列宽不会被挤压。`,
          createdAt: at,
        });
      }
      await prisma.agentTicketMessage.createMany({ data: longMessages });

      await uiLogin(page, baseURL, user.username, user.password);
      await page.goto(`${baseURL}/agent/tickets/${ticketId}`);
      await expect(page.getByTestId("ticket-detail-layout")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("ticket-primary-action")).toBeVisible({ timeout: 15_000 });

      const metrics1280 = await page.evaluate(() => {
        const main = document.querySelector('[data-testid="ticket-detail-main"]').getBoundingClientRect();
        const side = document.querySelector('aside[aria-label="状态与操作"]').getBoundingClientRect();
        const okBtn = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === "可以了")?.getBoundingClientRect() ?? null;
        const badBtn = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === "还不对")?.getBoundingClientRect() ?? null;
        const doc = document.documentElement;
        return {
          sideWidth: side.width,
          gap: side.left - main.right,
          sideTopBeforeScroll: side.top,
          okBtn,
          badBtn,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          scrollWidth: doc.scrollWidth,
        };
      });

      await expectNear(metrics1280.sideWidth, 316, "1280x800 right col width");
      await expectNear(metrics1280.gap, 56, "1280x800 column gap");
      expect(metrics1280.okBtn, "可以了 button exists").not.toBeNull();
      expect(metrics1280.badBtn, "还不对 button exists").not.toBeNull();
      expect(metrics1280.okBtn.top, "可以了 top in viewport").toBeGreaterThanOrEqual(0);
      expect(metrics1280.okBtn.bottom, "可以了 bottom in viewport").toBeLessThanOrEqual(metrics1280.innerHeight);
      expect(metrics1280.badBtn.top, "还不对 top in viewport").toBeGreaterThanOrEqual(0);
      expect(metrics1280.badBtn.bottom, "还不对 bottom in viewport").toBeLessThanOrEqual(metrics1280.innerHeight);
      expect(metrics1280.scrollWidth, "1280x800 horizontal overflow").toBeLessThanOrEqual(metrics1280.innerWidth + 1);

      await page.evaluate(() => {
        const scroller = document.querySelector(".agent-layout-main");
        if (scroller) scroller.scrollTop = 600;
      });
      await page.waitForTimeout(100);
      const sideTopAfterScroll = await page.evaluate(
        () => document.querySelector('aside[aria-label="状态与操作"]').getBoundingClientRect().top,
      );
      await expectNear(sideTopAfterScroll, 18, "sticky right col top after scroll 600");
      await page.evaluate(() => {
        const scroller = document.querySelector(".agent-layout-main");
        if (scroller) scroller.scrollTop = 900;
      });
      await page.waitForTimeout(100);
      const sideTopAfterMoreScroll = await page.evaluate(
        () => document.querySelector('aside[aria-label="状态与操作"]').getBoundingClientRect().top,
      );
      await expectNear(sideTopAfterMoreScroll, 18, "sticky right col top after scroll 900");

      await page.setViewportSize({ width: 1100, height: 800 });
      await page.waitForTimeout(100);
      const metrics1100 = await page.evaluate(() => {
        const main = document.querySelector('[data-testid="ticket-detail-main"]').getBoundingClientRect();
        const side = document.querySelector('aside[aria-label="状态与操作"]').getBoundingClientRect();
        const doc = document.documentElement;
        return {
          sideBottom: side.bottom,
          mainTop: main.top,
          scrollWidth: doc.scrollWidth,
          innerWidth: window.innerWidth,
        };
      });
      expect(metrics1100.sideBottom, "1100px right col above main content").toBeLessThanOrEqual(metrics1100.mainTop + 1);
      expect(metrics1100.scrollWidth, "1100px horizontal overflow").toBeLessThanOrEqual(metrics1100.innerWidth + 1);

      collector.assertNone();
    } finally {
      if (ticketId) {
        await prisma.agentTicketMessage.deleteMany({ where: { ticketId } });
        await prisma.agentTicket.deleteMany({ where: { id: ticketId } });
      }
      await context.close();
    }
  });

  test("topbar.sales_user_menu_aligned_without_underline", async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
    const page = await context.newPage();
    const collector = attachErrorCollector(page);
    try {
      await uiLogin(page, baseURL, user.username, user.password);
      await page.goto(`${baseURL}/sales`);
      const account = page.getByTestId("user-menu-account");
      await expect(account).toBeVisible({ timeout: 15_000 });

      const metrics = await page.evaluate(() => {
        const link = document.querySelector('[data-testid="user-menu-account"]');
        const dot = link.querySelector(".user-dot");
        const name = link.querySelector(".user-menu-name");
        const role = link.querySelector('[data-testid="user-menu-role"]');
        const centerY = (el) => {
          const r = el.getBoundingClientRect();
          return r.top + r.height / 2;
        };
        return {
          dotY: centerY(dot),
          nameY: centerY(name),
          roleY: centerY(role),
          linkDecoration: getComputedStyle(link).textDecorationLine,
          nameDecoration: getComputedStyle(name).textDecorationLine,
          roleDecoration: getComputedStyle(role).textDecorationLine,
        };
      });

      await expectNear(metrics.dotY, metrics.nameY, "avatar vs name centerY");
      await expectNear(metrics.nameY, metrics.roleY, "name vs role centerY");
      expect(metrics.linkDecoration).toBe("none");
      expect(metrics.nameDecoration).toBe("none");
      expect(metrics.roleDecoration).toBe("none");
      collector.assertNone();
    } finally {
      await context.close();
    }
  });

  for (const [width, height] of [[1280, 800], [1440, 900]]) {
    test(`u2.conversation_layout.${width}x${height}`, async ({ browser }) => {
      const longAnswer = Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 行测试回复：订单进度正常，正在安排后续装订与发货。`).join("\n\n");
      const sessionRow = await prisma.agentSession.create({
        data: {
          userId: user.id,
          title: "U2 布局验收会话",
        },
      });
      await prisma.agentRun.create({
        data: {
          sessionId: sessionRow.id,
          userId: user.id,
          clientMessageId: `00000000-0000-4000-8000-${String(width).padStart(12, "0")}`,
          question: "请列出本周所有延期风险订单的详细进度。",
          state: "completed",
          answer: longAnswer,
          accessLevel: "financial",
        },
      });

      const context = await browser.newContext({ viewport: { width, height }, colorScheme: "light" });
      const page = await context.newPage();
      const collector = attachErrorCollector(page);
      try {
        await uiLogin(page, baseURL, user.username, user.password);

        await page.goto(`${baseURL}/agent?new=1`);
        await expect(page.getByTestId("agent-welcome-heading")).toBeVisible({ timeout: 15_000 });
        const welcomeMetrics = await page.evaluate(() => {
          const mainRect = document.querySelector(".agent-layout-main").getBoundingClientRect();
          const compRect = document.querySelector('[data-testid="agent-composer-box"]').getBoundingClientRect();
          const sendRect = document.querySelector('[data-testid="business-query-submit"]').getBoundingClientRect();
          const sendStyle = getComputedStyle(document.querySelector('[data-testid="business-query-submit"]'));
          const topbar = document.querySelector('[data-testid="agent-topbar"]');
          return {
            mainCenterX: mainRect.left + mainRect.width / 2,
            compCenterX: compRect.left + compRect.width / 2,
            compWidth: compRect.width,
            compCenterY: compRect.top + compRect.height / 2,
            innerHeight: window.innerHeight,
            sendWidth: sendRect.width,
            sendHeight: sendRect.height,
            sendRadius: sendStyle.borderRadius,
            hasOldToolbar: Boolean(document.querySelector(".agent-toolbar")),
            topbarDisplay: topbar ? getComputedStyle(topbar).display : "none",
          };
        });

        await expectNear(welcomeMetrics.compWidth, 736, `welcome ${width} composer width`);
        await expectNear(welcomeMetrics.compCenterX, welcomeMetrics.mainCenterX, `welcome ${width} composer centerX`);
        expect(welcomeMetrics.compCenterY, `welcome ${width} composer near middle`).toBeGreaterThan(height * 0.3);
        expect(welcomeMetrics.compCenterY, `welcome ${width} composer near middle`).toBeLessThan(height * 0.6);
        await expectNear(welcomeMetrics.sendWidth, welcomeMetrics.sendHeight, `welcome ${width} send button square`);
        expect(welcomeMetrics.sendRadius, `welcome ${width} send button circular`).toBe("50%");
        expect(welcomeMetrics.hasOldToolbar).toBe(false);
        expect(welcomeMetrics.topbarDisplay).toBe("none");

        await page.goto(`${baseURL}/agent?session=${encodeURIComponent(sessionRow.id)}`);
        await expect(page.getByTestId("agent-thread")).toBeVisible({ timeout: 15_000 });

        const beforeScroll = await page.evaluate(() => {
          const mainRect = document.querySelector(".agent-layout-main").getBoundingClientRect();
          const threadRect = document.querySelector('[data-testid="agent-thread"]').getBoundingClientRect();
          const compRect = document.querySelector('[data-testid="agent-composer-box"]').getBoundingClientRect();
          const scrollEl = document.querySelector('[data-testid="agent-scroll"]');
          const doc = document.documentElement;
          return {
            mainCenterX: mainRect.left + mainRect.width / 2,
            threadWidth: threadRect.width,
            threadCenterX: threadRect.left + threadRect.width / 2,
            compWidth: compRect.width,
            compCenterX: compRect.left + compRect.width / 2,
            compTop: compRect.top,
            compBottom: compRect.bottom,
            scrollHeight: scrollEl.scrollHeight,
            clientHeight: scrollEl.clientHeight,
            docScrollHeight: doc.scrollHeight,
            innerHeight: window.innerHeight,
            avatarCount: document.querySelectorAll(".agent-avatar").length,
          };
        });

        await expectNear(beforeScroll.threadWidth, 736, `chat ${width} thread width`);
        await expectNear(beforeScroll.threadCenterX, beforeScroll.mainCenterX, `chat ${width} thread centerX`);
        await expectNear(beforeScroll.compWidth, 736, `chat ${width} composer width`);
        await expectNear(beforeScroll.compCenterX, beforeScroll.mainCenterX, `chat ${width} composer centerX`);
        expect(beforeScroll.compBottom, `chat ${width} composer near bottom`).toBeGreaterThan(height - 70);
        expect(beforeScroll.docScrollHeight, `chat ${width} doc no scroll`).toBeLessThanOrEqual(beforeScroll.innerHeight + 1);
        expect(beforeScroll.avatarCount, `chat ${width} no assistant avatar`).toBe(0);
        expect(beforeScroll.scrollHeight, `chat ${width} thread scrollable`).toBeGreaterThan(beforeScroll.clientHeight);

        const afterScroll = await page.evaluate(() => {
          const scrollEl = document.querySelector('[data-testid="agent-scroll"]');
          scrollEl.scrollTop = 0;
          const compRect = document.querySelector('[data-testid="agent-composer-box"]').getBoundingClientRect();
          return {
            compTop: compRect.top,
            compBottom: compRect.bottom,
            docScrollHeight: document.documentElement.scrollHeight,
            innerHeight: window.innerHeight,
          };
        });

        await expectNear(afterScroll.compTop, beforeScroll.compTop, `chat ${width} composer top fixed on scroll`);
        await expectNear(afterScroll.compBottom, beforeScroll.compBottom, `chat ${width} composer bottom fixed on scroll`);
        expect(afterScroll.docScrollHeight).toBeLessThanOrEqual(afterScroll.innerHeight + 1);

        collector.assertNone();
      } finally {
        await context.close();
        await prisma.agentRun.deleteMany({ where: { sessionId: sessionRow.id } });
        await prisma.agentSession.deleteMany({ where: { id: sessionRow.id } });
      }
    });
  }

  test("u3.draft_card_layout_736px_and_buttons_visible_1280x800", async ({ browser }) => {
    const sessionRow = await prisma.agentSession.create({
      data: {
        userId: user.id,
        title: "筛选栏间距太挤",
      },
    });
    const runRow = await prisma.agentRun.create({
      data: {
        sessionId: sessionRow.id,
        userId: user.id,
        clientMessageId: "00000000-0000-4000-8000-000000000301",
        question: "销售订单列表，太挤了，间距改成 12px",
        state: "completed",
        answer: "整理好了，你看对不对。",
        accessLevel: "full",
      },
    });
    await prisma.agentRunEvent.create({
      data: {
        runId: runRow.id,
        seq: 1,
        type: "ticket_draft",
        payload: {
          title: "调宽销售订单列表的筛选栏间距",
          goal: "把销售订单列表筛选栏各项之间的间距统一改为 12px，避免选项挤在一起。",
          acceptance: ["筛选栏各项间距都是 12px", "筛选条件和查询结果不受影响"],
          module: "sales",
          page_path: "/sales/orders",
          finance_related: false,
          open_questions: [],
          original_text: "销售订单列表，太挤了，间距改成 12px",
          similar: [],
        },
      },
    });

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
    const page = await context.newPage();
    const collector = attachErrorCollector(page);
    try {
      await uiLogin(page, baseURL, user.username, user.password);
      await page.goto(`${baseURL}/agent?session=${encodeURIComponent(sessionRow.id)}`);
      const card = page.getByTestId("ticket-draft-card");
      await expect(card).toBeVisible({ timeout: 15_000 });
      await page.getByTestId("ticket-draft-bar").scrollIntoViewIfNeeded();

      const metrics = await page.evaluate(() => {
        const threadRect = document.querySelector('[data-testid="agent-thread"]').getBoundingClientRect();
        const cardRect = document.querySelector('[data-testid="ticket-draft-card"]').getBoundingClientRect();
        const bar = document.querySelector('[data-testid="ticket-draft-bar"]');
        const buttons = Array.from(bar.querySelectorAll("button")).map((btn) => {
          const r = btn.getBoundingClientRect();
          return {
            text: btn.textContent?.trim(),
            left: r.left,
            right: r.right,
            top: r.top,
            bottom: r.bottom,
            width: r.width,
            height: r.height,
          };
        });
        return {
          threadWidth: threadRect.width,
          cardWidth: cardRect.width,
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          buttons,
        };
      });

      await expectNear(metrics.cardWidth, 736, "draft card width 736px");
      await expectNear(metrics.cardWidth, metrics.threadWidth, "draft card matches thread width");
      expect(metrics.scrollWidth, "no horizontal overflow").toBeLessThanOrEqual(metrics.innerWidth);
      expect(metrics.buttons.length, "three action buttons in bar").toBe(3);
      for (const btn of metrics.buttons) {
        expect(btn.width, `${btn.text} visible width`).toBeGreaterThan(0);
        expect(btn.height, `${btn.text} visible height`).toBeGreaterThan(0);
        expect(btn.left, `${btn.text} within left viewport`).toBeGreaterThanOrEqual(0);
        expect(btn.right, `${btn.text} within right viewport`).toBeLessThanOrEqual(metrics.innerWidth);
        expect(btn.top, `${btn.text} within top viewport`).toBeGreaterThanOrEqual(0);
        expect(btn.bottom, `${btn.text} within bottom viewport`).toBeLessThanOrEqual(metrics.innerHeight);
      }

      collector.assertNone();
    } finally {
      await context.close();
      await prisma.agentRunEvent.deleteMany({ where: { runId: runRow.id } });
      await prisma.agentRun.deleteMany({ where: { sessionId: sessionRow.id } });
      await prisma.agentSession.deleteMany({ where: { id: sessionRow.id } });
    }
  });

  test("sidebar.long_title_ellipsis_no_overflow_and_menu_clickable", async ({ browser }) => {
    const longTitle = "帮我建一个销售订单筛选栏间距调整以及移动端响应式折行优化还有导出列宽对齐和金额汇总千分位展示修复的综合测试工单标题超过六十字";
    const shortTitle = "十月订单";
    const longSession = await prisma.agentSession.create({
      data: {
        userId: user.id,
        title: longTitle,
      },
    });
    const shortSession = await prisma.agentSession.create({
      data: {
        userId: user.id,
        title: shortTitle,
      },
    });
    const runRow = await prisma.agentRun.create({
      data: {
        sessionId: longSession.id,
        userId: user.id,
        clientMessageId: "00000000-0000-4000-8000-000000000601",
        question: longTitle,
        state: "completed",
        answer: "已收到。",
        accessLevel: "full",
      },
    });

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
    const page = await context.newPage();
    const collector = attachErrorCollector(page);
    try {
      await uiLogin(page, baseURL, user.username, user.password);
      await page.goto(`${baseURL}/agent?session=${encodeURIComponent(longSession.id)}`);
      const longItem = page.locator(`[data-testid="agent-sidebar-item"][data-session-id="${longSession.id}"]`);
      const shortItem = page.locator(`[data-testid="agent-sidebar-item"][data-session-id="${shortSession.id}"]`);
      await expect(longItem).toBeVisible({ timeout: 15_000 });
      await expect(shortItem).toBeVisible({ timeout: 15_000 });

      const metrics = await page.evaluate(({ longId, shortId }) => {
        const sidebar = document.querySelector('[data-testid="agent-sidebar"]');
        const sidebarRect = sidebar.getBoundingClientRect();
        const sidebarStyle = getComputedStyle(sidebar);
        const contentLeft = sidebarRect.left + parseFloat(sidebarStyle.borderLeftWidth) + parseFloat(sidebarStyle.paddingLeft);
        const contentRight = sidebarRect.right - parseFloat(sidebarStyle.borderRightWidth) - parseFloat(sidebarStyle.paddingRight);

        const longBtn = document.querySelector(`[data-testid="agent-sidebar-item"][data-session-id="${longId}"]`);
        const longRow = longBtn.closest('[data-testid="agent-sidebar-row"]');
        const shortBtn = document.querySelector(`[data-testid="agent-sidebar-item"][data-session-id="${shortId}"]`);
        const shortRow = shortBtn.closest('[data-testid="agent-sidebar-row"]');
        const longMore = longRow.querySelector('[data-testid="agent-sidebar-more"]');
        const topbarTitle = document.querySelector('[data-testid="agent-topbar-title"]');
        const topbarTitleRect = topbarTitle.getBoundingClientRect();

        const longRowRect = longRow.getBoundingClientRect();
        const shortRowRect = shortRow.getBoundingClientRect();
        const longBtnRect = longBtn.getBoundingClientRect();
        const longMoreRect = longMore.getBoundingClientRect();

        return {
          contentLeft,
          contentRight,
          longRowLeft: longRowRect.left,
          longRowRight: longRowRect.right,
          shortRowLeft: shortRowRect.left,
          shortRowRight: shortRowRect.right,
          longBtnScrollWidth: longBtn.scrollWidth,
          longBtnClientWidth: longBtn.clientWidth,
          longBtnTextOverflow: getComputedStyle(longBtn).textOverflow,
          longBtnTitle: longBtn.getAttribute("title"),
          longBtnRight: longBtnRect.right,
          longMoreLeft: longMoreRect.left,
          topbarScrollWidth: topbarTitle.scrollWidth,
          topbarClientWidth: topbarTitle.clientWidth,
          topbarTextOverflow: getComputedStyle(topbarTitle).textOverflow,
          topbarTitle: topbarTitle.getAttribute("title"),
          topbarTitleWidth: topbarTitleRect.width,
        };
      }, { longId: longSession.id, shortId: shortSession.id });

      expect(metrics.longRowRight, "long title row right within sidebar content").toBeLessThanOrEqual(metrics.contentRight + 1);
      await expectNear(metrics.longRowLeft, metrics.shortRowLeft, "long row left matches short row left");
      await expectNear(metrics.longRowRight, metrics.shortRowRight, "long row right matches short row right");
      expect(metrics.longBtnScrollWidth, "long title text overflows button").toBeGreaterThan(metrics.longBtnClientWidth);
      expect(metrics.longBtnTextOverflow, "long title uses ellipsis").toBe("ellipsis");
      expect(metrics.longBtnTitle, "full title in title attribute").toBe(longTitle);
      expect(metrics.longMoreLeft, "more button does not overlap title button").toBeGreaterThanOrEqual(metrics.longBtnRight - 1);
      expect(metrics.topbarTextOverflow, "topbar title uses ellipsis").toBe("ellipsis");
      expect(metrics.topbarTitle, "topbar full title in title attribute").toBe(longTitle);

      const longRow = longItem.locator("..");
      const moreBtn = longRow.getByTestId("agent-sidebar-more");
      await longRow.hover();
      await expect(moreBtn).toBeVisible();
      const hoverOpacity = await moreBtn.evaluate((el) => Number(getComputedStyle(el).opacity));
      expect(hoverOpacity, "more button visible on hover").toBe(1);
      await moreBtn.click();
      await expect(page.getByTestId("agent-sidebar-menu")).toBeVisible();
      await page.keyboard.press("Escape");

      await longItem.focus();
      const focusOpacity = await moreBtn.evaluate((el) => Number(getComputedStyle(el).opacity));
      expect(focusOpacity, "more button visible on keyboard focus").toBe(1);

      const searchInput = page.getByTestId("agent-sidebar-search");
      await searchInput.fill("综合测试工单标题");
      await expect(longItem).toBeVisible();
      const searchRight = await longItem.locator("..").evaluate((el) => el.getBoundingClientRect().right);
      expect(searchRight, "search result row right within sidebar content").toBeLessThanOrEqual(metrics.contentRight + 1);
      await searchInput.fill("");

      await page.setViewportSize({ width: 820, height: 800 });
      await page.getByTestId("agent-history-open").click();
      const historyDialog = page.getByTestId("agent-history-dialog");
      await expect(historyDialog).toBeVisible({ timeout: 15_000 });
      const historyItem = historyDialog.locator(`[data-testid="agent-history-item"][data-session-id="${longSession.id}"]`);
      await expect(historyItem).toBeVisible({ timeout: 15_000 });
      const historyMetrics = await page.evaluate((longId) => {
        const dialog = document.querySelector('[data-testid="agent-history-dialog"]');
        const dialogRect = dialog.getBoundingClientRect();
        const item = dialog.querySelector(`[data-testid="agent-history-item"][data-session-id="${longId}"]`);
        const row = item.closest('[data-testid="agent-history-row"]');
        const titleEl = item.querySelector(".agent-history-item-title");
        return {
          dialogRight: dialogRect.right,
          rowRight: row.getBoundingClientRect().right,
          titleScrollWidth: titleEl.scrollWidth,
          titleClientWidth: titleEl.clientWidth,
          titleTextOverflow: getComputedStyle(titleEl).textOverflow,
          titleAttr: titleEl.getAttribute("title"),
        };
      }, longSession.id);
      expect(historyMetrics.rowRight, "history row right within dialog").toBeLessThanOrEqual(historyMetrics.dialogRight + 1);
      expect(historyMetrics.titleTextOverflow, "history title uses ellipsis").toBe("ellipsis");
      expect(historyMetrics.titleAttr, "history full title in title attribute").toBe(longTitle);
      expect(historyMetrics.titleScrollWidth, "history title overflows and truncates").toBeGreaterThan(historyMetrics.titleClientWidth);

      collector.assertNone();
    } finally {
      await context.close();
      await prisma.agentRun.deleteMany({ where: { sessionId: longSession.id } });
      await prisma.agentSession.deleteMany({ where: { id: { in: [longSession.id, shortSession.id] } } });
    }
  });
});
