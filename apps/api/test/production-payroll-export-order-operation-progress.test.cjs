const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Prisma } = require("@prisma/client");
const XLSX = require("xlsx");
const { ProductionPayrollExportService } = require("../dist/modules/production/production-payroll-export.service.js");

// 订单生产工序进度统计表（GET /production/reports/order-operation-progress.xlsx）。
//
// 这张表最容易被误读的是「进度」三个字，所以这里钉住的是口径而不是格式：
//   1) 完工数量 = max(工序日报累计, 员工日报累计)，不是相加（同一事实两个登记面，相加会翻倍）；
//   2) 开工日期取两个来源中最早的日报日期；没有报工就是未开工、日期留空；
//   3) 全部订单默认只给已开工的工序；指定单个订单时保留未开工工序，否则用户看不到「还没开始」；
//   4) 同一订单按工序 sequenceNo 排序；
//   5) 计划数量为 0 时完成率是「—」，不是 NaN/Infinity；
//   6) 软删除的日报、已取消的工序/生产单不进表。

const day = (text) => new Date(`${text}T00:00:00.000Z`);

function fixture() {
  return {
    orders: [
      {
        id: "po-2",
        orderNo: "SO-2026-002",
        productionOrderNo: "MO-2026-002",
        status: "in_progress",
        deletedAt: null,
        // 故意把工序倒序放：服务必须按 sequenceNo 排，而不是沿用查询顺序
        operations: [
          { id: "opr-2-sew", operationNameSnapshot: "缝制", sequenceNo: 2, targetQuantity: new Prisma.Decimal("100"), status: "active", deletedAt: null },
          { id: "opr-2-cut", operationNameSnapshot: "裁剪", sequenceNo: 1, targetQuantity: new Prisma.Decimal("200"), status: "active", deletedAt: null },
        ],
      },
      {
        id: "po-1",
        orderNo: "SO-2026-001",
        productionOrderNo: "MO-2026-001",
        status: "in_progress",
        deletedAt: null,
        operations: [
          { id: "opr-1-cut", operationNameSnapshot: "裁剪", sequenceNo: 1, targetQuantity: new Prisma.Decimal("100"), status: "active", deletedAt: null },
          { id: "opr-1-sew", operationNameSnapshot: "缝制", sequenceNo: 2, targetQuantity: new Prisma.Decimal("50"), status: "active", deletedAt: null },
          { id: "opr-1-pack", operationNameSnapshot: "包装", sequenceNo: 3, targetQuantity: new Prisma.Decimal("0"), status: "active", deletedAt: null },
          // 已取消工序不属于生产流程：即使有报工也不能出现在进度表里
          { id: "opr-1-cancel", operationNameSnapshot: "作废工序", sequenceNo: 4, targetQuantity: new Prisma.Decimal("10"), status: "cancelled", deletedAt: null },
        ],
      },
      // 已取消的生产单整单排除
      { id: "po-3", orderNo: "SO-2026-003", productionOrderNo: "MO-2026-003", status: "cancelled", deletedAt: null, operations: [{ id: "opr-3-cut", operationNameSnapshot: "裁剪", sequenceNo: 1, targetQuantity: new Prisma.Decimal("10"), status: "active", deletedAt: null }] },
    ],
    operationReports: [
      // SO-001 裁剪：工序面 60，员工面同日 20 + 次日 20（合计 40）→ 取大 60，不是相加
      { productionOrderOperationId: "opr-1-cut", reportDate: day("2026-06-01"), completedQuantity: new Prisma.Decimal("60"), deletedAt: null },
      // 软删除的 999 不能把完成率抬上去（若漏过滤，工序面会变成 1059）
      { productionOrderOperationId: "opr-1-cut", reportDate: day("2026-06-02"), completedQuantity: new Prisma.Decimal("999"), deletedAt: day("2026-06-03") },
      // SO-002 裁剪：250 >= 200 → 已完工（超单仍按已完工展示，完成率 >100%）
      { productionOrderOperationId: "opr-2-cut", reportDate: day("2026-06-05"), completedQuantity: new Prisma.Decimal("250"), deletedAt: null },
      // 已取消工序的报工
      { productionOrderOperationId: "opr-1-cancel", reportDate: day("2026-06-04"), completedQuantity: new Prisma.Decimal("10"), deletedAt: null },
    ],
    employeeReports: [
      // 与工序面同一天也各报了一次：同日两面取大（60 vs 20），不是相加
      { productionOrderOperationId: "opr-1-cut", reportDate: day("2026-06-01"), quantity: new Prisma.Decimal("20"), deletedAt: null },
      { productionOrderOperationId: "opr-1-cut", reportDate: day("2026-06-02"), quantity: new Prisma.Decimal("20"), deletedAt: null },
      // SO-001 缝制：只有员工面，50 == 计划 → 已完工
      { productionOrderOperationId: "opr-1-sew", reportDate: day("2026-06-03"), quantity: new Prisma.Decimal("50"), deletedAt: null },
    ],
    // 已取消生产单的报工：整单排除后不应进表
    cancelledOrderReports: [{ productionOrderOperationId: "opr-3-cut", reportDate: day("2026-06-07"), completedQuantity: new Prisma.Decimal("10"), deletedAt: null }],
  };
}

