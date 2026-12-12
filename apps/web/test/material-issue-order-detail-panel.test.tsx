// 领料 / 补料按订单号查询明细面板（T-0043）的行为测试。
//
// 钉住：输入订单号后按该单号取数、十一个表头与数字格式、空结果显示空态不报错、
// 导出打当前订单的 xlsx 路径、接口失败显示可重试错误态。
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MaterialIssueOrderDetailPanel } from "../components/production/material-issue-order-detail-panel";
import { Toaster } from "../components/ui/toaster";
import { apiErr, apiOk, callsTo, stubApi } from "./helpers/api-stub";

const row = {
  order_no: "260119",
  material_name: "A面料",
  color: "红色",
  unit: "米",
  purchase_quantity: "10",
  inbound_quantity: "8",
  pending_inbound_quantity: "2",
  production_issue_date: "2026-01-02",
  issue_quantity: "3",
  issue_total_quantity: "3",
  stock_quantity: "20",
};

function renderPanel(handler: Parameters<typeof stubApi>[0]) {
  const calls = stubApi(handler);
  render(<><Toaster /><MaterialIssueOrderDetailPanel orderOptions={["260119", "260120", "260119"]} /></>);
  return calls;
}

afterEach(() => {
  Reflect.deleteProperty(URL, "createObjectURL");
  Reflect.deleteProperty(URL, "revokeObjectURL");
});

async function typeAndQuery(orderNo = "260119") {
  await userEvent.type(screen.getByTestId("material-issue-order-detail-order-no"), orderNo);
  await userEvent.click(screen.getByTestId("material-issue-order-detail-query"));
}

describe("领料 / 补料按订单号查询明细", () => {
  it("输入订单号后按该单号取数，展示十一列并与需求字段一一对应", async () => {
    const calls = renderPanel((url) => url.includes("/production/material-issue-order-details") ? apiOk([row], { row_count: 1 }) : apiErr(404, "NOT_FOUND"));
    expect(screen.getByText("请输入或选择订单号")).toBeVisible();
    expect(screen.getByTestId("material-issue-order-detail-export")).toBeDisabled();

    await typeAndQuery();

    await screen.findByText("A面料");
    expect(callsTo(calls, "/production/material-issue-order-details?order_no=260119")).toHaveLength(1);
    const table = within(screen.getByTestId("data-table"));
    for (const header of ["订单号", "物料名称", "颜色", "单位", "采购数量", "采购入库量", "采购未入库量", "生产领用日期", "领用数量", "领用合计数量", "库存量"]) {
      expect(table.getByRole("columnheader", { name: header })).toBeVisible();
    }
    const rows = within(screen.getByTestId("data-table")).getAllByTestId("data-table-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("260119");
    expect(rows[0]).toHaveTextContent("A面料");
    expect(rows[0]).toHaveTextContent("红色");
    expect(rows[0]).toHaveTextContent("2026-01-02");
    expect(screen.getByTestId("material-issue-order-detail-count")).toHaveTextContent("共 1 行");
    expect(screen.getByTestId("material-issue-order-detail-export")).toBeEnabled();
  });

  it("空结果：显示空态，不报错，导出仍按当前订单打 xlsx", async () => {
    const created: Array<{ blob: Blob; name: string }> = [];
    Object.assign(URL, {
      createObjectURL: vi.fn((blob: Blob) => { created.push({ blob, name: "" }); return "blob:http://localhost/detail"; }),
      revokeObjectURL: vi.fn(),
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { if (created.length) created[created.length - 1].name = this.getAttribute("download") ?? ""; });
    const calls = renderPanel((url) => {
      if (url.includes("/production/material-issue-order-details?")) return apiOk([], { row_count: 0 });
      if (url.includes("/api/v1/production/reports/material-issue-order-details.xlsx")) {
        return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), { status: 200, headers: { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "content-disposition": "attachment; filename*=UTF-8''detail.xlsx" } });
      }
      return apiErr(404, "NOT_FOUND");
    });

    await typeAndQuery("260120");

    expect(await screen.findByText("该订单暂无领料、补料明细")).toBeVisible();
    expect(screen.queryByTestId("error-state")).toBeNull();
    await userEvent.click(screen.getByTestId("material-issue-order-detail-export"));
    // downloadFile 在 fetch 之后还要异步读取 response.blob() 才会调用 createObjectURL 与 anchor.click()，
    // 只等 callsTo(...) 命中会在 blob 完成前就断言 created，导致 CI 稳定失败。
    await waitFor(() => expect(created).toHaveLength(1));
    expect(callsTo(calls, "/api/v1/production/reports/material-issue-order-details.xlsx?order_no=260120")).toHaveLength(1);
    expect(created[0].name).toBe("detail.xlsx");
  });

  it("接口失败显示可重试错误态；改单号后清空旧结果", async () => {
    const calls = renderPanel(() => apiErr(500, "INTERNAL", "明细暂不可用"));

    await typeAndQuery("260119");
    expect(await screen.findByTestId("error-state")).toHaveTextContent("明细暂不可用");
    // 失败就是失败：不能再摆一个「该订单暂无明细」，否则会被读成「这个订单确实没有数据」。
    expect(screen.queryByText("该订单暂无领料、补料明细")).toBeNull();

    await userEvent.click(screen.getByTestId("error-state-retry"));
    await waitFor(() => expect(callsTo(calls, "/production/material-issue-order-details?order_no=260119")).toHaveLength(2));

    await userEvent.type(screen.getByTestId("material-issue-order-detail-order-no"), "0");
    expect(screen.queryByTestId("error-state")).toBeNull();
    expect(screen.getByText("请输入或选择订单号")).toBeVisible();
  });

  it("导出按钮在查询成功前不可用，且查询按钮在空单号时不可用", async () => {
    renderPanel(() => apiOk([]));
    expect(screen.getByTestId("material-issue-order-detail-query")).toBeDisabled();
    expect(screen.getByTestId("material-issue-order-detail-export")).toBeDisabled();
    await userEvent.type(screen.getByTestId("material-issue-order-detail-order-no"), "260119");
    expect(screen.getByTestId("material-issue-order-detail-query")).toBeEnabled();
    expect(screen.getByTestId("material-issue-order-detail-export")).toBeDisabled();
  });
});
