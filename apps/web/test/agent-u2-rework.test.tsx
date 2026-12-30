import { readFileSync } from "node:fs";
import path from "node:path";
import { createRef } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import AgentLayout from "../app/agent/layout";
import AgentPage from "../app/agent/page";
import { AgentComposer } from "../components/agent/agent-composer";
import { AgentConversationHeader } from "../components/agent/agent-conversation-header";
import { AgentThread } from "../components/agent/agent-thread";
import { AgentToolSteps } from "../components/agent/agent-tool-steps";
import { AgentSettingsContext, DEFAULT_SETTINGS } from "../features/agent-chat/settings/settings";
import { SessionContext } from "../lib/session-context";
import { TicketSummaryContext } from "../lib/ticket-summary-context";
import type { SessionProfile } from "../lib/session";
import type { TicketSummary } from "../lib/agent-tickets";

type StreamEvent = { seq: number; type: string; data: Record<string, unknown> };
type StreamOptions = {
  runId: string;
  lastSeq: number;
  onOpen?: () => void;
  onEvent: (event: StreamEvent) => void;
  onRetry?: () => void;
};

const nav = vi.hoisted(() => ({ pathname: "/agent", push: vi.fn(), replace: vi.fn() }));
const stream = vi.hoisted(() => ({ fn: vi.fn(), current: null as StreamOptions | null }));
const cache = vi.hoisted(() => ({ data: new Map<string, unknown>() }));

vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ push: nav.push, replace: nav.replace, back: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("../lib/business-query-stream", () => ({ followRunStream: stream.fn }));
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
  id: "u-u2-rework",
  username: "reworkuser",
  display_name: "返工测试员",
  role_keys: ["laoban"],
  surface_roles: ["laoban"],
  surface_scope: "full",
  surface_sections: ["dashboard", "business-query", "account"],
  module_keys: [],
};

const enabledSummaryWithPending: TicketSummary = {
  action_required: 3,
  worker: { online: true, last_seen_at: null, current_ticket_no: null, queue_length: 0 },
  enabled: true,
  can_create: true,
};

function settingsValue(locale: "zh-CN" | "en-US" = "zh-CN") {
  return {
    settings: { ...DEFAULT_SETTINGS, locale },
    theme: "light" as const,
    update: () => {},
  };
}

function renderWithContext(ui: React.ReactElement, locale: "zh-CN" | "en-US" = "zh-CN", summary: TicketSummary | null = enabledSummaryWithPending) {
  return render(
    <AgentSettingsContext.Provider value={settingsValue(locale)}>
      <TicketSummaryContext.Provider value={{ summary, loaded: true, error: "", refresh: async () => undefined }}>
        {ui}
      </TicketSummaryContext.Provider>
    </AgentSettingsContext.Provider>,
  );
}

