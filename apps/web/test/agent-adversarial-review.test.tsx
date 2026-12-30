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
    title: id === TICKET_A ? "初始标题" : "另一张工单",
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

function renderDetail() {
  return render(
    <SessionContext.Provider value={profile}>
      <AgentTicketDetailPage />
    </SessionContext.Provider>,
  );
}

describe("adversarial refresh concurrency", () => {
  it("handles two concurrent silent refreshes where newer succeeds first and older fails with 500/403", async () => {
    for (const oldStatus of [500, 403] as const) {
      let getCount = 0;
      let resolveOlder!: (value: Response) => void;
      let resolveNewer!: (value: Response) => void;
      const olderPromise = new Promise<Response>((resolve) => { resolveOlder = resolve; });
      const newerPromise = new Promise<Response>((resolve) => { resolveNewer = resolve; });

      server.use(
        http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
          getCount += 1;
          if (getCount === 1) return HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} });
          if (getCount === 2) return olderPromise;
          return newerPromise;
        }),
      );

      const { unmount } = renderDetail();
      await screen.findByText("T-0088");

      await act(async () => {
        streamState.onEvent?.({ ticket_id: TICKET_A, ticket_no: "T-0088", display_status: "queued", updated_at: "2026-12-30T10:01:00.000Z" });
        await new Promise((r) => setTimeout(r, 550));
      });
      await waitFor(() => expect(getCount).toBe(2));

      await act(async () => {
        streamState.onEvent?.({ ticket_id: TICKET_A, ticket_no: "T-0088", display_status: "queued", updated_at: "2026-12-30T10:02:00.000Z" });
        await new Promise((r) => setTimeout(r, 550));
      });
      await waitFor(() => expect(getCount).toBe(3));

      await act(async () => {
        resolveNewer(HttpResponse.json({ data: makeDetail(TICKET_A, { title: "较新成功标题" }), meta: {} }));
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(screen.getByRole("heading", { level: 1, name: "较新成功标题" })).toBeVisible();

      await act(async () => {
        resolveOlder(
          HttpResponse.json(
            { error: { code: oldStatus === 403 ? "FORBIDDEN" : "INTERNAL", message: "boom" } },
            { status: oldStatus },
          ),
        );
        await new Promise((r) => setTimeout(r, 30));
      });

      expect(screen.getByRole("heading", { level: 1, name: "较新成功标题" })).toBeVisible();
      expect(screen.queryByText("你已无法查看这张工单")).toBeNull();
      unmount();
      server.resetHandlers();
    }
  });

  it("applies older silent refresh when newer silent refresh fails with 500", async () => {
    let getCount = 0;
    let resolveOlder!: (value: Response) => void;
    let resolveNewer!: (value: Response) => void;
    const olderPromise = new Promise<Response>((resolve) => { resolveOlder = resolve; });
    const newerPromise = new Promise<Response>((resolve) => { resolveNewer = resolve; });

    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
        getCount += 1;
        if (getCount === 1) return HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} });
        if (getCount === 2) return olderPromise;
        return newerPromise;
      }),
    );

    renderDetail();
    await screen.findByText("T-0088");

    await act(async () => {
      streamState.onEvent?.({ ticket_id: TICKET_A, ticket_no: "T-0088", display_status: "queued", updated_at: "2026-12-30T10:01:00.000Z" });
      await new Promise((r) => setTimeout(r, 550));
    });
    await waitFor(() => expect(getCount).toBe(2));

    await act(async () => {
      streamState.onEvent?.({ ticket_id: TICKET_A, ticket_no: "T-0088", display_status: "queued", updated_at: "2026-12-30T10:02:00.000Z" });
      await new Promise((r) => setTimeout(r, 550));
    });
    await waitFor(() => expect(getCount).toBe(3));

    await act(async () => {
      resolveNewer(HttpResponse.json({ error: { code: "INTERNAL", message: "boom" } }, { status: 500 }));
      await new Promise((r) => setTimeout(r, 30));
    });

    await act(async () => {
      resolveOlder(HttpResponse.json({ data: makeDetail(TICKET_A, { title: "旧但有效标题" }), meta: {} }));
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(screen.getByRole("heading", { level: 1, name: "旧但有效标题" })).toBeVisible();
  });

  it("blocks stale in-flight refresh from reverting state after append, acceptance, kill, and edit save", async () => {
    const cases = ["append", "accept", "kill", "edit"] as const;
    for (const kind of cases) {
      let getCount = 0;
      const staleSignal: { current: AbortSignal | null } = { current: null };
      let resolveStale!: (value: Response) => void;
      const stalePromise = new Promise<Response>((resolve) => { resolveStale = resolve; });

      server.use(
        http.get(`/api/v1/business-query/tickets/${TICKET_A}`, ({ request }) => {
          getCount += 1;
          if (getCount === 1) return HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} });
          if (getCount === 2) {
            staleSignal.current = request.signal;
            return stalePromise;
          }
          return HttpResponse.json({ data: makeDetail(TICKET_A, { title: `${kind}后标题` }), meta: {} });
        }),
        http.post(`/api/v1/business-query/tickets/${TICKET_A}/messages`, () =>
          HttpResponse.json({ data: { command_id: "cmd-1" }, meta: {} }),
        ),
        http.post(`/api/v1/business-query/tickets/${TICKET_A}/acceptance`, () =>
          HttpResponse.json({ data: { command_id: "cmd-2" }, meta: {} }),
        ),
        http.post(`/api/v1/business-query/tickets/${TICKET_A}/actions`, () =>
          HttpResponse.json({ data: { command_id: "cmd-3" }, meta: {} }),
        ),
        http.patch(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
          HttpResponse.json({ data: makeDetail(TICKET_A, { title: "edit后标题" }), meta: {} }),
        ),
      );

      const user = userEvent.setup();
      const { unmount } = renderDetail();
      await screen.findByText("T-0088");

      await act(async () => {
        streamState.onEvent?.({ ticket_id: TICKET_A, ticket_no: "T-0088", display_status: "queued", updated_at: "2026-12-30T10:01:00.000Z" });
        await new Promise((r) => setTimeout(r, 550));
      });
      await waitFor(() => expect(getCount).toBe(2));

      if (kind === "append") {
        await user.type(screen.getByLabelText("补充说明"), "补充内容");
        await user.click(screen.getByRole("button", { name: "发送补充" }));
      } else if (kind === "accept") {
        await user.click(screen.getByRole("button", { name: "可以了" }));
      } else if (kind === "kill") {
        await user.click(screen.getByRole("button", { name: "终止执行" }));
        await user.click(screen.getByRole("button", { name: "确认终止" }));
      } else {
        await user.click(screen.getByTestId("ticket-edit-button"));
        await user.clear(screen.getByTestId("ticket-edit-title"));
        await user.type(screen.getByTestId("ticket-edit-title"), "edit后标题");
        await user.click(screen.getByTestId("ticket-edit-save"));
      }

      await screen.findByRole("heading", { level: 1, name: `${kind}后标题` });
      expect(staleSignal.current?.aborted).toBe(true);

      await act(async () => {
        resolveStale(HttpResponse.json({ data: makeDetail(TICKET_A, { title: "被阻止的旧标题" }), meta: {} }));
        await new Promise((r) => setTimeout(r, 30));
      });

      expect(screen.getByRole("heading", { level: 1, name: `${kind}后标题` })).toBeVisible();
      expect(screen.queryByText("被阻止的旧标题")).toBeNull();
      unmount();
      server.resetHandlers();
    }
  });

  it("aborts in-flight reload on Escape, unmounts cleanly, and blocks Escape while saving", async () => {
    let getCount = 0;
    const reloadSignal: { current: AbortSignal | null } = { current: null };
    let resolveReload!: (value: Response) => void;
    let resolvePatch!: (value: Response) => void;
    let patchCount = 0;

    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, ({ request }) => {
        getCount += 1;
        if (getCount === 1) return HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} });
        if (getCount === 2) return HttpResponse.error();
        reloadSignal.current = request.signal;
        return new Promise<Response>((resolve) => { resolveReload = resolve; });
      }),
      http.patch(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
        patchCount += 1;
        if (patchCount === 1) {
          return HttpResponse.json({ error: { code: "TICKET_CHANGED", message: "已被修改" } }, { status: 409 });
        }
        return new Promise<Response>((resolve) => { resolvePatch = resolve; });
      }),
    );

    const user = userEvent.setup();
    renderDetail();
    await screen.findByText("T-0088");
    await user.click(screen.getByTestId("ticket-edit-button"));
    await user.clear(screen.getByTestId("ticket-edit-title"));
    await user.type(screen.getByTestId("ticket-edit-title"), "我的修改");
    await user.click(screen.getByTestId("ticket-edit-save"));
    await screen.findByTestId("ticket-edit-reload");

    fireEvent.click(screen.getByTestId("ticket-edit-reload"));
    await waitFor(() => expect(getCount).toBe(3));

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("ticket-edit-dialog")).toBeNull());
    expect(reloadSignal.current?.aborted).toBe(true);

    await act(async () => {
      resolveReload(HttpResponse.json({ data: makeDetail(TICKET_A, { title: "Esc后迟到标题" }), meta: {} }));
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(screen.getByRole("heading", { level: 1, name: "初始标题" })).toBeVisible();

    await user.click(screen.getByTestId("ticket-edit-button"));
    await user.clear(screen.getByTestId("ticket-edit-title"));
    await user.type(screen.getByTestId("ticket-edit-title"), "保存中标题");
    await user.click(screen.getByTestId("ticket-edit-save"));
    await waitFor(() => expect(patchCount).toBe(2));

    await user.keyboard("{Escape}");
    expect(screen.getByTestId("ticket-edit-dialog")).toBeVisible();

    await act(async () => {
      resolvePatch(HttpResponse.json({ data: makeDetail(TICKET_A, { title: "保存中标题" }), meta: {} }));
      await new Promise((r) => setTimeout(r, 30));
    });
    await waitFor(() => expect(screen.queryByTestId("ticket-edit-dialog")).toBeNull());
    expect(screen.getByRole("heading", { level: 1, name: "保存中标题" })).toBeVisible();
  });

  it("unmounts cleanly while edit reload is in flight without applying late response", async () => {
    let getCount = 0;
    const reloadSignal: { current: AbortSignal | null } = { current: null };
    let resolveReload!: (value: Response) => void;

    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, ({ request }) => {
        getCount += 1;
        if (getCount === 1) return HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} });
        if (getCount === 2) return HttpResponse.error();
        reloadSignal.current = request.signal;
        return new Promise<Response>((resolve) => { resolveReload = resolve; });
      }),
      http.patch(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
        HttpResponse.json({ error: { code: "TICKET_CHANGED", message: "已被修改" } }, { status: 409 }),
      ),
    );

    const user = userEvent.setup();
    const { unmount } = renderDetail();
    await screen.findByText("T-0088");
    await user.click(screen.getByTestId("ticket-edit-button"));
    await user.clear(screen.getByTestId("ticket-edit-title"));
    await user.type(screen.getByTestId("ticket-edit-title"), "我的修改");
    await user.click(screen.getByTestId("ticket-edit-save"));
    await screen.findByTestId("ticket-edit-reload");

    fireEvent.click(screen.getByTestId("ticket-edit-reload"));
    await waitFor(() => expect(getCount).toBe(3));
    unmount();
    expect(reloadSignal.current?.aborted).toBe(true);

    await act(async () => {
      resolveReload(HttpResponse.json({ data: makeDetail(TICKET_A, { title: "卸载后迟到标题" }), meta: {} }));
      await new Promise((r) => setTimeout(r, 30));
    });
  });

  it("still updates page and handles 403/404 after closing edit dialog", async () => {
    for (const mode of ["200", "403", "404"] as const) {
      let getCount = 0;
      server.use(
        http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
          getCount += 1;
          if (getCount === 1) return HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} });
          if (mode === "200") return HttpResponse.json({ data: makeDetail(TICKET_A, { title: "关弹窗后新标题" }), meta: {} });
          return HttpResponse.json(
            { error: { code: mode === "403" ? "FORBIDDEN" : "TICKET_NOT_FOUND", message: "无权" } },
            { status: Number(mode) },
          );
        }),
      );

      const user = userEvent.setup();
      const { unmount } = renderDetail();
      await screen.findByText("T-0088");
      await user.click(screen.getByTestId("ticket-edit-button"));
      await user.click(screen.getByRole("button", { name: "取消" }));
      await waitFor(() => expect(screen.queryByTestId("ticket-edit-dialog")).toBeNull());

      await act(async () => {
        streamState.onEvent?.({ ticket_id: TICKET_A, ticket_no: "T-0088", display_status: "queued", updated_at: "2026-12-30T10:05:00.000Z" });
        await new Promise((r) => setTimeout(r, 550));
      });

      if (mode === "200") {
        await screen.findByRole("heading", { level: 1, name: "关弹窗后新标题" });
      } else {
        await screen.findByText("你已无法查看这张工单");
      }
      unmount();
      server.resetHandlers();
    }
  });

  it("preserves dirty fields on 409 and sends server latest value as expected on retry", async () => {
    let getCount = 0;
    const patchBodies: Array<Record<string, unknown>> = [];
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
        getCount += 1;
        if (getCount === 1) return HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} });
        return HttpResponse.json({
          data: makeDetail(TICKET_A, { title: "别人改的标题", brief: "别人改的整理稿" }),
          meta: {},
        });
      }),
      http.patch(`/api/v1/business-query/tickets/${TICKET_A}`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        patchBodies.push(body);
        if (patchBodies.length === 1) {
          return HttpResponse.json({ error: { code: "TICKET_CHANGED", message: "已被修改" } }, { status: 409 });
        }
        return HttpResponse.json({
          data: makeDetail(TICKET_A, { title: String(body.title), brief: "别人改的整理稿" }),
          meta: {},
        });
      }),
    );

    const user = userEvent.setup();
    renderDetail();
    await screen.findByText("T-0088");
    await user.click(screen.getByTestId("ticket-edit-button"));
    await user.clear(screen.getByTestId("ticket-edit-title"));
    await user.type(screen.getByTestId("ticket-edit-title"), "我的新标题");
    await user.click(screen.getByTestId("ticket-edit-save"));

    await screen.findByTestId("ticket-edit-conflict");
    expect(screen.getByTestId("ticket-edit-title")).toHaveValue("我的新标题");
    expect(screen.getByTestId("ticket-edit-brief")).toHaveValue("别人改的整理稿");
    expect(screen.getByTestId("ticket-edit-conflict")).toHaveTextContent("别人改的标题");
    expect(screen.getByTestId("ticket-edit-conflict")).toHaveTextContent("别人改的整理稿");

    await user.click(screen.getByTestId("ticket-edit-save"));
    await waitFor(() => expect(screen.queryByTestId("ticket-edit-dialog")).toBeNull());
    expect(patchBodies[1]).toEqual({
      title: "我的新标题",
      expected: { title: "别人改的标题" },
    });
  });

  it("clears stale editError when closing no-op save dialog", async () => {
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
        HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} }),
      ),
    );

    const user = userEvent.setup();
    renderDetail();
    await screen.findByText("T-0088");
    await user.click(screen.getByTestId("ticket-edit-button"));
    await user.clear(screen.getByTestId("ticket-edit-title"));
    await user.click(screen.getByTestId("ticket-edit-save"));
    await screen.findByTestId("ticket-edit-error");

    await user.type(screen.getByTestId("ticket-edit-title"), "初始标题");
    await user.click(screen.getByTestId("ticket-edit-save"));
    await waitFor(() => expect(screen.queryByTestId("ticket-edit-dialog")).toBeNull());

    await user.click(screen.getByTestId("ticket-edit-button"));
    expect(screen.queryByTestId("ticket-edit-error")).toBeNull();
  });
});

