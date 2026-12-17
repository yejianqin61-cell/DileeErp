// 领料 / 补料按订单号查询明细（T-0043）。
//
// 钉住：同一物料同颜色按生产领用日期分行、多颜色分行、领用合计取全部日期累计（不是截至当天）、
// 未入库量允许为负、库存是物料级当前结存；服务只读且查询条件是「已过账领料/补料」；
// xlsx 与屏幕共用取数结果、空结果也能导出且不报错。
//
// 与仓库里既有 API 单测一致：require 的是 `dist`，跑前先 build。
const assert = require("node:assert/strict");
const { test } = require("node:test");
const ExcelJS = require("exceljs");
const { Prisma } = require("@prisma/client");

const {
  buildMaterialIssueOrderDetailRows,
  formatQuantity,
  formatBusinessDate,
  MATERIAL_ISSUE_ORDER_DETAIL_ROW_LIMIT
} = require("../../dist/modules/production/material-issue-order-detail.domain.js");
const { MaterialIssueOrderDetailService } = require("../../dist/modules/production/material-issue-order-detail.service.js");
const { MaterialIssueOrderDetailExportService } = require("../../dist/modules/production/material-issue-order-detail-export.service.js");

const dec = (value) => new Prisma.Decimal(value);
const day = (text) => new Date(`${text}T00:00:00.000Z`);

const line = (over = {}) => ({
  orderNo: "260119",
  materialId: "m-1",
  unitId: "u-1",
  businessDate: day("2026-01-02"),
  quantity: dec("3"),
  materialName: "A面料",
  color: "红色",
  unitName: "米",
  ...over,
});
const purchase = (over = {}) => ({ orderNo: "260119", materialId: "m-1", unitId: "u-1", quantity: dec("0"), ...over });
const inbound = (over = {}) => ({ orderNo: "260119", materialId: "m-1", unitId: "u-1", quantity: dec("0"), ...over });
const stock = (over = {}) => ({ materialId: "m-1", unitId: "u-1", quantity: dec("0"), ...over });

test("纯函数：同一物料同颜色按领用日期分行、领用合计取全部日期累计；多个颜色各成一行", () => {
  const rows = buildMaterialIssueOrderDetailRows({
    issueLines: [
      line({ businessDate: day("2026-01-02"), quantity: dec("3.0000") }),
      line({ businessDate: day("2026-01-02"), quantity: dec("2.0000") }),
      line({ businessDate: day("2026-01-03"), quantity: dec("1.5000") }),
      line({ materialId: "m-2", materialName: "A面料", color: "蓝色", quantity: dec("4.0000") }),
    ],
    purchase: [purchase({ quantity: dec("10.0000") }), purchase({ materialId: "m-2", quantity: dec("4.0000") })],
    inbound: [inbound({ quantity: dec("8.0000") }), inbound({ materialId: "m-2", quantity: dec("5.0000") })],
    stock: [stock({ quantity: dec("20.0000") }), stock({ materialId: "m-2", quantity: dec("1.0000") })],
  });

  assert.equal(rows.length, 3, "1/2 两张单合一天、1/3 单独一天、蓝色单独一行");
  // 按物料名称、颜色、日期排序：A面料/红色/01-02、A面料/红色/01-03、A面料/蓝色。
  assert.deepEqual(rows.map((row) => [row.color, row.production_issue_date, row.issue_quantity, row.issue_total_quantity]), [
    ["红色", "2026-01-02", "5", "6.5"],
    ["红色", "2026-01-03", "1.5", "6.5"],
    ["蓝色", "2026-01-02", "4", "4"],
  ]);
  assert.equal(rows[0].purchase_quantity, "10");
  assert.equal(rows[0].inbound_quantity, "8");
  assert.equal(rows[0].pending_inbound_quantity, "2");
  assert.equal(rows[0].stock_quantity, "20");
  assert.equal(rows[2].pending_inbound_quantity, "-1", "超收时未入库量为负");
  assert.equal(rows[2].stock_quantity, "1", "库存是物料级当前结存，不按订单拆账");
});

