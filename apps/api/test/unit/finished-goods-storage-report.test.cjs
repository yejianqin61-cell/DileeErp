const assert = require("node:assert/strict");
const { test } = require("node:test");
const ExcelJS = require("exceljs");
const { Prisma } = require("@prisma/client");
require("reflect-metadata");

const {
  FINISHED_GOODS_STORAGE_COLUMNS,
  FINISHED_GOODS_STORAGE_SHEET_NAME,
  finishedGoodsStorageFileName,
} = require("@dilee/shared");
const { buildFinishedGoodsStorageRows } = require("../../dist/modules/warehouse/finished-goods-storage-report.domain.js");
const { FinishedGoodsStorageReportService } = require("../../dist/modules/warehouse/finished-goods-storage-report.service.js");
const { FinishedGoodsStorageExportService } = require("../../dist/modules/warehouse/finished-goods-storage-export.service.js");
const { FinishedGoodsInventoryController, FinishedGoodsStorageQueryDto } = require("../../dist/modules/warehouse/finished-goods-inventory.controller.js");

const dec = (value) => new Prisma.Decimal(value);

const order = (overrides = {}) => ({
  orderNo: "SO-1",
  customerName: "客户甲",
  productName: "折叠伞",
  productSpecification: "黑色",
  orderQuantity: "100",
  unit: "把",
  deletedAt: null,
  updatedAt: new Date("2026-12-01T00:00:00.000Z"),
  ...overrides,
});
const line = (overrides = {}) => ({
  orderNo: "SO-1",
  productName: "折叠伞",
  productSpecification: "黑色",
  unit: "把",
  quantity: "10",
  status: "posted",
  deletedAt: null,
  ...overrides,
});

test("导出列：9 列固定顺序，前后端共享同一份列定义，宽度合计 100%", () => {
  assert.deepEqual(FINISHED_GOODS_STORAGE_COLUMNS.map((column) => column.label), [
    "订单号", "客户名称", "产品名称", "订单数量", "单位", "已入库数量", "未入库数量", "已出库数量", "现存数量",
  ]);
  assert.deepEqual(FINISHED_GOODS_STORAGE_COLUMNS.map((column) => column.key), [
    "order_no", "customer_name", "product_name", "order_quantity", "unit",
    "inbound_quantity", "uninbound_quantity", "outbound_quantity", "stock_quantity",
  ]);
  assert.equal(FINISHED_GOODS_STORAGE_COLUMNS.filter((column) => column.numeric).map((column) => column.label).join(","), "订单数量,已入库数量,未入库数量,已出库数量,现存数量");
  const total = FINISHED_GOODS_STORAGE_COLUMNS.reduce((sum, column) => sum + Number(column.width.replace("%", "")), 0);
  assert.equal(total, 100);
});

test("汇总口径：入库只算已过账、出库只算已过账/已发出/已签收；未入库与现存按公式相减", () => {
  const rows = buildFinishedGoodsStorageRows({
    orders: [order({ orderQuantity: "100" })],
    inbounds: [
      line({ quantity: "30", status: "posted" }),
      line({ quantity: "99", status: "draft" }),
      line({ quantity: "88", status: "reversed" }),
      line({ quantity: "77", status: "posted", deletedAt: new Date("2026-12-02T00:00:00.000Z") }),
    ],
    outbounds: [
      line({ quantity: "12", status: "posted" }),
      line({ quantity: "3", status: "shipped" }),
      line({ quantity: "5", status: "signed" }),
      line({ quantity: "50", status: "draft" }),
      line({ quantity: "40", status: "cancelled" }),
      line({ quantity: "30", status: "reversed" }),
    ],
  });
  assert.deepEqual(rows, [{
    order_no: "SO-1",
    customer_name: "客户甲",
    product_name: "折叠伞",
    order_quantity: "100",
    unit: "把",
    inbound_quantity: "30",
    uninbound_quantity: "70",
    outbound_quantity: "20",
    stock_quantity: "10",
  }]);
});

test("多颜色/规格：同一产品不同颜色分行独立统计，不做合并", () => {
  const rows = buildFinishedGoodsStorageRows({
    orders: [order({ orderNo: "SO-2", productName: "直骨伞", productSpecification: "黑色", orderQuantity: "200" })],
    inbounds: [
      line({ orderNo: "SO-2", productName: "直骨伞", productSpecification: "黑色", quantity: "60" }),
      line({ orderNo: "SO-2", productName: "直骨伞", productSpecification: "蓝色", quantity: "40" }),
    ],
    outbounds: [
      line({ orderNo: "SO-2", productName: "直骨伞", productSpecification: "黑色", quantity: "25" }),
      line({ orderNo: "SO-2", productName: "直骨伞", productSpecification: "蓝色", quantity: "10" }),
    ],
  });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => [row.product_name, row.inbound_quantity, row.outbound_quantity, row.stock_quantity]), [
    ["直骨伞", "40", "10", "30"],
    ["直骨伞", "60", "25", "35"],
  ]);
});

