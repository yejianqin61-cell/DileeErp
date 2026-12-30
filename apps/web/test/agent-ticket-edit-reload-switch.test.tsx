import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

vi.mock("next/navigation", () => ({
  useParams: () => ({ id: navState.id }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

vi.mock("../lib/agent-tickets-stream", () => ({
  followTicketsStream: vi.fn(() => new Promise<void>(() => {})),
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

describe("ticket edit reload switch guard", () => {
  it("ignores late reload response after switching to another ticket", async () => {
    let getCountA = 0;
    let resolveReloadA!: (value: Response) => void;
    const reloadPromiseA = new Promise<Response>((resolve) => {
      resolveReloadA = resolve;
    });

    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
        getCountA += 1;
        if (getCountA === 1) return HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} });
        if (getCountA === 2) return HttpResponse.error();
        return reloadPromiseA;
      }),
      http.get(`/api/v1/business-query/tickets/${TICKET_B}`, () =>
        HttpResponse.json({ data: makeDetail(TICKET_B), meta: {} }),
      ),
      http.patch(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
        HttpResponse.json({ error: { code: "TICKET_CHANGED", message: "已被修改" } }, { status: 409 }),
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
    await user.clear(screen.getByTestId("ticket-edit-title"));
    await user.type(screen.getByTestId("ticket-edit-title"), "我的输入");
    await user.click(screen.getByTestId("ticket-edit-save"));
    await screen.findByTestId("ticket-edit-reload");

    fireEvent.click(screen.getByTestId("ticket-edit-reload"));
    await waitFor(() => expect(getCountA).toBe(3));

    navState.id = TICKET_B;
    rerender(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetailPage />
      </SessionContext.Provider>,
    );

    await screen.findByText("T-0089");

    await act(async () => {
      resolveReloadA(
        HttpResponse.json({ data: makeDetail(TICKET_A, { title: "工单A迟到标题" }), meta: {} }),
      );
      await new Promise((r) => setTimeout(r, 50));
    });

    expect(screen.getByRole("heading", { level: 1, name: "另一张工单" })).toBeVisible();
    expect(screen.queryByText("工单A迟到标题")).toBeNull();
    expect(screen.queryByTestId("ticket-edit-dialog")).toBeNull();
  });
});
