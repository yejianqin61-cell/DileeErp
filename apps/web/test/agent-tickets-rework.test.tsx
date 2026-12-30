import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { AgentTicketDetail } from "../components/agent/agent-ticket-detail";
import { AgentTicketsList } from "../components/agent/agent-tickets-list";
import { followTicketsStream } from "../lib/agent-tickets-stream";
import { SessionContext } from "../lib/session-context";
import type { SessionProfile } from "../lib/session";

const TICKET_A = "11111111-1111-4111-8111-111111111111";
const TICKET_B = "22222222-2222-4222-8222-222222222222";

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

const streamMock = vi.hoisted(() => ({
  useReal: false,
  handlers: null as null | {
    onEvent: (event: { ticket_id: string; ticket_no: string | null; display_status: string; updated_at: string }) => void;
    onOpen?: () => void;
    onRetry?: () => void;
  },
}));

vi.mock("../lib/agent-tickets-stream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/agent-tickets-stream")>();
  return {
    ...actual,
    followTicketsStream: vi.fn((options) => {
      if (streamMock.useReal) {
        return actual.followTicketsStream(options);
      }
      streamMock.handlers = options;
      options.onOpen?.();
      return new Promise<void>(() => {});
    }),
  };
});

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
});

afterEach(() => {
  server.resetHandlers();
  streamMock.handlers = null;
  streamMock.useReal = false;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(() => {
  server.close();
});

function makeSummary(overrides: Record<string, unknown> = {}) {
  return {
    data: {
      action_required: 2,
      worker: {
        online: true,
        last_seen_at: "2026-12-30T10:00:00.000Z",
        current_ticket_no: null,
        queue_length: 0,
      },
      enabled: true,
      can_create: true,
      ...overrides,
    },
    meta: {},
  };
}

function makeItem(id: string, title: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    ticket_no: "T-0080",
    source: "web",
    requester_id: "u-1",
    requester_name: null,
    title,
    module: "sales",
    page_path: "/sales/orders",
    visibility: "normal",
    redacted: false,
    exec_state: "building",
    display_status: "building",
    reverted_by_ticket_no: null,
    revert_of_ticket_id: null,
    created_at: "2026-12-30T09:00:00.000Z",
    updated_at: "2026-12-30T10:00:00.000Z",
    ...overrides,
  };
}

function makeDetail(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    ticket_no: id === TICKET_A ? "T-0070" : "T-0071",
    source: "web",
    requester_id: "u-1",
    requester_name: null,
    title: id === TICKET_A ? "工单 A" : "工单 B",
    original_text: id === TICKET_A ? "需求 A" : "需求 B",
    brief: null,
    module: "sales",
    page_path: "/sales/orders",
    visibility: "normal",
    redacted: false,
    exec_state: "done",
    display_status: "awaiting_acceptance",
    exec_snapshot: null,
    live_release: "rel-1",
    live_at: "2026-12-30T10:02:00.000Z",
    accepted_at: null,
    accepted_by: null,
    accepted_by_name: null,
    acceptance_kind: null,
    cancelled_at: null,
    revert_of_ticket_id: null,
    reverted_by_ticket_no: null,
    messages: [],
    attachments: [],
    notices: [],
    actions: ["append", "accept", "cancel", "revert_preview", "revert_confirm"],
    pending_commands: [],
    last_revert_preview: null,
    created_at: "2026-12-30T09:00:00.000Z",
    updated_at: "2026-12-30T10:02:00.000Z",
    ...overrides,
  };
}

