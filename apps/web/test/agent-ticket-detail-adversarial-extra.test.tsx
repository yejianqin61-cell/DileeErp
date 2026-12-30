import { StrictMode } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import AgentTicketDetailPage from "../app/agent/tickets/[id]/page";
import { AgentToolSteps } from "../components/agent/agent-tool-steps";
import { AgentSettingsContext, DEFAULT_SETTINGS } from "../features/agent-chat/settings/settings";
import { SessionContext } from "../lib/session-context";
import type { SessionProfile } from "../lib/session";

const TICKET_A = "22222222-2222-4222-8222-222222222222";
const TICKET_B = "33333333-3333-4333-8333-333333333333";

const navState = vi.hoisted(() => ({
  id: "22222222-2222-4222-8222-222222222222",
}));

const streamState = vi.hoisted(() => ({
  onEvent: null as null | ((event: { ticket_id: string; ticket_no: string | null; display_status: string; updated_at: string }) => void),
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ id: navState.id }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

vi.mock("../lib/agent-tickets-stream", () => ({
  followTicketsStream: vi.fn((options: { onEvent: typeof streamState.onEvent }) => {
    streamState.onEvent = options.onEvent;
    return new Promise<void>(() => {});
  }),
}));

const profile: SessionProfile = {
  id: "u-1",
  username: "staff",
  display_name: "员工",
  role_keys: ["qita"],
  surface_roles: ["qita"],
  surface_scope: "general",
  surface_sections: ["business-query"],
  module_keys: [],
};

const server = setupServer(
  http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
);

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => {
  server.resetHandlers();
  navState.id = TICKET_A;
  streamState.onEvent = null;
});
afterAll(() => server.close());

function makeDetail(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    ticket_no: id === TICKET_A ? "T-0088" : "T-0089",
    source: "web",
    requester_id: "u-1",
    title: id === TICKET_A ? "工单甲标题" : "工单乙标题",
    original_text: "原始需求正文",
    brief: "初始整理稿",
    module: "sales",
    page_path: "/sales/orders",
    visibility: "normal",
    redacted: false,
    exec_state: "queued",
    display_status: "queued",
    display_label: "排队中",
    exec_snapshot: null,
    live_release: null,
    live_at: null,
    accepted_at: null,
    accepted_by: null,
    acceptance_kind: null,
    cancelled_at: null,
    revert_of_ticket_id: null,
    reverted_by_ticket_no: null,
    messages: [],
    attachments: [],
    notices: [],
    actions: ["edit", "edit_brief", "append", "accept", "kill"],
    pending_commands: [],
    last_revert_preview: null,
    created_at: "2026-12-30T09:00:00.000Z",
    updated_at: "2026-12-30T10:00:00.000Z",
    ...overrides,
  };
}

function zhSettings() {
  return {
    settings: { ...DEFAULT_SETTINGS, locale: "zh-CN" as const },
    theme: "light" as const,
    update: () => {},
  };
}

function renderDetail(strict = false) {
  const tree = (
    <SessionContext.Provider value={profile}>
      <AgentTicketDetailPage />
    </SessionContext.Provider>
  );
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree);
}

