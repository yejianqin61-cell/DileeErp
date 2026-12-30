import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AgentTicketDraftCard } from "../components/agent/agent-ticket-draft-card";
import { AgentSettingsContext } from "../features/agent-chat/settings/settings";
import type { TicketDraftView } from "../lib/business-query-state";

const server = setupServer();

function makeDraft(overrides: Partial<TicketDraftView> = {}): TicketDraftView {
  return {
    title: "调宽销售订单列表的筛选栏间距",
    goal: "把销售订单列表筛选栏各项之间的间距统一改为 12px，避免选项挤在一起。",
    acceptance: ["筛选栏各项间距都是 12px", "筛选条件和查询结果不受影响"],
    module: "sales",
    page_path: "/sales/orders",
    finance_related: false,
    open_questions: [],
    original_text: "销售订单列表，太挤了，间距改成 12px",
    similar: [],
    status: "open",
    ticket: null,
    ...overrides,
  };
}

function renderCard(
  props: Partial<React.ComponentProps<typeof AgentTicketDraftCard>> = {},
  locale: "zh-CN" | "en-US" = "zh-CN",
) {
  return render(
    <AgentSettingsContext.Provider
      value={{
        settings: { theme: "light", locale },
        theme: "light",
        update: () => undefined,
      }}
    >
      <AgentTicketDraftCard
        runId="r-u3"
        draft={makeDraft()}
        contextRunIds={["r-u3"]}
        superseded={false}
        turnStreaming={false}
        {...props}
      />
    </AgentSettingsContext.Provider>,
  );
}

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => {
  server.resetHandlers();
  window.sessionStorage.clear();
});
afterAll(() => server.close());

