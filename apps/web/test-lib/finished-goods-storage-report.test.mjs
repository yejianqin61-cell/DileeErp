import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FINISHED_GOODS_STORAGE_COLUMNS,
  finishedGoodsStorageDataUrl,
  finishedGoodsStorageExportUrl,
  finishedGoodsStorageFileName,
  finishedGoodsStorageQueryString,
  formatFinishedGoodsStorageQuantity,
} from "../lib/finished-goods-storage-report.ts";

test("成品储存情况列：与共享契约同一份 9 列，顺序固定且宽度合计 100%", () => {
  assert.deepEqual(FINISHED_GOODS_STORAGE_COLUMNS.map((column) => column.label), [
    "订单号", "客户名称", "产品名称", "订单数量", "单位", "已入库数量", "未入库数量", "已出库数量", "现存数量",
  ]);
  assert.deepEqual(FINISHED_GOODS_STORAGE_COLUMNS.map((column) => column.key), [
    "order_no", "customer_name", "product_name", "order_quantity", "unit",
    "inbound_quantity", "uninbound_quantity", "outbound_quantity", "stock_quantity",
  ]);
  const total = FINISHED_GOODS_STORAGE_COLUMNS.reduce((sum, column) => sum + Number(column.width.replace("%", "")), 0);
  assert.equal(total, 100);
});

test("查询串与路径：空筛选不拼 ?；订单号与关键字都做编码；导出走 /api/v1", () => {
  assert.equal(finishedGoodsStorageQueryString({}), "");
  assert.equal(finishedGoodsStorageQueryString({ order_no: "  ", keyword: " " }), "");
  assert.equal(finishedGoodsStorageQueryString({ order_no: " SO-1 ", keyword: "黑色 折叠" }), `?${new URLSearchParams({ order_no: "SO-1", keyword: "黑色 折叠" }).toString()}`);
  assert.equal(finishedGoodsStorageDataUrl({ order_no: "SO-1" }), "/finished-goods/storage-report?order_no=SO-1");
  assert.equal(finishedGoodsStorageExportUrl({ order_no: "SO-1", keyword: "折叠" }), `/api/v1/finished-goods/storage-report/export.xlsx?order_no=SO-1&keyword=${encodeURIComponent("折叠")}`);
});

test("文件名含范围与导出时间：有筛选写当前筛选，无筛选写全部", () => {
  const at = new Date("2026-12-18T02:03:04.000Z");
  assert.equal(finishedGoodsStorageFileName({}, at), "成品储存情况_全部_20261218100304.xlsx");
  assert.equal(finishedGoodsStorageFileName({ order_no: "SO-1" }, at), "成品储存情况_当前筛选_SO-1_20261218100304.xlsx");
  assert.equal(finishedGoodsStorageFileName({ keyword: "折叠" }, at), "成品储存情况_当前筛选_20261218100304.xlsx");
});

test("数量显示：去尾零、负零归一、空值按 0", () => {
  assert.equal(formatFinishedGoodsStorageQuantity("100.0000"), "100");
  assert.equal(formatFinishedGoodsStorageQuantity("30.5000"), "30.5");
  assert.equal(formatFinishedGoodsStorageQuantity("-0.000"), "0");
  assert.equal(formatFinishedGoodsStorageQuantity("-3.5"), "-3.5");
  assert.equal(formatFinishedGoodsStorageQuantity(""), "0");
  assert.equal(formatFinishedGoodsStorageQuantity(null), "0");
});
