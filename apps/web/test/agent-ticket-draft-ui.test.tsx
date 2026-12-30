import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import AgentPage from "../app/agent/page";
import { AgentTicketNewForm } from "../components/agent/agent-ticket-new-form";
import { AgentTicketsList } from "../components/agent/agent-tickets-list";
import { AgentToolbar } from "../components/agent/agent-toolbar";
import { browserSessionStore, clearPrivateData } from "../features/agent-chat/chat/drafts";
import type { TicketSummary } from "../lib/agent-tickets";
import type { SessionProfile } from "../lib/session";
import { SessionContext } from "../lib/session-context";
import { TicketSummaryContext } from "../lib/ticket-summary-context";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/agent",
}));

const profile: SessionProfile = {
  id: "u-1",
  username: "tester",
  display_name: "测试员",
  role_keys: ["xiaoshou"],
  surface_roles: ["sales"],
  surface_scope: "general",
  surface_sections: ["home", "agent"],
  module_keys: ["sales"],
};

const sampleDraft = (overrides: Record<string, unknown> = {}) => ({
  title: "导出报表增加日期筛选",
  goal: "在销售报表导出前可以按起止日期过滤。",
  acceptance: ["支持选择起止日期", "导出结果只包含范围内记录"],
  module: "sales",
  page_path: "/sales/reports",
  finance_related: false,
  open_questions: ["默认是否带出本月？"],
  original_text: "导出报表能不能加个日期筛选",
  similar: [
    {
      ticket_id: "t-sim-1",
      ticket_no: "T-0012",
      title: "采购报表日期筛选",
      display_status: "completed",
    },
  ],
  status: "open",
  ticket: null,
  ...overrides,
});

const summaryEnabled = (overrides: Partial<TicketSummary> = {}): TicketSummary => ({
  action_required: 0,
  unread: 0,
  worker: {
    online: true,
    last_seen_at: "2026-12-30T10:00:00.000Z",
    current_ticket_no: null,
    queue_length: 0,
  },
  enabled: true,
  can_create: true,
  ...overrides,
});

const server = setupServer();

function makeSseResponse(events: Array<{ seq: number; type: string; data: Record<string, unknown> }>) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const evt of events) {
        controller.enqueue(
          encoder.encode(`id: r-1:${evt.seq}\ndata: ${JSON.stringify(evt)}\n\n`),
        );
      }
      controller.close();
    },
  });
  return new HttpResponse(body, {
    headers: { "content-type": "text/event-stream" },
  });
}

function renderWithSummary(node: React.ReactNode, summary: TicketSummary = summaryEnabled()) {
  return render(
    <SessionContext.Provider value={profile}>
      <TicketSummaryContext.Provider
        value={{
          summary,
          loaded: true,
          error: "",
          refresh: async () => undefined,
        }}
      >
        {node}
      </TicketSummaryContext.Provider>
    </SessionContext.Provider>,
  );
}

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => {
  server.resetHandlers();
  window.sessionStorage.clear();
  window.history.pushState({}, "", "/agent");
});
afterAll(() => server.close());

beforeEach(() => {
  window.history.pushState({}, "", "/agent");
});