describe("U3 草稿卡摘要与修改", () => {
  it("用例1：收到草稿默认显示摘要，无输入框；无待确认/相似工单时不占位置", () => {
    const { container } = renderCard();
    const card = screen.getByTestId("ticket-draft-card");
    expect(card).toBeVisible();
    expect(screen.getByText("调宽销售订单列表的筛选栏间距")).toBeVisible();
    expect(screen.getByText("把销售订单列表筛选栏各项之间的间距统一改为 12px，避免选项挤在一起。")).toBeVisible();
    expect(screen.getByText("做到这些就算完成")).toBeVisible();
    expect(screen.getByText("筛选栏各项间距都是 12px")).toBeVisible();
    expect(screen.getByText("销售")).toBeVisible();
    expect(screen.queryByText("sales")).toBeNull();
    expect(screen.getByText("/sales/orders")).toBeVisible();
    expect(screen.getByText("不涉及金额")).toBeVisible();
    expect(container.querySelector("textarea")).toBeNull();
    expect(container.querySelector("select")).toBeNull();
    expect(container.querySelector('input[type="text"], input:not([type])')).toBeNull();
    expect(screen.queryByTestId("ticket-draft-open-questions")).toBeNull();
    expect(screen.queryByTestId("ticket-draft-similar")).toBeNull();
    expect(screen.getByTestId("ticket-draft-original")).not.toHaveAttribute("open");
    expect(screen.getByTestId("ticket-draft-edit")).toBeVisible();
    expect(screen.getByTestId("ticket-draft-submit")).toBeVisible();
    expect(screen.getByRole("button", { name: /添加附件/ })).toBeVisible();
  });

  it("用例2：改目标，点完成修改后摘要更新，确认建单请求体含改后目标", async () => {
    const captured: { body: Record<string, unknown> | null } = { body: null };
    server.use(
      http.post("/api/v1/business-query/tickets/from-draft", async ({ request }) => {
        captured.body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({
          data: { id: "tk-2", ticket_no: "T-0002", display_status: "queued" },
          meta: {},
        });
      }),
    );

    renderCard();
    await userEvent.click(screen.getByTestId("ticket-draft-edit"));
    const goalInput = screen.getByTestId("ticket-draft-goal");
    await userEvent.clear(goalInput);
    await userEvent.type(goalInput, "间距统一改为 16px");
    await userEvent.click(screen.getByTestId("ticket-draft-done-edit"));

    expect(screen.queryByTestId("ticket-draft-goal")).toBeNull();
    expect(screen.getByText("间距统一改为 16px")).toBeVisible();

    await userEvent.click(screen.getByTestId("ticket-draft-submit"));
    await waitFor(() => expect(screen.getByTestId("ticket-draft-submitted")).toBeVisible());
    expect(captured.body?.goal).toBe("间距统一改为 16px");
  });

  it("用例3：改目标，点撤销修改恢复原目标，确认建单请求体为原目标", async () => {
    const captured: { body: Record<string, unknown> | null } = { body: null };
    server.use(
      http.post("/api/v1/business-query/tickets/from-draft", async ({ request }) => {
        captured.body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({
          data: { id: "tk-3", ticket_no: "T-0003", display_status: "queued" },
          meta: {},
        });
      }),
    );

    renderCard();
    await userEvent.click(screen.getByTestId("ticket-draft-edit"));
    const goalInput = screen.getByTestId("ticket-draft-goal");
    await userEvent.clear(goalInput);
    await userEvent.type(goalInput, "临时改动");
    await userEvent.click(screen.getByTestId("ticket-draft-cancel-edit"));

    expect(screen.queryByTestId("ticket-draft-goal")).toBeNull();
    expect(screen.getByText("把销售订单列表筛选栏各项之间的间距统一改为 12px，避免选项挤在一起。")).toBeVisible();

    await userEvent.click(screen.getByTestId("ticket-draft-submit"));
    await waitFor(() => expect(screen.getByTestId("ticket-draft-submitted")).toBeVisible());
    expect(captured.body?.goal).toBe("把销售订单列表筛选栏各项之间的间距统一改为 12px，避免选项挤在一起。");
  });

  it("用例4：表单中清空标题后确认，不发请求并留在表单指出标题必填", async () => {
    let calls = 0;
    server.use(
      http.post("/api/v1/business-query/tickets/from-draft", () => {
        calls += 1;
        return HttpResponse.json({ data: { id: "tk-4", ticket_no: "T-0004", display_status: "queued" }, meta: {} });
      }),
    );

    renderCard();
    await userEvent.click(screen.getByTestId("ticket-draft-edit"));
    const titleInput = screen.getByTestId("ticket-draft-title");
    await userEvent.clear(titleInput);
    await userEvent.click(screen.getByTestId("ticket-draft-submit"));

    expect(calls).toBe(0);
    expect(screen.getByTestId("ticket-draft-title")).toBeVisible();
    expect(screen.getByTestId("ticket-draft-error")).toHaveTextContent("请填写标题");
  });

  it("用例5：选两个附件删一个，请求体只含剩下那个", async () => {
    let uploadIdx = 0;
    const captured: { body: Record<string, unknown> | null } = { body: null };
    server.use(
      http.post("/api/v1/attachments", async () => {
        uploadIdx += 1;
        return HttpResponse.json({ data: { id: `att-${uploadIdx}` }, meta: {} });
      }),
      http.post("/api/v1/business-query/tickets/from-draft", async ({ request }) => {
        captured.body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ data: { id: "tk-5", ticket_no: "T-0005", display_status: "queued" }, meta: {} });
      }),
    );

    renderCard();
    const input = screen.getByTestId("ticket-draft-attachment-r-u3");
    const file1 = new File(["a"], "first.png", { type: "image/png" });
    const file2 = new File(["b"], "second.png", { type: "image/png" });
    await act(async () => {
      fireEvent.change(input, { target: { files: [file1, file2] } });
    });

    await waitFor(() => {
      expect(screen.getByText("first.png")).toBeVisible();
      expect(screen.getByText("second.png")).toBeVisible();
    });
    await waitFor(() => expect(screen.getByTestId("ticket-draft-submit")).toBeEnabled());

    await userEvent.click(screen.getByRole("button", { name: "移除 first.png" }));
    expect(screen.queryByText("first.png")).toBeNull();
    expect(screen.getByText("second.png")).toBeVisible();

    await userEvent.click(screen.getByTestId("ticket-draft-submit"));
    await waitFor(() => expect(screen.getByTestId("ticket-draft-submitted")).toBeVisible());
    expect(captured.body?.attachment_ids).toEqual(["att-2"]);
  });

  it("用例6：改内容后刷新（重挂载），摘要显示改后内容", async () => {
    const first = renderCard();
    await userEvent.click(screen.getByTestId("ticket-draft-edit"));
    const titleInput = screen.getByTestId("ticket-draft-title");
    await userEvent.clear(titleInput);
    await userEvent.type(titleInput, "刷新后保留的标题");
    await userEvent.click(screen.getByTestId("ticket-draft-done-edit"));
    first.unmount();

    const { container } = renderCard();
    expect(container.querySelector("textarea")).toBeNull();
    expect(screen.getByText("刷新后保留的标题")).toBeVisible();
  });

  it("用例7：连点确认只发 1 次请求", async () => {
    let calls = 0;
    let resolvePost!: () => void;
    server.use(
      http.post("/api/v1/business-query/tickets/from-draft", async () => {
        calls += 1;
        await new Promise<void>((resolve) => { resolvePost = resolve; });
        return HttpResponse.json({ data: { id: "tk-7", ticket_no: "T-0007", display_status: "queued" }, meta: {} });
      }),
    );

    renderCard();
    const btn = screen.getByTestId("ticket-draft-submit");
    await act(async () => {
      btn.click();
      btn.click();
    });
    expect(calls).toBe(1);
    resolvePost();
    await screen.findByTestId("ticket-draft-submitted");
  });

  it("已建单显示一行标题/编号/状态/查看工单；被替代显示一行灰字；英文文案完整", () => {
    const s1 = renderCard({
      draft: makeDraft({
        status: "submitted",
        ticket: { id: "tk-9", ticket_no: "T-0009", title: "调宽间距", display_status: "queued" },
      }),
    });
    expect(screen.getByTestId("ticket-draft-submitted")).toBeVisible();
    expect(screen.getByTestId("ticket-draft-submitted-title")).toHaveTextContent("调宽间距");
    expect(screen.getByTestId("ticket-draft-ticket-no")).toHaveTextContent("T-0009");
    expect(screen.getByTestId("ticket-draft-view-link")).toHaveAttribute("href", "/agent/tickets/tk-9");
    s1.unmount();

    const s2 = renderCard({ superseded: true });
    expect(screen.getByTestId("ticket-draft-superseded")).toHaveTextContent("已被新草稿替代");
    s2.unmount();

    renderCard({}, "en-US");
    expect(screen.getByText("Done when")).toBeVisible();
    expect(screen.getByText("Edit")).toBeVisible();
    expect(screen.getByText("Confirm ticket")).toBeVisible();
    expect(screen.getByText("No amounts involved")).toBeVisible();
  });
});
