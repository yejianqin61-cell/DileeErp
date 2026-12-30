import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import AgentPage from "../app/agent/page";
import { AgentSettingsContext } from "../features/agent-chat/settings/settings";
import { Sheet, SheetContent, SheetTitle } from "../components/ui/sheet";
import { TicketNotificationsPanel } from "../components/agent/ticket-notifications-panel";
import type { TicketSummary } from "../lib/agent-tickets";
import type { SessionProfile } from "../lib/session";
import { SessionContext } from "../lib/session-context";
import { TicketSummaryContext } from "../lib/ticket-summary-context";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/agent",
}));

const profile: SessionProfile = {
  id: "u-1",
  username: "tester",
  display_name: "测试员",
  role_keys: ["xiaoshou"],
  surface_roles: ["sales"],
  surface_scope: "general",
  surface_sections: ["home", "agent"],
  module_keys: ["sales"],
};

const summaryEnabled = (): TicketSummary => ({
  action_required: 0,
  unread: 1,
  worker: {
    online: true,
    last_seen_at: "2026-12-30T10:00:00.000Z",
    current_ticket_no: null,
    queue_length: 0,
  },
  enabled: true,
  can_create: true,
});

const server = setupServer();

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => {
  server.resetHandlers();
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/agent");
});
afterAll(() => server.close());

beforeEach(() => {
  window.history.replaceState(null, "", "/agent");
  server.use(
    http.get("/api/v1/business-query/sessions", () =>
      HttpResponse.json({ data: { sessions: [], truncated: false }, meta: {} }),
    ),
    http.get("/api/v1/notifications/unread-count", () =>
      HttpResponse.json({ data: { count: 1 }, meta: {} }),
    ),
    http.get("/api/v1/notifications", () =>
      HttpResponse.json({
        data: {
          items: [
            {
              id: "n-1",
              ticket_id: "t-1",
              ticket_no: "T-0001",
              kind: "needs_info",
              title: "需要补充说明",
              read_at: null,
              created_at: "2026-12-30T08:00:00.000Z",
            },
          ],
        },
        meta: {},
      }),
    ),
  );
});

function renderWithLang(ui: React.ReactElement, lang: "zh" | "en" = "zh") {
  return render(
    <SessionContext.Provider value={profile}>
      <TicketSummaryContext.Provider
        value={{
          summary: summaryEnabled(),
          loaded: true,
          error: "",
          refresh: async () => undefined,
        }}
      >
        <AgentSettingsContext.Provider
          value={{
            settings: { theme: "light", locale: lang === "en" ? "en-US" : "zh-CN" },
            theme: "light",
            update: () => undefined,
          }}
        >
          {ui}
        </AgentSettingsContext.Provider>
      </TicketSummaryContext.Provider>
    </SessionContext.Provider>,
  );
}

function makeDraftRun(draftOverrides: Record<string, unknown> = {}) {
  return {
    run_id: "r-polish-draft",
    state: "completed",
    question: "帮我整理需求",
    answer: "已整理好工单草稿。",
    sources: [],
    latest_seq: 5,
    error_code: null,
    access_level: "operational",
    created_at: "2026-12-30T10:00:00.000Z",
    ticket_draft: {
      title: "导出报表",
      goal: "支持导出 CSV",
      acceptance: ["导出按钮可见"],
      open_questions: [],
      module: "sales",
      page_path: "/sales/orders",
      finance_related: true,
      original_text: "我要导出报表",
      similar: [],
      status: "ready",
      ticket: null,
      ...draftOverrides,
    },
  };
}