describe("T14 对话中的草稿卡与入口调整", () => {
  it("用例1：实时收到 ticket_draft 事件时卡片出现，原话只读默认折叠，相似工单新标签打开", async () => {
    server.use(
      http.get("/api/v1/business-query/sessions", () =>
        HttpResponse.json({ data: { sessions: [] }, meta: {} }),
      ),
      http.post("/api/v1/business-query/sessions", () =>
        HttpResponse.json({ data: { session_id: "s-1" }, meta: {} }, { status: 201 }),
      ),
      http.post("/api/v1/business-query/sessions/s-1/runs", () =>
        HttpResponse.json({ data: { run_id: "r-1", state: "planning" }, meta: {} }, { status: 202 }),
      ),
      http.get("/api/v1/business-query/runs/r-1/events", () =>
        makeSseResponse([
          { seq: 1, type: "answer_delta", data: { text: "我已整理好工单草稿。" } },
          { seq: 2, type: "ticket_draft", data: sampleDraft() },
          { seq: 3, type: "completed", data: { answer: "我已整理好工单草稿。", sources: [] } },
        ]),
      ),
    );

    renderWithSummary(<AgentPage />);
    const input = await screen.findByLabelText("业务问题");
    await userEvent.type(input, "导出报表能不能加个日期筛选{Enter}");

    const card = await screen.findByTestId("ticket-draft-card");
    expect(card).toBeVisible();
    await userEvent.click(screen.getByTestId("ticket-draft-edit"));
    expect(screen.getByTestId("ticket-draft-title")).toHaveValue("导出报表增加日期筛选");
    const original = screen.getByTestId("ticket-draft-original");
    expect(original.tagName).toBe("DETAILS");
    expect(original).not.toHaveAttribute("open");
    const simLink = screen.getByRole("link", { name: /T-0012.*采购报表日期筛选/ });
    expect(simLink).toHaveAttribute("target", "_blank");
    expect(screen.getByText("点确认后才会建单。想改内容，也可以直接在对话里告诉 AI。")).toBeVisible();
  });

  it("用例2：刷新页面后快照草稿与 sessionStorage 已改内容都在", async () => {
    window.sessionStorage.setItem(
      "dilee:ticket-draft:r-snap",
      JSON.stringify({
        base: {
          title: "导出报表增加日期筛选",
          goal: "在销售报表导出前可以按起止日期过滤。",
          acceptance: ["支持选择起止日期", "导出结果只包含范围内记录"],
          openQuestions: ["默认是否带出本月？"],
          module: "sales",
          pagePath: "/sales/reports",
          financeRelated: false,
        },
        edit: {
          title: "用户改过的标题",
          goal: "在销售报表导出前可以按起止日期过滤。",
          acceptance: ["支持选择起止日期"],
          openQuestions: [],
          module: "sales",
          pagePath: "/sales/reports",
          financeRelated: false,
        },
      }),
    );
    server.use(
      http.get("/api/v1/business-query/sessions", () =>
        HttpResponse.json({
          data: {
            sessions: [
              {
                session_id: "s-1",
                title: "导出报表",
                created_at: "2026-12-30T10:00:00.000Z",
                updated_at: "2026-12-30T10:01:00.000Z",
              },
            ],
          },
          meta: {},
        }),
      ),
      http.get("/api/v1/business-query/sessions/s-1", () =>
        HttpResponse.json({
          data: {
            session_id: "s-1",
            runs: [
              {
                run_id: "r-snap",
                state: "completed",
                question: "导出报表",
                answer: "草稿如下",
                sources: [],
                ticket_draft: sampleDraft(),
                latest_seq: 5,
                error_code: null,
                access_level: "operational",
                created_at: "2026-12-30T10:00:00.000Z",
              },
            ],
          },
          meta: {},
        }),
      ),
    );

    renderWithSummary(<AgentPage />);
    await screen.findByTestId("ticket-draft-card");
    await userEvent.click(screen.getByTestId("ticket-draft-edit"));
    expect(screen.getByTestId("ticket-draft-title")).toHaveValue("用户改过的标题");
    expect(screen.getByTestId("ticket-draft-acceptance-0")).toHaveValue("支持选择起止日期");
  });

  it("用例3：改标题、删一条验收、取消涉及金额后提示警告并提交改后内容（不含原话，含 context_run_ids）", async () => {
    let submittedBody: Record<string, unknown> | null = null;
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
                run_id: "r-prev",
                state: "completed",
                question: "前一个问题",
                answer: "好的",
                sources: [],
                ticket_draft: null,
                latest_seq: 2,
                error_code: null,
                access_level: "operational",
                created_at: "2026-12-30T09:59:00.000Z",
              },
              {
                run_id: "r-draft",
                state: "completed",
                question: "改对账单",
                answer: "草稿已生成",
                sources: [],
                ticket_draft: sampleDraft({ finance_related: true }),
                latest_seq: 5,
                error_code: null,
                access_level: "operational",
                created_at: "2026-12-30T10:00:00.000Z",
              },
              {
                run_id: "r-after",
                state: "completed",
                question: "追问一下",
                answer: "好的",
                sources: [],
                ticket_draft: null,
                latest_seq: 2,
                error_code: null,
                access_level: "operational",
                created_at: "2026-12-30T10:01:00.000Z",
              },
            ],
          },
          meta: {},
        }),
      ),
      http.post("/api/v1/business-query/tickets/from-draft", async ({ request }) => {
        submittedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({
          data: {
            id: "tk-new",
            ticket_no: null,
            display_status: "queued",
            already_submitted: false,
          },
          meta: {},
        });
      }),
      http.get("/api/v1/business-query/tickets/events", () =>
        new HttpResponse(new ReadableStream({ start() {} }), {
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    );

    renderWithSummary(<AgentPage />);
    await userEvent.click(await screen.findByTestId("ticket-draft-edit"));
    const titleInput = await screen.findByTestId("ticket-draft-title");
    await userEvent.clear(titleInput);
    await userEvent.type(titleInput, "新标题");
    await userEvent.click(screen.getByTestId("ticket-draft-remove-acceptance-1"));
    await userEvent.click(screen.getByTestId("ticket-draft-finance"));
    expect(screen.getByTestId("ticket-draft-finance-warning")).toHaveTextContent(
      "取消后，所有同事都能看到这张工单",
    );

    await userEvent.click(screen.getByTestId("ticket-draft-submit"));

    await waitFor(() => expect(screen.getByTestId("ticket-draft-submitted")).toBeVisible());
    expect(screen.getByTestId("ticket-draft-ticket-no")).toHaveTextContent("等待编号");
    expect(submittedBody).toMatchObject({
      run_id: "r-draft",
      title: "新标题",
      acceptance: ["支持选择起止日期"],
      finance_related: false,
      context_run_ids: ["r-prev", "r-draft", "r-after"],
    });
    expect(submittedBody).not.toHaveProperty("original_text");
  });

  it("用例4：同一帧连点两次确认建单只发 1 次请求", async () => {
    let calls = 0;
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
                run_id: "r-dbl",
                state: "completed",
                question: "q",
                answer: "a",
                sources: [],
                ticket_draft: sampleDraft(),
                latest_seq: 3,
                error_code: null,
                access_level: "operational",
                created_at: "2026-12-30T10:00:00.000Z",
              },
            ],
          },
          meta: {},
        }),
      ),
      http.post("/api/v1/business-query/tickets/from-draft", async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 60));
        return HttpResponse.json({
          data: { id: "tk-1", ticket_no: "T-0100", display_status: "queued", already_submitted: true },
          meta: {},
        });
      }),
      http.get("/api/v1/business-query/tickets/events", () =>
        new HttpResponse(new ReadableStream({ start() {} }), {
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    );

    renderWithSummary(<AgentPage />);
    const btn = await screen.findByTestId("ticket-draft-submit");
    fireEvent.click(btn);
    fireEvent.click(btn);

    await screen.findByTestId("ticket-draft-submitted");
    expect(calls).toBe(1);
    expect(screen.getByTestId("ticket-draft-ticket-no")).toHaveTextContent("T-0100");
  });

  it("用例5：从点确认开始建单，随后推送实时状态卡片随之更新，且只开 1 条 SSE 连接", async () => {
    let sseConnections = 0;
    let sseController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const encoder = new TextEncoder();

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
                run_id: "r-s2",
                state: "completed",
                question: "q2",
                answer: "a2",
                sources: [],
                ticket_draft: sampleDraft({
                  status: "submitted",
                  ticket: { id: "tk-2", ticket_no: "T-0002", title: "第二张单", display_status: "building" },
                }),
                latest_seq: 3,
                error_code: null,
                access_level: "operational",
                created_at: "2026-12-30T09:50:00.000Z",
              },
              {
                run_id: "r-s1",
                state: "completed",
                question: "q1",
                answer: "a1",
                sources: [],
                ticket_draft: sampleDraft({
                  status: "open",
                  ticket: null,
                }),
                latest_seq: 3,
                error_code: null,
                access_level: "operational",
                created_at: "2026-12-30T10:00:00.000Z",
              },
            ],
          },
          meta: {},
        }),
      ),
      http.post("/api/v1/business-query/tickets/from-draft", () =>
        HttpResponse.json({
          data: { id: "tk-1", ticket_no: "T-0001", display_status: "queued", already_submitted: false },
          meta: {},
        }),
      ),
      http.get("/api/v1/business-query/tickets/events", () => {
        sseConnections += 1;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            sseController = controller;
          },
        });
        return new HttpResponse(body, {
          headers: { "content-type": "text/event-stream" },
        });
      }),
    );

    renderWithSummary(<AgentPage />);
    const submitBtn = await screen.findByTestId("ticket-draft-submit");
    await userEvent.click(submitBtn);

    const cards = await screen.findAllByTestId("ticket-draft-submitted");
    expect(cards).toHaveLength(2);
    await waitFor(() => expect(sseConnections).toBe(1));
    expect(cards[1]).toHaveTextContent("排队中");

    await act(async () => {
      sseController?.enqueue(
        encoder.encode(
          `id: ev-1\ndata: ${JSON.stringify({ ticket_id: "tk-1", ticket_no: "T-0001", display_status: "building", updated_at: "2026-12-30T10:05:00.000Z" })}\n\n`,
        ),
      );
    });

    await waitFor(() => expect(cards[1]).toHaveTextContent("修改中"));
    expect(sseConnections).toBe(1);
  });

  it("用例6：409 DRAFT_SUPERSEDED 时旧卡折叠并显示提示（有更新草稿看下方；看不到时提示刷新）", async () => {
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
                run_id: "r-old",
                state: "completed",
                question: "q1",
                answer: "a1",
                sources: [],
                ticket_draft: sampleDraft(),
                latest_seq: 3,
                error_code: null,
                access_level: "operational",
                created_at: "2026-12-30T10:00:00.000Z",
              },
            ],
          },
          meta: {},
        }),
      ),
      http.post("/api/v1/business-query/tickets/from-draft", () =>
        HttpResponse.json(
          { error: { code: "DRAFT_SUPERSEDED", message: "AI 已给出更新的草稿，请看下方", details: [] } },
          { status: 409 },
        ),
      ),
    );

    const view1 = renderWithSummary(<AgentPage />);
    await userEvent.click(await screen.findByTestId("ticket-draft-submit"));
    expect(await screen.findByTestId("ticket-draft-superseded")).toHaveTextContent("草稿已更新，请刷新页面");
    expect(window.sessionStorage.getItem("dilee:ticket-draft:r-old")).toBeNull();
    view1.unmount();

    server.use(
      http.get("/api/v1/business-query/sessions/s-1", () =>
        HttpResponse.json({
          data: {
            session_id: "s-1",
            runs: [
              {
                run_id: "r-old-2",
                state: "completed",
                question: "q1",
                answer: "a1",
                sources: [],
                ticket_draft: sampleDraft({ status: "open" }),
                latest_seq: 3,
                error_code: null,
                access_level: "operational",
                created_at: "2026-12-30T10:00:00.000Z",
              },
              {
                run_id: "r-new-2",
                state: "completed",
                question: "q2",
                answer: "a2",
                sources: [],
                ticket_draft: sampleDraft({ title: "更新后的草稿", status: "open" }),
                latest_seq: 3,
                error_code: null,
                access_level: "operational",
                created_at: "2026-12-30T10:01:00.000Z",
              },
            ],
          },
          meta: {},
        }),
      ),
    );
    renderWithSummary(<AgentPage />);
    const superseded = await screen.findByTestId("ticket-draft-superseded");
    expect(superseded).toHaveTextContent("已被新草稿替代");
  });

  it("400 CONTEXT_INVALID 与 404 DRAFT_NOT_FOUND 显示中文提示并保留已填内容", async () => {
    let call = 0;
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
                run_id: "r-err",
                state: "completed",
                question: "q",
                answer: "a",
                sources: [],
                ticket_draft: sampleDraft(),
                latest_seq: 3,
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
        call += 1;
        if (call === 1) {
          return HttpResponse.json(
            { error: { code: "CONTEXT_INVALID", message: "上下文轮次无效", details: [] } },
            { status: 400 },
          );
        }
        return HttpResponse.json(
          { error: { code: "DRAFT_NOT_FOUND", message: "草稿不存在", details: [] } },
          { status: 404 },
        );
      }),
    );

    renderWithSummary(<AgentPage />);
    await userEvent.click(await screen.findByTestId("ticket-draft-edit"));
    const titleInput = await screen.findByTestId("ticket-draft-title");
    await userEvent.clear(titleInput);
    await userEvent.type(titleInput, "我的标题");

    await userEvent.click(screen.getByTestId("ticket-draft-submit"));
    expect(await screen.findByTestId("ticket-draft-error")).toHaveTextContent("当前对话上下文无效，请刷新页面后重试");
    expect(screen.getByTestId("ticket-draft-title")).toHaveValue("我的标题");

    await userEvent.click(screen.getByTestId("ticket-draft-submit"));
    await waitFor(() =>
      expect(screen.getByTestId("ticket-draft-error")).toHaveTextContent("草稿不存在或已无法访问"),
    );
    expect(screen.getByTestId("ticket-draft-title")).toHaveValue("我的标题");
  });

  it("已建单卡片刷新后只显示工单标题、编号、状态和查看工单链接", async () => {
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
                run_id: "r-done",
                state: "completed",
                question: "q",
                answer: "a",
                sources: [],
                ticket_draft: sampleDraft({
                  title: "AI 原始标题",
                  goal: "不应展示的目标正文",
                  acceptance: ["不应展示的验收项"],
                  status: "submitted",
                  ticket: {
                    id: "tk-done",
                    ticket_no: "T-0088",
                    title: "用户改后提交的标题",
                    display_status: "building",
                  },
                }),
                latest_seq: 3,
                error_code: null,
                access_level: "operational",
                created_at: "2026-12-30T10:00:00.000Z",
              },
            ],
          },
          meta: {},
        }),
      ),
      http.get("/api/v1/business-query/tickets/events", () =>
        new HttpResponse(new ReadableStream({ start() {} }), {
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    );

    renderWithSummary(<AgentPage />);
    const card = await screen.findByTestId("ticket-draft-submitted");
    expect(card).toHaveTextContent("用户改后提交的标题");
    expect(card).not.toHaveTextContent("AI 原始标题");
    expect(card).not.toHaveTextContent("不应展示的目标正文");
    expect(card).not.toHaveTextContent("不应展示的验收项");
    expect(card).toHaveTextContent("T-0088");
    expect(card).toHaveTextContent("修改中");
    expect(screen.getByTestId("ticket-draft-view-link")).toHaveAttribute("href", "/agent/tickets/tk-done");
  });

  it("已在 /agent 时连续点击工具栏提需求两次都能开启新对话聚焦并清理地址回 /agent", async () => {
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
                run_id: "r-prev",
                state: "completed",
                question: "旧问题",
                answer: "旧回答",
                sources: [],
                ticket_draft: null,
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
    );

    renderWithSummary(<AgentPage />);
    expect(await screen.findByText("旧回答")).toBeVisible();

    const newTicketBtn = screen.getByTestId("agent-tickets-new-link");
    await userEvent.click(newTicketBtn);
    await waitFor(() => expect(screen.getByTestId("agent-welcome")).toBeVisible());
    expect(window.location.pathname + window.location.search).toBe("/agent");
    const input = screen.getByLabelText("业务问题");
    expect(input).toHaveAttribute(
      "placeholder",
      "说说遇到的问题或想要的改动，AI 会问清楚后帮你建单",
    );
    await waitFor(() => expect(document.activeElement).toBe(input));

    (input as HTMLTextAreaElement).blur();
    await userEvent.click(newTicketBtn);
    expect(window.location.pathname + window.location.search).toBe("/agent");
    await waitFor(() => expect(document.activeElement).toBe(input));
  });

  it("本地编辑内容对应的 AI 草稿变化时以 AI 草稿为准，退出登录清除本地草稿", async () => {
    window.sessionStorage.setItem(
      "dilee:ticket-draft:r-stale",
      JSON.stringify({
        base: {
          title: "旧 AI 标题",
          goal: "旧 AI 目标",
          acceptance: ["旧验收"],
          openQuestions: [],
          module: "sales",
          pagePath: "/sales/reports",
          financeRelated: false,
        },
        edit: {
          title: "过期本地标题",
          goal: "过期本地目标",
          acceptance: ["过期本地验收"],
          openQuestions: [],
          module: "sales",
          pagePath: "/sales/reports",
          financeRelated: false,
        },
      }),
    );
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
                run_id: "r-stale",
                state: "completed",
                question: "q",
                answer: "a",
                sources: [],
                ticket_draft: sampleDraft({ title: "新 AI 标题" }),
                latest_seq: 3,
                error_code: null,
                access_level: "operational",
                created_at: "2026-12-30T10:00:00.000Z",
              },
            ],
          },
          meta: {},
        }),
      ),
    );

    renderWithSummary(<AgentPage />);
    await userEvent.click(await screen.findByTestId("ticket-draft-edit"));
    expect(await screen.findByTestId("ticket-draft-title")).toHaveValue("新 AI 标题");

    await clearPrivateData(null, browserSessionStore());
    expect(window.sessionStorage.getItem("dilee:ticket-draft:r-stale")).toBeNull();
  });

  it("用例7：网络失败时保留已填内容并可重试", async () => {
    let attempt = 0;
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
                run_id: "r-net",
                state: "completed",
                question: "q",
                answer: "a",
                sources: [],
                ticket_draft: sampleDraft(),
                latest_seq: 3,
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
        attempt += 1;
        if (attempt === 1) return HttpResponse.error();
        return HttpResponse.json({
          data: { id: "tk-retry", ticket_no: "T-0102", display_status: "queued", already_submitted: false },
          meta: {},
        });
      }),
      http.get("/api/v1/business-query/tickets/events", () =>
        new HttpResponse(new ReadableStream({ start() {} }), {
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    );

    renderWithSummary(<AgentPage />);
    await userEvent.click(await screen.findByTestId("ticket-draft-edit"));
    const titleInput = await screen.findByTestId("ticket-draft-title");
    await userEvent.clear(titleInput);
    await userEvent.type(titleInput, "保留的标题");
    await userEvent.click(screen.getByTestId("ticket-draft-submit"));

    expect(await screen.findByTestId("ticket-draft-error")).toBeVisible();
    expect(screen.getByTestId("ticket-draft-title")).toHaveValue("保留的标题");

    await userEvent.click(screen.getByTestId("ticket-draft-submit"));
    expect(await screen.findByTestId("ticket-draft-submitted")).toBeVisible();
    expect(attempt).toBe(2);
  });

  it("快照 status=unknown 时显示草稿内容、按钮不可用并给出中文提示", async () => {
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
                run_id: "r-unk",
                state: "completed",
                question: "q",
                answer: "a",
                sources: [],
                ticket_draft: sampleDraft({ status: "unknown" }),
                latest_seq: 3,
                error_code: null,
                access_level: "operational",
                created_at: "2026-12-30T10:00:00.000Z",
              },
            ],
          },
          meta: {},
        }),
      ),
    );

    renderWithSummary(<AgentPage />);
    expect(await screen.findByTestId("ticket-draft-unknown")).toHaveTextContent(
      "暂时查不到是否已建单，请稍后刷新",
    );
    expect(screen.getByText("导出报表增加日期筛选")).toBeVisible();
    expect(screen.getByTestId("ticket-draft-submit")).toBeDisabled();
  });

  it("用例8：工单中心主按钮「和 AI 说需求」与手动填写链接、?intent=ticket 开启新对话并聚焦", async () => {
    server.use(
      http.get("/api/v1/business-query/tickets", () =>
        HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} }),
      ),
      http.get("/api/v1/business-query/tickets/events", () =>
        new HttpResponse(new ReadableStream({ start() {} }), {
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    );

    const listView = renderWithSummary(<AgentTicketsList />);
    const mainBtn = await screen.findByTestId("ticket-create-link");
    expect(mainBtn).toHaveAttribute("href", "/agent?intent=ticket");
    expect(mainBtn).toHaveTextContent("提需求");
    const manualLink = screen.getByTestId("ticket-manual-link");
    expect(manualLink).toHaveAttribute("href", "/agent/tickets/new");
    expect(manualLink).toHaveTextContent("手动填写");
    listView.unmount();

    const newFormView = renderWithSummary(<AgentTicketNewForm />);
    expect(screen.getByText("建议先和 AI 说清楚，AI 会帮你整理")).toBeVisible();
    newFormView.unmount();

    window.history.pushState({}, "", "/agent?intent=ticket");
    const agentView = renderWithSummary(<AgentPage />);
    const input = await screen.findByLabelText("业务问题");
    expect(screen.getByTestId("agent-welcome")).toBeVisible();
    expect(window.location.pathname + window.location.search).toBe("/agent");
    expect(input).toHaveAttribute(
      "placeholder",
      "说说遇到的问题或想要的改动，AI 会问清楚后帮你建单",
    );
    expect(document.activeElement).toBe(input);
    expect(screen.getAllByTestId("agent-suggestion")).toHaveLength(5);
    expect(screen.getAllByTestId("agent-suggestion")[4]).toHaveTextContent(
      "我想反馈一个问题或提一个改动",
    );
    agentView.unmount();
  });

  it("用例9：工单功能关闭时入口与草稿卡都不出现，查询照常；执行服务离线时入口仍保留", async () => {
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
                run_id: "r-off",
                state: "completed",
                question: "q",
                answer: "正常回答内容",
                sources: [],
                ticket_draft: sampleDraft(),
                latest_seq: 3,
                error_code: null,
                access_level: "operational",
                created_at: "2026-12-30T10:00:00.000Z",
              },
            ],
          },
          meta: {},
        }),
      ),
    );

    const disabledView = renderWithSummary(
      <AgentPage />,
      summaryEnabled({ enabled: false }),
    );
    expect(await screen.findByText("正常回答内容")).toBeVisible();
    expect(screen.queryByTestId("agent-tickets-new-link")).toBeNull();
    expect(screen.queryByTestId("ticket-draft-card")).toBeNull();
    disabledView.unmount();

    const offlineWorkerView = renderWithSummary(
      <AgentToolbar busy={false} onNewConversation={() => {}} onOpenHistory={() => {}} />,
      summaryEnabled({
        enabled: true,
        can_create: true,
        worker: { online: false, last_seen_at: null, current_ticket_no: null, queue_length: 0 },
      }),
    );
    const link = screen.getByTestId("agent-tickets-new-link");
    expect(link).toHaveAttribute("href", "/agent?intent=ticket");
    offlineWorkerView.unmount();
  });
});
