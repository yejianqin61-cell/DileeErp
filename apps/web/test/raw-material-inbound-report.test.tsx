// 仓库 → 原料仓储情况：新增「原料入库单明细表」行为测试。
//
// 钉住用户需求：
//   1) 报表字段固定 13 列且顺序固定；
//   2) 同一订单、同一物料、同一颜色多次入库逐笔分行，不汇总；入库时间只显示日期；
//   3) 支持按订单号 / 客户名称 / 供应商 / 入库单号 / 仓库名称 / 物料名称 / 颜色 / 入库时间筛选；
//   4) 导出携带当前筛选条件，导出范围与页面一致。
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
];
const units = [{ id: "u-1", name: "米" }];
const inbounds = [
  { id: "ib-1", inboundNo: "IN-001", materialId: "m-1", unitId: "u-1", orderNo: "SO-1", purchase_order_no: "PO-1", receipt_no: "GR-1", batch_sequence: 1, quantity: "6.0000", status: "posted", inspection_status: "accepted", remark: null },
];
const reportRows = [
  { order_no: "SO-1", customer_name: "客户甲", supplier_name: "苏州织造一厂", inbound_no: "IN-001", warehouse_name: "同安仓", material_name: "涤纶布", specification_model: "150D", color: "本白", unit: "米", purchase_quantity: "15", inbound_date: "2026-12-18", inbound_quantity: "6", uninbound_quantity: "5" },
  { order_no: "SO-1", customer_name: "客户甲", supplier_name: "苏州织造一厂", inbound_no: "IN-002", warehouse_name: "同安仓", material_name: "涤纶布", specification_model: "150D", color: "本白", unit: "米", purchase_quantity: "15", inbound_date: "2026-12-19", inbound_quantity: "4", uninbound_quantity: "5" },
  { order_no: "SO-2", customer_name: "客户乙", supplier_name: "晋江织造厂", inbound_no: "IN-003", warehouse_name: "晋江仓", material_name: "松紧带", specification_model: "5mm", color: "黑", unit: "条", purchase_quantity: "8", inbound_date: "2026-12-20", inbound_quantity: "8", uninbound_quantity: "0" },
  { order_no: "SO-3", customer_name: "客户丙", supplier_name: "苏州织造一厂", inbound_no: "IN-004", warehouse_name: "大田仓", material_name: "涤纶布", specification_model: "150D", color: "红", unit: "米", purchase_quantity: "8", inbound_date: "2026-12-21", inbound_quantity: "3", uninbound_quantity: "5" },
];

function stubPage() {
  return stubApi((url) => {
    if (url.includes("/inventory/raw-material-inbound-report/export.xlsx")) {
      return new Response("xlsx-bytes", {
        status: 200,
        headers: { "content-disposition": "attachment; filename*=UTF-8''%E5%8E%9F%E6%96%99%E5%85%A5%E5%BA%93%E5%8D%95%E6%98%8E%E7%BB%86%E8%A1%A8.xlsx" },
      });
    }
    if (url.includes("/inventory/raw-material-inbound-report")) return apiOk(reportRows);
    if (url.includes("/inventory/raw-material-balances")) return apiOk([]);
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
  const section = screen.getByRole("heading", { name: "原料入库单明细表" }).closest("section");
  if (!section) throw new Error("找不到原料入库单明细表面板");
  return within(section as HTMLElement);
};

const setFilter = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });

