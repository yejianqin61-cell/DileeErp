import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { AgentTicketDetail } from "../components/agent/agent-ticket-detail";
import { AgentTicketsList } from "../components/agent/agent-tickets-list";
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
  handlers: null as null | {
    onEvent: (event: {
      ticket_id: string;
      ticket_no: string | null;
      display_status: string;
      updated_at: string;
    }) => void;
    onOpen?: () => void;
    onRetry?: () => void;
  },
}));

vi.mock("../lib/agent-tickets-stream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/agent-tickets-stream")>();
  return {
    ...actual,
    followTicketsStream: vi.fn((options) => {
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
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(() => {
  server.close();
});

function makeSummary() {
  return {
    data: {
      action_required: 1,
      worker: {
        online: true,
        last_seen_at: "2026-12-30T10:00:00.000Z",
        current_ticket_no: null,
        queue_length: 0,
      },
      enabled: true,
      can_create: true,
    },
    meta: {},
  };
}

function makeItem(id: string, title: string) {
  return {
    id,
    ticket_no: "T-0001",
    title,
    display_status: "building",
    module: "sales",
    requester_id: "u-1",
    requester_name: "员工",
    source: "web",
    updated_at: "2026-12-30T10:00:00.000Z",
    created_at: "2026-12-30T09:00:00.000Z",
  };
}

function makeDetail(id: string, title: string) {
  return {
    id,
    ticket_no: "T-0001",
    title,
    original_text: "原始需求",
    display_status: "awaiting_acceptance",
    exec_state: "done",
    module: "sales",
    requester_id: "u-1",
    requester_name: "员工",
    source: "web",
    restricted: false,
    actions: ["append", "accept"],
    messages: [],
    pending_commands: [],
    created_at: "2026-12-30T09:00:00.000Z",
    updated_at: "2026-12-30T10:00:00.000Z",
  };
}

describe("T10 第二次返工对抗性测试", () => {
  it("反例3: 切换筛选时旧刷新晚到不覆盖新筛选且后续推送仍能刷新", async () => {
    vi.useFakeTimers();
    let resolveOldRefresh!: (res: Response) => void;
    let mineCalls = 0;

    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary())),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        const scope = new URL(request.url).searchParams.get("scope");
        if (scope === "action_required") {
          return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
        }
        if (scope === "all") {
          mineCalls += 1;
          return HttpResponse.json({
            data: { items: [makeItem("m-1", `我的工单-${mineCalls}`)], next_cursor: null },
            meta: {},
          });
        }
        if (resolveOldRefresh === undefined && streamMock.handlers) {
          return HttpResponse.json({
            data: { items: [makeItem("a-1", "待处理工单")], next_cursor: null },
            meta: {},
          });
        }
        return new Promise<Response>((resolve) => {
          resolveOldRefresh = resolve;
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
    expect(screen.getByText("待处理工单")).toBeVisible();

    let triggeredOldRefresh = false;
    server.use(
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        const scope = new URL(request.url).searchParams.get("scope");
        if (scope === "action_required") {
          return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
        }
        if (scope === "all") {
          mineCalls += 1;
          return HttpResponse.json({
            data: { items: [makeItem("m-1", `我的工单-${mineCalls}`)], next_cursor: null },
            meta: {},
          });
        }
        triggeredOldRefresh = true;
        return new Promise<Response>((resolve) => {
          resolveOldRefresh = resolve;
        });
      }),
    );

    await act(async () => {
      streamMock.handlers?.onEvent({
        ticket_id: "a-1",
        ticket_no: "T-0001",
        display_status: "building",
        updated_at: "2026-12-30T10:01:00.000Z",
      });
      await vi.advanceTimersByTimeAsync(550);
    });
    expect(triggeredOldRefresh).toBe(true);

    await act(async () => {
      screen.getByRole("tab", { name: "全部" }).click();
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(screen.getByText("我的工单-1")).toBeVisible();

    await act(async () => {
      resolveOldRefresh(
        HttpResponse.json({
          data: { items: [makeItem("a-old", "过期旧筛选数据")], next_cursor: null },
          meta: {},
        }),
      );
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(screen.getByText("我的工单-1")).toBeVisible();
    expect(screen.queryByText("过期旧筛选数据")).toBeNull();

    await act(async () => {
      streamMock.handlers?.onEvent({
        ticket_id: "m-1",
        ticket_no: "T-0002",
        display_status: "completed",
        updated_at: "2026-12-30T10:05:00.000Z",
      });
      await vi.advanceTimersByTimeAsync(550);
    });
    expect(mineCalls).toBe(2);
    expect(screen.getByText("我的工单-2")).toBeVisible();
  });

  it("反例4: 刷新期间反复到来的多条推送合并为一次补刷", async () => {
    vi.useFakeTimers();
    let phase = "init";
    let refreshCalls = 0;
    let resolveFirst!: (res: Response) => void;

    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary())),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        if (new URL(request.url).searchParams.get("scope") === "action_required") {
          return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
        }
        if (phase === "init") {
          return HttpResponse.json({
            data: { items: [makeItem("t-1", "初始")], next_cursor: null },
            meta: {},
          });
        }
        refreshCalls += 1;
        if (refreshCalls === 1) {
          return new Promise<Response>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return HttpResponse.json({
          data: { items: [makeItem("t-1", "补刷完成")], next_cursor: null },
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

    phase = "refresh";
    await act(async () => {
      streamMock.handlers?.onEvent({
        ticket_id: "t-1",
        ticket_no: "T-0001",
        display_status: "building",
        updated_at: "2026-12-30T10:01:00.000Z",
      });
      await vi.advanceTimersByTimeAsync(550);
    });
    expect(refreshCalls).toBe(1);

    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        streamMock.handlers?.onEvent({
          ticket_id: "t-1",
          ticket_no: "T-0001",
          display_status: "building",
          updated_at: `2026-12-30T10:0${i + 2}:00.000Z`,
        });
        await vi.advanceTimersByTimeAsync(550);
      });
    }
    expect(refreshCalls).toBe(1);

    await act(async () => {
      resolveFirst(
        HttpResponse.json({
          data: { items: [makeItem("t-1", "第一次刷新")], next_cursor: null },
          meta: {},
        }),
      );
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(refreshCalls).toBe(2);
    expect(screen.getByText("补刷完成")).toBeVisible();
  });

  it("反例5: 幂等冲突刷新详情期间切换工单不会污染新工单错误状态", async () => {
    let detailACalls = 0;
    let resolveConflictRefresh!: (res: Response) => void;

    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_A}`, () => {
        detailACalls += 1;
        if (detailACalls === 1) {
          return HttpResponse.json({ data: makeDetail(TICKET_A, "工单A"), meta: {} });
        }
        return new Promise<Response>((resolve) => {
          resolveConflictRefresh = resolve;
        });
      }),
      http.get(`/api/v1/business-query/tickets/${TICKET_B}`, () =>
        HttpResponse.json({ data: makeDetail(TICKET_B, "工单B"), meta: {} }),
      ),
      http.post(`/api/v1/business-query/tickets/${TICKET_A}/messages`, () =>
        HttpResponse.json(
          { error: { code: "IDEMPOTENCY_CONFLICT", message: "conflict", details: [] } },
          { status: 409 },
        ),
      ),
    );

    const view = render(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetail ticketId={TICKET_A} />
      </SessionContext.Provider>,
    );

    const textarea = await screen.findByLabelText("补充说明");
    await userEvent.type(textarea, "冲突提交");
    await userEvent.click(screen.getByRole("button", { name: "发送补充" }));

    await waitFor(() => expect(resolveConflictRefresh).toBeTypeOf("function"));

    view.rerender(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetail ticketId={TICKET_B} />
      </SessionContext.Provider>,
    );

    expect(await screen.findByText("工单B")).toBeVisible();

    await act(async () => {
      resolveConflictRefresh(
        HttpResponse.json({ data: makeDetail(TICKET_A, "工单A新状态"), meta: {} }),
      );
      await Promise.resolve();
    });

    expect(screen.getByText("工单B")).toBeVisible();
    expect(screen.queryByTestId("ticket-append-error")).toBeNull();
    expect(screen.queryByText("工单A新状态")).toBeNull();
  });

  it("第三轮(1): 静默刷新遇到空页且游标不断变化时立即停止，请求次数有上限", async () => {
    vi.useFakeTimers();
    let phase = "init";
    let refreshCalls = 0;

    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary())),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        if (new URL(request.url).searchParams.get("scope") === "action_required") {
          return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
        }
        if (phase === "init") {
          return HttpResponse.json({
            data: { items: [makeItem("t-1", "旧数据")], next_cursor: null },
            meta: {},
          });
        }
        refreshCalls += 1;
        return HttpResponse.json({
          data: { items: [], next_cursor: `cursor-${refreshCalls}` },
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
    expect(screen.getByText("旧数据")).toBeVisible();

    phase = "refresh";
    await act(async () => {
      streamMock.handlers?.onEvent({
        ticket_id: "t-1",
        ticket_no: "T-0001",
        display_status: "building",
        updated_at: "2026-12-30T10:01:00.000Z",
      });
      await vi.advanceTimersByTimeAsync(600);
    });

    expect(refreshCalls).toBe(1);
    expect(screen.getByText("暂无工单")).toBeVisible();
  });

  it("第三轮(2): 刷新中点了加载更多又收到推送，而刷新结果没有下一页时仍补刷一次", async () => {
    vi.useFakeTimers();
    let phase = "init";
    let refreshCalls = 0;
    let resolveFirst!: (res: Response) => void;

    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary())),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        if (new URL(request.url).searchParams.get("scope") === "action_required") {
          return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
        }
        if (phase === "init") {
          return HttpResponse.json({
            data: { items: [makeItem("t-1", "第一页")], next_cursor: "cursor-page-2" },
            meta: {},
          });
        }
        refreshCalls += 1;
        if (refreshCalls === 1) {
          return new Promise<Response>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return HttpResponse.json({
          data: { items: [makeItem("t-1", "补刷后结果")], next_cursor: null },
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
    expect(screen.getByTestId("ticket-load-more")).toBeVisible();

    phase = "refresh";
    await act(async () => {
      streamMock.handlers?.onEvent({
        ticket_id: "t-1",
        ticket_no: "T-0001",
        display_status: "building",
        updated_at: "2026-12-30T10:01:00.000Z",
      });
      await vi.advanceTimersByTimeAsync(550);
    });
    expect(refreshCalls).toBe(1);

    await act(async () => {
      screen.getByTestId("ticket-load-more").click();
      streamMock.handlers?.onEvent({
        ticket_id: "t-1",
        ticket_no: "T-0001",
        display_status: "completed",
        updated_at: "2026-12-30T10:02:00.000Z",
      });
      await vi.advanceTimersByTimeAsync(550);
    });
    expect(refreshCalls).toBe(1);

    await act(async () => {
      resolveFirst(
        HttpResponse.json({
          data: { items: [makeItem("t-1", "第一次刷新无下一页")], next_cursor: null },
          meta: {},
        }),
      );
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(refreshCalls).toBe(2);
    expect(screen.getByText("补刷后结果")).toBeVisible();
  });
});