test("纯函数：空输入返回空数组；数量格式化去尾零且 `-0` → `0`", () => {
  assert.deepEqual(buildMaterialIssueOrderDetailRows({ issueLines: [], purchase: [], inbound: [], stock: [] }), []);
  assert.equal(formatQuantity("4700.0000"), "4700");
  assert.equal(formatQuantity("-0.0000"), "0");
  assert.equal(formatQuantity("-3.5"), "-3.5");
  assert.equal(formatBusinessDate(day("2026-01-02")), "2026-01-02");
  assert.equal(MATERIAL_ISSUE_ORDER_DETAIL_ROW_LIMIT, 5000);
});

function fakePrisma(seed = {}) {
  const calls = [];
  const data = {
    movements: [],
    orders: [],
    purchaseGroups: [],
    inboundGroups: [],
    stockGroups: [],
    ...seed
  };
  const record = (model, op, args, result) => {
    calls.push({ model, op, args });
    return result;
  };
  const prisma = {
    calls,
    rawMaterialMovement: { findMany: async (args) => record("rawMaterialMovement", "findMany", args, data.movements) },
    purchaseOrder: { findMany: async (args) => record("purchaseOrder", "findMany", args, data.orders) },
    purchaseOrderItem: { groupBy: async (args) => record("purchaseOrderItem", "groupBy", args, data.purchaseGroups) },
    rawMaterialInbound: { groupBy: async (args) => record("rawMaterialInbound", "groupBy", args, data.inboundGroups) },
    inventoryFact: { groupBy: async (args) => record("inventoryFact", "groupBy", args, data.stockGroups) },
  };
  return prisma;
}

const movement = (over = {}) => ({
  orderNo: "260119",
  businessDate: day("2026-01-02"),
  lines: [{
    quantity: dec("3.0000"),
    materialId: "m-1",
    unitId: "u-1",
    material: { name: "A面料", color: "红色", materialType: "raw_material", deletedAt: null },
    unit: { name: "米", deletedAt: null },
  }],
  ...over,
});

test("服务：只查已过账的领料/补料、未删除；采购只认已下单；库存取原料仓+报废仓", async () => {
  const prisma = fakePrisma({
    movements: [movement({
      lines: [
        movement().lines[0],
        { quantity: dec("4.0000"), materialId: "m-2", unitId: "u-1", material: { name: "B里布", color: "蓝色", materialType: "raw_material", deletedAt: null }, unit: { name: "米", deletedAt: null } },
      ],
    })],
    orders: [{ id: "po-1", orderNo: "260119" }],
    purchaseGroups: [
      { purchaseOrderId: "po-1", materialId: "m-1", unitId: "u-1", _sum: { quantity: dec("10.0000") } },
      { purchaseOrderId: "po-1", materialId: "m-2", unitId: "u-1", _sum: { quantity: dec("4.0000") } },
    ],
    inboundGroups: [{ orderNo: "260119", materialId: "m-1", unitId: "u-1", _sum: { quantity: dec("8.0000") } }],
    stockGroups: [{ materialId: "m-1", unitId: "u-1", _sum: { quantityDelta: dec("20.0000") } }],
  });
  const service = new MaterialIssueOrderDetailService(prisma);

  const result = await service.report({ order_no: " 260119 " });

  assert.equal(result.data.length, 2);
  const first = result.data.find((row) => row.material_name === "A面料");
  assert.equal(first.issue_quantity, "3");
  assert.equal(first.issue_total_quantity, "3");
  assert.equal(first.pending_inbound_quantity, "2");
  assert.equal(first.stock_quantity, "20");
  assert.deepEqual(result.meta.filters, { order_no: "260119" });

  const movementArgs = prisma.calls.find((call) => call.model === "rawMaterialMovement").args;
  assert.equal(movementArgs.where.deletedAt, null);
  assert.equal(movementArgs.where.status, "posted");
  assert.deepEqual(movementArgs.where.documentType, { in: ["issue", "replenishment"] });
  assert.deepEqual(movementArgs.where.orderNo, { contains: "260119", mode: "insensitive" });

  const orderArgs = prisma.calls.find((call) => call.model === "purchaseOrder").args;
  assert.deepEqual(orderArgs.where.status, { in: ["ordered", "partially_arrived", "arrived_complete"] });
  assert.equal(orderArgs.where.deletedAt, null);

  const inboundArgs = prisma.calls.find((call) => call.model === "rawMaterialInbound").args;
  assert.equal(inboundArgs.where.status, "posted");
  assert.equal(inboundArgs.where.deletedAt, null);

  const stockArgs = prisma.calls.find((call) => call.model === "inventoryFact").args;
  assert.deepEqual(stockArgs.where.inventoryCategory, { in: ["raw_material", "scrap"] });
  assert.equal("orderNo" in stockArgs.where, false, "库存量不按订单拆账");
});