test("关键字筛选与排序：按页面同语义过滤，订单号升序", () => {
  const sources = {
    orders: [
      order({ orderNo: "SO-B", customerName: "宁波客户", productName: "雨衣" }),
      order({ orderNo: "SO-A", customerName: "厦门客户", productName: "折叠伞" }),
    ],
    inbounds: [
      line({ orderNo: "SO-B", customerName: "宁波客户", productName: "雨衣", quantity: "5" }),
      line({ orderNo: "SO-A", customerName: "厦门客户", productName: "折叠伞", quantity: "8" }),
    ],
    outbounds: [],
  };
  assert.deepEqual(buildFinishedGoodsStorageRows(sources).map((row) => row.order_no), ["SO-A", "SO-B"]);
  assert.deepEqual(buildFinishedGoodsStorageRows({ ...sources, keyword: "厦门 折叠" }).map((row) => row.order_no), ["SO-A"]);
});

test("销售单缺失或重复时：按订单号取未删除且较新的记录，缺失时字段保守回退", () => {
  const rows = buildFinishedGoodsStorageRows({
    orders: [
      order({ orderNo: "SO-3", customerName: "旧客户", updatedAt: new Date("2026-01-01T00:00:00.000Z") }),
      order({ orderNo: "SO-3", customerName: "新客户", updatedAt: new Date("2026-12-01T00:00:00.000Z") }),
    ],
    inbounds: [line({ orderNo: "SO-3", productName: "", productSpecification: "", unit: "", quantity: "10" })],
    outbounds: [],
  });
  assert.equal(rows[0].customer_name, "新客户");
  assert.equal(rows[0].product_name, "折叠伞");
  assert.equal(rows[0].unit, "把");
});

function fakePrisma(seed = {}) {
  const calls = [];
  const data = {
    orders: [],
    inbounds: [],
    outbounds: [],
    ...seed,
  };
  const findMany = (model) => async (args) => {
    calls.push({ model, args });
    return data[model];
  };
  return {
    calls,
    prisma: {
      salesOrder: { findMany: findMany("orders") },
      finishedGoodsInbound: { findMany: findMany("inbounds") },
      finishedGoodsOutbound: { findMany: findMany("outbounds") },
    },
  };
}

test("取数服务：按订单号过滤三张来源表，并把客户/规格回退映射进同一份汇总", async () => {
  const { calls, prisma } = fakePrisma({
    orders: [{ orderNo: "SO-9", customer: null, customerSnapshot: { name: "快照客户" }, productName: "雨伞", productSpec: "", quantity: dec("50"), unit: "支", deletedAt: null, updatedAt: new Date() }],
    inbounds: [{ orderNo: "SO-9", productNameSnapshot: "雨伞", productSpecificationSnapshot: null, productionOrder: { productSpecification: "红色" }, quantity: dec("20"), status: "posted", deletedAt: null, unit: { name: "支" } }],
    outbounds: [{ orderNo: "SO-9", productNameSnapshot: "雨伞", productSpecificationSnapshot: null, productionOrder: { productSpecification: "红色" }, quantity: dec("5"), status: "posted", deletedAt: null, unit: { name: "支" } }],
  });
  const service = new FinishedGoodsStorageReportService(prisma);
  const result = await service.build({ order_no: " SO-9 ", keyword: "快照" });

  assert.equal(calls.length, 3);
  for (const call of calls) assert.equal(call.args.where.orderNo, "SO-9");
  assert.deepEqual(calls.find((call) => call.model === "inbounds").args.where.status.in, ["posted"]);
  assert.deepEqual(calls.find((call) => call.model === "outbounds").args.where.status.in, ["posted", "shipped", "signed"]);
  assert.deepEqual(result.filters, { order_no: "SO-9", keyword: "快照" });
  assert.deepEqual(result.rows, [{
    order_no: "SO-9",
    customer_name: "快照客户",
    product_name: "雨伞",
    order_quantity: "50",
    unit: "支",
    inbound_quantity: "20",
    uninbound_quantity: "30",
    outbound_quantity: "5",
    stock_quantity: "15",
  }]);
});

