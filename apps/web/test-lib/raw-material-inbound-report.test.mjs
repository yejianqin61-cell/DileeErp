import assert from "node:assert/strict";
import { test } from "node:test";
import {
  RAW_MATERIAL_INBOUND_REPORT_COLUMNS,
  buildRawMaterialInboundReportRows,
  filterRawMaterialInboundReportRows,
  formatRawMaterialInboundReportQuantity,
  rawMaterialInboundReportDataUrl,
  rawMaterialInboundReportExportUrl,
  rawMaterialInboundReportFileName,
  rawMaterialInboundReportQueryString,
} from "../lib/raw-material-inbound-report.ts";

const source = (overrides = {}) => ({
  order_no: "SO-1",
  customer_name: "客户甲",
  supplier_name: "苏州织造一厂",
  inbound_no: "IN-001",
  warehouse_name: "同安仓",
  material_name: "涤纶布",
  specification_model: "150D",
  color: "本白",
  unit: "米",
  purchase_quantity: "15.0000",
  inbound_time: new Date("2026-12-18T02:03:04.000Z"),
  inbound_quantity: "6.0000",
  ...overrides,
});

test("报表列：13 列固定顺序、字段与需求一致、宽度合计 100%", () => {
  assert.deepEqual(RAW_MATERIAL_INBOUND_REPORT_COLUMNS.map((column) => column.label), [
    "订单号", "客户名称", "供应商", "入库单号", "仓库名称", "物料名称", "规格型号",
    "颜色", "单位", "采购数量", "入库时间", "入库数量", "未入库数量",
  ]);
  assert.deepEqual(RAW_MATERIAL_INBOUND_REPORT_COLUMNS.map((column) => column.key), [
    "order_no", "customer_name", "supplier_name", "inbound_no", "warehouse_name",
    "material_name", "specification_model", "color", "unit", "purchase_quantity",
    "inbound_date", "inbound_quantity", "uninbound_quantity",
  ]);
  assert.deepEqual(
    RAW_MATERIAL_INBOUND_REPORT_COLUMNS.filter((column) => column.numeric).map((column) => column.label),
    ["采购数量", "入库数量", "未入库数量"],
  );
  const total = RAW_MATERIAL_INBOUND_REPORT_COLUMNS.reduce((sum, column) => sum + Number(column.width.replace("%", "")), 0);
  assert.equal(total, 100);
});

test("行组装：多次入库逐笔分行不汇总，颜色分行，未入库=采购-该订单物料总入库，入库时间只取北京时间日期", () => {
  const rows = buildRawMaterialInboundReportRows([
    source(),
    source({ inbound_no: "IN-002", inbound_time: new Date("2026-12-18T17:00:00.000Z"), inbound_quantity: "4.0000" }),
    source({ inbound_no: "IN-003", material_name: "松紧带", color: "黑", unit: "条", purchase_quantity: "8", inbound_quantity: "9" }),
  ]);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((row) => [row.inbound_no, row.color, row.purchase_quantity, row.inbound_date, row.inbound_quantity, row.uninbound_quantity]), [
    ["IN-003", "黑", "8", "2026-12-18", "9", "-1"],
    ["IN-001", "本白", "15", "2026-12-18", "6", "5"],
    ["IN-002", "本白", "15", "2026-12-19", "4", "5"],
  ]);
  assert.ok(rows.every((row) => /^\d{4}-\d{2}-\d{2}$/.test(row.inbound_date)));
});

