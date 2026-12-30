import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { AgentTicketDetail } from "../components/agent/agent-ticket-detail";
import { AgentTicketsList } from "../components/agent/agent-tickets-list";
import { followTicketsStream } from "../lib/agent-tickets-stream";
import { SessionContext } from "../lib/session-context";
import type { SessionProfile } from "../lib/session";

const TICKET_ID = "11111111-1111-4111-8111-111111111111";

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

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
});

afterEach(() => {
  server.resetHandlers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(() => {
  server.close();
});

function makeSummary() {
  return {
    data: {
      action_required: 0,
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

function makeItem(id: string, title: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    ticket_no: "T-0080",
    source: "web",
    requester_id: "u-1",
    title,
    module: "sales",
    page_path: "/sales/orders",
    visibility: "normal",
    redacted: false,
    exec_state: "building",
    display_status: "building",
    display_label: "修改中",
    reverted_by_ticket_no: null,
    revert_of_ticket_id: null,
    created_at: "2026-12-30T09:00:00.000Z",
    updated_at: "2026-12-30T10:00:00.000Z",
    ...overrides,
  };
}

function makeDetail(overrides: Record<string, unknown> = {}) {
  return {
    id: TICKET_ID,
    ticket_no: "T-0070",
    source: "web",
    requester_id: "u-1",
    title: "调整销售单显示",
    original_text: "请把销售单备注列加宽一些",
    brief: null,
    module: "sales",
    page_path: "/sales/orders",
    visibility: "normal",
    redacted: false,
    exec_state: "done",
    display_status: "completed",
    display_label: "已完成",
    exec_snapshot: null,
    live_release: "rel-1",
    live_at: "2026-12-30T10:02:00.000Z",
    accepted_at: "2026-12-30T10:05:00.000Z",
    accepted_by: "u-1",
    acceptance_kind: "user",
    cancelled_at: null,
    revert_of_ticket_id: null,
    reverted_by_ticket_no: null,
    messages: [],
    attachments: [],
    notices: [],
    actions: ["revert_preview", "revert_confirm"],
    pending_commands: [],
    last_revert_preview: null,
    created_at: "2026-12-30T09:00:00.000Z",
    updated_at: "2026-12-30T10:05:00.000Z",
    ...overrides,
  };
}

describe("工单中心对抗性回归测试", () => {
  it("撤销预览等待 60 秒后停止轮询并提示执行服务暂未响应", async () => {
    vi.useFakeTimers();
    const previewCommandId = "22222222-2222-4222-8222-222222222222";
    let pollCount = 0;

    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({ data: makeDetail(), meta: {} }),
      ),
      http.get("/api/v1/business-query/tickets/events", () =>
        new HttpResponse(null, { status: 403 }),
      ),
      http.post(`/api/v1/business-query/tickets/${TICKET_ID}/actions`, () =>
        HttpResponse.json({ data: { command_id: previewCommandId }, meta: {} }),
      ),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}/commands/${previewCommandId}`, () => {
        pollCount += 1;
        return HttpResponse.json({
          data: {
            command_id: previewCommandId,
            ticket_id: TICKET_ID,
            type: "revert_preview",
            status: "pending",
            ticket_no: null,
            code: null,
            message: null,
            created_at: new Date().toISOString(),
            settled_at: null,
            data: null,
          },
          meta: {},
        });
      }),
    );

    render(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetail ticketId={TICKET_ID} />
      </SessionContext.Provider>,
    );

    await act(async () => {
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(100);
    });

    const revertBtn = screen.getByRole("button", { name: "撤销" });
    await act(async () => {
      revertBtn.click();
      await Promise.resolve();
    });

    for (let i = 0; i < 65; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
    }

    expect(screen.getByTestId("ticket-action-error")).toHaveTextContent("执行服务暂未响应");
    const countAtTimeout = pollCount;
    expect(countAtTimeout).toBeGreaterThanOrEqual(60);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(pollCount).toBe(countAtTimeout);
  });

  it("撤销预览被拒绝时显示中文原因", async () => {
    const previewCommandId = "22222222-2222-4222-8222-222222222222";
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({ data: makeDetail(), meta: {} }),
      ),
      http.get("/api/v1/business-query/tickets/events", () =>
        new HttpResponse(null, { status: 403 }),
      ),
      http.post(`/api/v1/business-query/tickets/${TICKET_ID}/actions`, () =>
        HttpResponse.json({ data: { command_id: previewCommandId }, meta: {} }),
      ),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}/commands/${previewCommandId}`, () =>
        HttpResponse.json({
          data: {
            command_id: previewCommandId,
            ticket_id: TICKET_ID,
            type: "revert_preview",
            status: "rejected",
            ticket_no: null,
            code: "REVERT_BLOCKED",
            message: "raw server message",
            created_at: new Date().toISOString(),
            settled_at: new Date().toISOString(),
            data: null,
          },
          meta: {},
        }),
      ),
    );

    render(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetail ticketId={TICKET_ID} />
      </SessionContext.Provider>,
    );

    await userEvent.click(await screen.findByRole("button", { name: "撤销" }));
    expect(await screen.findByTestId("ticket-action-error")).toHaveTextContent("后续改动存在冲突");
  });

  it("撤销预览已过期时隐藏确认撤销按钮并提示重新预览", async () => {
    const previewCommandId = "22222222-2222-4222-8222-222222222222";
    const expiredAt = new Date(Date.now() - 16 * 60_000).toISOString();
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({ data: makeDetail(), meta: {} }),
      ),
      http.get("/api/v1/business-query/tickets/events", () =>
        new HttpResponse(null, { status: 403 }),
      ),
      http.post(`/api/v1/business-query/tickets/${TICKET_ID}/actions`, () =>
        HttpResponse.json({ data: { command_id: previewCommandId }, meta: {} }),
      ),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}/commands/${previewCommandId}`, () =>
        HttpResponse.json({
          data: {
            command_id: previewCommandId,
            ticket_id: TICKET_ID,
            type: "revert_preview",
            status: "accepted",
            ticket_no: null,
            code: null,
            message: null,
            created_at: expiredAt,
            settled_at: expiredAt,
            data: { main_sha: "abc", files: ["a.ts"] },
          },
          meta: {},
        }),
      ),
    );

    render(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetail ticketId={TICKET_ID} />
      </SessionContext.Provider>,
    );

    await userEvent.click(await screen.findByRole("button", { name: "撤销" }));
    const dialog = await screen.findByTestId("ticket-revert-dialog");
    expect(dialog).toHaveTextContent("撤销预览已过期，请重新预览");
    expect(screen.queryByRole("button", { name: "确认撤销" })).toBeNull();
  });

  it("组件卸载时停止撤销预览轮询", async () => {
    vi.useFakeTimers();
    const previewCommandId = "22222222-2222-4222-8222-222222222222";
    let pollCount = 0;

    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({ data: makeDetail(), meta: {} }),
      ),
      http.get("/api/v1/business-query/tickets/events", () =>
        new HttpResponse(null, { status: 403 }),
      ),
      http.post(`/api/v1/business-query/tickets/${TICKET_ID}/actions`, () =>
        HttpResponse.json({ data: { command_id: previewCommandId }, meta: {} }),
      ),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}/commands/${previewCommandId}`, () => {
        pollCount += 1;
        return HttpResponse.json({
          data: {
            command_id: previewCommandId,
            ticket_id: TICKET_ID,
            type: "revert_preview",
            status: "pending",
            ticket_no: null,
            code: null,
            message: null,
            created_at: new Date().toISOString(),
            settled_at: null,
            data: null,
          },
          meta: {},
        });
      }),
    );

    const view = render(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetail ticketId={TICKET_ID} />
      </SessionContext.Provider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    await act(async () => {
      screen.getByRole("button", { name: "撤销" }).click();
      await vi.advanceTimersByTimeAsync(100);
    });

    const countBeforeUnmount = pollCount;
    view.unmount();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(pollCount).toBe(countBeforeUnmount);
  });

  it("SSE 收到 401 或 403 时停止重连", async () => {
    for (const status of [401, 403]) {
      let calls = 0;
      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        calls += 1;
        return new Response(null, { status });
      });
      const controller = new AbortController();
      await followTicketsStream({
        signal: controller.signal,
        onEvent: () => {},
        retryDelayMs: 10,
      });
      expect(calls).toBe(1);
      fetchMock.mockRestore();
    }
  });

  it("SSE 断线重连携带 Last-Event-ID", async () => {
    const seenHeaders: Array<string | null> = [];
    let attempt = 0;
    const controller = new AbortController();
    const encoder = new TextEncoder();

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      attempt += 1;
      const headers = new Headers(init?.headers);
      seenHeaders.push(headers.get("last-event-id"));
      if (attempt === 1) {
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(
              encoder.encode(
                'id: 1700000000000:t-1\ndata: {"ticket_id":"t-1","ticket_no":"T-1","display_status":"building","updated_at":"2026-12-30T10:00:00.000Z"}\n\n',
              ),
            );
            c.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    });

    await followTicketsStream({
      signal: controller.signal,
      onEvent: () => {},
      retryDelayMs: 1,
    });

    expect(seenHeaders[0]).toBeNull();
    expect(seenHeaders[1]).toBe("1700000000000:t-1");
  });

  it("列表页切换筛选时旧请求晚到不覆盖新结果", async () => {
    let resolveSlow!: (res: Response) => void;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary())),
      http.get("/api/v1/business-query/tickets/events", () =>
        new HttpResponse(null, { status: 403 }),
      ),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        const scope = new URL(request.url).searchParams.get("scope");
        if (scope === "action_required") {
          return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
        }
        if (scope === "mine") {
          return new Promise<Response>((resolve) => {
            resolveSlow = resolve;
          });
        }
        return HttpResponse.json({
          data: {
            items: [makeItem("new-1", "新筛选结果")],
            next_cursor: null,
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

    await waitFor(() => expect(resolveSlow).toBeTypeOf("function"));
    await userEvent.click(screen.getByRole("tab", { name: "全部" }));
    expect(await screen.findByText("新筛选结果")).toBeVisible();

    await act(async () => {
      resolveSlow(
        HttpResponse.json({
          data: {
            items: [makeItem("old-1", "过期旧结果")],
            next_cursor: null,
          },
          meta: {},
        }),
      );
      await Promise.resolve();
    });

    expect(screen.getByText("新筛选结果")).toBeVisible();
    expect(screen.queryByText("过期旧结果")).toBeNull();
  });

  it("详情页 404 和 503 显示中文错误提示", async () => {
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json(
          { error: { code: "TICKET_NOT_FOUND", message: "not found", details: [] } },
          { status: 404 },
        ),
      ),
      http.get("/api/v1/business-query/tickets/events", () =>
        new HttpResponse(null, { status: 403 }),
      ),
    );

    const view = render(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetail ticketId={TICKET_ID} />
      </SessionContext.Provider>,
    );
    expect(await screen.findByText("工单不存在或无权查看")).toBeVisible();
    view.unmount();

    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json(
          { error: { code: "AGENT_TICKETS_DISABLED", message: "disabled", details: [] } },
          { status: 503 },
        ),
      ),
    );
    render(
      <SessionContext.Provider value={profile}>
        <AgentTicketDetail ticketId={TICKET_ID} />
      </SessionContext.Provider>,
    );
    expect(await screen.findByText("工单功能当前已关闭，暂时无法提交新操作")).toBeVisible();
  });
});
