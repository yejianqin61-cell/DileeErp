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
});