test("筛选：每个字段按子串匹配，入库时间按起止日期含两端", () => {
  const rows = buildRawMaterialInboundReportRows([
    source(),
    source({ order_no: "SO-2", customer_name: "客户乙", supplier_name: "晋江织造厂", inbound_no: "IN-002", warehouse_name: "晋江仓", material_name: "松紧带", color: "黑", inbound_time: new Date("2026-12-20T02:00:00.000Z") }),
    source({ order_no: "SO-3", customer_name: "客户丙", supplier_name: "苏州织造一厂", inbound_no: "IN-003", warehouse_name: "大田仓", material_name: "涤纶布", color: "红", inbound_time: new Date("2026-12-21T02:00:00.000Z") }),
  ]);
  assert.deepEqual(filterRawMaterialInboundReportRows(rows, { order_no: "SO-2" }).map((row) => row.inbound_no), ["IN-002"]);
  assert.deepEqual(filterRawMaterialInboundReportRows(rows, { customer_name: "客户丙" }).map((row) => row.inbound_no), ["IN-003"]);
  assert.deepEqual(filterRawMaterialInboundReportRows(rows, { supplier_name: "苏州" }).map((row) => row.inbound_no), ["IN-001", "IN-003"]);
  assert.deepEqual(filterRawMaterialInboundReportRows(rows, { inbound_no: "IN-002" }).map((row) => row.inbound_no), ["IN-002"]);
  assert.deepEqual(filterRawMaterialInboundReportRows(rows, { warehouse_name: "大田" }).map((row) => row.inbound_no), ["IN-003"]);
  assert.deepEqual(filterRawMaterialInboundReportRows(rows, { material_name: "松紧" }).map((row) => row.inbound_no), ["IN-002"]);
  assert.deepEqual(filterRawMaterialInboundReportRows(rows, { color: "红" }).map((row) => row.inbound_no), ["IN-003"]);
  assert.deepEqual(filterRawMaterialInboundReportRows(rows, { inbound_date_from: "2026-12-20", inbound_date_to: "2026-12-21" }).map((row) => row.inbound_no), ["IN-002", "IN-003"]);
  assert.deepEqual(filterRawMaterialInboundReportRows(rows, { inbound_date_from: "2026-12-20", inbound_date_to: "2026-12-20" }).map((row) => row.inbound_no), ["IN-002"]);
});

test("数量格式：去尾零、小数精确、负零归一、空值按 0", () => {
  assert.equal(formatRawMaterialInboundReportQuantity("120.0000"), "120");
  assert.equal(formatRawMaterialInboundReportQuantity("-0.0000"), "0");
  assert.equal(formatRawMaterialInboundReportQuantity("0.5000"), "0.5");
  assert.equal(formatRawMaterialInboundReportQuantity(""), "0");
});

test("查询串与文件名：所有筛选字段都编码，空筛选不拼 ?，导出走 /api/v1", () => {
  assert.equal(rawMaterialInboundReportQueryString({}), "");
  const query = rawMaterialInboundReportQueryString({
    order_no: " SO-1 ", customer_name: "客户甲", supplier_name: "苏州", inbound_no: "IN-001",
    warehouse_name: "同安仓", material_name: "涤纶布", color: "本白", inbound_date_from: "2026-12-18", inbound_date_to: "2026-12-19",
  });
  const params = new URLSearchParams(query.slice(1));
  assert.equal(params.get("order_no"), "SO-1");
  assert.equal(params.get("customer_name"), "客户甲");
  assert.equal(params.get("supplier_name"), "苏州");
  assert.equal(params.get("inbound_no"), "IN-001");
  assert.equal(params.get("warehouse_name"), "同安仓");
  assert.equal(params.get("material_name"), "涤纶布");
  assert.equal(params.get("color"), "本白");
  assert.equal(params.get("inbound_date_from"), "2026-12-18");
  assert.equal(params.get("inbound_date_to"), "2026-12-19");
  assert.equal(rawMaterialInboundReportDataUrl({ order_no: "SO-1" }), "/inventory/raw-material-inbound-report?order_no=SO-1");
  assert.equal(rawMaterialInboundReportExportUrl({ order_no: "SO-1", color: "红" }), `/api/v1/inventory/raw-material-inbound-report/export.xlsx?order_no=SO-1&color=${encodeURIComponent("红")}`);
  const at = new Date("2026-12-18T02:03:04.000Z");
  assert.equal(rawMaterialInboundReportFileName({}, at), "原料入库单明细表_全部_20261218100304.xlsx");
  assert.equal(rawMaterialInboundReportFileName({ order_no: "SO-1" }, at), "原料入库单明细表_当前筛选_SO-1_20261218100304.xlsx");
  assert.equal(rawMaterialInboundReportFileName({ color: "红" }, at), "原料入库单明细表_当前筛选_20261218100304.xlsx");
});
