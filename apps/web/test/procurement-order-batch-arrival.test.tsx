// T-0039：采购单列表勾选多张单 → 一次性「到货通知入库」。
//
// 用户原话：「采购订单选择多个订单一次性到货通知入库」。
// 组件测试钉住界面这一层真正的回归点：
//   1. 只有「还有未到货数量、且待收明细单价 > 0」的单才给勾选框（已到完 / 0 价单不勾）；
//   2. 勾选后页头按钮可用，提交的是**勾选的那几张单** + 整批入库地点；
//   3. 成功后清空勾选并刷新列表。
import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import PurchaseOrdersPage from "../app/procurement/orders/page";
import { Toaster } from "../components/ui/toaster";
import { apiOk, callsTo, stubApi } from "./helpers/api-stub";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/procurement/orders",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
}));

const order = (overrides: Record<string, unknown> = {}) => ({
  id: "po-1",
  purchaseOrderNo: "PO-1",
  orderNo: "DL260001-1",
  status: "ordered",
  currency: "CNY",
  totalAmount: "20.0000",
  supplier: { name: "某某五金厂" },
  items: [{ id: "poi-1", materialId: "m-1", quantity: "10", unitPrice: "2", unit: { name: "个" }, receipts: [] }],
  createdAt: "2026-12-01T01:20:00Z",
  updatedAt: "2026-12-01T02:40:00Z",
  createdBy: "u-1",
  updatedBy: "u-1",
  ...overrides,
});

function renderPage(orders: unknown[]) {
  return stubApi((url) => {
    if (url.endsWith("/purchase-orders/warehouses")) return apiOk([{ code: "tongan", name: "同安仓" }, { code: "jinjiang", name: "晋江仓" }]);
    if (url.endsWith("/purchase-orders/batch-receipts")) return apiOk({ order_count: 2, receipt_count: 2, warehouse_code: "tongan", warehouse_name: "同安仓", skipped_purchase_order_nos: [] });
    if (url.endsWith("/purchase-orders")) return apiOk(orders);
    return apiOk([]);
  });
}

describe("采购单列表：多选一次性到货通知入库", () => {
  it("勾选两张单 → 页头按钮可用 → 提交勾选的 id 与整批入库地点 → 成功后清空选择", async () => {
    const calls = renderPage([
      order(),
      order({ id: "po-2", purchaseOrderNo: "PO-2", orderNo: "DL260001-2", items: [{ id: "poi-2", materialId: "m-2", quantity: "5", unitPrice: "3", receipts: [] }] }),
    ]);
    render(<><PurchaseOrdersPage /><Toaster /></>);
    await screen.findByText("PO-1");

    const batchButton = screen.getByTestId("order-batch-arrival");
    expect(batchButton).toBeDisabled();
    expect(screen.getByTestId("order-select-all")).not.toBeChecked();

    await userEvent.click(screen.getByTestId("order-select-PO-1"));
    await userEvent.click(screen.getByTestId("order-select-PO-2"));
    expect(screen.getByTestId("order-batch-selected-count")).toHaveTextContent("已选 2 张");
    expect(batchButton).not.toBeDisabled();

    await userEvent.click(batchButton);
    expect(await screen.findByTestId("action-dialog")).toBeVisible();
    await userEvent.click(screen.getByTestId("action-dialog-submit"));

    await waitFor(() => expect(callsTo(calls, "/purchase-orders/batch-receipts")).toHaveLength(1));
    const body = JSON.parse(String(callsTo(calls, "/purchase-orders/batch-receipts")[0].body));
    expect(body).toMatchObject({
      purchase_order_ids: ["po-1", "po-2"],
      warehouse_code: "tongan",
    });
    await waitFor(() => expect(screen.queryByTestId("order-batch-selected-count")).toBeNull());
  });

  it("已全部到货、0 价待收、到货已关闭的单都不给勾选框", async () => {
    renderPage([
      order(),
      order({
        id: "po-done",
        purchaseOrderNo: "PO-DONE",
        status: "arrived_complete",
        items: [{ id: "poi-done", materialId: "m-1", quantity: "10", unitPrice: "2", receipts: [{ id: "r-1", receiptNo: "GR-1", quantity: "10" }] }],
      }),
      order({ id: "po-price", purchaseOrderNo: "PO-PRICE", items: [{ id: "poi-price", materialId: "m-1", quantity: "10", unitPrice: "0", receipts: [] }] }),
      order({ id: "po-closed", purchaseOrderNo: "PO-CLOSED", extensionData: { arrival_closed: true } }),
    ]);
    render(<PurchaseOrdersPage />);
    await screen.findByText("PO-DONE");

    expect(screen.getByTestId("order-select-PO-1")).toBeTruthy();
    expect(screen.queryByTestId("order-select-PO-DONE")).toBeNull();
    expect(screen.queryByTestId("order-select-PO-PRICE")).toBeNull();
    expect(screen.queryByTestId("order-select-PO-CLOSED")).toBeNull();
  });
});