test("Excel 导出：9 列表头、数值列为数字单元格、文件名含范围与时间戳", async () => {
  const { prisma } = fakePrisma({
    orders: [{ orderNo: "SO-1", customer: { name: "客户甲" }, customerSnapshot: null, productName: "折叠伞", productSpec: "黑色", quantity: dec("100"), unit: "把", deletedAt: null, updatedAt: new Date() }],
    inbounds: [{ orderNo: "SO-1", productNameSnapshot: "折叠伞", productSpecificationSnapshot: "黑色", productionOrder: null, quantity: dec("30.5"), status: "posted", deletedAt: null, unit: { name: "把" } }],
    outbounds: [{ orderNo: "SO-1", productNameSnapshot: "折叠伞", productSpecificationSnapshot: "黑色", productionOrder: null, quantity: dec("10"), status: "shipped", deletedAt: null, unit: { name: "把" } }],
  });
  const report = new FinishedGoodsStorageReportService(prisma);
  const exporter = new FinishedGoodsStorageExportService(report);
  const result = await exporter.exportWorkbook({ order_no: "SO-1" });

  assert.match(result.fileName, /^成品储存情况_当前筛选_SO-1_\d{14}\.xlsx$/);
  assert.equal(result.rowCount, 1);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(result.buffer);
  const sheet = workbook.getWorksheet(FINISHED_GOODS_STORAGE_SHEET_NAME);
  assert.ok(sheet);
  const headers = [];
  sheet.getRow(3).eachCell((cell) => headers.push(cell.value));
  assert.deepEqual(headers, FINISHED_GOODS_STORAGE_COLUMNS.map((column) => column.label));
  const row = sheet.getRow(4);
  assert.equal(row.getCell(1).value, "SO-1");
  assert.equal(row.getCell(2).value, "客户甲");
  assert.equal(row.getCell(3).value, "折叠伞");
  assert.equal(row.getCell(4).value, 100);
  assert.equal(typeof row.getCell(4).value, "number");
  assert.equal(row.getCell(5).value, "把");
  assert.equal(row.getCell(6).value, 30.5);
  assert.equal(row.getCell(7).value, 69.5);
  assert.equal(row.getCell(8).value, 10);
  assert.equal(row.getCell(9).value, 20.5);
  for (const index of [4, 6, 7, 8, 9]) {
    assert.equal(typeof row.getCell(index).value, "number");
    assert.equal(row.getCell(index).numFmt, "0.####");
  }
});

test("文件名：无筛选写「全部」，导出服务与共享规则一致", async () => {
  const generatedAt = new Date("2026-12-18T02:03:04.000Z");
  assert.equal(finishedGoodsStorageFileName({}, generatedAt), "成品储存情况_全部_20261218100304.xlsx");
  assert.equal(finishedGoodsStorageFileName({ keyword: "折叠" }, generatedAt), "成品储存情况_当前筛选_20261218100304.xlsx");
  const exporter = new FinishedGoodsStorageExportService({ build: async () => ({ rows: [], filters: { order_no: null, keyword: null }, generatedAt: new Date("2026-12-18T02:03:04.000Z") }) });
  const empty = await exporter.exportWorkbook({});
  assert.match(empty.fileName, /^成品储存情况_全部_\d{14}\.xlsx$/);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(empty.buffer);
  const sheet = workbook.getWorksheet(FINISHED_GOODS_STORAGE_SHEET_NAME);
  assert.equal(sheet.getRow(3).getCell(1).value, "订单号");
});

test("控制器：数据与导出路由带仓库权限，导出响应头是 xlsx + UTF-8 文件名", async () => {
  const reportQueries = [];
  const controller = new FinishedGoodsInventoryController(
    {},
    { report: async (query) => { reportQueries.push(query); return { data: [], meta: {} }; } },
    { exportWorkbook: async () => ({ buffer: Buffer.from("xlsx"), fileName: "成品储存情况_当前筛选_20261218100304.xlsx", rowCount: 0 }) },
  );
  const dto = Object.assign(new FinishedGoodsStorageQueryDto(), { order_no: "SO-1" });
  assert.deepEqual(await controller.storageReportData(dto), { data: [], meta: {} });
  assert.deepEqual(reportQueries, [dto]);

  const headers = {};
  const response = {
    setHeader: (name, value) => { headers[name] = value; },
    send: (body) => body,
  };
  await controller.exportStorageReport(dto, response);
  assert.equal(headers["Content-Type"], "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  assert.match(headers["Content-Disposition"], /filename\*=UTF-8''/);
  assert.match(decodeURIComponent(headers["Content-Disposition"]), /成品储存情况_当前筛选/);
});
