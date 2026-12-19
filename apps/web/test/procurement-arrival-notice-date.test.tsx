// 工单 T-0053：采购到货登记新增「通知日期」，默认当天、可修改，并在列表和详情中展示保存。
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import PurchaseOrderDetailPage from "../app/procurement/orders/[id]/page";
import PurchaseOrdersPage from "../app/procurement/orders/page";
import InboundsPage from "../app/procurement/inbounds/page";
import { Toaster } from "../components/ui/toaster";
import { apiOk, callsTo, stubApi, type StubbedCall } from "./helpers/api-stub";
import { formatBeijingDate } from "../lib/audit-time";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
  useParams: () => ({ id: "po-1" }),
}));

const warehouses = [
  { code: "tongan", name: "同安仓" },
  { code: "jinjiang", name: "晋江仓" },
  { code: "daitan", name: "大田仓" },
];

function purchaseOrder({ withReceipt = false }: { withReceipt?: boolean } = {}) {
  const receipt = {
    id: "r-1",
    receiptNo: "GR-1",
    quantity: "1500",
    status: "received",
    receivedDate: "2026-11-18T00:00:00.000Z",
    batchSequence: 1,
    noticeDate: "2026-11-03",
    extensionData: { over_receipt: false, warehouse_code: "daitan", warehouse_name: "大田仓", notice_date: "2026-11-03" },
    warehouseCode: "daitan",
    warehouseName: "大田仓",
    inspections: [{ id: "i-1", status: "pending", inspectedQuantity: "0", acceptedQuantity: "0", conditionalQuantity: "0", rejectedQuantity: "0" }],
    rawMaterialInbounds: [],
  };
  return {
    id: "po-1",
    purchaseOrderNo: "CG20261118",
    orderNo: "DL260181",
    status: withReceipt ? "arrived_complete" : "ordered",
    currency: "CNY",
    totalAmount: "3000.0000",
    extensionData: {},
    supplier: { name: "绍兴伞布厂" },
    items: [{
      id: "item-1",
      materialId: "m-1",
      unitId: "u-1",
      quantity: "1500",
      material: { materialCode: "M-01", name: "伞布" },
      unit: { name: "码" },
      supplier: { name: "绍兴伞布厂" },
      receipts: withReceipt ? [receipt] : [],
    }],
  };
}

function stubOrderPage(order: ReturnType<typeof purchaseOrder>) {
  return stubApi((url) => {
    if (url.endsWith("/purchase-orders/warehouses")) return apiOk(warehouses);
    if (url.endsWith("/purchase-orders/po-1")) return apiOk(order);
    return apiOk([]);
  });
}

const postReceiptCalls = (calls: StubbedCall[]) => calls.filter((call) => call.method === "POST" && call.url.endsWith("/purchase-orders/po-1/items/item-1/receipts"));
const patchReceiptCalls = (calls: StubbedCall[]) => calls.filter((call) => call.method === "PATCH" && call.url.endsWith("/purchase-orders/receipts/r-1"));