describe("T10 返工回归测试", () => {
  it("1. 补充说明内容变更后换新 client_request_id，收到 IDEMPOTENCY_CONFLICT 后换新并提示再点一次", async () => {
    const requestIds: string[] = [];
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
        HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} }),
      ),
      http.post(`/api/v1/business-query/tickets/${TICKET_A}/messages`, async ({ request }) => {
        const payload = (await request.json()) as { client_request_id: string };
        requestIds.push(payload.client_request_id);
        if (requestIds.length === 1) {
          return HttpResponse.json(
            { error: { code: "REQUEST_TIMEOUT", message: "timeout", details: [] } },
            { status: 504 },
          );
        }
        if (requestIds.length === 2) {
          return HttpResponse.json(
            { error: { code: "IDEMPOTENCY_CONFLICT", message: "conflict", details: [] } },
            { status: 409 },
          );
        }
        return HttpResponse.json({ data: { message_id: "m-1" }, meta: {} });
      }),
    );

    render(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetail ticketId={TICKET_A} />
      </SessionContext.Provider>,
    );

    const textarea = await screen.findByLabelText("补充说明");
    await userEvent.type(textarea, "第一版内容");
    await userEvent.click(screen.getByRole("button", { name: "发送补充" }));
    await screen.findByTestId("ticket-append-error");

    await userEvent.clear(textarea);
    await userEvent.type(textarea, "第二版内容");
    await userEvent.click(screen.getByRole("button", { name: "发送补充" }));

    expect(await screen.findByTestId("ticket-append-error")).toHaveTextContent("再点一次");
    expect(requestIds[1]).not.toBe(requestIds[0]);

    await userEvent.click(screen.getByRole("button", { name: "发送补充" }));
    await waitFor(() => expect(requestIds).toHaveLength(3));
    expect(requestIds[2]).not.toBe(requestIds[1]);
  });

  it("1. 验收意见变更后换新 client_request_id", async () => {
    const requestIds: string[] = [];
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
        HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} }),
      ),
      http.post(`/api/v1/business-query/tickets/${TICKET_A}/acceptance`, async ({ request }) => {
        const payload = (await request.json()) as { client_request_id: string };
        requestIds.push(payload.client_request_id);
        return HttpResponse.json(
          { error: { code: "REQUEST_TIMEOUT", message: "timeout", details: [] } },
          { status: 504 },
        );
      }),
    );

    render(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetail ticketId={TICKET_A} />
      </SessionContext.Provider>,
    );

    const textarea = await screen.findByLabelText("验收意见");
    await userEvent.type(textarea, "意见一");
    await userEvent.click(screen.getByRole("button", { name: "还不对" }));
    await screen.findByTestId("ticket-acceptance-error");

    await userEvent.click(screen.getByRole("button", { name: "还不对" }));
    await waitFor(() => expect(requestIds).toHaveLength(2));
    expect(requestIds[1]).toBe(requestIds[0]);

    await userEvent.type(textarea, "补充");
    await userEvent.click(screen.getByRole("button", { name: "还不对" }));
    await waitFor(() => expect(requestIds).toHaveLength(3));
    expect(requestIds[2]).not.toBe(requestIds[1]);
  });

  it("2. 详情切换工单时中断旧请求、重置表单与错误，且旧响应不得写入新工单", async () => {
    let resolveOld!: (res: Response) => void;
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
        new Promise<Response>((resolve) => {
          resolveOld = resolve;
        }),
      ),
      http.get(`/api/v1/business-query/tickets/${TICKET_B}`, () =>
        HttpResponse.json({ data: makeDetail(TICKET_B, { title: "新工单 B" }), meta: {} }),
      ),
    );

    const view = render(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetail ticketId={TICKET_A} />
      </SessionContext.Provider>,
    );

    await waitFor(() => expect(resolveOld).toBeTypeOf("function"));

    view.rerender(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetail ticketId={TICKET_B} />
      </SessionContext.Provider>,
    );

    expect(await screen.findByText("新工单 B")).toBeVisible();

    await act(async () => {
      resolveOld(
        HttpResponse.json({ data: makeDetail(TICKET_A, { title: "过期工单 A" }), meta: {} }),
      );
      await Promise.resolve();
    });

    expect(screen.getByText("新工单 B")).toBeVisible();
    expect(screen.queryByText("过期工单 A")).toBeNull();
  });

  it("2. 详情切换工单时重置已输入的补充说明和错误状态", async () => {
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
        HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} }),
      ),
      http.get(`/api/v1/business-query/tickets/${TICKET_B}`, () =>
        HttpResponse.json({ data: makeDetail(TICKET_B), meta: {} }),
      ),
    );

    const view = render(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetail ticketId={TICKET_A} />
      </SessionContext.Provider>,
    );

    const textarea = await screen.findByLabelText("补充说明");
    await userEvent.type(textarea, "属于 A 的草稿");
    await userEvent.click(screen.getByRole("button", { name: "还不对" }));
    expect(await screen.findByTestId("ticket-acceptance-error")).toBeVisible();

    view.rerender(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetail ticketId={TICKET_B} />
      </SessionContext.Provider>,
    );

    const nextTextarea = await screen.findByLabelText("补充说明");
    expect(nextTextarea).toHaveValue("");
    expect(screen.queryByTestId("ticket-acceptance-error")).toBeNull();
  });

  it("3. 列表收到 SSE 时保留已加载的多页，移除不再符合筛选的行，并按更新时间重排", async () => {
    vi.useFakeTimers();
    let page1Calls = 0;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary())),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        if (cursor === "c-2") {
          return HttpResponse.json({
            data: {
              items: [
                makeItem("t-2", "第二页工单", { updated_at: "2026-12-30T08:00:00.000Z" }),
              ],
              next_cursor: null,
            },
            meta: {},
          });
        }
        page1Calls += 1;
        if (page1Calls === 1) {
          return HttpResponse.json({
            data: {
              items: [
                makeItem("t-1", "第一页工单", { updated_at: "2026-12-30T09:00:00.000Z" }),
              ],
              next_cursor: "c-2",
            },
            meta: {},
          });
        }
        return HttpResponse.json({
          data: {
            items: [
              makeItem("t-3", "新置顶工单", { updated_at: "2026-12-30T11:00:00.000Z" }),
            ],
            next_cursor: "c-2",
          },
          meta: {},
        });
      }),
    );

    render(
      <SessionContext.Provider value={profile}>
        <AgentTicketsList />
      </SessionContext.Provider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(screen.getByText("第一页工单")).toBeVisible();

    await act(async () => {
      screen.getByTestId("ticket-load-more").click();
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(screen.getByText("第二页工单")).toBeVisible();

    await act(async () => {
      streamMock.handlers?.onEvent({
        ticket_id: "t-3",
        ticket_no: "T-0083",
        display_status: "building",
        updated_at: "2026-12-30T11:00:00.000Z",
      });
      await vi.advanceTimersByTimeAsync(600);
    });

    const rows = screen.getAllByTestId("ticket-row");
    expect(rows.map((r) => within(r).getByRole("link").textContent)).toEqual([
      "新置顶工单",
      "第二页工单",
    ]);
    expect(screen.queryByText("第一页工单")).toBeNull();
  });

  it("3. 进行中的加载更多不会被静默刷新丢弃", async () => {
    vi.useFakeTimers();
    let resolveLoadMore!: (res: Response) => void;
    let page1Calls = 0;

    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary())),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        if (cursor === "c-2") {
          return new Promise<Response>((resolve) => {
            resolveLoadMore = resolve;
          });
        }
        page1Calls += 1;
        return HttpResponse.json({
          data: {
            items: [
              makeItem("t-1", `第一页-${page1Calls}`, { updated_at: "2026-12-30T10:00:00.000Z" }),
            ],
            next_cursor: "c-2",
          },
          meta: {},
        });
      }),
    );

    render(
      <SessionContext.Provider value={profile}>
        <AgentTicketsList />
      </SessionContext.Provider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    await act(async () => {
      screen.getByTestId("ticket-load-more").click();
      await vi.advanceTimersByTimeAsync(10);
    });

    await act(async () => {
      streamMock.handlers?.onEvent({
        ticket_id: "t-1",
        ticket_no: "T-0080",
        display_status: "building",
        updated_at: "2026-12-30T10:05:00.000Z",
      });
      await vi.advanceTimersByTimeAsync(600);
    });

    await act(async () => {
      resolveLoadMore(
        HttpResponse.json({
          data: {
            items: [makeItem("t-2", "晚到的第二页", { updated_at: "2026-12-30T08:00:00.000Z" })],
            next_cursor: null,
          },
          meta: {},
        }),
      );
      await vi.advanceTimersByTimeAsync(50);
    });

    expect(screen.getByText("晚到的第二页")).toBeVisible();
  });

  it("4. 详情页缺失可选字段时不会崩溃", async () => {
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
        HttpResponse.json({
          data: {
            id: TICKET_A,
            title: "最小返回工单",
            display_status: "queued",
            created_at: "2026-12-30T09:00:00.000Z",
            updated_at: "2026-12-30T09:00:00.000Z",
          },
          meta: {},
        }),
      ),
    );

    render(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetail ticketId={TICKET_A} />
      </SessionContext.Provider>,
    );

    expect(await screen.findByText("最小返回工单")).toBeVisible();
    expect(screen.getByText("排队中")).toBeVisible();
  });

  it("6. SSE 退避 1、2、4 秒递增，404 按最长间隔重试并清理 abort 监听器", async () => {
    vi.useFakeTimers();
    const realStream = await vi.importActual<typeof import("../lib/agent-tickets-stream")>(
      "../lib/agent-tickets-stream",
    );
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    const timestamps: number[] = [];
    let attempt = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      timestamps.push(Date.now());
      attempt += 1;
      if (attempt === 4) {
        return new Response(null, { status: 404 });
      }
      if (attempt >= 5) {
        controller.abort();
        throw new DOMException("aborted", "AbortError");
      }
      throw new Error("network down");
    });

    const promise = realStream.followTicketsStream({
      signal: controller.signal,
      onEvent: () => {},
      retryDelayMs: 1000,
      maxRetryDelayMs: 30000,
      random: () => 0,
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(2000);
      await vi.advanceTimersByTimeAsync(4000);
      await vi.advanceTimersByTimeAsync(30000);
    });
    await promise;

    expect(timestamps[1] - timestamps[0]).toBe(1000);
    expect(timestamps[2] - timestamps[1]).toBe(2000);
    expect(timestamps[3] - timestamps[2]).toBe(4000);
    expect(timestamps[4] - timestamps[3]).toBe(30000);
    expect(removeSpy).toHaveBeenCalled();
  });

  it("6. 500ms 内多条推送合并为一次读取；标签页隐藏时不刷新，回前台刷新一次", async () => {
    vi.useFakeTimers();
    let listCalls = 0;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary())),
      http.get("/api/v1/business-query/tickets", () => {
        listCalls += 1;
        return HttpResponse.json({
          data: { items: [makeItem("t-1", "工单")], next_cursor: null },
          meta: {},
        });
      }),
    );

    render(
      <SessionContext.Provider value={profile}>
        <AgentTicketsList />
      </SessionContext.Provider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    const afterInit = listCalls;

    await act(async () => {
      streamMock.handlers?.onEvent({
        ticket_id: "t-1",
        ticket_no: "T-1",
        display_status: "building",
        updated_at: "2026-12-30T10:01:00.000Z",
      });
      streamMock.handlers?.onEvent({
        ticket_id: "t-1",
        ticket_no: "T-1",
        display_status: "building",
        updated_at: "2026-12-30T10:02:00.000Z",
      });
      streamMock.handlers?.onEvent({
        ticket_id: "t-1",
        ticket_no: "T-1",
        display_status: "building",
        updated_at: "2026-12-30T10:03:00.000Z",
      });
      await vi.advanceTimersByTimeAsync(550);
    });
    expect(listCalls).toBe(afterInit + 1);

    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    await act(async () => {
      streamMock.handlers?.onEvent({
        ticket_id: "t-1",
        ticket_no: "T-1",
        display_status: "building",
        updated_at: "2026-12-30T10:04:00.000Z",
      });
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(listCalls).toBe(afterInit + 1);

    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(listCalls).toBe(afterInit + 2);
  });

  it("7. 确认撤销同一时刻连点只发送一次请求", async () => {
    const previewCommandId = "33333333-3333-4333-8333-333333333333";
    let confirmCalls = 0;
    let resolveConfirm!: (res: Response) => void;

    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
        HttpResponse.json({ data: makeDetail(TICKET_A), meta: {} }),
      ),
      http.post(`/api/v1/business-query/tickets/${TICKET_A}/actions`, async ({ request }) => {
        const body = (await request.json()) as { action: string };
        if (body.action === "revert_preview") {
          return HttpResponse.json({ data: { command_id: previewCommandId }, meta: {} });
        }
        confirmCalls += 1;
        return new Promise<Response>((resolve) => {
          resolveConfirm = resolve;
        });
      }),
      http.get(`/api/v1/business-query/tickets/${TICKET_A}/commands/${previewCommandId}`, () =>
        HttpResponse.json({
          data: {
            command_id: previewCommandId,
            ticket_id: TICKET_A,
            type: "revert_preview",
            status: "accepted",
            ticket_no: null,
            code: null,
            message: null,
            created_at: new Date().toISOString(),
            settled_at: new Date().toISOString(),
            data: { main_sha: "abc", files: ["a.ts"] },
          },
          meta: {},
        }),
      ),
    );

    render(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetail ticketId={TICKET_A} />
      </SessionContext.Provider>,
    );

    await userEvent.click(await screen.findByRole("button", { name: "撤销" }));
    const confirmBtn = await screen.findByRole("button", { name: "确认撤销" });
    await act(async () => {
      confirmBtn.click();
      confirmBtn.click();
      await Promise.resolve();
    });

    expect(confirmCalls).toBe(1);
    await act(async () => {
      resolveConfirm(HttpResponse.json({ data: { command_id: "c-2" }, meta: {} }));
      await Promise.resolve();
    });
  });

  it("8. 未知错误不显示英文原文或错误码", async () => {
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary())),
      http.get("/api/v1/business-query/tickets", () =>
        HttpResponse.json(
          { error: { code: "E_SECRET_INTERNAL", message: "raw database boom", details: [] } },
          { status: 500 },
        ),
      ),
    );

    render(
      <SessionContext.Provider value={profile}>
        <AgentTicketsList />
      </SessionContext.Provider>,
    );

    expect(await screen.findByText("工单列表加载失败")).toBeVisible();
    expect(screen.queryByText(/raw database boom/)).toBeNull();
    expect(screen.queryByText(/E_SECRET_INTERNAL/)).toBeNull();
  });

  it("9. 标签页支持左右方向键切换", async () => {
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary())),
      http.get("/api/v1/business-query/tickets", () =>
        HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} }),
      ),
    );

    render(
      <SessionContext.Provider value={profile}>
        <AgentTicketsList />
      </SessionContext.Provider>,
    );

    const tabAction = await screen.findByRole("tab", { name: "等我处理" });
    const tabMine = screen.getByRole("tab", { name: "我的" });
    const tabAll = screen.getByRole("tab", { name: "全部" });

    tabAction.focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(tabMine).toHaveAttribute("aria-selected", "true");
    expect(tabMine).toHaveFocus();

    await userEvent.keyboard("{ArrowRight}");
    expect(tabAll).toHaveAttribute("aria-selected", "true");

    await userEvent.keyboard("{ArrowLeft}");
    expect(tabMine).toHaveAttribute("aria-selected", "true");
  });

  it("10. 列表和详情优先显示姓名字段，缺失时不显示 ID", async () => {
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary())),
      http.get("/api/v1/business-query/tickets", () =>
        HttpResponse.json({
          data: {
            items: [
              makeItem("t-1", "有姓名工单", { requester_id: "u-999", requester_name: "张三" }),
              makeItem("t-2", "无姓名同事工单", { requester_id: "secret-uuid-999", requester_name: null }),
            ],
            next_cursor: null,
          },
          meta: {},
        }),
      ),
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () =>
        HttpResponse.json({
          data: makeDetail(TICKET_A, {
            requester_id: "u-888",
            requester_name: "李四",
            acceptance_kind: "delegate",
            accepted_by: "u-boss",
            accepted_by_name: "王总",
            messages: [
              {
                id: "m-1",
                author_id: "u-777",
                author_name: "赵五",
                kind: "append",
                body: "补充一下",
                attachments: [],
                created_at: "2026-12-30T10:00:00.000Z",
              },
              {
                id: "m-2",
                author_id: "hidden-id-abc",
                author_name: null,
                kind: "append",
                body: "匿名同事消息",
                attachments: [],
                created_at: "2026-12-30T10:01:00.000Z",
              },
            ],
          }),
          meta: {},
        }),
      ),
    );

    const listView = render(
      <SessionContext.Provider value={profile}>
        <AgentTicketsList />
      </SessionContext.Provider>,
    );

    expect(await screen.findByText("张三")).toBeVisible();
    expect(screen.getByText("其他同事")).toBeVisible();
    expect(screen.queryByText(/secret-u/)).toBeNull();
    listView.unmount();

    render(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetail ticketId={TICKET_A} />
      </SessionContext.Provider>,
    );

    expect(await screen.findByText(/李四/)).toBeVisible();
    expect(screen.getByText("由 王总 代为验收")).toBeVisible();
    expect(screen.getByText("赵五")).toBeVisible();
    expect(screen.getByText("其他同事")).toBeVisible();
    expect(screen.queryByText(/hidden-i/)).toBeNull();
  });
});