describe("agent UI polish", () => {
  it("草稿卡原本涉及金额改为不涉及后，摘要显示完整句提醒（中文），表单内保留原提醒", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/agent?session=s-polish");
    server.use(
      http.get("/api/v1/business-query/sessions/s-polish", () =>
        HttpResponse.json({
          data: {
            session_id: "s-polish",
            runs: [makeDraftRun()],
          },
          meta: {},
        }),
      ),
    );

    renderWithLang(<AgentPage />, "zh");
    await user.click(await screen.findByTestId("ticket-draft-edit"));
    await user.click(screen.getByTestId("ticket-draft-finance"));
    expect(screen.getByTestId("ticket-draft-finance-warning")).toHaveTextContent(
      "取消后，所有同事都能看到这张工单",
    );
    await user.click(screen.getByTestId("ticket-draft-done-edit"));
    expect(screen.getByTestId("ticket-draft-finance-warning")).toHaveTextContent(
      "已改为不涉及金额，建单后所有同事都能看到这张工单。",
    );
  });

  it("草稿卡原本涉及金额改为不涉及后，摘要显示完整句提醒（英文），表单内保留原提醒", async () => {
    const user = userEvent.setup();
    window.localStorage.setItem(
      "dilee.agent.settings",
      JSON.stringify({ theme: "light", locale: "en-US" }),
    );
    window.history.replaceState(null, "", "/agent?session=s-polish-en");
    server.use(
      http.get("/api/v1/business-query/sessions/s-polish-en", () =>
        HttpResponse.json({
          data: {
            session_id: "s-polish-en",
            runs: [{ ...makeDraftRun(), run_id: "r-polish-draft-en" }],
          },
          meta: {},
        }),
      ),
    );

    renderWithLang(<AgentPage />, "en");
    await user.click(await screen.findByTestId("ticket-draft-edit"));
    await user.click(screen.getByTestId("ticket-draft-finance"));
    expect(screen.getByTestId("ticket-draft-finance-warning")).toHaveTextContent(
      "After unchecking, all colleagues will be able to see this ticket",
    );
    await user.click(screen.getByTestId("ticket-draft-done-edit"));
    expect(screen.getByTestId("ticket-draft-finance-warning")).toHaveTextContent(
      "Changed to not involving amounts. Once created, all colleagues can see this ticket.",
    );
  });

  it("最后一条是可提交草稿时占位文字为『哪里不对，直接告诉我』，点击提需求后优先显示提需求占位文字", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/agent?session=s-draft-ph");
    server.use(
      http.get("/api/v1/business-query/sessions/s-draft-ph", () =>
        HttpResponse.json({
          data: {
            session_id: "s-draft-ph",
            runs: [{ ...makeDraftRun(), run_id: "r-polish-draft-en" }],
          },
          meta: {},
        }),
      ),
    );

    renderWithLang(<AgentPage />, "zh");
    const input = await screen.findByTestId("agent-input");
    await waitFor(() => {
      expect(input).toHaveAttribute("placeholder", "哪里不对，直接告诉我");
    });

    await user.click(screen.getByTestId("agent-tickets-new-link"));
    expect(input).toHaveAttribute(
      "placeholder",
      "说说遇到的问题或想要的改动，AI 会问清楚后帮你建单",
    );
  });

  it("最后一条草稿已提交时，输入框占位文字不显示『哪里不对，直接告诉我』", async () => {
    window.history.replaceState(null, "", "/agent?session=s-draft-done");
    server.use(
      http.get("/api/v1/business-query/sessions/s-draft-done", () =>
        HttpResponse.json({
          data: {
            session_id: "s-draft-done",
            runs: [
              makeDraftRun({
                status: "submitted",
                ticket: { id: "t-9", ticket_no: "T-0009", display_status: "queued" },
              }),
            ],
          },
          meta: {},
        }),
      ),
    );

    renderWithLang(<AgentPage />, "zh");
    await screen.findByTestId("ticket-draft-submitted");
    const input = screen.getByTestId("agent-input");
    expect(input).not.toHaveAttribute("placeholder", "哪里不对，直接告诉我");
  });

  it("Sheet 右上角关闭按钮的『关闭』文字使用 sr-only，仅读屏可读", () => {
    render(
      <Sheet open>
        <SheetContent>
          <SheetTitle>测试侧栏</SheetTitle>
        </SheetContent>
      </Sheet>,
    );
    const closeText = screen.getByText("关闭");
    expect(closeText).toHaveClass("sr-only");
  });

  it("草稿卡表单样式与通知『全部标为已读』样式符合约定", () => {
    const draftCss = fs.readFileSync(
      path.resolve(__dirname, "../components/agent/agent-ticket-draft-card.module.css"),
      "utf8",
    );
    expect(draftCss).toMatch(/\.addAcceptanceBtn\s*\{[^}]*align-self:\s*flex-start/);
    expect(draftCss).toMatch(/\.addAcceptanceBtn\s*\{[^}]*font-weight:\s*400/);
    expect(draftCss).toMatch(/\.selectTrigger\s*\{[^}]*height:\s*38px/);
    expect(draftCss).toMatch(/\.pagePathInput\s*\{[^}]*height:\s*38px/);
    expect(draftCss).toMatch(/\.pagePathInput\s*\{[^}]*border-radius:\s*10px/);

    const ticketsCss = fs.readFileSync(
      path.resolve(__dirname, "../components/agent/agent-tickets.module.css"),
      "utf8",
    );
    expect(ticketsCss).toMatch(/\.notifMarkAllBtn\s*\{[^}]*font-weight:\s*400/);
    expect(ticketsCss).toMatch(/\.notifMarkAllBtn\s*\{[^}]*border-radius:\s*10px/);
  });

  it("通知窗口打开后『全部标为已读』按钮保留次要按钮并带自定义样式类", async () => {
    const user = userEvent.setup();
    renderWithLang(<TicketNotificationsPanel unreadCount={1} canLoad />);
    await user.click(screen.getByTestId("ticket-notifications-button"));
    const markAllBtn = await screen.findByRole("button", { name: "全部标为已读" });
    expect(markAllBtn).toHaveClass("ui-button-secondary");
    expect(markAllBtn.className).toContain("notifMarkAllBtn");
  });
});
