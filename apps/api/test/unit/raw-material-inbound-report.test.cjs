const assert = require("node:assert/strict");
const { test } = require("node:test");
const ExcelJS = require("exceljs");
const { Prisma } = require("@prisma/client");
require("reflect-metadata");

const {
  RAW_MATERIAL_INBOUND_REPORT_COLUMNS,
  RAW_MATERIAL_INBOUND_REPORT_SHEET_NAME,
  rawMaterialInboundReportFileName,
} = require("@dilee/shared");
const { RawMaterialInboundReportService } = require("../../dist/platform/inventory/raw-material-inbound-report.service.js");
const { RawMaterialInboundReportExportService } = require("../../dist/platform/inventory/raw-material-inbound-report-export.service.js");
const { InventoryController } = require("../../dist/platform/inventory/inventory.controller.js");

const dec = (value) => new Prisma.Decimal(value);

function fakePrisma(seed = {}) {
  const calls = [];
  const data = { inbounds: [], purchaseItems: [], ...seed };
  return {
    calls,
    prisma: {
      rawMaterialInbound: {
        findMany: async (args) => { calls.push({ model: "inbounds", args }); return data.inbounds; },
      },
      purchaseOrderItem: {
        findMany: async (args) => { calls.push({ model: "purchaseItems", args }); return data.purchaseItems; },
      },
    },
  };
}

const inbound = (overrides = {}) => ({
  inboundNo: "IN-001",
  orderNo: "SO-1",
  quantity: dec("6.0000"),
  updatedAt: new Date("2026-12-18T02:03:04.000Z"),
  createdAt: new Date("2026-12-17T02:03:04.000Z"),
  materialId: "m-1",
  unitId: "u-1",
  material: { name: "涤纶布", specificationModel: "150D", color: "本白" },
  unit: { name: "米" },
  supplier: { name: "苏州织造一厂", supplierCode: "S-1" },
  purchaseReceipt: { extensionData: { warehouse_code: "daitan" } },
  salesOrder: { customer: { name: "客户甲" }, customerSnapshot: { name: "旧甲" } },
  purchaseOrder: { orderNo: "SO-1", salesOrder: { customer: { name: "客户甲" }, customerSnapshot: null } },
  ...overrides,
});

const seed = {
  inbounds: [
    inbound(),
    inbound({ inboundNo: "IN-002", quantity: dec("4.0000"), updatedAt: new Date("2026-12-18T17:00:00.000Z") }),
    inbound({
      inboundNo: "IN-003",
      orderNo: "SO-2",
      materialId: "m-2",
      unitId: "u-1",
      quantity: dec("8.0000"),
      updatedAt: new Date("2026-12-20T02:00:00.000Z"),
      material: { name: "涤纶布", specificationModel: "150D", color: "红" },
      supplier: { name: "晋江织造厂", supplierCode: "S-2" },
      purchaseReceipt: { extensionData: {} },
      salesOrder: null,
      purchaseOrder: { orderNo: "SO-2", salesOrder: { customer: null, customerSnapshot: { name: "快照客户" } } },
    }),
  ],
  purchaseItems: [
    { materialId: "m-1", unitId: "u-1", quantity: dec("10.0000"), purchaseOrder: { orderNo: "SO-1" } },
    { materialId: "m-1", unitId: "u-1", quantity: dec("5.0000"), purchaseOrder: { orderNo: "SO-1" } },
    { materialId: "m-2", unitId: "u-1", quantity: dec("8.0000"), purchaseOrder: { orderNo: "SO-2" } },
  ],
};