describe("ticket detail loading adversarial cases", () => {
  it("loads cleanly under React StrictMode double effect execution", async () => {
    let calls = 0;
    const resolvers: Array<(value: Response) => void> = [];
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
        calls += 1;
        return new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        });
      }),
    );

    renderDetail(true);
    await waitFor(() => expect(calls).toBe(2));
    expect(screen.getByTestId("loading-state")).toBeVisible();

    await act(async () => {
      resolvers[0](HttpResponse.json({ error: { code: "INTERNAL", message: "stale" } }, { status: 500 }));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.getByTestId("loading-state")).toBeVisible();
    expect(screen.queryByTestId("error-state")).toBeNull();

    await act(async () => {
      resolvers[1](HttpResponse.json({ data: makeDetail(TICKET_A, { title: "严格模式成功" }), meta: {} }));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByTestId("loading-state")).toBeNull();
    expect(screen.queryByTestId("error-state")).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "严格模式成功" })).toBeVisible();
  });

  it("ignores aborted ticket A response when switching to ticket B", async () => {
    let resolveA!: (value: Response) => void;
    let resolveB!: (value: Response) => void;
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => new Promise<Response>((resolve) => { resolveA = resolve; })),
      http.get(`/api/v1/business-query/tickets/${TICKET_B}`, () => new Promise<Response>((resolve) => { resolveB = resolve; })),
    );

    const { rerender } = renderDetail();
    await waitFor(() => expect(resolveA).toBeDefined());

    navState.id = TICKET_B;
    rerender(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetailPage />
      </SessionContext.Provider>,
    );
    await waitFor(() => expect(resolveB).toBeDefined());

    await act(async () => {
      resolveA(HttpResponse.json({ data: makeDetail(TICKET_A, { title: "旧工单标题" }), meta: {} }));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.getByTestId("loading-state")).toBeVisible();
    expect(screen.queryByText("旧工单标题")).toBeNull();

    await act(async () => {
      resolveB(HttpResponse.json({ data: makeDetail(TICKET_B, { title: "新工单标题" }), meta: {} }));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByTestId("loading-state")).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "新工单标题" })).toBeVisible();
    expect(screen.queryByText("旧工单标题")).toBeNull();
  });

  it("recovers cleanly when retrying after initial load failure", async () => {
    let calls = 0;
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
        calls += 1;
        if (calls === 1) {
          return HttpResponse.json({ error: { code: "INTERNAL", message: "boom" } }, { status: 500 });
        }
        return HttpResponse.json({ data: makeDetail(TICKET_A, { title: "重试成功标题" }), meta: {} });
      }),
    );

    const user = userEvent.setup();
    renderDetail();
    await screen.findByTestId("error-state");
    await user.click(screen.getByTestId("error-state-retry"));
    expect(await screen.findByRole("heading", { level: 1, name: "重试成功标题" })).toBeVisible();
    expect(screen.queryByTestId("error-state")).toBeNull();
    expect(screen.queryByTestId("loading-state")).toBeNull();
  });

  it("handles unmount mid-flight and subsequent remount without stuck loading", async () => {
    let calls = 0;
    let resolveFirst!: (value: Response) => void;
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
        calls += 1;
        if (calls === 1) {
          return new Promise<Response>((resolve) => { resolveFirst = resolve; });
        }
        return HttpResponse.json({ data: makeDetail(TICKET_A, { title: "重入成功标题" }), meta: {} });
      }),
    );

    const first = renderDetail();
    await waitFor(() => expect(resolveFirst).toBeDefined());
    first.unmount();

    await act(async () => {
      resolveFirst(HttpResponse.json({ data: makeDetail(TICKET_A, { title: "已卸载响应" }), meta: {} }));
      await new Promise((r) => setTimeout(r, 20));
    });

    renderDetail();
    expect(await screen.findByRole("heading", { level: 1, name: "重入成功标题" })).toBeVisible();
    expect(screen.queryByTestId("loading-state")).toBeNull();
  });

  it("shows error without content when initial load returns 403", async () => {
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
        HttpResponse.json({ error: { code: "FORBIDDEN", message: "forbidden" } }, { status: 403 }),
      ),
    );

    renderDetail();
    expect(await screen.findByTestId("error-state")).toBeVisible();
    expect(screen.queryByTestId("loading-state")).toBeNull();
    expect(screen.queryByText("原始需求正文")).toBeNull();
  });
});

describe("agent-tool-steps query-only parity", () => {
  it("merges multiple query-only steps into one row and surfaces failure", () => {
    render(
      <AgentSettingsContext.Provider value={zhSettings()}>
        <AgentToolSteps
          steps={[
            { tool: "order_query", operation: "search_orders", status: "completed" },
            { tool: "inventory_query", operation: "get_stock", status: "failed", code: "TIMEOUT" },
          ]}
        />
      </AgentSettingsContext.Provider>,
    );
    const items = screen.getAllByTestId("agent-tool-step");
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveAttribute("data-status", "error");
    expect(screen.getByTestId("agent-tool-step-toggle").textContent).toBe("已查询销售订单，业务数据 没有查到");
  });
});
