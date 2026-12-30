import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AgentAssistantMessage } from "../components/agent/agent-message";
import { AgentSettingsMenu } from "../components/agent/agent-settings-menu";
import { AgentTicketDraftCard } from "../components/agent/agent-ticket-draft-card";
import { TicketDetailTimeline } from "../components/agent/ticket-detail-timeline";
import { AgentSettingsContext, DEFAULT_SETTINGS } from "../features/agent-chat/settings/settings";
import type { TicketDetail } from "../lib/agent-tickets";
import type { TicketDraftView } from "../lib/business-query-state";
import type { AgentTurn } from "../lib/agent-chat";

vi.mock("../lib/api-client", () => ({
  apiPost: vi.fn(async () => ({ data: { id: "t-1", ticket_no: "T-1", display_status: "queued" } })),
  apiUpload: vi.fn(async () => {
    throw new Error("upload failed");
  }),
  ApiClientError: class ApiClientError extends Error {
    code = "UPLOAD_FAILED";
    status = 500;
  },
}));

function makeDraft(overrides: Partial<TicketDraftView> = {}): TicketDraftView {
  return {
    status: "open",
    title: "默认标题",
    goal: "默认目标",
    acceptance: ["验收条件一"],
    open_questions: [],
    module: "sales",
    page_path: "/sales",
    finance_related: true,
    original_text: "原始需求",
    similar: [],
    ticket: null,
    ...overrides,
  };
}

function renderWithSettings(ui: React.ReactElement, theme: "light" | "dark" = "light", locale: "zh-CN" | "en-US" = "zh-CN") {
  return render(
    <AgentSettingsContext.Provider
      value={{
        settings: { ...DEFAULT_SETTINGS, theme, locale },
        theme,
        update: () => {},
      }}
    >
      {ui}
    </AgentSettingsContext.Provider>,
  );
}

