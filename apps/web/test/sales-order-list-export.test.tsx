import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import SalesOrdersList from "../components/sales/sales-orders-list";
import { Toaster } from "../components/ui/toaster";
import { apiOk, stubApi } from "./helpers/api-stub";

const orderRow = (overrides: Record<string, unknown> = {}) => ({
  id: "order-1",
  orderNo: "DL260001",
  itemNo: "27621",
  productName: "三折伞",
  quantity: "100",
  unit: "支",
  status: "confirmed",
  customer: { id: "customer-1", name: "客户甲" },
  boms: [],
  createdAt: "2026-09-01T00:00:00.000Z",
  updatedAt: "2026-09-01T00:00:00.000Z",
  createdBy: "u-1",
  updatedBy: "u-1",
  ...overrides,
});

const orders = [orderRow(), orderRow({ id: "order-2", orderNo: "DL260002", productName: "直骨伞" })];

let anchors: Array<{ download: string; href: string }> = [];
function captureDownloads() {
  anchors = [];
  Object.assign(URL, {
    createObjectURL: vi.fn(() => `blob:http://localhost/${anchors.length + 1}`),
    revokeObjectURL: vi.fn(),
  });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    anchors.push({ download: this.getAttribute("download") ?? "", href: this.getAttribute("href") ?? "" });
  });
}

function stub() {
  return stubApi((url: string) => {
    if (url.includes("/sales-orders/export.xlsx")) {
      return new Response(new Uint8Array([0x50, 0x4b]), {
        status: 200,
        headers: {
          "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "content-disposition": "attachment; filename*=UTF-8''%E9%94%80%E5%94%AE%E5%8D%95.xlsx",
        },
      });
    }
    if (url.includes("/sales-orders?")) return apiOk(orders);
    return apiOk([]);
  });
}

async function open() {
  const calls = stub();
  render(<><SalesOrdersList /><Toaster /></>);
  await screen.findByTestId("page-sales-orders");
  await waitFor(() => expect(screen.getByText("DL260001")).toBeTruthy());
  return calls;
}

beforeEach(() => captureDownloads());
afterEach(() => {
  Reflect.deleteProperty(URL, "createObjectURL");
  Reflect.deleteProperty(URL, "revokeObjectURL");
  vi.restoreAllMocks();
});

describe("销售单列表导出", () => {
  it("提供「导出全部」与「勾选部分订单导出」，未勾选时后者不可点", async () => {
    await open();
    expect(screen.getByRole("button", { name: "导出全部" })).toBeEnabled();
    expect(screen.getByTestId("sales-order-export-selected")).toHaveTextContent("勾选部分订单导出");
    expect(screen.getByTestId("sales-order-export-selected")).toBeDisabled();
    expect(screen.getByTestId("sales-order-select-all")).toBeInTheDocument();
  });

  it("点「导出全部」：请求 /api/v1/sales-orders/export.xlsx（不带 ids）并下载 xlsx", async () => {
    const calls = await open();
    await userEvent.click(screen.getByTestId("sales-order-export-all"));
    await waitFor(() => expect(anchors).toHaveLength(1));
    const exports = calls.filter((call) => call.url.includes("/api/v1/sales-orders/export.xlsx"));
    const exportCall = exports[0];
    expect(exportCall?.method).toBe("GET");
    expect(exportCall?.url).toBe("/api/v1/sales-orders/export.xlsx");
    expect(anchors[0].download).toBe("销售单.xlsx");
    expect(await screen.findByText("已导出全部销售单")).toBeVisible();
  });

  it("勾选部分订单后导出：只把勾选的 id 发给后端，并显示已选数量与成功提示", async () => {
    const calls = await open();
    await userEvent.click(screen.getByTestId("sales-order-select-DL260002"));
    expect(screen.getByTestId("sales-order-selected-count")).toHaveTextContent("已选 1 张");
    expect(screen.getByTestId("sales-order-export-selected")).toBeEnabled();

    await userEvent.click(screen.getByTestId("sales-order-export-selected"));
    await waitFor(() => expect(anchors).toHaveLength(1));
    const exportCall = calls.filter((call) => call.url.includes("/api/v1/sales-orders/export.xlsx"))[0];
    expect(exportCall?.method).toBe("GET");
    expect(exportCall?.url).toContain("/api/v1/sales-orders/export.xlsx?ids=order-2");
    await waitFor(() => expect(screen.getAllByTestId("toast-item").some((item) => item.textContent?.includes("已导出 1 张销售单"))).toBe(true));
  });

  it("全选/清空：表头复选框勾选当前可见销售单，清空后按钮再次禁用", async () => {
    await open();
    await userEvent.click(screen.getByTestId("sales-order-select-all"));
    expect(screen.getByTestId("sales-order-selected-count")).toHaveTextContent("已选 2 张");
    await userEvent.click(screen.getByTestId("sales-order-selected-clear"));
    expect(screen.queryByTestId("sales-order-selected-count")).toBeNull();
    expect(screen.getByTestId("sales-order-export-selected")).toBeDisabled();
  });
});
