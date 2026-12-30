import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import AgentTicketDetailPage from "../app/agent/tickets/[id]/page";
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
    title: id === TICKET_A ? "旧标题" : "另一张工单",
    original_text: id === TICKET_A ? "工单A原话" : "工单B原话",
    brief: id === TICKET_A ? "工单A整理稿" : "工单B整理稿",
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
    actions: ["edit", "edit_brief", "append"],
    pending_commands: [],
    last_revert_preview: null,
    created_at: "2026-12-30T09:00:00.000Z",
    updated_at: "2026-12-30T10:00:00.000Z",
    ...overrides,
  };
}

describe("工单编辑弹窗对抗补充", () => {
  it("改标题后又改回原值点击保存不发送 PATCH", async () => {
    let patchCount = 0;
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
        HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} }),
      ),
      http.patch(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
        patchCount += 1;
        return HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} });
      }),
    );

    const user = userEvent.setup();
    render(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetailPage />
      </SessionContext.Provider>,
    );

    await screen.findByText("T-0088");
    await user.click(screen.getByTestId("ticket-edit-button"));
    const titleInput = screen.getByTestId("ticket-edit-title");
    await user.clear(titleInput);
    await user.type(titleInput, "临时标题");
    await user.clear(titleInput);
    await user.type(titleInput, "旧标题");
    await user.click(screen.getByTestId("ticket-edit-save"));

    await waitFor(() => expect(screen.queryByTestId("ticket-edit-dialog")).toBeNull());
    expect(patchCount).toBe(0);
  });

  it("切换到另一张工单时关闭编辑弹窗且不残留上一张正文", async () => {
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
        HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} }),
      ),
      http.get(`/api/v1/business-query/tickets/${TICKET_B}`, () =>
        HttpResponse.json({ data: makeDetail(TICKET_B), meta: {} }),
      ),
    );

    const user = userEvent.setup();
    const { rerender } = render(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetailPage />
      </SessionContext.Provider>,
    );

    await screen.findByText("T-0088");
    await user.click(screen.getByTestId("ticket-edit-button"));
    expect(screen.getByTestId("ticket-edit-original")).toHaveTextContent("工单A原话");

    navState.id = TICKET_B;
    rerender(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetailPage />
      </SessionContext.Provider>,
    );

    await screen.findByText("T-0089");
    expect(screen.queryByTestId("ticket-edit-dialog")).toBeNull();
    expect(screen.queryByText("工单A原话")).toBeNull();
    expect(screen.queryByText("工单A整理稿")).toBeNull();
  });

  it("编辑标题期间实时刷新更新对方修改的整理稿，保存仅提交标题", async () => {
    let getCount = 0;
    let patchBody: unknown = null;
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
        getCount += 1;
        if (getCount === 1) {
          return HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} });
        }
        return HttpResponse.json({ data: makeDetail(TICKET_A, { brief: "对方更新后的整理稿" }), meta: {} });
      }),
      http.patch(`/api/v1/business-query/tickets/${TICKET_A}`, async ({ request }) => {
        patchBody = await request.json();
        return HttpResponse.json({
          data: makeDetail(TICKET_A, { title: "我的标题", brief: "对方更新后的整理稿" }),
          meta: {},
        });
      }),
    );

    const user = userEvent.setup();
    render(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetailPage />
      </SessionContext.Provider>,
    );

    await screen.findByText("T-0088");
    await user.click(screen.getByTestId("ticket-edit-button"));
    const titleInput = screen.getByTestId("ticket-edit-title");
    await user.clear(titleInput);
    await user.type(titleInput, "我的标题");

    await act(async () => {
      streamState.onEvent?.({
        ticket_id: TICKET_A,
        ticket_no: "T-0088",
        display_status: "queued",
        updated_at: "2026-12-30T10:02:00.000Z",
      });
      await new Promise((r) => setTimeout(r, 600));
    });

    await waitFor(() =>
      expect(screen.getByTestId("ticket-edit-brief")).toHaveValue("对方更新后的整理稿"),
    );
    expect(screen.getByTestId("ticket-edit-title")).toHaveValue("我的标题");

    await user.click(screen.getByTestId("ticket-edit-save"));
    await waitFor(() => expect(screen.queryByTestId("ticket-edit-dialog")).toBeNull());
    expect(patchBody).toEqual({
      title: "我的标题",
      expected: { title: "旧标题" },
    });
  });
});
