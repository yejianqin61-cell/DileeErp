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

  it("item1: aborts in-flight reload when dialog closes and reopens so late response cannot pollute new dialog", async () => {
    let getCount = 0;
    const reloadSignal: { current: AbortSignal | null } = { current: null };
    let resolveReload!: (value: Response) => void;
    const reloadPromise = new Promise<Response>((resolve) => {
      resolveReload = resolve;
    });

    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, ({ request }) => {
        getCount += 1;
        if (getCount === 1) return HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} });
        if (getCount === 2) return HttpResponse.error();
        reloadSignal.current = request.signal;
        return reloadPromise;
      }),
      http.patch(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
        HttpResponse.json({ error: { code: "TICKET_CHANGED", message: "已被修改" } }, { status: 409 }),
      ),
    );

    const user = userEvent.setup();
    render(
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
    await waitFor(() => expect(getCount).toBe(3));

    await user.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByTestId("ticket-edit-dialog")).toBeNull());
    expect(reloadSignal.current?.aborted).toBe(true);

    await user.click(screen.getByTestId("ticket-edit-button"));
    await screen.findByTestId("ticket-edit-dialog");
    expect(screen.getByTestId("ticket-edit-title")).toHaveValue("旧标题");

    await act(async () => {
      resolveReload(
        HttpResponse.json({ data: makeDetail(TICKET_A, { title: "迟到的冲突标题" }), meta: {} }),
      );
      await new Promise((r) => setTimeout(r, 50));
    });

    expect(screen.queryByTestId("ticket-edit-conflict")).toBeNull();
    expect(screen.queryByTestId("ticket-edit-error")).toBeNull();
    expect(screen.getByTestId("ticket-edit-title")).toHaveValue("旧标题");
    expect(screen.getByRole("heading", { level: 1, name: "旧标题", hidden: true })).toBeInTheDocument();
  });

  it("item2: closing dialog without reopening ignores late 200 and late 403/404 from reload", async () => {
    for (const outcome of ["200", "403", "404"] as const) {
      let getCount = 0;
      const reloadSignal: { current: AbortSignal | null } = { current: null };
      let resolveReload!: (value: Response) => void;
      const reloadPromise = new Promise<Response>((resolve) => {
        resolveReload = resolve;
      });

      server.use(
        http.get(`/api/v1/business-query/tickets/${TICKET_A}`, ({ request }) => {
          getCount += 1;
          if (getCount === 1) return HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} });
          if (getCount === 2) return HttpResponse.error();
          reloadSignal.current = request.signal;
          return reloadPromise;
        }),
        http.patch(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
          HttpResponse.json({ error: { code: "TICKET_CHANGED", message: "已被修改" } }, { status: 409 }),
        ),
      );

      const user = userEvent.setup();
      const { unmount } = render(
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
      await waitFor(() => expect(getCount).toBe(3));

      await user.click(screen.getByRole("button", { name: "取消" }));
      await waitFor(() => expect(screen.queryByTestId("ticket-edit-dialog")).toBeNull());
      expect(reloadSignal.current?.aborted).toBe(true);

      await act(async () => {
        if (outcome === "200") {
          resolveReload(
            HttpResponse.json({ data: makeDetail(TICKET_A, { title: "迟到200标题" }), meta: {} }),
          );
        } else {
          resolveReload(
            HttpResponse.json(
              {
                error: {
                  code: outcome === "403" ? "FORBIDDEN" : "TICKET_NOT_FOUND",
                  message: "无权",
                },
              },
              { status: Number(outcome) },
            ),
          );
        }
        await new Promise((r) => setTimeout(r, 50));
      });

      expect(screen.queryByTestId("ticket-edit-dialog")).toBeNull();
      expect(screen.getByRole("heading", { level: 1, name: "旧标题" })).toBeVisible();
      expect(screen.queryByText("迟到200标题")).toBeNull();
      expect(screen.queryByText("你已无法查看这张工单")).toBeNull();
      unmount();
      server.resetHandlers();
    }
  });

  it("item3A & item4: failed SSE silent refresh during reload does not discard successful reload and shows conflict message", async () => {
    let getCount = 0;
    let resolveReload!: (value: Response) => void;
    const reloadPromise = new Promise<Response>((resolve) => {
      resolveReload = resolve;
    });

    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
        getCount += 1;
        if (getCount === 1) return HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} });
        if (getCount === 2) return HttpResponse.error();
        if (getCount === 3) return reloadPromise;
        return HttpResponse.json({ error: { code: "INTERNAL", message: "boom" } }, { status: 500 });
      }),
      http.patch(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
        HttpResponse.json({ error: { code: "TICKET_CHANGED", message: "已被修改" } }, { status: 409 }),
      ),
    );

    const user = userEvent.setup();
    render(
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
    await waitFor(() => expect(getCount).toBe(3));

    await act(async () => {
      streamState.onEvent?.({
        ticket_id: TICKET_A,
        ticket_no: "T-0088",
        display_status: "queued",
        updated_at: "2026-12-30T10:02:00.000Z",
      });
      await new Promise((r) => setTimeout(r, 550));
    });
    expect(getCount).toBe(4);

    await act(async () => {
      resolveReload(
        HttpResponse.json({ data: makeDetail(TICKET_A, { title: "重新获取的新标题" }), meta: {} }),
      );
      await new Promise((r) => setTimeout(r, 50));
    });

    await waitFor(() => expect(screen.getByTestId("ticket-edit-save")).toBeEnabled());
    expect(screen.getByTestId("ticket-edit-conflict")).toHaveTextContent("重新获取的新标题");
    expect(screen.getByTestId("ticket-edit-error")).toHaveTextContent(
      "工单内容已被别人修改，请核对后再保存",
    );
    expect(screen.queryByTestId("ticket-edit-reload")).toBeNull();
  });

  it("item3B: silent refresh succeeding before reload fails leaves save enabled and older reload response does not overwrite newer state", async () => {
    for (const reloadOutcome of ["fail", "stale-200"] as const) {
      let getCount = 0;
      let resolveReload!: (value: Response) => void;
      const reloadPromise = new Promise<Response>((resolve) => {
        resolveReload = resolve;
      });

      server.use(
        http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
          getCount += 1;
          if (getCount === 1) return HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} });
          if (getCount === 2) return HttpResponse.error();
          if (getCount === 3) return reloadPromise;
          return HttpResponse.json({
            data: makeDetail(TICKET_A, { title: "静默刷新较新标题" }),
            meta: {},
          });
        }),
        http.patch(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
          HttpResponse.json({ error: { code: "TICKET_CHANGED", message: "已被修改" } }, { status: 409 }),
        ),
      );

      const user = userEvent.setup();
      const { unmount } = render(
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
      await waitFor(() => expect(getCount).toBe(3));

      await act(async () => {
        streamState.onEvent?.({
          ticket_id: TICKET_A,
          ticket_no: "T-0088",
          display_status: "queued",
          updated_at: "2026-12-30T10:02:00.000Z",
        });
        await new Promise((r) => setTimeout(r, 550));
      });
      await waitFor(() => expect(getCount).toBe(4));
      await waitFor(() => expect(screen.getByTestId("ticket-edit-save")).toBeEnabled());
      expect(screen.getByTestId("ticket-edit-conflict")).toHaveTextContent("静默刷新较新标题");
      expect(screen.getByTestId("ticket-edit-error")).toHaveTextContent(
        "工单内容已被别人修改，请核对后再保存",
      );

      await act(async () => {
        if (reloadOutcome === "fail") {
          resolveReload(HttpResponse.error());
        } else {
          resolveReload(
            HttpResponse.json({ data: makeDetail(TICKET_A, { title: "较旧的重新获取标题" }), meta: {} }),
          );
        }
        await new Promise((r) => setTimeout(r, 50));
      });

      expect(screen.getByTestId("ticket-edit-save")).toBeEnabled();
      expect(screen.getByTestId("ticket-edit-conflict")).toHaveTextContent("静默刷新较新标题");
      expect(screen.queryByText("较旧的重新获取标题")).toBeNull();
      expect(screen.getByTestId("ticket-edit-error")).toHaveTextContent(
        "工单内容已被别人修改，请核对后再保存",
      );
      unmount();
      server.resetHandlers();
    }
  });
});