function relativeLuminance(hex: string): number {
  const channels = [1, 3, 5]
    .map((idx) => parseInt(hex.slice(idx, idx + 2), 16) / 255)
    .map((value) => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(a: string, b: string): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function readVar(block: string, name: string): string {
  const match = block.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`));
  if (!match) throw new Error(`Missing color variable ${name}`);
  return match[1];
}

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => server.close());
beforeEach(() => {
  nav.pathname = "/agent";
  stream.current = null;
  stream.fn.mockReset().mockImplementation(async (options: StreamOptions) => {
    stream.current = options;
  });
  cache.data.clear();
  window.history.replaceState({}, "", "/agent");
});
afterEach(() => server.resetHandlers());

describe("U2 rework regression tests", () => {
  it("item 1: ticket intent button restores data-testid='agent-tickets-new-link'", () => {
    const ref = createRef<HTMLTextAreaElement>();
    renderWithContext(
      <AgentComposer
        value=""
        onChange={() => {}}
        onSubmit={() => {}}
        onStop={() => {}}
        busy={false}
        canStop={false}
        phaseLabel=""
        notice={null}
        inputRef={ref}
        showTicketIntent={true}
        onTicketIntent={() => {}}
      />,
    );

    expect(screen.getByTestId("agent-tickets-new-link")).toBeVisible();
    expect(screen.queryByTestId("agent-composer-ticket-intent")).toBeNull();
  });

  it("item 3: topbar mobile area includes tickets entry with pending count", () => {
    renderWithContext(
      <AgentConversationHeader
        empty={false}
        title="测试对话"
        sessionId="s-1"
        busy={false}
        onNewConversation={() => {}}
        onOpenHistory={() => {}}
        onRenameSession={async () => {}}
        onDeleteSession={async () => {}}
      />,
      "zh-CN",
      enabledSummaryWithPending,
    );

    const link = screen.getByTestId("agent-topbar-tickets");
    expect(link).toHaveAttribute("href", "/agent/tickets");
    expect(screen.getByTestId("agent-topbar-tickets-pending")).toHaveTextContent("3");
  });

  it("item 4: en-US tool steps and expanded details contain no Chinese characters and fallback to 'business data'", async () => {
    renderWithContext(
      <AgentToolSteps
        steps={[
          { tool: "order_query", operation: "search_orders", status: "completed" },
          { tool: "production_query", operation: "get_operation_progress", status: "failed", code: "AGENT_TOOL_FORBIDDEN" },
          { tool: "unknown_tool", operation: "unknown_op", status: "completed" },
        ]}
      />,
      "en-US",
    );

    const toggle = screen.getByTestId("agent-tool-step-toggle");
    expect(toggle.textContent).not.toMatch(/[\u4e00-\u9fff]/);
    expect(toggle.textContent).toContain("sales orders");
    expect(toggle.textContent).toContain("operation progress");
    expect(toggle.textContent).toContain("business data");

    await userEvent.click(toggle);
    const detail = screen.getByTestId("agent-tool-step-detail");
    expect(detail.textContent).not.toMatch(/[\u4e00-\u9fff]/);
    expect(detail.textContent).toContain("business data");
  });

  it("item 4: en-US single unknown tool step uses 'business data' with no Chinese", async () => {
    renderWithContext(
      <AgentToolSteps
        steps={[{ tool: "unknown_tool", operation: "unknown_op", status: "completed" }]}
      />,
      "en-US",
    );

    const toggle = screen.getByTestId("agent-tool-step-toggle");
    expect(toggle.textContent).not.toMatch(/[\u4e00-\u9fff]/);
    expect(toggle.textContent?.toLowerCase()).toContain("business data");

    await userEvent.click(toggle);
    const detail = screen.getByTestId("agent-tool-step-detail");
    expect(detail.textContent).not.toMatch(/[\u4e00-\u9fff]/);
    expect(detail.textContent?.toLowerCase()).toContain("business data");
  });

  it("item 5: merged query steps follow fixed expected table for all 2-way and 3-way status combinations", () => {
    const cases: Array<{ statuses: string[]; expectedStatus: string; expectedText: string }> = [
      { statuses: ["completed", "completed"], expectedStatus: "success", expectedText: "已查询销售订单、工序进度" },
      { statuses: ["completed", "running"], expectedStatus: "running", expectedText: "正在查询工序进度" },
      { statuses: ["completed", "pending"], expectedStatus: "running", expectedText: "正在查询工序进度" },
      { statuses: ["completed", "failed"], expectedStatus: "error", expectedText: "已查询销售订单，工序进度 没有查到" },
      { statuses: ["running", "completed"], expectedStatus: "running", expectedText: "正在查询销售订单" },
      { statuses: ["running", "running"], expectedStatus: "running", expectedText: "正在查询销售订单、工序进度" },
      { statuses: ["running", "pending"], expectedStatus: "running", expectedText: "正在查询销售订单、工序进度" },
      { statuses: ["running", "failed"], expectedStatus: "running", expectedText: "正在查询销售订单" },
      { statuses: ["pending", "completed"], expectedStatus: "running", expectedText: "正在查询销售订单" },
      { statuses: ["pending", "running"], expectedStatus: "running", expectedText: "正在查询销售订单、工序进度" },
      { statuses: ["pending", "pending"], expectedStatus: "pending", expectedText: "等待查询销售订单、工序进度" },
      { statuses: ["pending", "failed"], expectedStatus: "running", expectedText: "正在查询销售订单" },
      { statuses: ["failed", "completed"], expectedStatus: "error", expectedText: "已查询工序进度，销售订单 没有查到" },
      { statuses: ["failed", "running"], expectedStatus: "running", expectedText: "正在查询工序进度" },
      { statuses: ["failed", "pending"], expectedStatus: "running", expectedText: "正在查询工序进度" },
      { statuses: ["failed", "failed"], expectedStatus: "error", expectedText: "没有查到销售订单、工序进度" },
      { statuses: ["completed", "running", "pending"], expectedStatus: "running", expectedText: "正在查询工序进度、原料库存" },
      { statuses: ["completed", "pending", "failed"], expectedStatus: "running", expectedText: "正在查询工序进度" },
      { statuses: ["completed", "running", "failed"], expectedStatus: "running", expectedText: "正在查询工序进度" },
      { statuses: ["running", "pending", "failed"], expectedStatus: "running", expectedText: "正在查询销售订单、工序进度" },
      { statuses: ["completed", "completed", "pending"], expectedStatus: "running", expectedText: "正在查询原料库存" },
      { statuses: ["completed", "completed", "failed"], expectedStatus: "error", expectedText: "已查询销售订单、工序进度，原料库存 没有查到" },
      { statuses: ["completed", "failed", "failed"], expectedStatus: "error", expectedText: "已查询销售订单，工序进度、原料库存 没有查到" },
      { statuses: ["pending", "pending", "pending"], expectedStatus: "pending", expectedText: "等待查询销售订单、工序进度、原料库存" },
      { statuses: ["failed", "failed", "failed"], expectedStatus: "error", expectedText: "没有查到销售订单、工序进度、原料库存" },
    ];

    const stepDefs = [
      { tool: "order_query", operation: "search_orders" },
      { tool: "production_query", operation: "get_operation_progress" },
      { tool: "warehouse_query", operation: "get_raw_material_balance" },
    ];

    for (const row of cases) {
      const steps = row.statuses.map((status, idx) => ({ ...stepDefs[idx], status }));
      const { unmount } = renderWithContext(<AgentToolSteps steps={steps} />, "zh-CN");
      const root = screen.getByTestId("agent-tool-step");
      const label = screen.getByTestId("agent-tool-step-toggle").textContent;
      expect(root, row.statuses.join(",")).toHaveAttribute("data-status", row.expectedStatus);
      expect(label, row.statuses.join(",")).toBe(row.expectedText);
      unmount();
    }
  });

  it("item 6: composer renders phase status exactly once in DOM and screen reader tree", () => {
    const ref = createRef<HTMLTextAreaElement>();
    renderWithContext(
      <AgentComposer
        value=""
        onChange={() => {}}
        onSubmit={() => {}}
        onStop={() => {}}
        busy={true}
        canStop={true}
        phaseLabel="正在回答…"
        ariaLivePhaseLabel="正在回答…"
        notice={null}
        inputRef={ref}
      />,
    );

    const status = screen.getByTestId("agent-input-status");
    expect(status.textContent).toBe("正在回答…");
    expect(status.querySelectorAll('[aria-live="polite"]')).toHaveLength(1);
  });

  it("item 6: hides composer phase text when streaming turn already has a step row in the thread", async () => {
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [] }, meta: {} })),
      http.post("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { session_id: "s-live" }, meta: {} })),
      http.post("/api/v1/business-query/sessions/s-live/runs", () => HttpResponse.json({ data: { run_id: "r-live", state: "planning" }, meta: {} }, { status: 202 })),
    );

    render(
      <SessionContext.Provider value={profile}>
        <TicketSummaryContext.Provider value={{ summary: enabledSummaryWithPending, loaded: true, error: "", refresh: async () => undefined }}>
          <AgentLayout>
            <AgentPage />
          </AgentLayout>
        </TicketSummaryContext.Provider>
      </SessionContext.Provider>,
    );

    const input = await screen.findByTestId("agent-input");
    await userEvent.type(input, "查询延期订单");
    await userEvent.click(screen.getByTestId("business-query-submit"));

    await waitFor(() => expect(stream.current).not.toBeNull());
    act(() => {
      stream.current?.onEvent({
        seq: 1,
        type: "tool_status",
        data: { tool: "order_query", operation: "search_orders", status: "running" },
      });
    });

    expect(screen.getByTestId("agent-tool-step-toggle")).toHaveTextContent("正在查询销售订单");
    expect(screen.queryByTestId("business-query-phase")).toBeNull();
  });

  it("item 9: expanded tool detail shows one line per query without field labels", async () => {
    renderWithContext(
      <AgentToolSteps
        steps={[
          { tool: "order_query", operation: "search_orders", status: "completed" },
          { tool: "production_query", operation: "get_operation_progress", status: "completed" },
        ]}
      />,
      "zh-CN",
    );

    await userEvent.click(screen.getByTestId("agent-tool-step-toggle"));
    const detail = screen.getByTestId("agent-tool-step-detail");
    expect(detail.textContent).not.toContain("数据域");
    expect(detail.textContent).not.toContain("查询项");
    expect(detail.textContent).not.toContain("状态：");
    const rows = detail.querySelectorAll(".agent-tool-row");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("销售订单");
    expect(rows[0].textContent).toContain("已完成");
    expect(detail.querySelector(".agent-tool-safe")).not.toBeNull();
  });

  it("item 10: scroll-to-bottom button lives in a dedicated band outside the scroll viewport", () => {
    const { container } = renderWithContext(
      <AgentThread
        turns={[{
          runId: "r-1",
          question: "问题",
          answer: "回答",
          sources: [],
          toolSteps: [],
          status: "done",
          error: null,
        }]}
        versions={new Map()}
        locked={false}
        onEditTurn={() => {}}
        onSelectVersion={() => {}}
        onPickSuggestion={() => {}}
        onRetryTurn={() => {}}
        scrollSignal={0}
      />,
    );

    const band = container.querySelector(".agent-scroll-bottom-band");
    const scrollEl = screen.getByTestId("agent-scroll");
    expect(band).not.toBeNull();
    expect(scrollEl.contains(band)).toBe(false);
  });

  it("item 11: topbar menu matches u1-review dialog/menu structure with aria-describedby on menu", async () => {
    renderWithContext(
      <AgentConversationHeader
        empty={false}
        title="测试对话"
        sessionId="s-1"
        busy={true}
        onNewConversation={() => {}}
        onOpenHistory={() => {}}
        onRenameSession={async () => {}}
        onDeleteSession={async () => {}}
      />,
    );

    await userEvent.click(screen.getByTestId("agent-topbar-more"));
    const menu = await screen.findByTestId("agent-topbar-menu");
    expect(menu).toHaveAttribute("role", "menu");
    const describedBy = menu.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const hint = document.getElementById(describedBy!);
    expect(hint).not.toBeNull();
    expect(menu.contains(hint)).toBe(false);
  });

  it("items 7 & 8: CSS matches mockup spacing and floating actions", () => {
    const globalsCss = readFileSync(path.resolve(__dirname, "../app/globals.css"), "utf8");
    const msgCss = readFileSync(path.resolve(__dirname, "../components/agent/agent-message.module.css"), "utf8");

    expect(globalsCss).toMatch(/\.agent-msg-user\s*\{[^}]*margin-bottom:\s*26px/);
    expect(globalsCss).toMatch(/\.agent-md-table\s+th:last-child[\s\S]*?padding-right:\s*0/);
    expect(globalsCss).toMatch(/\.agent-md-ol-ask\s*\{[^}]*list-style:\s*none/);
    expect(globalsCss).toMatch(/\.agent-md-ol-ask\s*\{[^}]*padding:\s*18px 20px/);
    expect(globalsCss).toMatch(/\.agent-md-ol-ask\s*>\s*li::before\s*\{[^}]*content:\s*counter\(ask-item\)/);
    expect(globalsCss).toMatch(/\.agent-answer-actions\s*\{[^}]*position:\s*absolute/);
    expect(msgCss).toMatch(/\.message\s*>\s*\.actions\s*\{[^}]*position:\s*absolute/);
  });

  it("item 12: placeholder (>=4.5:1) and disabled send icon (>=3:1) contrast in light and dark themes", () => {
    const themeCss = readFileSync(path.resolve(__dirname, "../features/agent-chat/settings/theme.module.css"), "utf8");
    const lightBlock = themeCss.match(/\.root\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
    const darkBlock = themeCss.match(/\.root\[data-agent-theme="dark"\]\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";

    const lightPlaceholder = readVar(lightBlock, "--agent-placeholder");
    const lightComposerBg = readVar(lightBlock, "--agent-composer-bg");
    const lightSendDisabledBg = readVar(lightBlock, "--agent-send-disabled-bg");
    const lightSendDisabledFg = readVar(lightBlock, "--agent-send-disabled-fg");

    const darkPlaceholder = readVar(darkBlock, "--text-muted");
    const darkComposerBg = readVar(darkBlock, "--agent-composer-bg");
    const darkSendDisabledBg = readVar(darkBlock, "--agent-send-disabled-bg");
    const darkSendDisabledFg = readVar(darkBlock, "--agent-send-disabled-fg");

    expect(contrastRatio(lightPlaceholder, lightComposerBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(lightSendDisabledFg, lightSendDisabledBg)).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(darkPlaceholder, darkComposerBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(darkSendDisabledFg, darkSendDisabledBg)).toBeGreaterThanOrEqual(3);
  });
});