test("服务：空订单号直接返回空，不发任何查询（无数据不报错）", async () => {
  const prisma = fakePrisma();
  const service = new MaterialIssueOrderDetailService(prisma);
  const result = await service.report({ order_no: "   " });
  assert.deepEqual(result.data, []);
  assert.equal(result.meta.row_count, 0);
  assert.deepEqual(result.meta.filters, { order_no: null });
  assert.deepEqual(prisma.calls, []);

  const noMovement = fakePrisma({ movements: [] });
  await new MaterialIssueOrderDetailService(noMovement).report({ order_no: "260119" });
  assert.equal(noMovement.calls.length, 1, "没有领料/补料明细时不再白跑采购、入库、库存查询");
});

const SAMPLE_ROWS = [{
  order_no: "260119",
  material_name: "A面料",
  color: "红色",
  unit: "米",
  purchase_quantity: "10",
  inbound_quantity: "8",
  pending_inbound_quantity: "2",
  production_issue_date: "2026-01-02",
  issue_quantity: "3",
  issue_total_quantity: "3",
  stock_quantity: "20",
}];

test("导出：与屏幕同一份取数；十一列表头、数量写数值、A4 横向、文件名带订单号", async () => {
  const details = { build: async () => ({ rows: SAMPLE_ROWS, generatedAt: new Date("2026-01-05T02:03:04.000Z"), filters: { order_no: "260119" } }) };
  const result = await new MaterialIssueOrderDetailExportService(details).exportWorkbook({ order_no: "260119" });
  assert.match(result.fileName, /^迪礼ERP-领料补料明细-260119-/);
  assert.equal(result.rowCount, 1);

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(result.buffer);
  const sheet = workbook.getWorksheet("领料补料明细");
  assert.ok(sheet, "工作表名固定为「领料补料明细」");
  assert.equal(sheet.getCell("A1").value, "迪礼ERP　领料单 / 补料单明细");
  assert.deepEqual(Array.from({ length: 11 }, (_, index) => sheet.getRow(3).getCell(index + 1).value), [
    "订单号", "物料名称", "颜色", "单位", "采购数量", "采购入库量", "采购未入库量",
    "生产领用日期", "领用数量", "领用合计数量", "库存量",
  ]);
  assert.equal(sheet.getRow(4).getCell(1).value, "260119");
  assert.equal(sheet.getRow(4).getCell(8).value, "2026-01-02");
  assert.equal(typeof sheet.getRow(4).getCell(5).value, "number", "数量必须是数值单元格，Excel 里能直接求和");
  assert.equal(sheet.getRow(4).getCell(5).value, 10);
  assert.equal(sheet.pageSetup.orientation, "landscape");
  assert.equal(sheet.pageSetup.paperSize, 9);
  // 合计口径写在导出的纸面上：全部日期累计，不是「截至当天」的滚动累计（两者的数字会不同）。
  const note = String(sheet.getRow(5).getCell(1).value ?? "");
  assert.match(note, /全部生产领用日期上的领料＋补料累计合计/);
  assert.doesNotMatch(note, /截至该日期/);
});

test("导出：无数据仍生成带表头的文件，不抛错", async () => {
  const details = { build: async () => ({ rows: [], generatedAt: new Date("2026-01-05T02:03:04.000Z"), filters: { order_no: "NO-DATA" } }) };
  const result = await new MaterialIssueOrderDetailExportService(details).exportWorkbook({ order_no: "NO-DATA" });
  assert.equal(result.rowCount, 0);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(result.buffer);
  const sheet = workbook.getWorksheet("领料补料明细");
  const note = String(sheet.getRow(4).getCell(1).value ?? "");
  assert.match(note, /^口径说明：/, "0 行时第 4 行是口径说明，不是空白文件");
});