describe("joint2 rework regressions (items 2-8)", () => {
  it("item 2: draft card module dropdown carries data-agent-theme=dark in dark theme", async () => {
    const user = userEvent.setup();
    renderWithSettings(
      <AgentTicketDraftCard
        runId="run-item2"
        draft={makeDraft()}
        contextRunIds={[]}
        superseded={false}
        turnStreaming={false}
      />,
      "dark",
    );
    await user.click(screen.getByTestId("ticket-draft-edit"));
    await user.click(screen.getByTestId("ticket-draft-module"));
    const listbox = await screen.findByRole("listbox");
    expect(listbox.getAttribute("data-agent-theme")).toBe("dark");
  });

  it("item 3: timeline omits notices whose text is empty or missing", () => {
    const detail = {
      id: "t-1",
      ticket_no: "T-0001",
      source: "web",
      requester_id: "u-1",
      requester_name: "林示例",
      title: "测试空通知",
      original_text: "原始",
      brief: null,
      module: "sales",
      page_path: null,
      visibility: "normal",
      redacted: false,
      exec_state: "building",
      display_status: "building",
      display_label: "处理中",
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
      notices: [
        { seq: 1, at: "2026-12-30T08:00:00.000Z", data: null },
        { seq: 2, at: "2026-12-30T08:01:00.000Z", data: {} },
        { seq: 3, at: "2026-12-30T08:02:00.000Z", data: { text: "   " } },
        { seq: 4, at: "2026-12-30T08:03:00.000Z", data: { text: "有效通知" } },
      ],
      actions: [],
      pending_commands: [],
      last_revert_preview: null,
      created_at: "2026-12-30T08:00:00.000Z",
      updated_at: "2026-12-30T08:03:00.000Z",
    } as unknown as TicketDetail;

    render(<TicketDetailTimeline detail={detail} />);
    const items = screen.getAllByRole("listitem");
    expect(items.some((el) => el.textContent?.includes("有效通知"))).toBe(true);
    const noticeItems = items.filter((el) => el.textContent?.includes("系统提示："));
    expect(noticeItems).toHaveLength(1);
    expect(noticeItems[0].textContent).toContain("有效通知");
  });

  it("item 4: finance uncheck warning persists after remount/refresh", async () => {
    const user = userEvent.setup();
    const runId = "run-item4";
    sessionStorage.clear();
    const draft = makeDraft({ finance_related: true });

    const { unmount } = renderWithSettings(
      <AgentTicketDraftCard
        runId={runId}
        draft={draft}
        contextRunIds={[]}
        superseded={false}
        turnStreaming={false}
      />,
    );
    await user.click(screen.getByTestId("ticket-draft-edit"));
    await user.click(screen.getByTestId("ticket-draft-finance"));
    expect(screen.getByTestId("ticket-draft-finance-warning")).toBeVisible();
    unmount();

    renderWithSettings(
      <AgentTicketDraftCard
        runId={runId}
        draft={draft}
        contextRunIds={[]}
        superseded={false}
        turnStreaming={false}
      />,
    );
    expect(screen.getByTestId("ticket-draft-finance-warning")).toBeVisible();
  });

  it("item 5: done-edit validates required fields, stays in edit mode, and focuses first invalid input", async () => {
    const user = userEvent.setup();
    renderWithSettings(
      <AgentTicketDraftCard
        runId="run-item5"
        draft={makeDraft()}
        contextRunIds={[]}
        superseded={false}
        turnStreaming={false}
      />,
    );
    await user.click(screen.getByTestId("ticket-draft-edit"));
    const titleInput = screen.getByTestId("ticket-draft-title");
    await user.clear(titleInput);
    await user.click(screen.getByTestId("ticket-draft-done-edit"));

    expect(screen.getByTestId("ticket-draft-title")).toBeVisible();
    expect(screen.getByTestId("ticket-draft-error").textContent).toBe("请填写标题");
    expect(document.activeElement).toBe(titleInput);

    await user.type(titleInput, "新标题");
    const goalInput = screen.getByTestId("ticket-draft-goal");
    await user.clear(goalInput);
    await user.click(screen.getByTestId("ticket-draft-done-edit"));

    expect(screen.getByTestId("ticket-draft-goal")).toBeVisible();
    expect(screen.getByTestId("ticket-draft-error").textContent).toBe("请填写目标");
    expect(document.activeElement).toBe(goalInput);

    await user.type(goalInput, "新目标");
    const accInput = screen.getByTestId("ticket-draft-acceptance-0");
    await user.clear(accInput);
    await user.click(screen.getByTestId("ticket-draft-done-edit"));

    expect(screen.getByTestId("ticket-draft-acceptance-0")).toBeVisible();
    expect(screen.getByTestId("ticket-draft-error").textContent).toBe("请保留 1 至 5 条验收方法");
    expect(document.activeElement).toBe(accInput);
  });

  it("item 6: closing settings menu with Escape returns focus to trigger button", async () => {
    const user = userEvent.setup();
    renderWithSettings(<AgentSettingsMenu />);
    const trigger = screen.getByTestId("agent-settings-open");
    await user.click(trigger);
    const dialog = await screen.findByRole("dialog");
    const radio = within(dialog).getAllByRole("radio")[0];
    radio.focus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("item 7: failed attachments show visible hint on draft card while keeping confirm enabled", async () => {
    const user = userEvent.setup();
    const { container } = renderWithSettings(
      <AgentTicketDraftCard
        runId="run-item7"
        draft={makeDraft()}
        contextRunIds={[]}
        superseded={false}
        turnStreaming={false}
      />,
      "light",
      "zh-CN",
    );
    const fileInput = container.querySelector(
      '[data-testid="ticket-draft-attachment-run-item7"]',
    ) as HTMLInputElement;
    const file = new File(["pdf"], "a.pdf", { type: "application/pdf" });
    await user.upload(fileInput, file);

    expect(await screen.findByTestId("ticket-draft-failed-attachments")).toHaveTextContent(
      "有 1 个附件没有上传成功，不会随工单提交",
    );
    expect(screen.getByTestId("ticket-draft-submit")).not.toBeDisabled();
  });

  it("item 8: hides stage pending text while any tool step is running and shows it once steps end", () => {
    const runningTurn = {
      id: "turn-1",
      runId: "run-1",
      question: "查销售和生产",
      answer: "",
      status: "streaming",
      sources: [],
      error: null,
      toolSteps: [
        { tool: "sales", operation: "summary", status: "running", code: null },
        { tool: "production", operation: "summary", status: "running", code: null },
      ],
      ticketDraft: null,
    } as unknown as AgentTurn;

    const { rerender } = renderWithSettings(<AgentAssistantMessage turn={runningTurn} />);
    expect(screen.queryByTestId("agent-answer-pending")).toBeNull();

    const finishedStepsTurn = {
      ...runningTurn,
      toolSteps: [
        { tool: "sales", operation: "summary", status: "success", code: null },
        { tool: "production", operation: "summary", status: "success", code: null },
      ],
    } as unknown as AgentTurn;

    rerender(
      <AgentSettingsContext.Provider
        value={{ settings: DEFAULT_SETTINGS, theme: "light", update: () => {} }}
      >
        <AgentAssistantMessage turn={finishedStepsTurn} />
      </AgentSettingsContext.Provider>,
    );
    expect(screen.getByTestId("agent-answer-pending")).toBeVisible();
  });
});
