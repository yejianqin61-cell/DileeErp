import { StrictMode } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import AgentPage from "../app/agent/page";
import { AgentTicketDraftCard } from "../components/agent/agent-ticket-draft-card";
import { followTicketsStream } from "../lib/agent-tickets-stream";
import type { TicketDraftView } from "../lib/business-query-state";
import { SessionContext } from "../lib/session-context";
import { TicketSummaryContext, type TicketSummaryContextValue } from "../lib/ticket-summary-context";

const server = setupServer();

beforeAll(() => server.listen({ onUnhandledRequest: "bypass" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const mockProfile = {
  id: "u-qa-1",
  username: "qauser",
  display_name: "测试员",
  role_keys: ["caigou"],
  surface_roles: ["caigou"],
  surface_sections: ["agent", "procurement"],
  surface_scope: "module",
  module_keys: ["procurement"],
  is_active: true,
};

function makeSummaryValue(overrides: Partial<TicketSummaryContextValue> = {}): TicketSummaryContextValue {
  return {
    summary: {
      enabled: true,
      can_create: true,
      unread: 0,
      action_required: 0,
      worker: { online: true, last_seen_at: "2026-12-30T10:00:00.000Z", current_ticket_no: null, queue_length: 0 },
    },
    loaded: true,
    error: "",
    refresh: vi.fn(async () => {}),
    ...overrides,
  };
}

function sampleDraft(overrides: Partial<TicketDraftView> = {}): TicketDraftView {
  return {
    title: "导出报表增加日期筛选",
    goal: "支持按起止日期导出报表",
    acceptance: ["支持选择起止日期", "只导出范围内数据"],
    module: "sales",
    page_path: "/sales/reports",
    finance_related: false,
    open_questions: [],
    original_text: "导出报表加个日期筛选",
    similar: [],
    status: "open",
    ticket: null,
    ...overrides,
  };
}

function renderAgent(summaryValue = makeSummaryValue(), strict = false) {
  const tree = (
    <SessionContext.Provider value={mockProfile as never}>
      <TicketSummaryContext.Provider value={summaryValue}>
        <AgentPage />
      </TicketSummaryContext.Provider>
    </SessionContext.Provider>
  );
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree);
}

describe("T14 对抗性反例", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.history.replaceState(null, "", "/agent");
  });

  it("同一帧原生连点两次确认建单只发 1 次请求", async () => {
    let calls = 0;
    let resolvePost: () => void = () => {};
    server.use(
      http.post("/api/v1/business-query/tickets/from-draft", async () => {
        calls += 1;
        await new Promise<void>((resolve) => {
          resolvePost = resolve;
        });
        return HttpResponse.json({
          data: { id: "tk-lock", ticket_no: "T-0200", display_status: "queued", already_submitted: false },
          meta: {},
        });
      }),
    );

    render(
      <AgentTicketDraftCard
        runId="r-lock"
        draft={sampleDraft()}
        contextRunIds={["r-lock"]}
        superseded={false}
        turnStreaming={false}
      />,
    );

    const btn = screen.getByTestId("ticket-draft-submit");
    await act(async () => {
      btn.click();
      btn.click();
    });
    expect(calls).toBe(1);
    resolvePost();
    await screen.findByTestId("ticket-draft-submitted");
  });

  it("StrictMode 双挂载不发提交请求且不开工单推送连接", async () => {
    let submits = 0;
    let sseCalls = 0;
    server.use(
      http.get("/api/v1/business-query/sessions", () =>
        HttpResponse.json({
          data: { sessions: [{ session_id: "s-1", created_at: "2026-12-30T10:00:00.000Z", updated_at: "2026-12-30T10:00:00.000Z" }] },
          meta: {},
        }),
      ),
      http.get("/api/v1/business-query/sessions/s-1", () =>
        HttpResponse.json({
          data: {
            session_id: "s-1",
            runs: [
              {
                run_id: "r-strict",
                state: "completed",
                question: "q",
                answer: "a",
                sources: [],
                ticket_draft: sampleDraft(),
                latest_seq: 2,
                error_code: null,
                access_level: "operational",
                created_at: "2026-12-30T10:00:00.000Z",
              },
            ],
          },
          meta: {},
        }),
      ),
      http.post("/api/v1/business-query/tickets/from-draft", () => {
        submits += 1;
        return HttpResponse.json({ data: { id: "tk-x", ticket_no: "T-0001", display_status: "queued" }, meta: {} });
      }),
      http.get("/api/v1/business-query/tickets/events", () => {
        sseCalls += 1;
        return new HttpResponse(new ReadableStream({ start() {} }), {
          headers: { "content-type": "text/event-stream" },
        });
      }),
    );

    renderAgent(makeSummaryValue(), true);
    await screen.findByTestId("ticket-draft-card");
    expect(submits).toBe(0);
    expect(sseCalls).toBe(0);
  });

  it("恶意文本不会被渲染为 HTML，相似工单与已建单链接经过编码", () => {
    const xss = `<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>`;
    const { container } = render(
      <AgentTicketDraftCard
        runId="r-xss"
        draft={sampleDraft({
          title: xss,
          original_text: xss,
          similar: [
            {
              ticket_id: "../../admin?x=1&y=2",
              ticket_no: "T-0009",
              title: xss,
              display_status: "queued",
            },
          ],
        })}
        contextRunIds={["r-xss"]}
        superseded={false}
        turnStreaming={false}
      />,
    );

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    const link = screen.getByRole("link");
    expect(link).toHaveAttribute("href", "/agent/tickets/..%2F..%2Fadmin%3Fx%3D1%26y%3D2");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(link).toHaveTextContent(xss);
  });

  it("sessionStorage 数据损坏时不崩溃且提交时过滤空白验收项", async () => {
    window.sessionStorage.setItem("dilee:ticket-draft:r-corrupt", "{bad json");
    const capture: { body: Record<string, unknown> | null } = { body: null };
    server.use(
      http.post("/api/v1/business-query/tickets/from-draft", async ({ request }) => {
        capture.body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({
          data: { id: "tk-c", ticket_no: "T-0300", display_status: "queued" },
          meta: {},
        });
      }),
    );

    render(
      <AgentTicketDraftCard
        runId="r-corrupt"
        draft={sampleDraft({ acceptance: ["有效验收", "   "] })}
        contextRunIds={["r-corrupt"]}
        superseded={false}
        turnStreaming={false}
      />,
    );

    await userEvent.click(screen.getByTestId("ticket-draft-edit"));
    expect(screen.getByTestId("ticket-draft-title")).toHaveValue("导出报表增加日期筛选");
    await userEvent.click(screen.getByTestId("ticket-draft-submit"));
    await screen.findByTestId("ticket-draft-submitted");
    expect(capture.body?.acceptance).toEqual(["有效验收"]);
  });

  it("工单推送返回 401 或 403 时停止重连", async () => {
    for (const status of [401, 403]) {
      let calls = 0;
      server.use(
        http.get("/api/v1/business-query/tickets/events", () => {
          calls += 1;
          return new HttpResponse(null, { status });
        }),
      );
      const controller = new AbortController();
      await followTicketsStream({
        signal: controller.signal,
        onEvent: () => {},
        retryDelayMs: 5,
        maxRetryDelayMs: 10,
      });
      expect(calls).toBe(1);
    }
  });

  it("工单摘要接口失败时查询功能不受影响且不渲染草稿卡和推送连接", async () => {
    let sseCalls = 0;
    server.use(
      http.get("/api/v1/business-query/sessions", () =>
        HttpResponse.json({
          data: { sessions: [{ session_id: "s-1", created_at: "2026-12-30T10:00:00.000Z", updated_at: "2026-12-30T10:00:00.000Z" }] },
          meta: {},
        }),
      ),
      http.get("/api/v1/business-query/sessions/s-1", () =>
        HttpResponse.json({
          data: {
            session_id: "s-1",
            runs: [
              {
                run_id: "r-ok",
                state: "completed",
                question: "最近订单",
                answer: "正常查询结果",
                sources: [],
                ticket_draft: sampleDraft(),
                latest_seq: 2,
                error_code: null,
                access_level: "operational",
                created_at: "2026-12-30T10:00:00.000Z",
              },
            ],
          },
          meta: {},
        }),
      ),
      http.get("/api/v1/business-query/tickets/events", () => {
        sseCalls += 1;
        return new HttpResponse(new ReadableStream({ start() {} }), {
          headers: { "content-type": "text/event-stream" },
        });
      }),
    );

    renderAgent(makeSummaryValue({ summary: null, error: "服务不可用" }));
    expect(await screen.findByText("正常查询结果")).toBeVisible();
    expect(screen.queryByTestId("ticket-draft-card")).toBeNull();
    expect(screen.queryByTestId("agent-tickets-new-link")).toBeNull();
    expect(sseCalls).toBe(0);
  });

  it("回答进行中点击工具栏提需求不会清空当前流式回答", async () => {
    server.use(
      http.get("/api/v1/business-query/sessions", () =>
        HttpResponse.json({
          data: { sessions: [{ session_id: "s-1", created_at: "2026-12-30T10:00:00.000Z", updated_at: "2026-12-30T10:00:00.000Z" }] },
          meta: {},
        }),
      ),
      http.get("/api/v1/business-query/sessions/s-1", () =>
        HttpResponse.json({
          data: {
            session_id: "s-1",
            runs: [
              {
                run_id: "r-stream",
                state: "responding",
                question: "正在回答的问题",
                answer: "正在生成的回答内容",
                sources: [],
                ticket_draft: null,
                latest_seq: 1,
                error_code: null,
                access_level: "operational",
                created_at: "2026-12-30T10:00:00.000Z",
              },
            ],
          },
          meta: {},
        }),
      ),
      http.get("/api/v1/business-query/runs/r-stream/events", () =>
        new HttpResponse(new ReadableStream({ start() {} }), {
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    );

    renderAgent();
    expect(await screen.findByText("正在生成的回答内容")).toBeVisible();
    const ticketBtn = screen.getByTestId("agent-tickets-new-link");
    expect(ticketBtn).toBeDisabled();
    expect(screen.getByTestId("agent-new-conversation")).toBeDisabled();
    await userEvent.click(ticketBtn);
    await waitFor(() => expect(screen.getByText("正在生成的回答内容")).toBeVisible());
    expect(screen.queryByTestId("agent-welcome")).toBeNull();
  });
});
