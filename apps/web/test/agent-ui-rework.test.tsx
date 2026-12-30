import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { AgentToolSteps } from "../components/agent/agent-tool-steps";
import { AgentToolbar } from "../components/agent/agent-toolbar";
import { AgentTicketDraftCard } from "../components/agent/agent-ticket-draft-card";
import { AgentSettingsContext, DEFAULT_SETTINGS } from "../features/agent-chat/settings/settings";
import { TicketSummaryContext } from "../lib/ticket-summary-context";
import type { TicketDraftView } from "../lib/business-query-state";
import type { TicketSummary } from "../lib/agent-tickets";

function settingsValue(locale: "zh-CN" | "en-US") {
  return {
    settings: { ...DEFAULT_SETTINGS, locale },
    theme: "light" as const,
    update: () => {},
  };
}

function renderWithLocale(locale: "zh-CN" | "en-US", ui: React.ReactElement) {
  return render(
    <AgentSettingsContext.Provider value={settingsValue(locale)}>
      {ui}
    </AgentSettingsContext.Provider>,
  );
}

const enabledSummary: TicketSummary = {
  action_required: 0,
  unread: 0,
  worker: { online: true, last_seen_at: "2026-12-30T10:00:00.000Z", current_ticket_no: null, queue_length: 0 },
  enabled: true,
  can_create: true,
};

const submittedDraft: TicketDraftView = {
  title: "调整筛选栏间距",
  goal: "改为 12px",
  acceptance: ["间距为 12px"],
  module: "sales",
  page_path: "/sales/orders",
  finance_related: false,
  open_questions: [],
  original_text: "筛选栏太挤",
  similar: [],
  status: "submitted",
  ticket: {
    id: "11111111-1111-4111-8111-111111111111",
    ticket_no: "T-0100",
    title: "调整筛选栏间距",
    display_status: "queued",
  },
};

