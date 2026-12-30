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
});