function createPrisma(state) {
  const activeOrder = (order, where) => {
    if (where.deletedAt === null && order.deletedAt !== null) return false;
    if (where.NOT?.status === "cancelled" && order.status === "cancelled") return false;
    if (where.orderNo && order.orderNo !== where.orderNo) return false;
    return true;
  };
  const activeOperation = (operation) => operation.deletedAt === null && operation.status !== "cancelled";
  const matchesReport = (row, where) => {
    if (where.deletedAt === null && row.deletedAt !== null) return false;
    if (where.productionOrderOperationId?.in && !where.productionOrderOperationId.in.includes(row.productionOrderOperationId)) return false;
    return true;
  };
  const groupBy = (rows, { by, where }, sumField) => {
    const groups = new Map();
    for (const row of rows.filter((item) => matchesReport(item, where))) {
      const key = row[by[0]];
      const group = groups.get(key) ?? { key, sum: new Prisma.Decimal(0), min: null };
      group.sum = group.sum.plus(row[sumField] ?? 0);
      if (!group.min || row.reportDate < group.min) group.min = row.reportDate;
      groups.set(key, group);
    }
    return [...groups.values()].map((group) => ({ [by[0]]: group.key, _sum: { [sumField]: group.sum }, _min: { reportDate: group.min } }));
  };
  return {
    productionOrder: {
      findMany: async ({ where }) =>
        state.orders.filter((order) => activeOrder(order, where)).map((order) => ({
          ...order,
          operations: order.operations.filter(activeOperation).sort((left, right) => left.sequenceNo - right.sequenceNo),
        })),
    },
    operationDailyReport: { groupBy: async ({ by, where }) => groupBy([...state.operationReports, ...state.cancelledOrderReports], { by, where }, "completedQuantity") },
    employeeDailyReport: { groupBy: async ({ by, where }) => groupBy(state.employeeReports, { by, where }, "quantity") },
  };
}

async function exportReport(filters, state = fixture()) {
  const audit = { calls: [], record: async (...args) => { audit.calls.push(args); } };
  const service = new ProductionPayrollExportService(createPrisma(state), audit, { namesOf: async () => new Map() });
  const buffer = await service.exportOrderOperationProgress(filters, { id: "user-1", username: "admin" });
  const book = XLSX.read(buffer, { type: "buffer" });
  const rows = XLSX.utils.sheet_to_json(book.Sheets["订单生产工序进度统计表"], { header: 1, raw: true, defval: null });
  const headerIndex = rows.findIndex((row) => Array.isArray(row) && row[0] === "订单号" && row[1] === "工序名称");
  assert.ok(headerIndex >= 0, "必须能找到数据表头");
  return { book, rows, audit, data: rows.slice(headerIndex + 1) };
}

const cells = (row) => row.slice(0, 7).map((value) => (value === null || value === undefined ? "" : value));

test("全部订单：只列已开工工序，按订单号 + 工序顺序排列，完工数量取两源较大者", async () => {
  const { rows, data, audit } = await exportReport({});
  assert.equal(rows[0][0], "订单生产工序进度统计表");
  assert.deepEqual(cells(data[0]), ["SO-2026-001", "裁剪", "进行中", "2026-06-01", 100, 60, "60.00%"]);
  assert.deepEqual(cells(data[1]), ["SO-2026-001", "缝制", "已完工", "2026-06-03", 50, 50, "100.00%"]);
  assert.deepEqual(cells(data[2]), ["SO-2026-002", "裁剪", "已完工", "2026-06-05", 200, 250, "125.00%"]);
  // 未开工的包装、已取消工序、已取消生产单都不在「全部订单」里
  assert.equal(data.length, 3);
  assert.equal(audit.calls.length, 1);
  assert.equal(audit.calls[0][4].report_type, "订单生产工序进度统计表");
  assert.equal(audit.calls[0][4].row_count, 3);
});

test("指定单个订单：保留未开工工序，开工日期留空，计划为 0 时完成率显示「—」", async () => {
  const { rows, data } = await exportReport({ order_no: "  SO-2026-001  " });
  assert.equal(rows[1][1], "SO-2026-001");
  assert.deepEqual(cells(data[0]), ["SO-2026-001", "裁剪", "进行中", "2026-06-01", 100, 60, "60.00%"]);
  assert.deepEqual(cells(data[1]), ["SO-2026-001", "缝制", "已完工", "2026-06-03", 50, 50, "100.00%"]);
  // 包装：没有报工 → 未开工、开工日期空、计划 0 → 完成率「—」
  assert.deepEqual(cells(data[2]), ["SO-2026-001", "包装", "未开工", "", 0, 0, "—"]);
  assert.equal(data.length, 3, "已取消工序不能混进单订单视图");
});

test("指定订单只开工了一部分工序：已开工与未开工的工序同时列出，未开工不因空数据被丢掉", async () => {
  const { data } = await exportReport({ order_no: "SO-2026-002" });
  // SO-002 的裁剪有报工、缝制没有；两张工序都要在
  assert.deepEqual(data.map((row) => [row[0], row[1], row[2]]), [
    ["SO-2026-002", "裁剪", "已完工"],
    ["SO-2026-002", "缝制", "未开工"],
  ]);
});
