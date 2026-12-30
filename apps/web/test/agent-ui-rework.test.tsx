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
    expect(detail).toHaveTextContent("需求整理");
    expect(detail).toHaveTextContent("整理工单草稿");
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
    expect(detail).toHaveTextContent("需求整理");
    expect(detail).toHaveTextContent("整理工单草稿");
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
    expect(screen.getByTestId("agent-tool-step-detail")).toHaveTextContent("Ticket intake");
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

  const queryCases = [
    { name: "成功", steps: [{ tool: "order_query", operation: "search_orders", status: "completed" as const }], hasSuccess: true },
    { name: "失败", steps: [{ tool: "order_query", operation: "search_orders", status: "failed" as const }], hasSuccess: false },
    {
      name: "部分失败",
      steps: [
        { tool: "order_query", operation: "search_orders", status: "completed" as const },
        { tool: "order_query", operation: "get_order", status: "failed" as const },
      ],
      hasSuccess: true,
    },
  ];

  const intakeCases = [
    { name: "成功", steps: [{ tool: "ticket_intake", operation: "draft", status: "completed" as const }], expected: "success" as const },
    { name: "失败", steps: [{ tool: "ticket_intake", operation: "draft", status: "failed" as const }], expected: "error" as const },
    { name: "等待", steps: [{ tool: "ticket_intake", operation: "draft", status: "pending" as const }], expected: "pending" as const },
    { name: "运行", steps: [{ tool: "ticket_intake", operation: "draft", status: "running" as const }], expected: "running" as const },
    {
      name: "失败后成功",
      steps: [
        { tool: "ticket_intake", operation: "draft", status: "failed" as const },
        { tool: "ticket_intake", operation: "draft", status: "completed" as const },
      ],
      expected: "success" as const,
    },
    {
      name: "失败后等待",
      steps: [
        { tool: "ticket_intake", operation: "draft", status: "failed" as const },
        { tool: "ticket_intake", operation: "draft", status: "pending" as const },
      ],
      expected: "pending" as const,
    },
  ];

  const matrix = queryCases.flatMap((q) =>
    intakeCases.map((intake) => ({
      name: `查询${q.name} × 需求整理${intake.name}`,
      steps: [...q.steps, ...intake.steps],
      hasQuerySuccess: q.hasSuccess,
      expectedStatus: intake.expected,
    })),
  );

  it.each(matrix)("matrix: $name", ({ steps, hasQuerySuccess, expectedStatus }) => {
    renderWithLocale("zh-CN", <AgentToolSteps steps={steps} />);
    const container = screen.getByTestId("agent-tool-step");
    const toggle = screen.getByTestId("agent-tool-step-toggle");
    expect(container).toHaveAttribute("data-status", expectedStatus);
    if (expectedStatus === "error") {
      if (hasQuerySuccess) {
        expect(toggle).toHaveTextContent("已查询业务数据，但需求整理未完成");
      } else {
        expect(toggle).toHaveTextContent("查询和需求整理都没有完成");
        expect(toggle).not.toHaveTextContent("已查询业务数据");
      }
    } else if (expectedStatus === "pending") {
      expect(toggle).not.toHaveTextContent("已查询业务数据");
      expect(toggle).not.toHaveTextContent("已完成");
    } else if (expectedStatus === "running") {
      expect(toggle).toHaveTextContent("正在查询业务数据");
    } else {
      expect(toggle).toHaveTextContent("已查询业务数据");
    }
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