describe("agent-tool-steps ticket_intake", () => {
  it("shows zh intake summaries for running, ask completed, draft completed, and failed", async () => {
    const { rerender } = renderWithLocale(
      "zh-CN",
      <AgentToolSteps steps={[{ tool: "ticket_intake", operation: "ask", status: "running" }]} />,
    );
    expect(screen.getByTestId("agent-tool-step-toggle")).toHaveTextContent("正在整理需求");

    rerender(
      <AgentSettingsContext.Provider value={settingsValue("zh-CN")}>
        <AgentToolSteps steps={[{ tool: "ticket_intake", operation: "ask", status: "completed" }]} />
      </AgentSettingsContext.Provider>,
    );
    expect(screen.getByTestId("agent-tool-step-toggle")).toHaveTextContent("需要你补充信息");

    rerender(
      <AgentSettingsContext.Provider value={settingsValue("zh-CN")}>
        <AgentToolSteps steps={[{ tool: "ticket_intake", operation: "draft", status: "completed" }]} />
      </AgentSettingsContext.Provider>,
    );
    expect(screen.getByTestId("agent-tool-step-toggle")).toHaveTextContent("已整理工单草稿");

    rerender(
      <AgentSettingsContext.Provider value={settingsValue("zh-CN")}>
        <AgentToolSteps steps={[{ tool: "ticket_intake", operation: "draft", status: "failed", code: "AGENT_TOOL_FAILED" }]} />
      </AgentSettingsContext.Provider>,
    );
    expect(screen.getByTestId("agent-tool-step-toggle")).toHaveTextContent("整理需求时出错");

    await userEvent.click(screen.getByTestId("agent-tool-step-toggle"));
    const detail = screen.getByTestId("agent-tool-step-detail");
    expect(detail).toHaveTextContent("整理工单草稿");
    expect(detail).toHaveTextContent("失败");
    expect(detail.textContent ?? "").not.toContain("ticket_intake");
  });

  it("shows mixed summary when business query and ticket_intake are both used", async () => {
    renderWithLocale(
      "zh-CN",
      <AgentToolSteps
        steps={[
          { tool: "order_query", operation: "search_orders", status: "completed" },
          { tool: "ticket_intake", operation: "draft", status: "completed" },
        ]}
      />,
    );
    expect(screen.getByTestId("agent-tool-step-toggle")).toHaveTextContent("已查询业务数据");
    await userEvent.click(screen.getByTestId("agent-tool-step-toggle"));
    const detail = screen.getByTestId("agent-tool-step-detail");
    expect(detail).toHaveTextContent("销售订单");
    expect(detail).toHaveTextContent("整理工单草稿");
    expect(detail).toHaveTextContent("已完成");
    expect(detail.textContent ?? "").not.toContain("ticket_intake");
  });

  it("shows en-US intake and mixed summaries", async () => {
    const { rerender } = renderWithLocale(
      "en-US",
      <AgentToolSteps steps={[{ tool: "ticket_intake", operation: "ask", status: "running" }]} />,
    );
    expect(screen.getByTestId("agent-tool-step-toggle")).toHaveTextContent("Organizing your request");

    rerender(
      <AgentSettingsContext.Provider value={settingsValue("en-US")}>
        <AgentToolSteps steps={[{ tool: "ticket_intake", operation: "ask", status: "completed" }]} />
      </AgentSettingsContext.Provider>,
    );
    expect(screen.getByTestId("agent-tool-step-toggle")).toHaveTextContent("More details needed");

    rerender(
      <AgentSettingsContext.Provider value={settingsValue("en-US")}>
        <AgentToolSteps steps={[{ tool: "ticket_intake", operation: "draft", status: "completed" }]} />
      </AgentSettingsContext.Provider>,
    );
    expect(screen.getByTestId("agent-tool-step-toggle")).toHaveTextContent("Ticket draft ready");

    rerender(
      <AgentSettingsContext.Provider value={settingsValue("en-US")}>
        <AgentToolSteps steps={[{ tool: "ticket_intake", operation: "draft", status: "failed" }]} />
      </AgentSettingsContext.Provider>,
    );
    expect(screen.getByTestId("agent-tool-step-toggle")).toHaveTextContent("Could not organize request");

    rerender(
      <AgentSettingsContext.Provider value={settingsValue("en-US")}>
        <AgentToolSteps
          steps={[
            { tool: "order_query", operation: "search_orders", status: "completed" },
            { tool: "ticket_intake", operation: "ask", status: "completed" },
          ]}
        />
      </AgentSettingsContext.Provider>,
    );
    expect(screen.getByTestId("agent-tool-step-toggle")).toHaveTextContent("Queried business data");
    await userEvent.click(screen.getByTestId("agent-tool-step-toggle"));
    expect(screen.getByTestId("agent-tool-step-detail")).toHaveTextContent("sales orders");
    expect(screen.getByTestId("agent-tool-step-detail")).toHaveTextContent("Ask for details");
    expect(screen.getByTestId("agent-tool-step-detail").textContent ?? "").not.toContain("ticket_intake");
  });

  it("reports error when query succeeds and last ticket_intake fails (zh & en)", () => {
    const { rerender } = renderWithLocale(
      "zh-CN",
      <AgentToolSteps
        steps={[
          { tool: "order_query", operation: "search_orders", status: "completed" },
          { tool: "ticket_intake", operation: "draft", status: "failed", code: "AGENT_TOOL_FAILED" },
        ]}
      />,
    );
    expect(screen.getByTestId("agent-tool-step")).toHaveAttribute("data-status", "error");
    expect(screen.getByTestId("agent-tool-step-toggle")).toHaveTextContent("需求整理未完成");

    rerender(
      <AgentSettingsContext.Provider value={settingsValue("en-US")}>
        <AgentToolSteps
          steps={[
            { tool: "order_query", operation: "search_orders", status: "completed" },
            { tool: "ticket_intake", operation: "draft", status: "failed", code: "AGENT_TOOL_FAILED" },
          ]}
        />
      </AgentSettingsContext.Provider>,
    );
    expect(screen.getByTestId("agent-tool-step")).toHaveAttribute("data-status", "error");
    expect(screen.getByTestId("agent-tool-step-toggle")).toHaveTextContent("could not organize request");
  });

  it("prioritizes running over failed ticket_intake and clears failure when later ticket_intake succeeds", () => {
    const { rerender } = renderWithLocale(
      "zh-CN",
      <AgentToolSteps
        steps={[
          { tool: "order_query", operation: "search_orders", status: "completed" },
          { tool: "ticket_intake", operation: "draft", status: "failed" },
          { tool: "ticket_intake", operation: "draft", status: "running" },
        ]}
      />,
    );
    expect(screen.getByTestId("agent-tool-step")).toHaveAttribute("data-status", "running");
    expect(screen.getByTestId("agent-tool-step-toggle")).toHaveTextContent("正在查询业务数据");

    rerender(
      <AgentSettingsContext.Provider value={settingsValue("zh-CN")}>
        <AgentToolSteps
          steps={[
            { tool: "order_query", operation: "search_orders", status: "completed" },
            { tool: "ticket_intake", operation: "draft", status: "failed" },
            { tool: "ticket_intake", operation: "draft", status: "completed" },
          ]}
        />
      </AgentSettingsContext.Provider>,
    );
    expect(screen.getByTestId("agent-tool-step")).toHaveAttribute("data-status", "success");
    expect(screen.getByTestId("agent-tool-step-toggle")).toHaveTextContent("已查询业务数据");

    rerender(
      <AgentSettingsContext.Provider value={settingsValue("en-US")}>
        <AgentToolSteps
          steps={[
            { tool: "order_query", operation: "search_orders", status: "completed" },
            { tool: "ticket_intake", operation: "draft", status: "failed" },
            { tool: "ticket_intake", operation: "draft", status: "completed" },
          ]}
        />
      </AgentSettingsContext.Provider>,
    );
    expect(screen.getByTestId("agent-tool-step")).toHaveAttribute("data-status", "success");
    expect(screen.getByTestId("agent-tool-step-toggle")).toHaveTextContent("Queried business data");
  });

  it("keeps query-only step rendering unchanged", () => {
    renderWithLocale(
      "zh-CN",
      <AgentToolSteps
        steps={[{ tool: "order_query", operation: "search_orders", status: "completed" }]}
      />,
    );
    expect(screen.getByTestId("agent-tool-step")).toHaveAttribute("data-status", "success");
    expect(screen.getByTestId("agent-tool-step-toggle")).toHaveTextContent("销售订单");
  });

  it("reports mixed failure accurately when both query and ticket_intake fail (zh & en)", () => {
    const { rerender } = renderWithLocale(
      "zh-CN",
      <AgentToolSteps
        steps={[
          { tool: "order_query", operation: "search_orders", status: "failed" },
          { tool: "ticket_intake", operation: "draft", status: "failed" },
        ]}
      />,
    );
    expect(screen.getByTestId("agent-tool-step")).toHaveAttribute("data-status", "error");
    expect(screen.getByTestId("agent-tool-step-toggle")).toHaveTextContent("查询和需求整理都没有完成");
    expect(screen.getByTestId("agent-tool-step-toggle")).not.toHaveTextContent("已查询业务数据");

    rerender(
      <AgentSettingsContext.Provider value={settingsValue("en-US")}>
        <AgentToolSteps
          steps={[
            { tool: "order_query", operation: "search_orders", status: "failed" },
            { tool: "ticket_intake", operation: "draft", status: "failed" },
          ]}
        />
      </AgentSettingsContext.Provider>,
    );
    expect(screen.getByTestId("agent-tool-step")).toHaveAttribute("data-status", "error");
    expect(screen.getByTestId("agent-tool-step-toggle")).toHaveTextContent("Neither query nor request organization completed");
    expect(screen.getByTestId("agent-tool-step-toggle")).not.toHaveTextContent("Queried business data");
  });

  const querySuccess = [{ tool: "order_query", operation: "search_orders", status: "completed" as const }];
  const queryFailed = [{ tool: "order_query", operation: "search_orders", status: "failed" as const }];
  const queryPartial = [
    { tool: "order_query", operation: "search_orders", status: "completed" as const },
    { tool: "order_query", operation: "get_order", status: "failed" as const },
  ];

  const intakeDraftDone = [{ tool: "ticket_intake", operation: "draft", status: "completed" as const }];
  const intakeAskDone = [{ tool: "ticket_intake", operation: "ask", status: "completed" as const }];
  const intakeFailed = [{ tool: "ticket_intake", operation: "draft", status: "failed" as const }];
  const intakePending = [{ tool: "ticket_intake", operation: "draft", status: "pending" as const }];
  const intakeRunning = [{ tool: "ticket_intake", operation: "draft", status: "running" as const }];
  const intakeFailedThenDone = [
    { tool: "ticket_intake", operation: "draft", status: "failed" as const },
    { tool: "ticket_intake", operation: "draft", status: "completed" as const },
  ];
  const intakeFailedThenPending = [
    { tool: "ticket_intake", operation: "draft", status: "failed" as const },
    { tool: "ticket_intake", operation: "draft", status: "pending" as const },
  ];

  const matrix = [
    { name: "查询成功 × 需求整理成功", steps: [...querySuccess, ...intakeDraftDone], expectedStatus: "success", expectedText: "已查询业务数据" },
    { name: "查询成功 × 需求整理失败", steps: [...querySuccess, ...intakeFailed], expectedStatus: "error", expectedText: "已查询业务数据，但需求整理未完成" },
    { name: "查询成功 × 需求整理等待", steps: [...querySuccess, ...intakePending], expectedStatus: "pending", expectedText: "等待整理需求" },
    { name: "查询成功 × 需求整理运行", steps: [...querySuccess, ...intakeRunning], expectedStatus: "running", expectedText: "正在查询业务数据" },
    { name: "查询成功 × 需求整理失败后成功", steps: [...querySuccess, ...intakeFailedThenDone], expectedStatus: "success", expectedText: "已查询业务数据" },
    { name: "查询成功 × 需求整理失败后等待", steps: [...querySuccess, ...intakeFailedThenPending], expectedStatus: "pending", expectedText: "等待整理需求" },

    { name: "查询失败 × 需求整理成功", steps: [...queryFailed, ...intakeDraftDone], expectedStatus: "error", expectedText: "数据没有查到，需求已整理" },
    { name: "查询失败 × 需求整理失败", steps: [...queryFailed, ...intakeFailed], expectedStatus: "error", expectedText: "查询和需求整理都没有完成" },
    { name: "查询失败 × 需求整理等待", steps: [...queryFailed, ...intakePending], expectedStatus: "pending", expectedText: "等待整理需求" },
    { name: "查询失败 × 需求整理运行", steps: [...queryFailed, ...intakeRunning], expectedStatus: "running", expectedText: "正在查询业务数据" },
    { name: "查询失败 × 需求整理失败后成功", steps: [...queryFailed, ...intakeFailedThenDone], expectedStatus: "error", expectedText: "数据没有查到，需求已整理" },
    { name: "查询失败 × 需求整理失败后等待", steps: [...queryFailed, ...intakeFailedThenPending], expectedStatus: "pending", expectedText: "等待整理需求" },

    { name: "查询部分失败 × 需求整理成功", steps: [...queryPartial, ...intakeDraftDone], expectedStatus: "success", expectedText: "部分数据没有查到，需求已整理" },
    { name: "查询部分失败 × 需求整理失败", steps: [...queryPartial, ...intakeFailed], expectedStatus: "error", expectedText: "已查询业务数据，但需求整理未完成" },
    { name: "查询部分失败 × 需求整理等待", steps: [...queryPartial, ...intakePending], expectedStatus: "pending", expectedText: "等待整理需求" },
    { name: "查询部分失败 × 需求整理运行", steps: [...queryPartial, ...intakeRunning], expectedStatus: "running", expectedText: "正在查询业务数据" },
    { name: "查询部分失败 × 需求整理失败后成功", steps: [...queryPartial, ...intakeFailedThenDone], expectedStatus: "success", expectedText: "部分数据没有查到，需求已整理" },
    { name: "查询部分失败 × 需求整理失败后等待", steps: [...queryPartial, ...intakeFailedThenPending], expectedStatus: "pending", expectedText: "等待整理需求" },

    { name: "查询部分失败 × 需求整理追问成功", steps: [...queryPartial, ...intakeAskDone], expectedStatus: "success", expectedText: "部分数据没有查到，需要你补充信息" },
    { name: "查询失败 × 需求整理追问成功", steps: [...queryFailed, ...intakeAskDone], expectedStatus: "error", expectedText: "数据没有查到，需要你补充信息" },
  ];

  it.each(matrix)("matrix: $name", ({ steps, expectedStatus, expectedText }) => {
    renderWithLocale("zh-CN", <AgentToolSteps steps={steps} />);
    const container = screen.getByTestId("agent-tool-step");
    const toggle = screen.getByTestId("agent-tool-step-toggle");
    expect(container).toHaveAttribute("data-status", expectedStatus);
    expect(toggle.textContent).toBe(expectedText);
  });

  it("shows synced en-US labels for partial query and failed query with intake success", () => {
    const { rerender } = renderWithLocale(
      "en-US",
      <AgentToolSteps steps={[...queryPartial, ...intakeDraftDone]} />,
    );
    expect(screen.getByTestId("agent-tool-step")).toHaveAttribute("data-status", "success");
    expect(screen.getByTestId("agent-tool-step-toggle").textContent).toBe("Some data could not be retrieved, request organized");

    rerender(
      <AgentSettingsContext.Provider value={settingsValue("en-US")}>
        <AgentToolSteps steps={[...queryPartial, ...intakeAskDone]} />
      </AgentSettingsContext.Provider>,
    );
    expect(screen.getByTestId("agent-tool-step")).toHaveAttribute("data-status", "success");
    expect(screen.getByTestId("agent-tool-step-toggle").textContent).toBe("Some data could not be retrieved, more details needed");

    rerender(
      <AgentSettingsContext.Provider value={settingsValue("en-US")}>
        <AgentToolSteps steps={[...queryFailed, ...intakeDraftDone]} />
      </AgentSettingsContext.Provider>,
    );
    expect(screen.getByTestId("agent-tool-step")).toHaveAttribute("data-status", "error");
    expect(screen.getByTestId("agent-tool-step-toggle").textContent).toBe("Data could not be retrieved, request organized");

    rerender(
      <AgentSettingsContext.Provider value={settingsValue("en-US")}>
        <AgentToolSteps steps={[...queryFailed, ...intakeAskDone]} />
      </AgentSettingsContext.Provider>,
    );
    expect(screen.getByTestId("agent-tool-step")).toHaveAttribute("data-status", "error");
    expect(screen.getByTestId("agent-tool-step-toggle").textContent).toBe("Data could not be retrieved, more details needed");
  });
});

