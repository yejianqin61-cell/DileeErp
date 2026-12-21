// T-0036：未关联订单的生产计量要按计量日期进入「当月工序明细总表」。
//
// 不连数据库：Prisma 用手写替身，重点钉住
//   1) 只认 source_snapshot.kind = standalone_measurement、且订单/生产单都为空的来源行；
//   2) 月份按计量日期（period_start / measurement_date）切，别的月份与别的空订单来源不能混入；
//   3) 明细字段（日期、工人、计薪方式、数量、时长、单价、金额、规格、备注、审计）与汇总数字正确；
//   4) 查询本身带上 period_start 的月份范围，避免把整表读进内存再过滤。
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Prisma } = require("@prisma/client");
const XLSX = require("xlsx");
const { ProductionPayrollExportService } = require("../dist/modules/production/production-payroll-export.service.js");

const user = { id: "user-1", username: "admin" };

function measurement(overrides = {}) {
  return {
    id: "measurement-1",
    employeeId: "employee-1",
    productionOrderId: null,
    orderNo: null,
    periodStart: new Date("2026-09-05T00:00:00.000Z"),
    periodEnd: new Date("2026-09-05T00:00:00.000Z"),
    wageMode: "piece_rate",
    quantity: new Prisma.Decimal("12.5"),
    durationMinutes: new Prisma.Decimal("0"),
    amount: new Prisma.Decimal("30"),
    sourceSnapshot: {
      kind: "standalone_measurement",
      employee_name: "张三",
      measurement_type: "piece_rate",
      specification_model: "50×8K / 黑色",
      measurement_date: "2026-09-05",
      duration_hours: "",
      quantity: "12.5",
      unit_price: "2.4",
      amount: "30",
    },
    remark: "无订单返工",
    createdAt: new Date("2026-09-05T01:00:00.000Z"),
    updatedAt: new Date("2026-09-06T02:00:00.000Z"),
    createdBy: "user-1",
    updatedBy: "user-2",
    employee: { employeeNo: "E001", name: "张三", employeeType: "workshop", department: { name: "车间" } },
    ...overrides,
  };
}

function build({ sources = [], reports = [] } = {}) {
  const calls = { source: null };
  const prisma = {
    employeeDailyReport: { findMany: async () => reports },
    operationCatalog: { findFirst: async () => null },
    productionPayrollSource: { findMany: async (args) => { calls.source = args; return sources; } },
  };
  const audit = { record: async () => undefined };
  // 姓名只解析一次；借不同的姓名验证创建人/最后修改人没有串位。
  const actors = { namesOf: async (ids) => new Map([...new Set(ids.filter(Boolean))].map((id) => [id, id === "user-2" ? "李四" : "王五"])) };
  return { service: new ProductionPayrollExportService(prisma, audit, actors), calls };
}

function rowsOf(buffer) {
  const book = XLSX.read(buffer, { type: "buffer" });
  const sheet = book.Sheets[book.SheetNames[0]];
  return XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null });
}

function summaryRow(rows, label) {
  return rows.find((row) => Array.isArray(row) && row[0] === null && row[1] === label);
}

