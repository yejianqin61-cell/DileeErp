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

  it("冲突后未改过的字段采用最新值且再次保存不提交未改字段", async () => {
    let getCount = 0;
    const patchBodies: unknown[] = [];
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () => {
        getCount += 1;
        if (getCount === 1) {
          return HttpResponse.json({
            data: makeDetail({ title: "旧标题", module: "sales", brief: "旧整理稿" }),
            meta: {},
          });
        }
        return HttpResponse.json({
          data: makeDetail({ title: "别人改的标题", module: "warehouse", brief: "别人改的整理稿" }),
          meta: {},
        });
      }),
      http.patch(`/api/v1/business-query/tickets/${TICKET_ID}`, async ({ request }) => {
        patchBodies.push(await request.json());
        if (patchBodies.length === 1) {
          return HttpResponse.json(
            { error: { code: "TICKET_CHANGED", message: "工单内容已被别人修改" } },
            { status: 409 },
          );
        }
        return HttpResponse.json({
          data: makeDetail({ title: "我的标题", module: "warehouse", brief: "别人改的整理稿" }),
          meta: {},
        });
      }),
    );

    renderDetail();
    await userEvent.click(await screen.findByTestId("ticket-edit-button"));
    const dialog = await screen.findByTestId("ticket-edit-dialog");
    const titleInput = within(dialog).getByTestId("ticket-edit-title");
    await userEvent.clear(titleInput);
    await userEvent.type(titleInput, "我的标题");
    await userEvent.click(within(dialog).getByTestId("ticket-edit-save"));

    expect(await within(dialog).findByTestId("ticket-edit-conflict")).toHaveTextContent("别人改的标题");
    expect(within(dialog).getByTestId("ticket-edit-title")).toHaveValue("我的标题");
    expect(within(dialog).getByTestId("ticket-edit-module")).toHaveValue("warehouse");
    expect(within(dialog).getByTestId("ticket-edit-brief")).toHaveValue("别人改的整理稿");

    await userEvent.click(within(dialog).getByTestId("ticket-edit-save"));
    await waitFor(() => expect(screen.queryByTestId("ticket-edit-dialog")).toBeNull());
    expect(patchBodies).toEqual([
      {
        title: "我的标题",
        expected: { title: "旧标题" },
      },
      {
        title: "我的标题",
        expected: { title: "别人改的标题" },
      },
    ]);
  });

  it("实时刷新时未改字段跟随最新值并同步基线，已改字段保留旧值基线", async () => {
    let getCount = 0;
    let patchBody: unknown = null;
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () => {
        getCount += 1;
        if (getCount === 1) {
          return HttpResponse.json({
            data: makeDetail({ title: "旧标题", module: "sales", brief: "旧整理稿" }),
            meta: {},
          });
        }
        return HttpResponse.json({
          data: makeDetail({ title: "服务端新标题", module: "warehouse", brief: "服务端新整理稿" }),
          meta: {},
        });
      }),
      http.patch(`/api/v1/business-query/tickets/${TICKET_ID}`, async ({ request }) => {
        patchBody = await request.json();
        return HttpResponse.json({
          data: makeDetail({ title: "正在编辑的标题", module: "warehouse", brief: "服务端新整理稿" }),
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

    await waitFor(() => expect(within(dialog).getByTestId("ticket-edit-module")).toHaveValue("warehouse"));
    expect(within(dialog).getByTestId("ticket-edit-brief")).toHaveValue("服务端新整理稿");
    expect(within(dialog).getByTestId("ticket-edit-title")).toHaveValue("正在编辑的标题");

    await userEvent.click(within(dialog).getByTestId("ticket-edit-save"));
    await waitFor(() => expect(screen.queryByTestId("ticket-edit-dialog")).toBeNull());
    expect(patchBody).toEqual({
      title: "正在编辑的标题",
      expected: { title: "旧标题" },
    });
  });

  it("整理稿原来有内容时清空提示「整理稿不能为空」且不发请求", async () => {
    let patchCalls = 0;
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({ data: makeDetail({ brief: "原有整理稿" }), meta: {} }),
      ),
      http.patch(`/api/v1/business-query/tickets/${TICKET_ID}`, () => {
        patchCalls += 1;
        return HttpResponse.json({ data: makeDetail(), meta: {} });
      }),
    );

    renderDetail();
    await userEvent.click(await screen.findByTestId("ticket-edit-button"));
    const dialog = await screen.findByTestId("ticket-edit-dialog");
    const briefInput = within(dialog).getByTestId("ticket-edit-brief");
    await userEvent.clear(briefInput);
    await userEvent.click(within(dialog).getByTestId("ticket-edit-save"));

    expect(await within(dialog).findByTestId("ticket-edit-error")).toHaveTextContent("整理稿不能为空");
    expect(patchCalls).toBe(0);
  });

  it("整理稿原来为空且仍为空视为未改不发请求；模块选未指定提交 null", async () => {
    let patchBody: unknown = null;
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({ data: makeDetail({ brief: null, module: "sales" }), meta: {} }),
      ),
      http.patch(`/api/v1/business-query/tickets/${TICKET_ID}`, async ({ request }) => {
        patchBody = await request.json();
        return HttpResponse.json({ data: makeDetail({ brief: null, module: null }), meta: {} });
      }),
    );

    renderDetail();
    await userEvent.click(await screen.findByTestId("ticket-edit-button"));
    const dialog = await screen.findByTestId("ticket-edit-dialog");
    await userEvent.selectOptions(within(dialog).getByTestId("ticket-edit-module"), "");
    await userEvent.click(within(dialog).getByTestId("ticket-edit-save"));

    await waitFor(() => expect(screen.queryByTestId("ticket-edit-dialog")).toBeNull());
    expect(patchBody).toEqual({
      module: null,
      expected: { module: "sales" },
    });
  });

  it("标题输入框限制 120 字，整理稿输入框限制 8000 字", async () => {
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({ data: makeDetail(), meta: {} }),
      ),
    );

    renderDetail();
    await userEvent.click(await screen.findByTestId("ticket-edit-button"));
    const dialog = await screen.findByTestId("ticket-edit-dialog");

    expect(within(dialog).getByTestId("ticket-edit-title")).toHaveAttribute("maxLength", "120");
    expect(within(dialog).getByTestId("ticket-edit-brief")).toHaveAttribute("maxLength", "8000");
  });

  it("冲突后若最新 actions 不再含 edit_brief，整理稿改为锁定可复制状态", async () => {
    let getCount = 0;
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () => {
        getCount += 1;
        if (getCount === 1) {
          return HttpResponse.json({ data: makeDetail({ actions: ["edit", "edit_brief", "append"] }), meta: {} });
        }
        return HttpResponse.json({
          data: makeDetail({ title: "别人改的标题", actions: ["edit", "append"] }),
          meta: {},
        });
      }),
      http.patch(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json(
          { error: { code: "TICKET_CHANGED", message: "工单内容已被别人修改" } },
          { status: 409 },
        ),
      ),
    );

    renderDetail();
    await userEvent.click(await screen.findByTestId("ticket-edit-button"));
    const dialog = await screen.findByTestId("ticket-edit-dialog");
    const briefInput = within(dialog).getByTestId("ticket-edit-brief");
    await userEvent.clear(briefInput);
    await userEvent.type(briefInput, "我编辑的整理稿");
    await userEvent.click(within(dialog).getByTestId("ticket-edit-save"));

    expect(await within(dialog).findByTestId("ticket-edit-conflict")).toBeVisible();
    expect(within(dialog).getByTestId("ticket-edit-brief")).toHaveValue("我编辑的整理稿");
    expect(within(dialog).getByTestId("ticket-edit-brief")).toHaveAttribute("readonly");
    expect(within(dialog).getByTestId("ticket-edit-copy-brief")).toBeVisible();
  });

  it("冲突后若最新 actions 不再含 edit，提示「当前状态不能再编辑」并禁用保存", async () => {
    let getCount = 0;
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () => {
        getCount += 1;
        if (getCount === 1) {
          return HttpResponse.json({ data: makeDetail({ actions: ["edit", "edit_brief", "append"] }), meta: {} });
        }
        return HttpResponse.json({
          data: makeDetail({ title: "已完成工单", actions: ["append"] }),
          meta: {},
        });
      }),
      http.patch(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json(
          { error: { code: "TICKET_CHANGED", message: "工单内容已被别人修改" } },
          { status: 409 },
        ),
      ),
    );

    renderDetail();
    await userEvent.click(await screen.findByTestId("ticket-edit-button"));
    const dialog = await screen.findByTestId("ticket-edit-dialog");
    const titleInput = within(dialog).getByTestId("ticket-edit-title");
    await userEvent.clear(titleInput);
    await userEvent.type(titleInput, "我的标题");
    await userEvent.click(within(dialog).getByTestId("ticket-edit-save"));

    expect(await within(dialog).findByTestId("ticket-edit-error")).toHaveTextContent("当前状态不能再编辑");
    expect(within(dialog).getByTestId("ticket-edit-save")).toBeDisabled();
  });

  it("冲突后若变为看不到正文，立即清除弹窗中的标题、整理稿和原话", async () => {
    let getCount = 0;
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () => {
        getCount += 1;
        if (getCount === 1) {
          return HttpResponse.json({ data: makeDetail(), meta: {} });
        }
        return HttpResponse.json({
          data: makeDetail({
            redacted: true,
            title: "财务工单",
            module: "finance",
            actions: ["edit"],
            original_text: undefined,
            brief: undefined,
          }),
          meta: {},
        });
      }),
      http.patch(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json(
          { error: { code: "TICKET_CHANGED", message: "工单内容已被别人修改" } },
          { status: 409 },
        ),
      ),
    );

    renderDetail();
    await userEvent.click(await screen.findByTestId("ticket-edit-button"));
    const dialog = await screen.findByTestId("ticket-edit-dialog");
    const titleInput = within(dialog).getByTestId("ticket-edit-title");
    await userEvent.clear(titleInput);
    await userEvent.type(titleInput, "我的标题");
    await userEvent.click(within(dialog).getByTestId("ticket-edit-save"));

    await waitFor(() => expect(within(dialog).queryByTestId("ticket-edit-title")).toBeNull());
    expect(within(dialog).queryByTestId("ticket-edit-brief")).toBeNull();
    expect(within(dialog).queryByTestId("ticket-edit-original")).toBeNull();
    expect(within(dialog).getByTestId("ticket-edit-conflict")).not.toHaveTextContent("旧标题");
    expect(within(dialog).getByTestId("ticket-edit-conflict")).not.toHaveTextContent("旧整理稿");
    expect(within(dialog).getByTestId("ticket-edit-conflict")).not.toHaveTextContent("原始需求原话不能改");
    expect(within(dialog).getByTestId("ticket-edit-module")).toHaveValue("finance");
  });

  it("uses at least 8 rows for brief textarea and scrollable body container", async () => {
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({ data: makeDetail(), meta: {} }),
      ),
    );
    renderDetail();
    await userEvent.click(await screen.findByTestId("ticket-edit-button"));
    const dialog = await screen.findByTestId("ticket-edit-dialog");
    const brief = within(dialog).getByTestId("ticket-edit-brief");
    expect(Number(brief.getAttribute("rows"))).toBeGreaterThanOrEqual(8);
    expect(within(dialog).getByTestId("ticket-edit-body")).toBeInTheDocument();
  });
});
