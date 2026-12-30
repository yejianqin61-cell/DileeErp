import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import AgentTicketDetailPage from "../app/agent/tickets/[id]/page";
import { SessionContext } from "../lib/session-context";
import type { SessionProfile } from "../lib/session";

const TICKET_ID = "22222222-2222-4222-8222-222222222222";

const streamState = vi.hoisted(() => ({
  onEvent: null as null | ((event: { ticket_id: string; ticket_no: string | null; display_status: string; updated_at: string }) => void),
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ id: TICKET_ID }),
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

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
});

afterEach(() => {
  server.resetHandlers();
  streamState.onEvent = null;
});

afterAll(() => {
  server.close();
});

function makeDetail(overrides: Record<string, unknown> = {}) {
  return {
    id: TICKET_ID,
    ticket_no: "T-0088",
    source: "web",
    requester_id: "u-1",
    title: "旧标题",
    original_text: "原始需求原话不能改",
    brief: "旧整理稿",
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

function renderDetail() {
  return render(
    <SessionContext.Provider value={profile}>
      <AgentTicketDetailPage />
    </SessionContext.Provider>,
  );
}

describe("工单编辑弹窗（T15 用例 8、9）", () => {
  it("actions 不含 edit 时不显示编辑按钮", async () => {
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({ data: makeDetail({ actions: ["append"] }), meta: {} }),
      ),
    );

    renderDetail();

    expect(await screen.findByText("T-0088")).toBeVisible();
    expect(screen.queryByTestId("ticket-edit-button")).toBeNull();
  });

  it("用例 8：保存时只发送改动字段及对应旧值，并更新页面", async () => {
    let patchBody: unknown = null;
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({ data: makeDetail(), meta: {} }),
      ),
      http.patch(`/api/v1/business-query/tickets/${TICKET_ID}`, async ({ request }) => {
        patchBody = await request.json();
        return HttpResponse.json({
          data: makeDetail({ title: "新标题", module: "warehouse" }),
          meta: {},
        });
      }),
    );

    renderDetail();
    await userEvent.click(await screen.findByTestId("ticket-edit-button"));

    const dialog = await screen.findByTestId("ticket-edit-dialog");
    expect(within(dialog).getByTestId("ticket-edit-original")).toHaveTextContent("原始需求原话不能改");
    const titleInput = within(dialog).getByTestId("ticket-edit-title");
    await userEvent.clear(titleInput);
    await userEvent.type(titleInput, "新标题");
    await userEvent.selectOptions(within(dialog).getByTestId("ticket-edit-module"), "warehouse");
    await userEvent.click(within(dialog).getByTestId("ticket-edit-save"));

    await waitFor(() => expect(screen.queryByTestId("ticket-edit-dialog")).toBeNull());
    expect(patchBody).toEqual({
      title: "新标题",
      module: "warehouse",
      expected: {
        title: "旧标题",
        module: "sales",
      },
    });
    expect(screen.getByRole("heading", { level: 1, name: "新标题" })).toBeVisible();
    expect(screen.getByText("模块：仓库")).toBeVisible();
  });

  it("没有任何改动时点击保存不发请求并直接关闭", async () => {
    let patchCalls = 0;
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({ data: makeDetail(), meta: {} }),
      ),
      http.patch(`/api/v1/business-query/tickets/${TICKET_ID}`, () => {
        patchCalls += 1;
        return HttpResponse.json({ data: makeDetail(), meta: {} });
      }),
    );

    renderDetail();
    await userEvent.click(await screen.findByTestId("ticket-edit-button"));
    const dialog = await screen.findByTestId("ticket-edit-dialog");
    await userEvent.click(within(dialog).getByTestId("ticket-edit-save"));

    await waitFor(() => expect(screen.queryByTestId("ticket-edit-dialog")).toBeNull());
    expect(patchCalls).toBe(0);
  });

  it("不可改整理稿时显示原因说明且不渲染整理稿输入框", async () => {
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({ data: makeDetail({ actions: ["edit", "append"] }), meta: {} }),
      ),
    );

    renderDetail();
    await userEvent.click(await screen.findByTestId("ticket-edit-button"));

    const dialog = await screen.findByTestId("ticket-edit-dialog");
    expect(within(dialog).queryByTestId("ticket-edit-brief")).toBeNull();
    expect(within(dialog).getByText("已开始处理，整理稿不能再改，请用补充说明")).toBeVisible();
    expect(within(dialog).getByTestId("ticket-edit-original")).toHaveTextContent("原始需求原话不能改");
  });

  it("用例 9：保存整理稿返回 409 TICKET_ALREADY_STARTED 时提示中文并保留可复制整理稿", async () => {
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({ data: makeDetail(), meta: {} }),
      ),
      http.patch(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json(
          { error: { code: "TICKET_ALREADY_STARTED", message: "已开始处理，请用补充说明" } },
          { status: 409 },
        ),
      ),
    );

    renderDetail();
    await userEvent.click(await screen.findByTestId("ticket-edit-button"));
    const dialog = await screen.findByTestId("ticket-edit-dialog");
    const briefInput = within(dialog).getByTestId("ticket-edit-brief");
    await userEvent.clear(briefInput);
    await userEvent.type(briefInput, "我新写的整理稿内容");
    await userEvent.click(within(dialog).getByTestId("ticket-edit-save"));

    expect(await within(dialog).findByTestId("ticket-edit-error")).toHaveTextContent("已开始处理，请用补充说明");
    expect(within(dialog).getByTestId("ticket-edit-brief")).toHaveValue("我新写的整理稿内容");
    expect(within(dialog).getByTestId("ticket-edit-brief")).toHaveAttribute("readonly");
    expect(within(dialog).getByTestId("ticket-edit-copy-brief")).toBeVisible();
  });

  it("保存返回 409 TICKET_CHANGED 时保留已填内容、显示最新值，再次保存用最新值作 expected", async () => {
    let getCount = 0;
    const patchBodies: unknown[] = [];
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () => {
        getCount += 1;
        if (getCount === 1) {
          return HttpResponse.json({ data: makeDetail({ title: "旧标题" }), meta: {} });
        }
        return HttpResponse.json({ data: makeDetail({ title: "别人改的标题" }), meta: {} });
      }),
      http.patch(`/api/v1/business-query/tickets/${TICKET_ID}`, async ({ request }) => {
        const body = await request.json();
        patchBodies.push(body);
        if (patchBodies.length === 1) {
          return HttpResponse.json(
            { error: { code: "TICKET_CHANGED", message: "工单内容已被别人修改" } },
            { status: 409 },
          );
        }
        return HttpResponse.json({ data: makeDetail({ title: "我的最终标题" }), meta: {} });
      }),
    );

    renderDetail();
    await userEvent.click(await screen.findByTestId("ticket-edit-button"));
    const dialog = await screen.findByTestId("ticket-edit-dialog");
    const titleInput = within(dialog).getByTestId("ticket-edit-title");
    await userEvent.clear(titleInput);
    await userEvent.type(titleInput, "我的最终标题");
    await userEvent.click(within(dialog).getByTestId("ticket-edit-save"));

    expect(await within(dialog).findByTestId("ticket-edit-error")).toHaveTextContent(
      "工单内容已被别人修改，请核对后再保存",
    );
    expect(await within(dialog).findByTestId("ticket-edit-conflict")).toHaveTextContent("别人改的标题");
    expect(within(dialog).getByTestId("ticket-edit-title")).toHaveValue("我的最终标题");

    await userEvent.click(within(dialog).getByTestId("ticket-edit-save"));
    await waitFor(() => expect(screen.queryByTestId("ticket-edit-dialog")).toBeNull());
    expect(patchBodies).toHaveLength(2);
    expect(patchBodies[0]).toEqual({
      title: "我的最终标题",
      expected: { title: "旧标题" },
    });
    expect(patchBodies[1]).toEqual({
      title: "我的最终标题",
      expected: { title: "别人改的标题" },
    });
  });

  it("看不到正文的管理员只看到模块项，且改为财务时给出提示", async () => {
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({ redacted: true, actions: ["edit"], original_text: undefined, brief: undefined }),
          meta: {},
        }),
      ),
    );

    renderDetail();
    await userEvent.click(await screen.findByTestId("ticket-edit-button"));
    const dialog = await screen.findByTestId("ticket-edit-dialog");

    expect(within(dialog).getByTestId("ticket-edit-module")).toBeVisible();
    expect(within(dialog).queryByTestId("ticket-edit-title")).toBeNull();
    expect(within(dialog).queryByTestId("ticket-edit-brief")).toBeNull();
    expect(within(dialog).queryByTestId("ticket-edit-original")).toBeNull();

    await userEvent.selectOptions(within(dialog).getByTestId("ticket-edit-module"), "finance");
    expect(within(dialog).getByTestId("ticket-edit-finance-warning")).toHaveTextContent(
      "改为财务后，只有提单人和有财务权限的人能看到内容",
    );
  });

  it("编辑期间实时刷新不会覆盖用户正在填的内容", async () => {
    let getCount = 0;
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () => {
        getCount += 1;
        return HttpResponse.json({
          data: makeDetail({ title: getCount === 1 ? "旧标题" : "服务端新标题" }),
          meta: {},
        });
      }),
    );

    renderDetail();
    await userEvent.click(await screen.findByTestId("ticket-edit-button"));
    const dialog = await screen.findByTestId("ticket-edit-dialog");
    const titleInput = within(dialog).getByTestId("ticket-edit-title");
    await userEvent.clear(titleInput);
    await userEvent.type(titleInput, "正在编辑的标题");

    await act(async () => {
      streamState.onEvent?.({
        ticket_id: TICKET_ID,
        ticket_no: "T-0088",
        display_status: "queued",
        updated_at: "2026-12-30T10:05:00.000Z",
      });
    });
    await waitFor(() => expect(getCount).toBeGreaterThanOrEqual(2));
    expect(within(dialog).getByTestId("ticket-edit-title")).toHaveValue("正在编辑的标题");
  });
});
