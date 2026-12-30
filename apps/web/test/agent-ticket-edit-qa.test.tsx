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

  it("保存成功后迟到的旧 GET 不得覆盖新内容", async () => {
    let getCount = 0;
    let resolveStaleGet!: (value: Response) => void;
    const staleGetPromise = new Promise<Response>((resolve) => {
      resolveStaleGet = resolve;
    });

    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
        getCount += 1;
        if (getCount === 1) {
          return HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} });
        }
        return staleGetPromise;
      }),
      http.patch(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
        HttpResponse.json({
          data: makeDetail(TICKET_A, { title: "保存后的新标题" }),
          meta: {},
        }),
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
    const titleInput = screen.getByTestId("ticket-edit-title");
    await user.clear(titleInput);
    await user.type(titleInput, "保存后的新标题");

    await act(async () => {
      streamState.onEvent?.({
        ticket_id: TICKET_A,
        ticket_no: "T-0088",
        display_status: "queued",
        updated_at: "2026-12-30T10:01:00.000Z",
      });
      await new Promise((r) => setTimeout(r, 550));
    });
    expect(getCount).toBe(2);

    await user.click(screen.getByTestId("ticket-edit-save"));
    await waitFor(() => expect(screen.queryByTestId("ticket-edit-dialog")).toBeNull());
    expect(screen.getByRole("heading", { level: 1, name: "保存后的新标题" })).toBeVisible();

    await act(async () => {
      resolveStaleGet(
        HttpResponse.json({
          data: makeDetail(TICKET_A, { title: "迟到的旧标题" }),
          meta: {},
        }),
      );
      await new Promise((r) => setTimeout(r, 50));
    });

    expect(screen.getByRole("heading", { level: 1, name: "保存后的新标题" })).toBeVisible();
    expect(screen.queryByText("迟到的旧标题")).toBeNull();
  });

  it("保存进行中触发的静默刷新会在保存结束后重新取一次", async () => {
    let getCount = 0;
    let resolvePatch!: (value: Response) => void;
    const patchPromise = new Promise<Response>((resolve) => {
      resolvePatch = resolve;
    });

    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
        getCount += 1;
        if (getCount === 1) {
          return HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} });
        }
        return HttpResponse.json({
          data: makeDetail(TICKET_A, { title: "保存后的新标题", brief: "结束后刷新的整理稿" }),
          meta: {},
        });
      }),
      http.patch(`/api/v1/business-query/tickets/${TICKET_A}`, () => patchPromise),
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
    await user.type(titleInput, "保存后的新标题");
    await user.click(screen.getByTestId("ticket-edit-save"));

    await act(async () => {
      streamState.onEvent?.({
        ticket_id: TICKET_A,
        ticket_no: "T-0088",
        display_status: "queued",
        updated_at: "2026-12-30T10:02:00.000Z",
      });
      await new Promise((r) => setTimeout(r, 550));
    });

    expect(getCount).toBe(1);

    await act(async () => {
      resolvePatch(
        HttpResponse.json({
          data: makeDetail(TICKET_A, { title: "保存后的新标题" }),
          meta: {},
        }),
      );
      await new Promise((r) => setTimeout(r, 50));
    });

    await waitFor(() => expect(getCount).toBe(2));
  });

  it("409 后再取详情返回 403 时清除弹窗与页面正文并提示无权查看，权限恢复后不残留旧内容", async () => {
    let getCount = 0;
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
        getCount += 1;
        if (getCount === 1) {
          return HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} });
        }
        if (getCount === 2) {
          return HttpResponse.json(
            { error: { code: "FORBIDDEN", message: "无权查看" } },
            { status: 403 },
          );
        }
        return HttpResponse.json({
          data: makeDetail(TICKET_A, { title: "恢复后的标题", original_text: "恢复后的原话", brief: "恢复后的整理稿" }),
          meta: {},
        });
      }),
      http.patch(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
        HttpResponse.json(
          { error: { code: "TICKET_CHANGED", message: "已被修改" } },
          { status: 409 },
        ),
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
    const titleInput = screen.getByTestId("ticket-edit-title");
    await user.clear(titleInput);
    await user.type(titleInput, "我填的私密标题");
    await user.click(screen.getByTestId("ticket-edit-save"));

    expect(await screen.findByText("你已无法查看这张工单")).toBeVisible();
    expect(screen.queryByTestId("ticket-edit-dialog")).toBeNull();
    expect(screen.queryByText("工单A原话")).toBeNull();
    expect(screen.queryByText("我填的私密标题")).toBeNull();

    await user.click(screen.getByRole("button", { name: "重新加载" }));
    await screen.findByRole("heading", { level: 1, name: "恢复后的标题" });
    await user.click(screen.getByTestId("ticket-edit-button"));
    expect(screen.getByTestId("ticket-edit-title")).toHaveValue("恢复后的标题");
    expect(screen.getByTestId("ticket-edit-brief")).toHaveValue("恢复后的整理稿");
    expect(screen.getByTestId("ticket-edit-original")).toHaveTextContent("恢复后的原话");
    expect(screen.queryByText("我填的私密标题")).toBeNull();
    expect(screen.queryByText("工单A原话")).toBeNull();
  });

  it("409 后再取详情网络失败时保留输入、提示稍后重试并禁用保存直到重新取到", async () => {
    let getCount = 0;
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
        getCount += 1;
        if (getCount === 1) {
          return HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} });
        }
        if (getCount === 2) {
          return HttpResponse.error();
        }
        return HttpResponse.json({
          data: makeDetail(TICKET_A, { title: "别人改的标题" }),
          meta: {},
        });
      }),
      http.patch(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
        HttpResponse.json(
          { error: { code: "TICKET_CHANGED", message: "已被修改" } },
          { status: 409 },
        ),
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
    const titleInput = screen.getByTestId("ticket-edit-title");
    await user.clear(titleInput);
    await user.type(titleInput, "我的输入内容");
    await user.click(screen.getByTestId("ticket-edit-save"));

    expect(await screen.findByTestId("ticket-edit-error")).toHaveTextContent("暂时取不到最新内容，请稍后重试");
    expect(screen.getByTestId("ticket-edit-title")).toHaveValue("我的输入内容");
    expect(screen.getByTestId("ticket-edit-save")).toBeDisabled();

    await act(async () => {
      streamState.onEvent?.({
        ticket_id: TICKET_A,
        ticket_no: "T-0088",
        display_status: "queued",
        updated_at: "2026-12-30T10:03:00.000Z",
      });
      await new Promise((r) => setTimeout(r, 550));
    });

    await waitFor(() => expect(screen.getByTestId("ticket-edit-save")).toBeEnabled());
    expect(screen.getByTestId("ticket-edit-title")).toHaveValue("我的输入内容");
    expect(screen.getByTestId("ticket-edit-conflict")).toHaveTextContent("别人改的标题");
  });

  it("普通静默刷新返回 404 时清除页面正文和弹窗状态", async () => {
    let getCount = 0;
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
        getCount += 1;
        if (getCount === 1) {
          return HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} });
        }
        return HttpResponse.json(
          { error: { code: "TICKET_NOT_FOUND", message: "工单不存在" } },
          { status: 404 },
        );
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
    expect(screen.getByTestId("ticket-edit-original")).toHaveTextContent("工单A原话");

    await act(async () => {
      streamState.onEvent?.({
        ticket_id: TICKET_A,
        ticket_no: "T-0088",
        display_status: "queued",
        updated_at: "2026-12-30T10:02:00.000Z",
      });
      await new Promise((r) => setTimeout(r, 550));
    });

    expect(await screen.findByText("你已无法查看这张工单")).toBeVisible();
    expect(screen.queryByTestId("ticket-edit-dialog")).toBeNull();
    expect(screen.queryByText("工单A原话")).toBeNull();
  });

  it("409 后取最新内容失败时点击重新获取：进行中禁用且连点只发 1 次请求，成功后清除提示并恢复保存", async () => {
    let getCount = 0;
    let resolveReload!: (value: Response) => void;
    const reloadPromise = new Promise<Response>((resolve) => {
      resolveReload = resolve;
    });

    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
        getCount += 1;
        if (getCount === 1) {
          return HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} });
        }
        if (getCount === 2) {
          return HttpResponse.error();
        }
        return reloadPromise;
      }),
      http.patch(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
        HttpResponse.json(
          { error: { code: "TICKET_CHANGED", message: "已被修改" } },
          { status: 409 },
        ),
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
    const titleInput = screen.getByTestId("ticket-edit-title");
    await user.clear(titleInput);
    await user.type(titleInput, "我的输入内容");
    await user.click(screen.getByTestId("ticket-edit-save"));

    expect(await screen.findByTestId("ticket-edit-error")).toHaveTextContent("暂时取不到最新内容，请稍后重试");
    expect(screen.getByTestId("ticket-edit-save")).toBeDisabled();
    const reloadBtn = screen.getByTestId("ticket-edit-reload");
    expect(reloadBtn).toHaveTextContent("重新获取");
    expect(reloadBtn).toBeEnabled();

    fireEvent.click(reloadBtn);
    fireEvent.click(reloadBtn);

    await waitFor(() => expect(reloadBtn).toBeDisabled());
    expect(getCount).toBe(3);

    await act(async () => {
      resolveReload(
        HttpResponse.json({
          data: makeDetail(TICKET_A, { title: "别人改的标题", brief: "别人改的整理稿" }),
          meta: {},
        }),
      );
    });

    await waitFor(() => expect(screen.getByTestId("ticket-edit-save")).toBeEnabled());
    expect(screen.getByTestId("ticket-edit-error")).toHaveTextContent(
      "工单内容已被别人修改，请核对后再保存",
    );
    expect(screen.queryByTestId("ticket-edit-reload")).toBeNull();
    expect(screen.getByTestId("ticket-edit-conflict")).toHaveTextContent("别人改的标题");
    expect(screen.getByTestId("ticket-edit-title")).toHaveValue("我的输入内容");
    expect(screen.getByTestId("ticket-edit-brief")).toHaveValue("别人改的整理稿");
  });

  it("409 后点击重新获取仍失败时保留错误提示与按钮并继续禁用保存", async () => {
    let getCount = 0;
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
        getCount += 1;
        if (getCount === 1) {
          return HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} });
        }
        return HttpResponse.error();
      }),
      http.patch(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
        HttpResponse.json(
          { error: { code: "TICKET_CHANGED", message: "已被修改" } },
          { status: 409 },
        ),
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
    const titleInput = screen.getByTestId("ticket-edit-title");
    await user.clear(titleInput);
    await user.type(titleInput, "我的输入内容");
    await user.click(screen.getByTestId("ticket-edit-save"));

    expect(await screen.findByTestId("ticket-edit-error")).toHaveTextContent("暂时取不到最新内容，请稍后重试");
    await user.click(screen.getByTestId("ticket-edit-reload"));

    await waitFor(() => expect(getCount).toBe(3));
    expect(screen.getByTestId("ticket-edit-error")).toHaveTextContent("暂时取不到最新内容，请稍后重试");
    expect(screen.getByTestId("ticket-edit-reload")).toBeEnabled();
    expect(screen.getByTestId("ticket-edit-save")).toBeDisabled();
  });

  it("409 后点击重新获取返回 403 或 404 时走失去权限处理", async () => {
    for (const status of [403, 404] as const) {
      let getCount = 0;
      server.use(
        http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
          getCount += 1;
          if (getCount === 1) {
            return HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} });
          }
          if (getCount === 2) {
            return HttpResponse.error();
          }
          return HttpResponse.json(
            {
              error: {
                code: status === 403 ? "FORBIDDEN" : "TICKET_NOT_FOUND",
                message: status === 403 ? "无权查看" : "工单不存在",
              },
            },
            { status },
          );
        }),
        http.patch(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
          HttpResponse.json(
            { error: { code: "TICKET_CHANGED", message: "已被修改" } },
            { status: 409 },
          ),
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
      const titleInput = screen.getByTestId("ticket-edit-title");
      await user.clear(titleInput);
      await user.type(titleInput, "我的输入内容");
      await user.click(screen.getByTestId("ticket-edit-save"));

      expect(await screen.findByTestId("ticket-edit-error")).toHaveTextContent("暂时取不到最新内容，请稍后重试");
      await user.click(screen.getByTestId("ticket-edit-reload"));

      expect(await screen.findByText("你已无法查看这张工单")).toBeVisible();
      expect(screen.queryByTestId("ticket-edit-dialog")).toBeNull();
      expect(screen.queryByText("工单A原话")).toBeNull();
      unmount();
      server.resetHandlers();
    }
  });
});
