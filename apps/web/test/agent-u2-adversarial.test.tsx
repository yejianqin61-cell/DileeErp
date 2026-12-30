import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import AgentLayout from "../app/agent/layout";
import AgentPage from "../app/agent/page";
import { AgentComposer } from "../components/agent/agent-composer";
import { AgentConversationHeader } from "../components/agent/agent-conversation-header";
import { AgentAssistantMessage } from "../components/agent/agent-message";
import { AgentToolSteps } from "../components/agent/agent-tool-steps";
import { AgentSettingsContext, DEFAULT_SETTINGS } from "../features/agent-chat/settings/settings";
import { SessionContext } from "../lib/session-context";
import { TicketSummaryContext } from "../lib/ticket-summary-context";
import type { SessionProfile } from "../lib/session";
import type { TicketSummary } from "../lib/agent-tickets";
import { createRef } from "react";

const nav = vi.hoisted(() => ({ pathname: "/agent", push: vi.fn(), replace: vi.fn() }));
const cache = vi.hoisted(() => ({ data: new Map<string, unknown>() }));

vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ push: nav.push, replace: nav.replace, back: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("../lib/business-query-stream", () => ({ followRunStream: vi.fn() }));
vi.mock("../lib/agent-cache-idb", () => ({
  openAgentCacheStore: () => ({
    get: async (key: string) => cache.data.get(key),
    set: async (key: string, value: unknown) => { cache.data.set(key, value); },
    delete: async (key: string) => { cache.data.delete(key); },
    clear: async () => { cache.data.clear(); },
    keys: async () => [...cache.data.keys()],
  }),
}));

const server = setupServer();

const profile: SessionProfile = {
  id: "u-adv",
  username: "advuser",
  display_name: "对抗测试员",
  role_keys: ["laoban"],
  surface_roles: ["laoban"],
  surface_scope: "full",
  surface_sections: ["dashboard", "business-query", "account"],
  module_keys: [],
};

const noCreateSummary: TicketSummary = {
  action_required: 0,
  worker: { online: true, last_seen_at: null, current_ticket_no: null, queue_length: 0 },
  enabled: true,
  can_create: false,
};

function settingsValue(locale: "zh-CN" | "en-US" = "zh-CN") {
  return {
    settings: { ...DEFAULT_SETTINGS, locale },
    theme: "light" as const,
    update: () => {},
  };
}

function renderWithLocale(ui: React.ReactElement, locale: "zh-CN" | "en-US" = "zh-CN") {
  return render(
    <AgentSettingsContext.Provider value={settingsValue(locale)}>
      {ui}
    </AgentSettingsContext.Provider>,
  );
}

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => server.close());
beforeEach(() => {
  nav.pathname = "/agent";
  cache.data.clear();
  window.history.replaceState({}, "", "/agent");
});
afterEach(() => server.resetHandlers());