describe("采购到货登记：通知日期", () => {
  it("登记到货弹窗通知日期默认当天、可修改，提交随到货一起保存", async () => {
    const calls = stubOrderPage(purchaseOrder());
    render(<><PurchaseOrderDetailPage /><Toaster /></>);

    await screen.findByTestId("page-procurement-orders-detail");
    await userEvent.click(screen.getByRole("button", { name: "登记下一批到货" }));
    const noticeDate = await screen.findByTestId<HTMLInputElement>("action-field-notice_date");
    expect(noticeDate).toHaveValue(formatBeijingDate(new Date()));
    await userEvent.clear(noticeDate);
    await userEvent.type(noticeDate, "2026-01-02");
    await userEvent.click(screen.getByTestId("action-dialog-submit"));

    await waitFor(() => expect(postReceiptCalls(calls)).toHaveLength(1));
    expect(JSON.parse(String(postReceiptCalls(calls)[0].body))).toMatchObject({ notice_date: "2026-01-02" });
  });

  it("采购单详情列表展示已保存的通知日期；编辑弹窗回填并可修改", async () => {
    const calls = stubOrderPage(purchaseOrder({ withReceipt: true }));
    render(<><PurchaseOrderDetailPage /><Toaster /></>);

    await screen.findByTestId("page-procurement-orders-detail");
    const table = await screen.findByRole("table");
    expect(within(table).getByText("通知日期")).toBeVisible();
    expect(within(table).getByText("2026-11-03")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "编辑到货" }));
    const noticeDate = screen.getByTestId<HTMLInputElement>("action-field-notice_date");
    expect(noticeDate).toHaveValue("2026-11-03");
    await userEvent.clear(noticeDate);
    await userEvent.type(noticeDate, "2026-11-05");
    await userEvent.type(screen.getByTestId("action-field-reason"), "更正通知日期");
    await userEvent.click(screen.getByTestId("action-dialog-submit"));

    await waitFor(() => expect(patchReceiptCalls(calls)).toHaveLength(1));
    expect(JSON.parse(String(patchReceiptCalls(calls)[0].body))).toMatchObject({ notice_date: "2026-11-05" });
  });

  it("采购单列表批量到货通知入库：通知日期默认当天可改并随批量请求提交", async () => {
    const calls = stubApi((url) => {
      if (url.endsWith("/purchase-orders/warehouses")) return apiOk(warehouses);
      if (url.endsWith("/purchase-orders/batch-receipts")) return apiOk({ order_count: 1, receipt_count: 1, warehouse_code: "tongan", warehouse_name: "同安仓", skipped_purchase_order_nos: [] });
      if (url.endsWith("/purchase-orders")) return apiOk([{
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
      }]);
      return apiOk([]);
    });
    render(<><PurchaseOrdersPage /><Toaster /></>);
    await screen.findByText("PO-1");
    await userEvent.click(screen.getByTestId("order-select-PO-1"));
    await userEvent.click(screen.getByTestId("order-batch-arrival"));

    const noticeDate = await screen.findByTestId<HTMLInputElement>("action-field-notice_date");
    expect(noticeDate).toHaveValue(formatBeijingDate(new Date()));
    await userEvent.clear(noticeDate);
    await userEvent.type(noticeDate, "2026-01-04");
    await userEvent.click(screen.getByTestId("action-dialog-submit"));

    await waitFor(() => expect(callsTo(calls, "/purchase-orders/batch-receipts")).toHaveLength(1));
    expect(JSON.parse(String(callsTo(calls, "/purchase-orders/batch-receipts")[0].body))).toMatchObject({ notice_date: "2026-01-04" });
  });

  it("采购原料入库列表与双击详情都展示通知日期", async () => {
    const inbound = {
      id: "ib-1", inboundNo: "IN-001", orderNo: "SO-1", quantity: "100.0000", status: "posted", inventoryCategory: "raw_material",
      remark: "第一批到货", purchase_order_no: "PO-1", receipt_no: "GR-1", notice_date: "2026-11-03",
      batch_sequence: 1, inspection_status: "accepted", material_code: "M-001", material_name: "涤纶布",
      material_specification: "150D", material_color: "本白", unit_name: "米", supplier_name: "苏州织造一厂",
      inspection_no: "QCS-1", inspected_quantity: "100.0000", created_by_name: "张三", updated_by_name: "李四",
      createdAt: "2026-11-04T06:00:00.000Z", updatedAt: "2026-11-04T06:10:00.000Z",
      payableSources: [], inventoryFacts: [],
    };
    stubApi((url) => {
      if (url.endsWith("/payable-sources")) return apiOk([]);
      if (url.includes("/finance/payable-entries")) return apiOk([]);
      if (url.endsWith("/raw-material-inbounds")) return apiOk([inbound]);
      return apiOk([]);
    });
    render(<><InboundsPage /><Toaster /></>);
    const row = await screen.findByText("IN-001");
    expect(within(row.closest("tr")!).getByText("2026-11-03")).toBeVisible();
    fireEvent.doubleClick(row);
    const dialog = await screen.findByTestId("raw-material-inbound-detail");
    expect(within(dialog).getByText("通知日期")).toBeVisible();
    expect(within(dialog).getByText("2026-11-03")).toBeVisible();
  });
});