test("取数服务：只取已过账入库单，逐笔分行不汇总，未入库=采购数量-该订单物料总入库数量", async () => {
  const { calls, prisma } = fakePrisma(seed);
  const service = new RawMaterialInboundReportService(prisma);
  const result = await service.build({ order_no: " SO-1 " });

  const inboundCall = calls.find((call) => call.model === "inbounds");
  assert.deepEqual(inboundCall.args.where, { deletedAt: null, status: "posted" });
  const purchaseCall = calls.find((call) => call.model === "purchaseItems");
  assert.equal(purchaseCall.args.where.deletedAt, null);
  assert.deepEqual(purchaseCall.args.where.purchaseOrder.status.in, ["ordered", "partially_arrived", "arrived_complete"]);
  assert.deepEqual(purchaseCall.args.where.purchaseOrder.orderNo.in, ["SO-1", "SO-2"]);
  assert.equal(purchaseCall.args.where.purchaseOrder.deletedAt, null);

  assert.deepEqual(result.filters.order_no, "SO-1");
  assert.equal(result.rows.length, 2, "同一订单/物料/颜色两次入库必须逐笔两行，不能汇总");
  assert.deepEqual(result.rows, [
    {
      order_no: "SO-1", customer_name: "客户甲", supplier_name: "苏州织造一厂", inbound_no: "IN-001",
      warehouse_name: "大田仓", material_name: "涤纶布", specification_model: "150D", color: "本白", unit: "米",
      purchase_quantity: "15", inbound_date: "2026-12-18", inbound_quantity: "6", uninbound_quantity: "5",
    },
    {
      order_no: "SO-1", customer_name: "客户甲", supplier_name: "苏州织造一厂", inbound_no: "IN-002",
      warehouse_name: "大田仓", material_name: "涤纶布", specification_model: "150D", color: "本白", unit: "米",
      purchase_quantity: "15", inbound_date: "2026-12-19", inbound_quantity: "4", uninbound_quantity: "5",
    },
  ]);
});

test("取数服务：颜色分行、客户快照兜底、无仓库编码回落同安仓", async () => {
  const { prisma } = fakePrisma(seed);
  const service = new RawMaterialInboundReportService(prisma);
  const result = await service.build({ color: "红" });
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].inbound_no, "IN-003");
  assert.equal(result.rows[0].customer_name, "快照客户");
  assert.equal(result.rows[0].warehouse_name, "同安仓");
  assert.equal(result.rows[0].purchase_quantity, "8");
  assert.equal(result.rows[0].uninbound_quantity, "0");
});

test("取数服务：按入库时间区间筛选（含两端）与其他字段筛选", async () => {
  const { prisma } = fakePrisma(seed);
  const service = new RawMaterialInboundReportService(prisma);
  const byDate = await service.build({ inbound_date_from: "2026-12-19", inbound_date_to: "2026-12-19" });
  assert.deepEqual(byDate.rows.map((row) => row.inbound_no), ["IN-002"]);
  const bySupplier = await service.build({ supplier_name: "晋江" });
  assert.deepEqual(bySupplier.rows.map((row) => row.inbound_no), ["IN-003"]);
  const byWarehouse = await service.build({ warehouse_name: "大田" });
  assert.deepEqual(byWarehouse.rows.map((row) => row.inbound_no), ["IN-001", "IN-002"]);
  const byInbound = await service.build({ inbound_no: "IN-003", material_name: "涤纶布", color: "红" });
  assert.deepEqual(byInbound.rows.map((row) => row.inbound_no), ["IN-003"]);
  const byCustomer = await service.build({ customer_name: "客户甲" });
  assert.equal(byCustomer.rows.length, 2);
});

