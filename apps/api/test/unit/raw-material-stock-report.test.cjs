const assert = require("node:assert/strict");
const { test } = require("node:test");
const ExcelJS = require("exceljs");
const { Prisma } = require("@prisma/client");
require("reflect-metadata");

const {
  RAW_MATERIAL_STOCK_REPORT_COLUMNS,
  RAW_MATERIAL_STOCK_REPORT_SHEET_NAME,
  rawMaterialStockReportFileName,
} = require("@dilee/shared");
const { RawMaterialStockReportService } = require("../../dist/platform/inventory/raw-material-stock-report.service.js");
const { RawMaterialStockReportExportService } = require("../../dist/platform/inventory/raw-material-stock-report-export.service.js");
const { InventoryController } = require("../../dist/platform/inventory/inventory.controller.js");

const dec = (value) => new Prisma.Decimal(value);

function fakePrisma(seed = {}) {
  const calls = [];
  const data = {
    materials: [],
    units: [],
    factGroups: [],
    pendingGroups: [],
    ...seed,
  };
  return {
    calls,
    prisma: {
      material: {
        findMany: async (args) => { calls.push({ model: "materials", args }); return data.materials; },
      },
      unit: {
        findMany: async (args) => { calls.push({ model: "units", args }); return data.units; },
      },
      inventoryFact: {
        groupBy: async (args) => { calls.push({ model: "facts", args }); return data.factGroups; },
      },
      rawMaterialInbound: {
        groupBy: async (args) => { calls.push({ model: "pending", args }); return data.pendingGroups; },
      },
    },
  };
}

const material = (overrides = {}) => ({
  id: "m-1",
  materialCode: "M-001",
  name: "涤纶布",
  specificationModel: "150D",
  color: "本白",
  remark: "主料",
  defaultUnitId: "u-1",
  ...overrides,
});

const seed = {
  materials: [
    material(),
    material({ id: "m-2", materialCode: "M-002", color: "红", remark: "同款红色" }),
    material({ id: "m-3", materialCode: "M-003", name: "松紧带", specificationModel: "5mm", color: "黑", remark: null, defaultUnitId: "u-2" }),
  ],
  units: [{ id: "u-1", name: "米" }, { id: "u-2", name: "条" }],
  factGroups: [
    { materialId: "m-1", unitId: "u-1", orderNo: "SO-1", _sum: { quantityDelta: dec("120.0000") } },
    { materialId: "m-2", unitId: "u-1", orderNo: "SO-3", _sum: { quantityDelta: dec("5.0000") } },
    { materialId: "m-3", unitId: "u-2", orderNo: null, _sum: { quantityDelta: dec("0.0000") } },
  ],
  pendingGroups: [
    { materialId: "m-1", unitId: "u-1", _sum: { quantity: dec("10.0000") } },
  ],
};

test("取数服务：实时库存事实（原料仓+报废仓）+ 未过账草稿，按物料+颜色分行，应用同一筛选", async () => {
  const { calls, prisma } = fakePrisma(seed);
  const service = new RawMaterialStockReportService(prisma);
  const result = await service.build({ keyword: " 150D ", order_no: " SO-1 " });

  const factCall = calls.find((call) => call.model === "facts");
  assert.deepEqual(factCall.args.where.inventoryCategory.in, ["raw_material", "scrap"]);
  const pendingCall = calls.find((call) => call.model === "pending");
  assert.equal(pendingCall.args.where.status, "draft");
  assert.equal(pendingCall.args.where.deletedAt, null);
  assert.equal(calls.find((call) => call.model === "materials").args.where.materialType, "raw_material");
  assert.equal(calls.find((call) => call.model === "materials").args.where.deletedAt, null);
  assert.equal(calls.find((call) => call.model === "units").args.where.deletedAt, null);

  assert.deepEqual(result.filters, { keyword: "150D", order_no: "SO-1" });
  assert.deepEqual(result.rows, [{
    material_code: "M-001",
    order_no: "SO-1",
    name: "涤纶布",
    specification_model: "150D",
    color: "本白",
    unit: "米",
    current_quantity: "130",
    remark: "主料",
  }]);
});