describe("button link underline removal", () => {
  it("removes underline on toolbar ticket links and draft view link", () => {
    render(
      <AgentSettingsContext.Provider value={settingsValue("zh-CN")}>
        <TicketSummaryContext.Provider value={{ summary: enabledSummary, loaded: true, error: "", refresh: async () => {} }}>
          <>
            <AgentToolbar busy={false} onNewConversation={() => {}} onOpenHistory={() => {}} />
            <AgentTicketDraftCard
              runId="run-1"
              draft={submittedDraft}
              contextRunIds={["run-1"]}
              superseded={false}
              turnStreaming={false}
            />
          </>
        </TicketSummaryContext.Provider>
      </AgentSettingsContext.Provider>,
    );
    expect(screen.getByTestId("agent-tickets-new-link")).toHaveStyle({ textDecoration: "none" });
    expect(screen.getByTestId("agent-tickets-link")).toHaveStyle({ textDecoration: "none" });
    expect(screen.getByTestId("ticket-draft-view-link")).toHaveStyle({ textDecoration: "none" });
  });
});

describe("agent-tool-steps adversarial edge cases", () => {
  it.each([
    {
      name: "query pending × intake draft completed",
      steps: [
        { tool: "order_query", operation: "search_orders", status: "pending" as const },
        { tool: "ticket_intake", operation: "draft", status: "completed" as const },
      ],
      expectedStatus: "error",
      expectedText: "数据没有查到，需求已整理",
    },
    {
      name: "query pending × intake ask completed",
      steps: [
        { tool: "order_query", operation: "search_orders", status: "pending" as const },
        { tool: "ticket_intake", operation: "ask", status: "completed" as const },
      ],
      expectedStatus: "error",
      expectedText: "数据没有查到，需要你补充信息",
    },
    {
      name: "query running × intake draft completed",
      steps: [
        { tool: "order_query", operation: "search_orders", status: "running" as const },
        { tool: "ticket_intake", operation: "draft", status: "completed" as const },
      ],
      expectedStatus: "running",
      expectedText: "正在查询业务数据",
    },
    {
      name: "query unknown status × intake draft completed",
      steps: [
        { tool: "order_query", operation: "search_orders", status: "mystery" as unknown as "pending" },
        { tool: "ticket_intake", operation: "draft", status: "completed" as const },
      ],
      expectedStatus: "error",
      expectedText: "数据没有查到，需求已整理",
    },
    {
      name: "query completed × intake unknown status",
      steps: [
        { tool: "order_query", operation: "search_orders", status: "completed" as const },
        { tool: "ticket_intake", operation: "draft", status: "mystery" as unknown as "pending" },
      ],
      expectedStatus: "pending",
      expectedText: "等待整理需求",
    },
    {
      name: "reversed order: intake draft completed before query failed",
      steps: [
        { tool: "ticket_intake", operation: "draft", status: "completed" as const },
        { tool: "order_query", operation: "search_orders", status: "failed" as const },
      ],
      expectedStatus: "error",
      expectedText: "数据没有查到，需求已整理",
    },
    {
      name: "reversed order: intake ask completed before partial query",
      steps: [
        { tool: "ticket_intake", operation: "ask", status: "completed" as const },
        { tool: "order_query", operation: "get_order", status: "failed" as const },
        { tool: "order_query", operation: "search_orders", status: "completed" as const },
      ],
      expectedStatus: "success",
      expectedText: "部分数据没有查到，需要你补充信息",
    },
    {
      name: "last intake operation wins: ask then draft with partial query",
      steps: [
        { tool: "order_query", operation: "search_orders", status: "completed" as const },
        { tool: "order_query", operation: "get_order", status: "failed" as const },
        { tool: "ticket_intake", operation: "ask", status: "completed" as const },
        { tool: "ticket_intake", operation: "draft", status: "completed" as const },
      ],
      expectedStatus: "success",
      expectedText: "部分数据没有查到，需求已整理",
    },
    {
      name: "query success with only query running keeps running",
      steps: [
        { tool: "order_query", operation: "search_orders", status: "completed" as const },
        { tool: "order_query", operation: "get_order", status: "running" as const },
        { tool: "ticket_intake", operation: "draft", status: "completed" as const },
      ],
      expectedStatus: "running",
      expectedText: "正在查询业务数据",
    },
  ])("edge: $name", ({ steps, expectedStatus, expectedText }) => {
    renderWithLocale("zh-CN", <AgentToolSteps steps={steps} />);
    expect(screen.getByTestId("agent-tool-step")).toHaveAttribute("data-status", expectedStatus);
    expect(screen.getByTestId("agent-tool-step-toggle").textContent).toBe(expectedText);
  });

  it("keeps intake-only pending and query-only failed/pending unchanged", () => {
    const { rerender } = renderWithLocale(
      "zh-CN",
      <AgentToolSteps steps={[{ tool: "ticket_intake", operation: "draft", status: "pending" }]} />,
    );
    expect(screen.getByTestId("agent-tool-step")).toHaveAttribute("data-status", "pending");
    expect(screen.getByTestId("agent-tool-step-toggle").textContent).toBe("等待整理需求");

    rerender(
      <AgentSettingsContext.Provider value={settingsValue("zh-CN")}>
        <AgentToolSteps steps={[{ tool: "order_query", operation: "search_orders", status: "failed" }]} />
      </AgentSettingsContext.Provider>,
    );
    expect(screen.getByTestId("agent-tool-step")).toHaveAttribute("data-status", "error");
    expect(screen.getByTestId("agent-tool-step-toggle").textContent).toBe("未能查询销售订单");

    rerender(
      <AgentSettingsContext.Provider value={settingsValue("zh-CN")}>
        <AgentToolSteps steps={[{ tool: "order_query", operation: "search_orders", status: "pending" }]} />
      </AgentSettingsContext.Provider>,
    );
    expect(screen.getByTestId("agent-tool-step")).toHaveAttribute("data-status", "pending");
    expect(screen.getByTestId("agent-tool-step-toggle").textContent).toBe("等待查询销售订单");
  });
});