test("当月工序明细总表：未关联订单计量按计量日期导入明细与汇总", async () => {
  const timed = measurement({
    id: "measurement-2",
    wageMode: "time_rate",
    quantity: new Prisma.Decimal("0"),
    durationMinutes: new Prisma.Decimal("90"),
    amount: new Prisma.Decimal("30"),
    sourceSnapshot: { kind: "standalone_measurement", employee_name: "张三", measurement_type: "time_rate", specification_model: "", measurement_date: "2026-09-06", duration_hours: "1.5", quantity: "0", unit_price: "20", amount: "30" },
    remark: null,
    periodStart: new Date("2026-09-06T00:00:00.000Z"),
    periodEnd: new Date("2026-09-06T00:00:00.000Z"),
  });
  const { service, calls } = build({ sources: [measurement(), timed] });

  const rows = rowsOf(await service.exportMonthlyOperations({ month: "2026-09" }, user));

  // 查询必须把月份下推到数据库：period_start ∈ [2026-09-01, 2026-10-01)
  assert.ok(calls.source, "必须查询 production_payroll_sources");
  assert.equal(calls.source.where.productionOrderId, null);
  assert.equal(calls.source.where.orderNo, null);
  assert.equal(calls.source.where.periodStart.gte.toISOString(), "2026-09-01T00:00:00.000Z");
  assert.equal(calls.source.where.periodStart.lt.toISOString(), "2026-10-01T00:00:00.000Z");

  const pieceRow = rows.find((row) => Array.isArray(row) && row[0] === "（未关联订单）" && row[3] === "2026-09-05");
  assert.ok(pieceRow, "计件计量明细必须出现在当月总表里");
  assert.equal(pieceRow[1], "（无生产单）");
  assert.equal(pieceRow[2], "未关联订单计量", "不能冒充真实工序");
  assert.equal(pieceRow[4], "E001");
  assert.equal(pieceRow[5], "张三");
  assert.equal(pieceRow[6], "车间");
  assert.equal(pieceRow[7], "车间");
  assert.equal(pieceRow[8], "计件");
  assert.equal(pieceRow[9], 12.5);
  assert.equal(pieceRow[10], null, "计件行不输出时长");
  assert.equal(pieceRow[11], 2.4);
  assert.equal(pieceRow[12] ?? "", "", "未关联订单计量没有颜色，颜色格留空");
  assert.equal(pieceRow[13], 30);
  assert.match(pieceRow[14], /规格型号：50×8K \/ 黑色/);
  assert.match(pieceRow[14], /无订单返工/);
  assert.deepEqual(pieceRow.slice(-4), ["王五", "2026-09-05 09:00", "李四", "2026-09-06 10:00"]);

  const timeRow = rows.find((row) => Array.isArray(row) && row[0] === "（未关联订单）" && row[3] === "2026-09-06");
  assert.ok(timeRow, "计时计量明细必须出现在当月总表里");
  assert.equal(timeRow[8], "计时");
  assert.equal(timeRow[9], 0);
  assert.equal(timeRow[10], 1.5, "90 分钟必须展示为 1.5 小时");
  assert.equal(timeRow[11], 20);
  assert.equal(timeRow[13], 30);

  const summary = summaryRow(rows, "未关联订单计量");
  assert.ok(summary, "汇总区必须单列未关联订单计量，不能并进真实工序");
  assert.equal(summary[2], 12.5, "件数合计 = 计件 12.5 + 计时工人填报的 0");
  assert.equal(summary[3], 12.5);
  assert.equal(summary[4], 0);
  assert.equal(summary[5], 1.5);
  assert.equal(summary[6], 60);

  assert.ok(rows.some((row) => Array.isArray(row) && row[0] === "说明" && String(row[1]).includes("不参与工资结算")));
});

test("当月工序明细总表：别的月份、非 standalone、以及仍有关联订单的空订单来源都不导入", async () => {
  const otherMonth = measurement({ id: "other-month", periodStart: new Date("2026-10-01T00:00:00.000Z"), periodEnd: new Date("2026-10-01T00:00:00.000Z"), sourceSnapshot: { kind: "standalone_measurement", employee_name: "张三", measurement_type: "piece_rate", measurement_date: "2026-10-01", unit_price: "2.4" } });
  const otherKind = measurement({ id: "other-kind", sourceSnapshot: { kind: "something_else" } });
  const linked = measurement({ id: "linked", productionOrderId: "production-order-1", orderNo: "DL260001" });
  const { service } = build({ sources: [otherMonth, otherKind, linked] });

  const rows = rowsOf(await service.exportMonthlyOperations({ month: "2026-09" }, user));

  assert.equal(rows.filter((row) => Array.isArray(row) && row[0] === "（未关联订单）").length, 0, "非本月/非 standalone/有关联订单的行都不得导入");
  assert.equal(summaryRow(rows, "未关联订单计量"), undefined, "没有可导入的计量时不应出现空的汇总行");
});

test("当月工序明细总表：计量与员工日报按日期混排，原有日报明细不受影响", async () => {
  const report = {
    id: "report-1",
    orderNo: "DL260001",
    productionOrderNoSnapshot: "MO-260001",
    operationNameSnapshot: "缝制",
    reportDate: new Date("2026-09-04T00:00:00.000Z"),
    wageMode: "piece_rate",
    quantity: new Prisma.Decimal("8"),
    durationMinutes: new Prisma.Decimal("0"),
    unitPrice: new Prisma.Decimal("3"),
    calculatedAmount: new Prisma.Decimal("24"),
    remark: "日报备注",
    employeeNameSnapshot: "李四",
    employee: { employeeNo: "E002", employeeType: "workshop", department: { name: "车间" } },
    productionOrderOperation: { id: "operation-1", targetQuantity: new Prisma.Decimal("500") },
    createdBy: "user-1",
    updatedBy: "user-1",
    createdAt: new Date("2026-09-04T01:00:00.000Z"),
    updatedAt: new Date("2026-09-04T01:00:00.000Z"),
  };
  const { service } = build({ reports: [report], sources: [measurement()] });

  const rows = rowsOf(await service.exportMonthlyOperations({ month: "2026-09" }, user));
  const detailIndexes = rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => Array.isArray(row) && (row[0] === "DL260001" || row[0] === "（未关联订单）"))
    .map(({ index }) => index);
  assert.equal(detailIndexes.length, 2);
  assert.ok(detailIndexes[0] < detailIndexes[1], "9/4 的日报应排在 9/5 的计量之前");
  assert.ok(rows.some((row) => Array.isArray(row) && row[0] === "DL260001" && row[3] === "2026-09-04"));
});