test("Excel 导出：8 列表头与共享契约一致，数量为数值单元格，文件名为当前筛选+时间戳", async () => {
  const { prisma } = fakePrisma(seed);
  const report = new RawMaterialStockReportService(prisma);
  const exporter = new RawMaterialStockReportExportService(report);
  const result = await exporter.exportWorkbook({ order_no: "SO-1" });

  assert.match(result.fileName, /^物料库存情况明细表_当前筛选_SO-1_\d{14}\.xlsx$/);
  assert.equal(rawMaterialStockReportFileName({ order_no: "SO-1" }, new Date("2026-12-18T02:03:04.000Z")), "物料库存情况明细表_当前筛选_SO-1_20261218100304.xlsx");
  assert.equal(result.rowCount, 1);

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(result.buffer);
  const sheet = workbook.getWorksheet(RAW_MATERIAL_STOCK_REPORT_SHEET_NAME);
  assert.ok(sheet);
  const headers = [];
  sheet.getRow(3).eachCell((cell) => headers.push(cell.value));
  assert.deepEqual(headers, RAW_MATERIAL_STOCK_REPORT_COLUMNS.map((column) => column.label));
  const row = sheet.getRow(4);
  assert.equal(row.getCell(1).value, "M-001");
  assert.equal(row.getCell(2).value, "SO-1");
  assert.equal(row.getCell(3).value, "涤纶布");
  assert.equal(row.getCell(4).value, "150D");
  assert.equal(row.getCell(5).value, "本白");
  assert.equal(row.getCell(6).value, "米");
  assert.equal(row.getCell(7).value, 130);
  assert.equal(typeof row.getCell(7).value, "number");
  assert.equal(row.getCell(7).numFmt, "0.####");
  assert.equal(row.getCell(8).value, "主料");
});

test("导出空结果也生成带表头的文件；无筛选文件名写「全部」", async () => {
  const { prisma } = fakePrisma({ materials: [], units: [] });
  const exporter = new RawMaterialStockReportExportService(new RawMaterialStockReportService(prisma));
  const result = await exporter.exportWorkbook({});
  assert.match(result.fileName, /^物料库存情况明细表_全部_\d{14}\.xlsx$/);
  assert.equal(result.rowCount, 0);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(result.buffer);
  const sheet = workbook.getWorksheet(RAW_MATERIAL_STOCK_REPORT_SHEET_NAME);
  assert.equal(sheet.getRow(3).getCell(1).value, "物料编码");
});

test("控制器：数据路由与导出路由返回同一服务结果，导出响应头为 xlsx + UTF-8 文件名", async () => {
  const reportQueries = [];
  const controller = new InventoryController(
    {},
    {},
    { report: async (query) => { reportQueries.push(query); return { data: [], meta: {} }; } },
    { exportWorkbook: async (query) => ({ buffer: Buffer.from("xlsx"), fileName: `物料库存情况明细表_当前筛选_${query.order_no}_20261218100304.xlsx`, rowCount: 0 }) },
  );
  assert.deepEqual(await controller.rawMaterialStockReport("涤纶", "SO-1"), { data: [], meta: {} });
  assert.deepEqual(reportQueries, [{ keyword: "涤纶", order_no: "SO-1" }]);

  const headers = {};
  const response = {
    setHeader: (name, value) => { headers[name] = value; },
    send: (body) => body,
  };
  const body = await controller.exportRawMaterialStockReport("涤纶", "SO-1", response);
  assert.equal(body.toString(), "xlsx");
  assert.equal(headers["Content-Type"], "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  assert.match(headers["Content-Disposition"], /filename\*=UTF-8''/);
  assert.match(decodeURIComponent(headers["Content-Disposition"]), /物料库存情况明细表_当前筛选_SO-1/);
});