test("Excel 导出：13 列表头与共享契约一致，数量为数值单元格，筛选范围与页面一致且未入库按总入库计算", async () => {
  const { prisma } = fakePrisma(seed);
  const report = new RawMaterialInboundReportService(prisma);
  const exporter = new RawMaterialInboundReportExportService(report);
  const result = await exporter.exportWorkbook({ order_no: "SO-1", inbound_date_from: "2026-12-18", inbound_date_to: "2026-12-18" });

  assert.match(result.fileName, /^原料入库单明细表_当前筛选_SO-1_\d{14}\.xlsx$/);
  assert.equal(rawMaterialInboundReportFileName({ order_no: "SO-1" }, new Date("2026-12-18T02:03:04.000Z")), "原料入库单明细表_当前筛选_SO-1_20261218100304.xlsx");
  assert.equal(result.rowCount, 1);

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(result.buffer);
  const sheet = workbook.getWorksheet(RAW_MATERIAL_INBOUND_REPORT_SHEET_NAME);
  assert.ok(sheet);
  const headers = [];
  sheet.getRow(3).eachCell((cell) => headers.push(cell.value));
  assert.deepEqual(headers, RAW_MATERIAL_INBOUND_REPORT_COLUMNS.map((column) => column.label));
  const row = sheet.getRow(4);
  assert.equal(row.getCell(1).value, "SO-1");
  assert.equal(row.getCell(2).value, "客户甲");
  assert.equal(row.getCell(3).value, "苏州织造一厂");
  assert.equal(row.getCell(4).value, "IN-001");
  assert.equal(row.getCell(5).value, "大田仓");
  assert.equal(row.getCell(6).value, "涤纶布");
  assert.equal(row.getCell(7).value, "150D");
  assert.equal(row.getCell(8).value, "本白");
  assert.equal(row.getCell(9).value, "米");
  assert.equal(row.getCell(10).value, 15);
  assert.equal(typeof row.getCell(10).value, "number");
  assert.equal(row.getCell(11).value, "2026-12-18");
  assert.equal(row.getCell(12).value, 6);
  assert.equal(typeof row.getCell(12).value, "number");
  // 页面按入库时间只筛出 IN-001（本行入库 6），但未入库仍按该订单该物料总入库（6+4=10）计算：15−10=5。
  assert.equal(row.getCell(13).value, 5);
  assert.equal(typeof row.getCell(13).value, "number");
  assert.equal(row.getCell(13).numFmt, "0.####");
});

test("导出空结果也生成带表头的文件；无筛选文件名写「全部」", async () => {
  const { prisma } = fakePrisma({ inbounds: [], purchaseItems: [] });
  const exporter = new RawMaterialInboundReportExportService(new RawMaterialInboundReportService(prisma));
  const result = await exporter.exportWorkbook({});
  assert.match(result.fileName, /^原料入库单明细表_全部_\d{14}\.xlsx$/);
  assert.equal(result.rowCount, 0);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(result.buffer);
  const sheet = workbook.getWorksheet(RAW_MATERIAL_INBOUND_REPORT_SHEET_NAME);
  assert.equal(sheet.getRow(3).getCell(1).value, "订单号");
  assert.equal(sheet.getRow(3).getCell(13).value, "未入库数量");
});

test("控制器：数据与导出路由共用服务结果，导出响应头为 xlsx + UTF-8 文件名", async () => {
  const reportQueries = [];
  const controller = new InventoryController(
    {},
    {},
    { report: async () => ({ data: [], meta: {} }) },
    { exportWorkbook: async () => ({ buffer: Buffer.alloc(0), fileName: "", rowCount: 0 }) },
    { report: async (query) => { reportQueries.push(query); return { data: [], meta: {} }; } },
    { exportWorkbook: async (query) => ({ buffer: Buffer.from("xlsx"), fileName: `原料入库单明细表_当前筛选_${query.order_no}_20261218100304.xlsx`, rowCount: 0 }) },
  );
  assert.deepEqual(await controller.rawMaterialInboundReport({ order_no: "SO-1", color: "红" }), { data: [], meta: {} });
  assert.deepEqual(reportQueries, [{ order_no: "SO-1", color: "红" }]);

  const headers = {};
  const response = {
    setHeader: (name, value) => { headers[name] = value; },
    send: (body) => body,
  };
  const body = await controller.exportRawMaterialInboundReport({ order_no: "SO-1" }, response);
  assert.equal(body.toString(), "xlsx");
  assert.equal(headers["Content-Type"], "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  assert.match(headers["Content-Disposition"], /filename\*=UTF-8''/);
  assert.match(decodeURIComponent(headers["Content-Disposition"]), /原料入库单明细表_当前筛选_SO-1/);
});
