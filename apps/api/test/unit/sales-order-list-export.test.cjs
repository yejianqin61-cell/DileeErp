const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Prisma } = require("@prisma/client");
const ExcelJS = require("exceljs");
const { SalesOrderExportService } = require("../../dist/modules/sales/sales-order-export.service.js");
const { SALES_ORDER_LIST_EXPORT_COLUMNS } = require("../../dist/modules/sales/sales-order-list-export.helper.js");

const order = (overrides = {}) => ({
  id: "order-1",
  orderNo: "DL260001",
  itemNo: "27621",
  customerPoNo: "PO-1",
  externalContractNo: "EXT-1",
  orderDate: new Date("2026-09-01T00:00:00.000Z"),
  productName: "三折伞",
  productSpec: "50cm*5K",
  quantity: new Prisma.Decimal("100"),
  unit: "支",
  deliveryDate: new Date("2026-09-20T00:00:00.000Z"),
  currency: "USD",
  unitPrice: new Prisma.Decimal("1.5"),
  totalAmount: new Prisma.Decimal("150"),
  taxRate: new Prisma.Decimal("0.13"),
  settlementMethod: "tt",
  settlementUnitPrice: new Prisma.Decimal("1.45"),
  receivableAmount: new Prisma.Decimal("145"),
  localCurrencyAmount: new Prisma.Decimal("1044"),
  status: "confirmed",
  createdBy: "u-1",
  updatedBy: "u-2",
  createdAt: new Date("2026-09-01T01:00:00.000Z"),
  updatedAt: new Date("2026-09-02T02:00:00.000Z"),
  customer: { name: "客户甲" },
  ...overrides,
});

function makeService(rows, capture = {}) {
  const prisma = {
    salesOrder: {
      findMany: async (args) => {
        capture.args = args;
        return rows;
      },
    },
  };
  const actors = { namesOf: async () => new Map([["u-1", "张三"], ["u-2", "李四"]]) };
  return { service: new SalesOrderExportService(prisma, actors), capture };
}

async function readRows(buffer) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const sheet = workbook.worksheets[0];
  const rows = [];
  sheet.eachRow((row) => rows.push(row.values.slice(1)));
  return { sheet, rows };
}

test("销售单列表导出：默认导出全部未删除单，表头包含销售单基本信息，数值列写数值", async () => {
  const { service, capture } = makeService([
    order(),
    order({ id: "order-2", orderNo: "DL260002", productName: "直骨伞", status: "draft", settlementMethod: null }),
  ]);
  const result = await service.exportOrders();
  assert.equal(result.count, 2);
  assert.match(result.fileName, /^迪礼ERP-销售单-\d{14}-2张\.xlsx$/);
  assert.deepEqual(capture.args.where, { deletedAt: null });

  const { rows } = await readRows(result.buffer);
  assert.deepEqual(rows[0], SALES_ORDER_LIST_EXPORT_COLUMNS.map((column) => column.header));
  for (const header of ["订单号", "货号", "客户", "下单日期", "产品名称", "产品规格", "数量", "单位", "交货日期", "币种", "单价", "总金额", "结算方式", "应收金额", "状态"]) {
    assert.ok(rows[0].includes(header), `表头缺少 ${header}`);
  }
  const first = rows[1];
  const cell = (header) => first[rows[0].indexOf(header)];
  assert.equal(cell("订单号"), "DL260001");
  assert.equal(cell("货号"), "27621");
  assert.equal(cell("客户"), "客户甲");
  assert.equal(cell("下单日期"), "2026-09-01");
  assert.equal(cell("产品名称"), "三折伞");
  assert.equal(cell("数量"), 100);
  assert.equal(cell("单位"), "支");
  assert.equal(cell("总金额"), 150);
  assert.equal(cell("结算方式"), "T/T 电汇");
  assert.equal(cell("状态"), "已确认");
  assert.equal(cell("创建人"), "张三");
  assert.equal(cell("最后修改人"), "李四");
  assert.equal(cell("创建时间"), "2026-09-01 09:00");
  assert.equal(rows[2][rows[0].indexOf("状态")], "草稿");
  assert.equal(rows[2][rows[0].indexOf("结算方式")], "-");
});

test("销售单列表导出：传 ids 时只按勾选 id 过滤并保持列表排序口径", async () => {
  const { service, capture } = makeService([
    order({ id: "b", orderNo: "10" }),
    order({ id: "a", orderNo: "9" }),
  ]);
  const result = await service.exportOrders({ ids: ["b", "a", "b"] });
  assert.equal(result.count, 2);
  assert.deepEqual(capture.args.where, { deletedAt: null, id: { in: ["b", "a"] } });
  const { rows } = await readRows(result.buffer);
  assert.deepEqual(rows.slice(1).map((row) => row[0]), ["9", "10"], "订单号排序保持纯数字按数值比较");
});
