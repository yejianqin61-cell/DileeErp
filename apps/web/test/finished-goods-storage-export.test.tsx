// 成品储存情况导出：页面展示与导出同源，导出严格带当前订单号筛选与关键字。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import FinishedGoodsStoragePage from "../app/warehouse/finished-goods-storage/page";
import { Toaster } from "../components/ui/toaster";
import { apiErr, apiOk, callsTo, stubApi, type StubbedCall } from "./helpers/api-stub";

beforeEach(() => {
  Object.defineProperty(URL, "createObjectURL", { value: vi.fn(() => "blob:xlsx"), writable: true, configurable: true });
  Object.defineProperty(URL, "revokeObjectURL", { value: vi.fn(), writable: true, configurable: true });
});

const storageRow = (overrides: Record<string, string> = {}) => ({
  order_no: "SO-1",
  customer_name: "客户甲",
  product_name: "折叠伞",
  order_quantity: "100",
  unit: "把",
  inbound_quantity: "30",
  uninbound_quantity: "70",
  outbound_quantity: "10",
  stock_quantity: "20",
  ...overrides,
});
const rows = () => [
  storageRow(),
  storageRow({ order_no: "SO-2", customer_name: "客户乙", product_name: "直骨伞", order_quantity: "200", inbound_quantity: "60", uninbound_quantity: "140", outbound_quantity: "25", stock_quantity: "35" }),
];

function stubPageApi() {
  return stubApi((url, call: StubbedCall) => {
    if (url.includes("/finished-goods/storage-report/export.xlsx")) {
      return new Response("xlsx-bytes", {
        status: 200,
        headers: { "content-disposition": "attachment; filename*=UTF-8''%E6%88%90%E5%93%81%E5%82%A8%E5%AD%98%E6%83%85%E5%86%B5.xlsx" },
      });
    }
    if (url.includes("/finished-goods/storage-report")) return apiOk(rows(), { generated_at: "2026-12-18T02:03:04.000Z", row_count: 2 });
    if (url.includes("/inventory/balances")) return apiOk([]);
    if (url.includes("/finished-goods/")) return apiOk([]);
    return apiErr(404, "NOT_FOUND", `未打桩的请求：${call.method} ${url}`);
  });
}

async function renderPage() {
  const calls = stubPageApi();
  render(<><Toaster /><FinishedGoodsStoragePage /></>);
  await screen.findByTestId("finished-goods-storage-report");
  return calls;
}

describe("成品储存情况：页面展示与导出", () => {
  it("展示 9 列固定字段与汇总数字，数值列按去尾零显示", async () => {
    await renderPage();
    const panel = screen.getByTestId("finished-goods-storage-report");
    const headers = within(panel).getAllByRole("columnheader").map((header) => header.textContent);
    expect(headers).toEqual(["订单号", "客户名称", "产品名称", "订单数量", "单位", "已入库数量", "未入库数量", "已出库数量", "现存数量"]);
    expect(within(panel).getByText("客户甲")).toBeVisible();
    expect(within(panel).getByText("70")).toBeVisible();
    expect(within(panel).getByText("20")).toBeVisible();
  });

  it("导出 Excel：带当前订单号筛选与关键字，成功后提示已导出", async () => {
    const calls = await renderPage();
    await userEvent.type(screen.getByPlaceholderText("可选，留空看全部"), "SO-1");
    await userEvent.click(screen.getByRole("button", { name: "筛选" }));
    await waitFor(() => expect(calls.some((call) => call.url.includes("/finished-goods/storage-report?order_no=SO-1"))).toBe(true));
    await screen.findByText("客户甲");

    await userEvent.type(screen.getByTestId("finished-goods-search"), "折叠");
    await userEvent.click(screen.getByTestId("finished-goods-storage-export"));

    const exportCalls = () => calls.filter((call) => call.url.includes("/finished-goods/storage-report/export.xlsx"));
    await waitFor(() => expect(exportCalls()).toHaveLength(1));
    const exportCall = exportCalls()[0];
    expect(exportCall.method).toBe("GET");
    const query = new URLSearchParams(exportCall.url.split("?")[1] ?? "");
    expect(query.get("order_no")).toBe("SO-1");
    expect(query.get("keyword")).toBe("折叠");
    expect(await screen.findByText(/已导出 1 行成品储存情况/)).toBeVisible();
  });

  it("导出失败：展示服务端/网络错误提示，不误报成功", async () => {
    const calls = stubApi((url) => {
      if (url.includes("/finished-goods/storage-report/export.xlsx")) return apiErr(500, "INTERNAL", "导出服务暂不可用");
      if (url.includes("/finished-goods/storage-report")) return apiOk(rows(), { generated_at: "2026-12-18T02:03:04.000Z", row_count: 2 });
      return apiOk([]);
    });
    render(<><Toaster /><FinishedGoodsStoragePage /></>);
    await screen.findByTestId("finished-goods-storage-report");
    await userEvent.click(screen.getByTestId("finished-goods-storage-export"));
    expect(await screen.findByText("导出服务暂不可用")).toBeVisible();
    expect(calls.filter((call) => call.url.includes("/finished-goods/storage-report/export.xlsx"))).toHaveLength(1);
  });
});