describe("原料仓储情况：原料入库单明细表", () => {
  it("展示 13 个固定字段，多次入库逐笔分行不汇总、颜色分行、入库时间只显示日期", async () => {
    await open();
    const table = panel();
    expect(table.getAllByRole("columnheader").map((header) => header.textContent)).toEqual([
      "订单号", "客户名称", "供应商", "入库单号", "仓库名称", "物料名称", "规格型号",
      "颜色", "单位", "采购数量", "入库时间", "入库数量", "未入库数量",
    ]);
    const rows = table.getAllByTestId("data-table-row");
    expect(rows).toHaveLength(4);
    expect(rows.map((row) => row.textContent)).toEqual([
      "SO-1客户甲苏州织造一厂IN-001同安仓涤纶布150D本白米152026-12-1865",
      "SO-1客户甲苏州织造一厂IN-002同安仓涤纶布150D本白米152026-12-1945",
      "SO-2客户乙晋江织造厂IN-003晋江仓松紧带5mm黑条82026-12-2080",
      "SO-3客户丙苏州织造一厂IN-004大田仓涤纶布150D红米82026-12-2135",
    ]);
    // 入库时间列是纯日期，不带时分
    expect(rows[0]).toHaveTextContent("2026-12-18");
    expect(rows[0].textContent).not.toMatch(/2026-12-18\s*\d{2}:\d{2}/);
  });

  it("支持按订单号、客户名称、供应商、入库单号、仓库名称、物料名称、颜色、入库时间筛选", async () => {
    await open();
    const cases: Array<[string, string, number]> = [
      ["inbound-report-filter-order-no", "SO-1", 2],
      ["inbound-report-filter-customer", "客户乙", 1],
      ["inbound-report-filter-supplier", "苏州", 3],
      ["inbound-report-filter-inbound-no", "IN-004", 1],
      ["inbound-report-filter-warehouse", "大田", 1],
      ["inbound-report-filter-material", "松紧", 1],
      ["inbound-report-filter-color", "红", 1],
      ["inbound-report-filter-date-from", "2026-12-20", 2],
      ["inbound-report-filter-date-to", "2026-12-19", 2],
    ];
    for (const [testId, value, expected] of cases) {
      setFilter(testId, value);
      expect(panel().getAllByTestId("data-table-row"), `${testId}=${value}`).toHaveLength(expected);
      expect(panel().getByText(`筛选后 ${expected} / 4 条`)).toBeInTheDocument();
      fireEvent.click(panel().getByRole("button", { name: "清除筛选" }));
      expect(panel().getAllByTestId("data-table-row")).toHaveLength(4);
    }
  });

  it("导出 Excel 携带当前筛选条件，导出范围与页面一致", async () => {
    const calls = await open();
    setFilter("inbound-report-filter-order-no", "SO-1");
    setFilter("inbound-report-filter-color", "本白");
    setFilter("inbound-report-filter-date-from", "2026-12-19");
    expect(panel().getAllByTestId("data-table-row")).toHaveLength(1);
    // 筛选只剩 IN-002（本行入库 4），未入库仍是采购 15 − 该订单物料总入库 10 = 5。
    expect(panel().getAllByTestId("data-table-row")[0]).toHaveTextContent("152026-12-1945");
    expect(panel().getByText("筛选后 1 / 4 条")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("raw-material-inbound-report-export"));
    await waitFor(() => expect(calls.filter((call) => call.url.includes("/inventory/raw-material-inbound-report/export.xlsx"))).toHaveLength(1));
    const exportCall = calls.find((call) => call.url.includes("/inventory/raw-material-inbound-report/export.xlsx"))!;
    const query = new URLSearchParams(exportCall.url.split("?")[1] ?? "");
    expect(query.get("order_no")).toBe("SO-1");
    expect(query.get("color")).toBe("本白");
    expect(query.get("inbound_date_from")).toBe("2026-12-19");
    expect(query.get("customer_name")).toBeNull();
    expect(await screen.findByText(/已导出 1 行原料入库单明细表/)).toBeInTheDocument();
  });

  it("取数失败时显示错误态而不是「暂无明细」", async () => {
    const { apiErr } = await import("./helpers/api-stub");
    stubApi((url) => {
      if (url.includes("/inventory/raw-material-inbound-report")) return apiErr(500, "INTERNAL_ERROR", "服务异常");
      if (url.includes("/inventory/raw-material-balances")) return apiOk([]);
      if (url.startsWith("/api/v1/materials")) return apiOk(materials);
      if (url.startsWith("/api/v1/units")) return apiOk(units);
      if (url.startsWith("/api/v1/incoming-inspections")) return apiOk([]);
      if (url.startsWith("/api/v1/raw-material-inbounds")) return apiOk(inbounds);
      return apiOk([]);
    });
    render(<RawMaterialStoragePage />);
    await screen.findByTestId("page-warehouse-raw-material-storage");
    expect(panel().getByText(/原料入库单明细表没取到：服务异常/)).toBeInTheDocument();
    expect(panel().queryByText("暂无原料入库单明细")).toBeNull();
  });
});