describe("initial non-silent load and concurrent silent refresh", () => {
  it("clears loading state when initial arrives before silent (both succeed)", async () => {
    let getCount = 0;
    let resolveInitial!: (value: Response) => void;
    let resolveSilent!: (value: Response) => void;
    const initialPromise = new Promise<Response>((resolve) => { resolveInitial = resolve; });
    const silentPromise = new Promise<Response>((resolve) => { resolveSilent = resolve; });

    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
        getCount += 1;
        return getCount === 1 ? initialPromise : silentPromise;
      }),
    );

    renderDetail();
    await waitFor(() => expect(getCount).toBe(1));
    expect(screen.getByTestId("loading-state")).toBeVisible();

    await act(async () => {
      streamState.onEvent?.({ ticket_id: TICKET_A, ticket_no: "T-0088", display_status: "queued", updated_at: "2026-12-30T10:01:00.000Z" });
      await new Promise((r) => setTimeout(r, 550));
    });
    await waitFor(() => expect(getCount).toBe(2));

    await act(async () => {
      resolveInitial(HttpResponse.json({ data: makeDetail(TICKET_A, { title: "首次标题" }), meta: {} }));
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(screen.queryByTestId("loading-state")).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "首次标题" })).toBeVisible();

    await act(async () => {
      resolveSilent(HttpResponse.json({ data: makeDetail(TICKET_A, { title: "静默较新标题" }), meta: {} }));
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(screen.queryByTestId("loading-state")).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "静默较新标题" })).toBeVisible();
  });

  it("clears loading state when silent arrives before initial (both succeed)", async () => {
    let getCount = 0;
    let resolveInitial!: (value: Response) => void;
    let resolveSilent!: (value: Response) => void;
    const initialPromise = new Promise<Response>((resolve) => { resolveInitial = resolve; });
    const silentPromise = new Promise<Response>((resolve) => { resolveSilent = resolve; });

    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
        getCount += 1;
        return getCount === 1 ? initialPromise : silentPromise;
      }),
    );

    renderDetail();
    await waitFor(() => expect(getCount).toBe(1));
    expect(screen.getByTestId("loading-state")).toBeVisible();

    await act(async () => {
      streamState.onEvent?.({ ticket_id: TICKET_A, ticket_no: "T-0088", display_status: "queued", updated_at: "2026-12-30T10:01:00.000Z" });
      await new Promise((r) => setTimeout(r, 550));
    });
    await waitFor(() => expect(getCount).toBe(2));

    await act(async () => {
      resolveSilent(HttpResponse.json({ data: makeDetail(TICKET_A, { title: "静默先到标题" }), meta: {} }));
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(screen.queryByTestId("loading-state")).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "静默先到标题" })).toBeVisible();

    await act(async () => {
      resolveInitial(HttpResponse.json({ data: makeDetail(TICKET_A, { title: "迟到首次标题" }), meta: {} }));
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(screen.queryByTestId("loading-state")).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "静默先到标题" })).toBeVisible();
  });

  it("shows content without full-page error when initial fails and silent succeeds", async () => {
    for (const order of ["initial-first", "silent-first"] as const) {
      let getCount = 0;
      let resolveInitial!: (value: Response) => void;
      let resolveSilent!: (value: Response) => void;
      const initialPromise = new Promise<Response>((resolve) => { resolveInitial = resolve; });
      const silentPromise = new Promise<Response>((resolve) => { resolveSilent = resolve; });

      server.use(
        http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
          getCount += 1;
          return getCount === 1 ? initialPromise : silentPromise;
        }),
      );

      const { unmount } = renderDetail();
      await waitFor(() => expect(getCount).toBe(1));

      await act(async () => {
        streamState.onEvent?.({ ticket_id: TICKET_A, ticket_no: "T-0088", display_status: "queued", updated_at: "2026-12-30T10:01:00.000Z" });
        await new Promise((r) => setTimeout(r, 550));
      });
      await waitFor(() => expect(getCount).toBe(2));

      if (order === "initial-first") {
        await act(async () => {
          resolveInitial(HttpResponse.json({ error: { code: "INTERNAL", message: "boom" } }, { status: 500 }));
          await new Promise((r) => setTimeout(r, 30));
        });
        expect(screen.queryByTestId("loading-state")).toBeNull();
        await act(async () => {
          resolveSilent(HttpResponse.json({ data: makeDetail(TICKET_A, { title: "静默恢复标题" }), meta: {} }));
          await new Promise((r) => setTimeout(r, 30));
        });
      } else {
        await act(async () => {
          resolveSilent(HttpResponse.json({ data: makeDetail(TICKET_A, { title: "静默恢复标题" }), meta: {} }));
          await new Promise((r) => setTimeout(r, 30));
        });
        expect(screen.queryByTestId("loading-state")).toBeNull();
        await act(async () => {
          resolveInitial(HttpResponse.json({ error: { code: "INTERNAL", message: "boom" } }, { status: 500 }));
          await new Promise((r) => setTimeout(r, 30));
        });
      }

      expect(screen.queryByTestId("loading-state")).toBeNull();
      expect(screen.queryByTestId("error-state")).toBeNull();
      expect(screen.getByRole("heading", { level: 1, name: "静默恢复标题" })).toBeVisible();
      unmount();
      server.resetHandlers();
    }
  });

  it("shows error and retry without staying stuck in loading when both initial and silent fail", async () => {
    let getCount = 0;
    let resolveInitial!: (value: Response) => void;
    let resolveSilent!: (value: Response) => void;
    const initialPromise = new Promise<Response>((resolve) => { resolveInitial = resolve; });
    const silentPromise = new Promise<Response>((resolve) => { resolveSilent = resolve; });

    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
        getCount += 1;
        return getCount === 1 ? initialPromise : silentPromise;
      }),
    );

    renderDetail();
    await waitFor(() => expect(getCount).toBe(1));

    await act(async () => {
      streamState.onEvent?.({ ticket_id: TICKET_A, ticket_no: "T-0088", display_status: "queued", updated_at: "2026-12-30T10:01:00.000Z" });
      await new Promise((r) => setTimeout(r, 550));
    });
    await waitFor(() => expect(getCount).toBe(2));

    await act(async () => {
      resolveInitial(HttpResponse.json({ error: { code: "INTERNAL", message: "boom" } }, { status: 500 }));
      await new Promise((r) => setTimeout(r, 30));
    });
    await act(async () => {
      resolveSilent(HttpResponse.json({ error: { code: "INTERNAL", message: "boom" } }, { status: 500 }));
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(screen.queryByTestId("loading-state")).toBeNull();
    expect(screen.getByTestId("error-state")).toBeVisible();
    expect(screen.getByTestId("error-state-retry")).toBeVisible();
  });
});
