// 仓库 → 原料仓储情况：新增「物料库存情况明细表」行为测试。
//
// 钉住用户需求：
//   1) 报表字段固定 8 列：物料编码 / 订单号 / 名称 / 规格型号 / 颜色 / 单位 / 现存原料数量 / 备注；
//   2) 按物料 + 颜色分行，现存原料数量取实时库存（已过账 + 待入库未过账）；
//   3) 沿用页面筛选条件，导出 Excel 携带当前筛选。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import RawMaterialStoragePage from "../app/warehouse/raw-material-storage/page";
import { apiOk, stubApi, type StubbedCall } from "./helpers/api-stub";

const params = vi.hoisted(() => ({ current: new URLSearchParams() }));
vi.mock("next/navigation", () => ({ useSearchParams: () => params.current }));

beforeEach(() => {
  Object.defineProperty(URL, "createObjectURL", { value: vi.fn(() => "blob:xlsx"), writable: true, configurable: true });
  Object.defineProperty(URL, "revokeObjectURL", { value: vi.fn(), writable: true, configurable: true });
});

const materials = [
  { id: "m-1", materialCode: "M-001", name: "涤纶布", defaultUnitId: "u-1", specificationModel: "150D", color: "本白", remark: "主料" },
  { id: "m-2", materialCode: "M-002", name: "涤纶布", defaultUnitId: "u-1", specificationModel: "150D", color: "红", remark: "同款红色" },
  { id: "m-3", materialCode: "M-003", name: "松紧带", defaultUnitId: "u-2", specificationModel: "5mm", color: "黑", remark: null },
];
const units = [{ id: "u-1", name: "米" }, { id: "u-2", name: "条" }];
const balances = [
  { id: "b-1", material_id: "m-1", unit_id: "u-1", unit_name: "米", order_no: null, order_nos: ["SO-1", "SO-2"], quantity: "120.0000" },
  { id: "b-2", material_id: "m-2", unit_id: "u-1", unit_name: "米", order_no: "SO-3", order_nos: ["SO-3"], quantity: "5.0000" },
];
const inbounds = [
  { id: "ib-1", inboundNo: "IN-001", materialId: "m-1", unitId: "u-1", orderNo: "SO-1", purchase_order_no: "PO-1", receipt_no: "GR-1", batch_sequence: 1, quantity: "10.0000", status: "draft", inspection_status: "accepted", remark: "上午到货" },
  { id: "ib-2", inboundNo: "IN-002", materialId: "m-2", unitId: "u-1", orderNo: "SO-3", purchase_order_no: "PO-2", receipt_no: "GR-2", batch_sequence: 2, quantity: "100.0000", status: "posted", inspection_status: "accepted", remark: null },
];

function stubPage() {
  return stubApi((url, call: StubbedCall) => {
    if (url.includes("/inventory/raw-material-stock-report/export.xlsx")) {
      return new Response("xlsx-bytes", {
        status: 200,
        headers: { "content-disposition": "attachment; filename*=UTF-8''%E7%89%A9%E6%96%99%E5%BA%93%E5%AD%98%E6%83%85%E5%86%B5%E6%98%8E%E7%BB%86%E8%A1%A8.xlsx" },
      });
    }
    if (url.includes("/inventory/raw-material-balances")) return apiOk(balances);
    if (url.startsWith("/api/v1/materials")) return apiOk(materials);
    if (url.startsWith("/api/v1/units")) return apiOk(units);
    if (url.startsWith("/api/v1/incoming-inspections")) return apiOk([]);
    if (url.startsWith("/api/v1/raw-material-inbounds")) return apiOk(inbounds);
    return apiOk([]);
  });
}

async function open() {
  const calls = stubPage();
  render(<RawMaterialStoragePage />);
  await screen.findByTestId("page-warehouse-raw-material-storage");
  return calls;
}

const panel = () => {
  const section = screen.getByRole("heading", { name: "物料库存情况明细表" }).closest("section");
  if (!section) throw new Error("找不到物料库存情况明细表面板");
  return within(section as HTMLElement);
};

describe("原料仓储情况：物料库存情况明细表", () => {
  it("展示 8 个固定字段，并按物料+颜色分行（含待入库后的现存原料数量）", async () => {
    await open();
    const table = panel();
    expect(table.getAllByRole("columnheader").map((header) => header.textContent)).toEqual([
      "物料编码", "订单号", "名称", "规格型号", "颜色", "单位", "现存原料数量", "备注",
    ]);
    const rows = table.getAllByTestId("data-table-row");
    expect(rows.map((row) => row.textContent)).toEqual([
      "M-001SO-1、SO-2涤纶布150D本白米130主料",
      "M-002SO-3涤纶布150D红米5同款红色",
      "M-003-松紧带5mm黑条0-",
    ]);
  });

  it("沿用页面筛选条件：搜索与按订单号搜索同时收窄明细表，导出携带当前条件", async () => {
    const calls = await open();
    fireEvent.change(screen.getByTestId("raw-material-search"), { target: { value: "红" } });
    expect(panel().getAllByTestId("data-table-row")).toHaveLength(1);
    expect(panel().getByText("M-002")).toBeInTheDocument();
    expect(panel().getByText("筛选后 1 / 3 条")).toBeInTheDocument();

    fireEvent.change(screen.getByTestId("raw-material-order-search"), { target: { value: "SO-3" } });
    expect(panel().getAllByTestId("data-table-row")).toHaveLength(1);

    fireEvent.click(screen.getByTestId("raw-material-stock-report-export"));
    await waitFor(() => expect(calls.filter((call) => call.url.includes("/inventory/raw-material-stock-report/export.xlsx"))).toHaveLength(1));
    const exportCall = calls.find((call) => call.url.includes("/inventory/raw-material-stock-report/export.xlsx"))!;
    const query = new URLSearchParams(exportCall.url.split("?")[1] ?? "");
    expect(query.get("keyword")).toBe("红");
    expect(query.get("order_no")).toBe("SO-3");
    expect(await screen.findByText(/已导出 1 行物料库存情况明细表/)).toBeInTheDocument();
  });

  it("按订单号搜索也能命中多个订单合并展示的行", async () => {
    await open();
    fireEvent.change(screen.getByTestId("raw-material-order-search"), { target: { value: "SO-2" } });
    const rows = panel().getAllByTestId("data-table-row");
    expect(rows).toHaveLength(1);
    expect(within(rows[0]).getByText("M-001")).toBeInTheDocument();
  });
});
