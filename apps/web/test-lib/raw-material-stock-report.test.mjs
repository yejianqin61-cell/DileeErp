import assert from "node:assert/strict";
import { test } from "node:test";
import {
  RAW_MATERIAL_STOCK_REPORT_COLUMNS,
  buildRawMaterialStockReportRows,
  filterRawMaterialStockReportRows,
  formatRawMaterialStockQuantity,
  rawMaterialStockReportExportUrl,
  rawMaterialStockReportFileName,
  rawMaterialStockReportQueryString,
} from "../lib/raw-material-stock-report.ts";

const materials = [
  { id: "m-1", materialCode: "M-001", name: "涤纶布", defaultUnitId: "u-1", specificationModel: "150D", color: "本白", remark: "主料" },
  { id: "m-2", materialCode: "M-002", name: "松紧带", defaultUnitId: "u-2", specificationModel: "5mm", color: "黑", remark: "" },
  { id: "m-3", materialCode: "M-003", name: "涤纶布", defaultUnitId: "u-1", specificationModel: "150D", color: "红", remark: "同款红色" },
  { id: "m-4", materialCode: "M-004", name: "纽扣", defaultUnitId: "u-2", specificationModel: "12mm", color: "金", remark: null },
];
const units = [{ id: "u-1", name: "米" }, { id: "u-2", name: "条" }];

test("报表列：8 列固定顺序、与需求字段一致、宽度合计 100%", () => {
  assert.deepEqual(RAW_MATERIAL_STOCK_REPORT_COLUMNS.map((column) => column.label), [
    "物料编码", "订单号", "名称", "规格型号", "颜色", "单位", "现存原料数量", "备注",
  ]);
  assert.deepEqual(RAW_MATERIAL_STOCK_REPORT_COLUMNS.map((column) => column.key), [
    "material_code", "order_no", "name", "specification_model", "color", "unit", "current_quantity", "remark",
  ]);
  const total = RAW_MATERIAL_STOCK_REPORT_COLUMNS.reduce((sum, column) => sum + Number(column.width.replace("%", "")), 0);
  assert.equal(total, 100);
});

test("行组装：按物料+颜色分行，现存=已过账+待入库，订单号合并，缺余额补 0 行", () => {
  const rows = buildRawMaterialStockReportRows({
    materials,
    units,
    balances: [
      { material_id: "m-1", unit_id: "u-1", quantity: "120.0000", order_nos: ["SO-2", "SO-1"] },
      { material_id: "m-2", unit_id: "u-2", quantity: "10.0000", order_no: "SO-3" },
      { material_id: "m-3", unit_id: "u-1", quantity: "5.0000", order_no: "SO-1" },
    ],
    pending: [
      { material_id: "m-1", unit_id: "u-1", quantity: "10" },
      { material_id: "m-2", unit_id: "u-2", quantity: "2" },
    ],
  });
  assert.deepEqual(rows, [
    { material_code: "M-001", order_no: "SO-1、SO-2", name: "涤纶布", specification_model: "150D", color: "本白", unit: "米", current_quantity: "130", remark: "主料" },
    { material_code: "M-002", order_no: "SO-3", name: "松紧带", specification_model: "5mm", color: "黑", unit: "条", current_quantity: "12", remark: "" },
    { material_code: "M-003", order_no: "SO-1", name: "涤纶布", specification_model: "150D", color: "红", unit: "米", current_quantity: "5", remark: "同款红色" },
    { material_code: "M-004", order_no: "", name: "纽扣", specification_model: "12mm", color: "金", unit: "条", current_quantity: "0", remark: "" },
  ]);
});

test("相同物料+颜色+单位的余额行会合并，不因多张订单拆成多行", () => {
  const rows = buildRawMaterialStockReportRows({
    materials: [materials[0]],
    units,
    balances: [
      { material_id: "m-1", unit_id: "u-1", quantity: "10", order_no: "SO-1" },
      { material_id: "m-1", unit_id: "u-1", quantity: "20.5", order_no: "SO-2" },
    ],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].current_quantity, "30.5");
  assert.equal(rows[0].order_no, "SO-1、SO-2");
});

test("筛选：关键词匹配可见列（含备注），订单号筛选匹配订单号列，多词 AND", () => {
  const rows = buildRawMaterialStockReportRows({
    materials,
    units,
    balances: [
      { material_id: "m-1", unit_id: "u-1", quantity: "120", order_no: "SO-1" },
      { material_id: "m-3", unit_id: "u-1", quantity: "5", order_no: "SO-2" },
    ],
  });
  assert.deepEqual(filterRawMaterialStockReportRows(rows, { keyword: "红" }).map((row) => row.material_code), ["M-003"]);
  assert.deepEqual(filterRawMaterialStockReportRows(rows, { keyword: "150D" }).map((row) => row.material_code), ["M-001", "M-003"]);
  assert.deepEqual(filterRawMaterialStockReportRows(rows, { keyword: "主料" }).map((row) => row.material_code), ["M-001"]);
  assert.deepEqual(filterRawMaterialStockReportRows(rows, { keyword: "涤纶 同款" }).map((row) => row.material_code), ["M-003"]);
  assert.deepEqual(filterRawMaterialStockReportRows(rows, { order_no: "SO-2" }).map((row) => row.material_code), ["M-003"]);
});

test("数量格式：去尾零、小数精确、负零归一、空值按 0", () => {
  assert.equal(formatRawMaterialStockQuantity("120.0000"), "120");
  assert.equal(formatRawMaterialStockQuantity("30.5000"), "30.5");
  assert.equal(formatRawMaterialStockQuantity("-0.0000"), "0");
  assert.equal(formatRawMaterialStockQuantity(""), "0");
  assert.equal(formatRawMaterialStockQuantity(0.1), "0.1");
});

test("查询串与文件名：空筛选不拼 ?；有筛选写当前筛选并带时间戳", () => {
  assert.equal(rawMaterialStockReportQueryString({}), "");
  assert.equal(rawMaterialStockReportQueryString({ keyword: " 涤纶 ", order_no: " SO-1 " }), `?${new URLSearchParams({ keyword: "涤纶", order_no: "SO-1" }).toString()}`);
  assert.equal(rawMaterialStockReportExportUrl({ keyword: "涤纶", order_no: "SO-1" }), `/api/v1/inventory/raw-material-stock-report/export.xlsx?keyword=${encodeURIComponent("涤纶")}&order_no=SO-1`);
  const at = new Date("2026-12-18T02:03:04.000Z");
  assert.equal(rawMaterialStockReportFileName({}, at), "物料库存情况明细表_全部_20261218100304.xlsx");
  assert.equal(rawMaterialStockReportFileName({ order_no: "SO-1" }, at), "物料库存情况明细表_当前筛选_SO-1_20261218100304.xlsx");
  assert.equal(rawMaterialStockReportFileName({ keyword: "涤纶" }, at), "物料库存情况明细表_当前筛选_20261218100304.xlsx");
});
