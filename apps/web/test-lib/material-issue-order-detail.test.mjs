// 领料 / 补料按订单号查询明细的纯函数测试（node --test）。
//
// 钉住：十一列的名称/顺序/宽度、字段名与接口契约、两条 URL、
// 数量去尾零与负零、负值判断、空文本显示，以及三条业务口径说明。
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MATERIAL_ISSUE_ORDER_DETAIL_COLUMNS,
  MATERIAL_ISSUE_ORDER_DETAIL_NOTES,
  displayMaterialIssueText,
  formatMaterialIssueQuantity,
  isNegativeMaterialIssueQuantity,
  materialIssueOrderDetailDataUrl,
  materialIssueOrderDetailExportUrl,
  materialIssueOrderDetailQueryString,
} from "../lib/material-issue-order-detail.ts";

const CONTRACT_FIELDS = [
  "order_no", "material_name", "color", "unit",
  "purchase_quantity", "inbound_quantity", "pending_inbound_quantity",
  "production_issue_date", "issue_quantity", "issue_total_quantity", "stock_quantity",
];

test("十一列：列名、顺序与字段名逐项对应需求", () => {
  assert.deepEqual(MATERIAL_ISSUE_ORDER_DETAIL_COLUMNS.map((column) => column.label), [
    "订单号", "物料名称", "颜色", "单位", "采购数量", "采购入库量", "采购未入库量",
    "生产领用日期", "领用数量", "领用合计数量", "库存量",
  ]);
  assert.deepEqual(MATERIAL_ISSUE_ORDER_DETAIL_COLUMNS.map((column) => column.key), CONTRACT_FIELDS);
});

test("十一列宽度合计正好 100%（DataTable 固定布局，缺宽度会被其余列均分）", () => {
  const widths = MATERIAL_ISSUE_ORDER_DETAIL_COLUMNS.map((column) => Number(column.width.replace("%", "")));
  assert.equal(widths.reduce((sum, width) => sum + width, 0), 100);
  for (const column of MATERIAL_ISSUE_ORDER_DETAIL_COLUMNS) assert.match(column.width, /^\d+(\.\d+)?%$/);
});

test("数字列：七个数量列；只有未入库量与库存量允许为负并标红", () => {
  const numeric = MATERIAL_ISSUE_ORDER_DETAIL_COLUMNS.filter((column) => column.numeric).map((column) => column.label);
  assert.deepEqual(numeric, ["采购数量", "采购入库量", "采购未入库量", "领用数量", "领用合计数量", "库存量"]);
  const alert = MATERIAL_ISSUE_ORDER_DETAIL_COLUMNS.filter((column) => column.negativeIsAlert).map((column) => column.label);
  assert.deepEqual(alert, ["采购未入库量", "库存量"]);
});

test("查询串与两条接口路径：空白单号不拼 `?`，中文/特殊字符要编码", () => {
  assert.equal(materialIssueOrderDetailQueryString(""), "");
  assert.equal(materialIssueOrderDetailQueryString("   "), "");
  assert.equal(materialIssueOrderDetailQueryString(" 260119 "), "?order_no=260119");
  assert.equal(materialIssueOrderDetailQueryString("SO-1&2"), `?${new URLSearchParams({ order_no: "SO-1&2" }).toString()}`);
  assert.equal(materialIssueOrderDetailDataUrl("260119"), "/production/material-issue-order-details?order_no=260119");
  assert.equal(materialIssueOrderDetailExportUrl("260119"), "/api/v1/production/reports/material-issue-order-details.xlsx?order_no=260119");
  assert.equal(materialIssueOrderDetailExportUrl(""), "/api/v1/production/reports/material-issue-order-details.xlsx");
});

test("数量显示：去尾零、前导零归一、`-0` 显示 0、空值显示 `-`", () => {
  assert.equal(formatMaterialIssueQuantity("4700.0000"), "4700");
  assert.equal(formatMaterialIssueQuantity("0.5000"), "0.5");
  assert.equal(formatMaterialIssueQuantity("002.100"), "2.1");
  assert.equal(formatMaterialIssueQuantity("-0.000"), "0");
  assert.equal(formatMaterialIssueQuantity("-3.5"), "-3.5");
  assert.equal(formatMaterialIssueQuantity(""), "-");
  assert.equal(formatMaterialIssueQuantity(null), "-");
  assert.equal(formatMaterialIssueQuantity(12.3), "12.3");
});

test("负值判断按数值：`-0` 不算负；空文本显示 `-`", () => {
  assert.equal(isNegativeMaterialIssueQuantity("-0.5"), true);
  assert.equal(isNegativeMaterialIssueQuantity("-0"), false);
  assert.equal(isNegativeMaterialIssueQuantity("0"), false);
  assert.equal(displayMaterialIssueText("黑色"), "黑色");
  assert.equal(displayMaterialIssueText(""), "-");
  assert.equal(displayMaterialIssueText(null), "-");
});

test("口径说明三条：颜色分行、未入库公式、领用合计按全部日期累计且库存不按订单拆账", () => {
  assert.equal(MATERIAL_ISSUE_ORDER_DETAIL_NOTES.length, 3);
  assert.match(MATERIAL_ISSUE_ORDER_DETAIL_NOTES[0], /颜色/);
  assert.match(MATERIAL_ISSUE_ORDER_DETAIL_NOTES[1], /采购未入库量＝采购数量−采购入库量/);
  assert.match(MATERIAL_ISSUE_ORDER_DETAIL_NOTES[2], /领用合计数量/);
  assert.match(MATERIAL_ISSUE_ORDER_DETAIL_NOTES[2], /全部生产领用日期/);
  assert.match(MATERIAL_ISSUE_ORDER_DETAIL_NOTES[2], /不是截至当天/);
  assert.match(MATERIAL_ISSUE_ORDER_DETAIL_NOTES[2], /不按订单拆账/);
});