describe("U2 adversarial tests", () => {
  it("merged queries: duplicate label with completed then failed reports error", async () => {
    renderWithLocale(
      <AgentToolSteps
        steps={[
          { tool: "order_query", operation: "search_orders", status: "completed" },
          { tool: "order_query", operation: "search_orders", status: "failed", code: "AGENT_TOOL_FORBIDDEN" },
        ]}
      />,
    );

    expect(screen.getByTestId("agent-tool-step")).toHaveAttribute("data-status", "error");
    expect(screen.getByTestId("agent-tool-step-toggle").textContent).toBe("没有查到销售订单");
  });

  it("merged queries: running takes precedence over failed", () => {
    renderWithLocale(
      <AgentToolSteps
        steps={[
          { tool: "order_query", operation: "search_orders", status: "failed" },
          { tool: "production_query", operation: "get_operation_progress", status: "running" },
        ]}
      />,
    );

    expect(screen.getByTestId("agent-tool-step")).toHaveAttribute("data-status", "running");
    expect(screen.getByTestId("agent-tool-step-toggle").textContent).toBe("正在查询工序进度");
  });

  it("welcome with enabled=true and can_create=false hides ticket intent and uses non-ticket title", async () => {
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [] }, meta: {} })),
    );

    render(
      <SessionContext.Provider value={profile}>
        <TicketSummaryContext.Provider value={{ summary: noCreateSummary, loaded: true, error: "", refresh: async () => undefined }}>
          <AgentLayout>
            <AgentPage />
          </AgentLayout>
        </TicketSummaryContext.Provider>
      </SessionContext.Provider>,
    );

    await screen.findByTestId("page-agent");
    expect(screen.getByText("今天想查什么？")).toBeVisible();
    expect(screen.queryByTestId("agent-composer-ticket-intent")).toBeNull();
  });

  it("suggestion click fills input without sending", async () => {
    let runPosts = 0;
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [] }, meta: {} })),
      http.post("/api/v1/business-query/sessions/:id/runs", () => {
        runPosts += 1;
        return HttpResponse.json({ data: { run_id: "r-x", state: "planning" }, meta: {} }, { status: 202 });
      }),
    );

    render(
      <SessionContext.Provider value={profile}>
        <TicketSummaryContext.Provider value={{ summary: noCreateSummary, loaded: true, error: "", refresh: async () => undefined }}>
          <AgentLayout>
            <AgentPage />
          </AgentLayout>
        </TicketSummaryContext.Provider>
      </SessionContext.Provider>,
    );

    const suggestions = await screen.findAllByTestId("agent-suggestion");
    await userEvent.click(suggestions[0]);
    expect(screen.getByTestId("agent-input")).toHaveValue(suggestions[0].textContent ?? "");
    expect(screen.getByTestId("page-agent")).toHaveAttribute("data-empty", "true");
    expect(runPosts).toBe(0);
  });

  it("topbar menu supports keyboard navigation, busy delete restriction, and focus return on Escape", async () => {
    const onRename = vi.fn().mockResolvedValue(undefined);
    const onDelete = vi.fn().mockResolvedValue(undefined);

    const { rerender } = renderWithLocale(
      <AgentConversationHeader
        empty={false}
        title="测试对话"
        sessionId="s-1"
        busy={false}
        onNewConversation={() => {}}
        onOpenHistory={() => {}}
        onRenameSession={onRename}
        onDeleteSession={onDelete}
      />,
    );

    const trigger = screen.getByTestId("agent-topbar-more");
    await userEvent.click(trigger);
    const menu = await screen.findByTestId("agent-topbar-menu");
    expect(menu).toHaveAttribute("role", "menu");
    const items = menu.querySelectorAll('[role="menuitem"]');
    expect(items).toHaveLength(2);
    expect(document.activeElement).toBe(items[0]);

    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(items[1]);
    await userEvent.keyboard("{Home}");
    expect(document.activeElement).toBe(items[0]);
    await userEvent.keyboard("{End}");
    expect(document.activeElement).toBe(items[1]);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("agent-topbar-menu")).toBeNull());
    expect(document.activeElement).toBe(trigger);

    rerender(
      <AgentSettingsContext.Provider value={settingsValue("zh-CN")}>
        <AgentConversationHeader
          empty={false}
          title="测试对话"
          sessionId="s-1"
          busy={true}
          onNewConversation={() => {}}
          onOpenHistory={() => {}}
          onRenameSession={onRename}
          onDeleteSession={onDelete}
        />
      </AgentSettingsContext.Provider>,
    );

    await userEvent.click(trigger);
    const busyMenu = await screen.findByTestId("agent-topbar-menu");
    const busyItems = busyMenu.querySelectorAll('[role="menuitem"]');
    expect(busyItems[0]).not.toBeDisabled();
    expect(busyItems[1]).toBeDisabled();
    expect(busyItems[1]).toHaveAttribute("aria-disabled", "true");
    await userEvent.keyboard("{Escape}");

    rerender(
      <AgentSettingsContext.Provider value={settingsValue("zh-CN")}>
        <AgentConversationHeader
          empty={false}
          title="测试对话"
          sessionId="s-1"
          busy={false}
          onNewConversation={() => {}}
          onOpenHistory={() => {}}
          onRenameSession={onRename}
          onDeleteSession={onDelete}
        />
      </AgentSettingsContext.Provider>,
    );

    await userEvent.click(trigger);
    await userEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "确认删除" }));
    expect(onDelete).toHaveBeenCalledWith("s-1");
  });

  it("askCard class applies only when ticket_intake ask completed", () => {
    const { container, rerender } = renderWithLocale(
      <AgentAssistantMessage
        turn={{
          runId: "r-ask-ok",
          question: "筛选栏难用",
          answer: "先确认两件事：\n\n1. 哪个页面？\n2. 哪里难用？",
          sources: [],
          toolSteps: [{ tool: "ticket_intake", operation: "ask", status: "completed" }],
          status: "done",
          error: null,
        }}
      />,
    );
    expect(container.querySelector(".agent-md-ol-ask")).not.toBeNull();

    rerender(
      <AgentSettingsContext.Provider value={settingsValue("zh-CN")}>
        <AgentAssistantMessage
          turn={{
            runId: "r-ask-fail",
            question: "筛选栏难用",
            answer: "1. 哪个页面？\n2. 哪里难用？",
            sources: [],
            toolSteps: [{ tool: "ticket_intake", operation: "ask", status: "failed" }],
            status: "done",
            error: null,
          }}
        />
      </AgentSettingsContext.Provider>,
    );
    expect(container.querySelector(".agent-md-ol-ask")).toBeNull();
  });

  it("composer hides visible phase label on done while keeping sr-only aria-live announcement", () => {
    const ref = createRef<HTMLTextAreaElement>();
    renderWithLocale(
      <AgentComposer
        value=""
        onChange={() => {}}
        onSubmit={() => {}}
        onStop={() => {}}
        busy={false}
        canStop={false}
        phaseLabel=""
        ariaLivePhaseLabel="已完成"
        notice={null}
        inputRef={ref}
      />,
    );
    expect(screen.queryByTestId("business-query-phase")).toBeNull();
    const live = screen.getByTestId("agent-input-status").querySelector('[aria-live="polite"]');
    expect(live).not.toBeNull();
    expect(live?.textContent).toBe("已完成");
  });
});
