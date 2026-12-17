// 批量员工日报事务去重与防连接池风暴回归测试（2026-12-15 线上 25s 事务过期 500 根治）。
//
// 锁死四条性能与口径防线：
//   1. 事务外前置校验：整批同单同工序同日只查 1 次 productionOrder、1 次 productionOrderOperation，员工按去重集合批量查；
//   2. 事务内工序日差异对账（reconcileDailyDiscrepancy / operationDailyReport.aggregate）整批只跑 1 次（旧实现跑 N 次）；
//   3. 薪资来源聚合（productionPayrollSource.upsert）按 (employeeId, wageMode) 去重执行，且同一员工多条日报（或计件+计时混合）
//      对工资台账（reconcilePayrollLedgers / paid_ledger_blocked 审计）只触发 1 次，绝不产生重复阻塞审计事件；
//   4. 事务提交后按输入顺序批量一次回查（1 次 findMany），不再发 N 次并发 findFirst 打爆连接池。
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Prisma } = require("@prisma/client");
const { EmployeeDailyReportsService } = require("../../dist/modules/production/employee-daily-reports.service.js");

const order = { id: "order-1", orderNo: "SO-1", productionOrderNo: "MO-1", executionMode: "in_house", status: "in_progress" };
const operation = { id: "operation-1", productionOrderId: "order-1", operationNameSnapshot: "缝制", status: "active", targetQuantity: new Prisma.Decimal("500") };

const employees = new Map([
  ["emp-1", { id: "emp-1", name: "张三", employeeNo: "E001", employmentStatus: "active", employeeType: "workshop", hiredOn: null, leftOn: null }],
  ["emp-2", { id: "emp-2", name: "李四", employeeNo: "E002", employmentStatus: "active", employeeType: "workshop", hiredOn: null, leftOn: null }],
]);

test("createBatch 20 条混合条目：前置引用、日差异对账、薪资来源与台账审计全部去重，且提交后单次批量回查保持原序", async () => {
  const rows = [];
  const counts = {
    preOrderFindFirst: 0,
    preOpFindFirst: 0,
    preEmpFindMany: 0,
    opReportAggregate: 0,
    payrollSourceUpsert: 0,
    paidBlockedAudits: 0,
    postFindFirstById: 0,
    postFindManyByIds: 0,
  };
  let inTx = false;

  const makeClient = (txMode) => ({
    $queryRaw: async () => [],
    productionOrder: {
      findFirst: async () => {
        if (!txMode) counts.preOrderFindFirst += 1;
        return order;
      },
      findUniqueOrThrow: async () => order,
    },
    productionOrderOperation: {
      findFirst: async () => {
        if (!txMode) counts.preOpFindFirst += 1;
        return operation;
      },
      findUniqueOrThrow: async () => operation,
    },
    employee: {
      findFirst: async ({ where }) => employees.get(where.id) ?? null,
      findMany: async ({ where }) => {
        if (!txMode) counts.preEmpFindMany += 1;
        const ids = where?.id?.in ?? [];
        return ids.map((id) => employees.get(id)).filter(Boolean);
      },
    },
    operationDailyReport: {
      aggregate: async () => {
        counts.opReportAggregate += 1;
        return { _sum: { completedQuantity: new Prisma.Decimal("200") } };
      },
    },
    productionDailyAlert: { findUnique: async () => null, upsert: async () => ({}), update: async () => ({}) },
    productionPayrollSource: {
      findFirst: async () => null,
      findMany: async () => [],
      upsert: async () => {
        counts.payrollSourceUpsert += 1;
        return {};
      },
      update: async () => ({}),
    },
    payrollLedger: {
      findMany: async ({ where }) => {
        // emp-1 存在一张已付款工资台账：验证同批 15 条 emp-1（含计件+计时）只写 1 条 paid_ledger_blocked 审计
        if (where.employeeId === "emp-1" && Array.isArray(where.status?.in)) {
          return [{ id: "ledger-paid-1", ledgerNo: "PL-001", periodStart: new Date("2026-09-01T00:00:00.000Z"), periodEnd: new Date("2026-09-30T00:00:00.000Z"), status: "paid" }];
        }
        return [];
      },
      updateMany: async () => ({ count: 0 }),
      update: async () => ({}),
    },
    auditEvent: {
      create: async ({ data }) => {
        if (data.action === "production_payroll_source.paid_ledger_blocked") {
          counts.paidBlockedAudits += 1;
        }
        return {};
      },
    },
    employeeDailyReport: {
      findFirst: async ({ where }) => {
        if (!inTx && where?.id) counts.postFindFirstById += 1;
        if (where?.id) return rows.find((r) => r.id === where.id && !r.deletedAt) ?? null;
        if (where?.idempotencyKey) return rows.find((r) => r.idempotencyKey === where.idempotencyKey && !r.deletedAt) ?? null;
        return null;
      },
      findMany: async ({ where }) => {
        if (!inTx && where?.id?.in) {
          counts.postFindManyByIds += 1;
          const set = new Set(where.id.in);
          return rows.filter((r) => set.has(r.id) && !r.deletedAt);
        }
        return rows.filter((r) => {
          if (r.deletedAt) return false;
          if (where?.employeeId && r.employeeId !== where.employeeId) return false;
          if (where?.wageMode && r.wageMode !== where.wageMode) return false;
          return true;
        });
      },
      create: async ({ data }) => {
        const row = {
          id: `rep-${rows.length + 1}`,
          version: 1,
          ...data,
          employee: employees.get(data.employeeId),
          productionOrder: order,
          productionOrderOperation: operation,
        };
        rows.push(row);
        return row;
      },
      aggregate: async () => ({ _sum: { quantity: new Prisma.Decimal("200"), calculatedAmount: new Prisma.Decimal("400") } }),
    },
  });

  const outer = makeClient(false);
  const txClient = makeClient(true);
  const prisma = {
    ...outer,
    $transaction: async (fn) => {
      inTx = true;
      try {
        return await fn(txClient);
      } finally {
        inTx = false;
      }
    },
  };
  const audit = { create: () => ({}), update: () => ({}), softDelete: () => ({ deletedAt: new Date() }), record: async () => undefined };
  const progress = { recalculateInTransaction: async () => undefined };
  const service = new EmployeeDailyReportsService(prisma, audit, progress);

  // 构造 20 条输入：emp-1 计件 × 10 + emp-1 计时 × 5 + emp-2 计件 × 5（含两条相同 idempotency_key）
  const inputs = [];
  for (let i = 0; i < 10; i += 1) {
    inputs.push({ production_order_id: "order-1", production_order_operation_id: "operation-1", employee_id: "emp-1", report_date: "2026-09-03", wage_mode: "piece_rate", quantity: "10", unit_price: "2", remark: `p-${i}` });
  }
  for (let i = 0; i < 5; i += 1) {
    inputs.push({ production_order_id: "order-1", production_order_operation_id: "operation-1", employee_id: "emp-1", report_date: "2026-09-03", wage_mode: "time_rate", duration_hours: "1.5", unit_price: "20", remark: `t-${i}` });
  }
  for (let i = 0; i < 5; i += 1) {
    inputs.push({
      production_order_id: "order-1",
      production_order_operation_id: "operation-1",
      employee_id: "emp-2",
      report_date: "2026-09-03",
      wage_mode: "piece_rate",
      quantity: "8",
      unit_price: "2.5",
      remark: `e2-${i}`,
      ...(i >= 3 ? { idempotency_key: "dup-batch-key" } : {}),
    });
  }

  const created = await service.createBatch(inputs, { id: "user-1" });

  assert.equal(created.length, 20, "返回数组长度必须与输入条目一一对应");
  assert.equal(rows.length, 19, "同批重复 idempotency_key 复用同一条记录");
  assert.equal(created[18].id, created[19].id, "幂等命中条目返回相同 id");
  assert.equal(created[0].remark, "p-0");
  assert.equal(created[14].remark, "t-4");
  assert.equal(created[17].remark, "e2-2");

  // 核心去重断言
  assert.equal(counts.preOrderFindFirst, 1, "前置生产单只查 1 次");
  assert.equal(counts.preOpFindFirst, 1, "前置工序只查 1 次");
  assert.equal(counts.preEmpFindMany, 1, "前置员工按去重 ID 批量查 1 次");
  assert.equal(counts.opReportAggregate, 2, "工序日差异对账整批只跑 1 次（当日+累计共 2 次 aggregate，旧实现跑 40 次）");
  assert.equal(counts.payrollSourceUpsert, 3, "薪资来源按 (emp-1/piece, emp-1/time, emp-2/piece) 3 个组合各算 1 次");
  assert.equal(counts.paidBlockedAudits, 1, "同一员工已付台账阻塞审计整批只写 1 次，绝不重复轰炸审计表");
  assert.equal(counts.postFindFirstById, 0, "提交后不得再逐条发 N 次 findFirst");
  assert.equal(counts.postFindManyByIds, 1, "提交后单次 findMany 批量回查");
});

test("[P1 回归] createBatch 幂等重放（全量或部分命中已有 idempotency_key）：未新增日报的员工绝不触发已确认工资台账过期或伪造审计事件", async () => {
  const existingEmp1 = {
    id: "rep-existing-1",
    idempotencyKey: "idem-emp1",
    productionOrderId: "order-1",
    productionOrderOperationId: "operation-1",
    employeeId: "emp-1",
    orderNo: "SO-1",
    reportDate: new Date("2026-09-03T00:00:00.000Z"),
    wageMode: "piece_rate",
    quantity: new Prisma.Decimal("10"),
    durationMinutes: null,
    calculatedAmount: new Prisma.Decimal("20"),
    employeeNameSnapshot: "张三",
    employee: employees.get("emp-1"),
    productionOrder: order,
    productionOrderOperation: operation,
  };
  const rows = [existingEmp1];
  let emp1LedgerStatus = "confirmed";
  const auditActions = [];
  let reconcileCalls = 0;
  let progressCalls = 0;

  const client = {
    $queryRaw: async () => [],
    productionOrder: { findFirst: async () => order, findUniqueOrThrow: async () => order },
    productionOrderOperation: { findFirst: async () => operation, findUniqueOrThrow: async () => operation },
    employee: {
      findFirst: async ({ where }) => employees.get(where.id) ?? null,
      findMany: async ({ where }) => (where?.id?.in ?? []).map((id) => employees.get(id)).filter(Boolean),
    },
    operationDailyReport: {
      aggregate: async () => {
        reconcileCalls += 1;
        return { _sum: { completedQuantity: new Prisma.Decimal("10") } };
      },
    },
    productionDailyAlert: { findUnique: async () => null, upsert: async () => ({}), update: async () => ({}) },
    productionPayrollSource: { findFirst: async () => null, findMany: async () => [], upsert: async () => ({}), update: async () => ({}) },
    payrollLedger: {
      findMany: async ({ where }) => {
        if (where.employeeId === "emp-1" && Array.isArray(where.status?.in)) {
          return [{ id: "ledger-emp1", ledgerNo: "PL-EMP1", periodStart: new Date("2026-09-01T00:00:00.000Z"), periodEnd: new Date("2026-09-30T00:00:00.000Z"), status: emp1LedgerStatus }];
        }
        return [];
      },
      updateMany: async () => {
        emp1LedgerStatus = "expired";
        return { count: 1 };
      },
      update: async () => ({}),
    },
    auditEvent: {
      create: async ({ data }) => {
        auditActions.push(data.action);
        return {};
      },
    },
    employeeDailyReport: {
      findFirst: async ({ where }) => {
        if (where?.idempotencyKey) return rows.find((r) => r.idempotencyKey === where.idempotencyKey) ?? null;
        if (where?.id) return rows.find((r) => r.id === where.id) ?? null;
        return null;
      },
      findMany: async ({ where }) => {
        if (where?.id?.in) return rows.filter((r) => where.id.in.includes(r.id));
        return rows.filter((r) => (!where?.employeeId || r.employeeId === where.employeeId) && (!where?.wageMode || r.wageMode === where.wageMode));
      },
      create: async ({ data }) => {
        const created = { id: `rep-${rows.length + 1}`, ...data, employee: employees.get(data.employeeId), productionOrder: order, productionOrderOperation: operation };
        rows.push(created);
        return created;
      },
      aggregate: async () => ({ _sum: { quantity: new Prisma.Decimal("10"), calculatedAmount: new Prisma.Decimal("20") } }),
    },
  };
  const prisma = { ...client, $transaction: async (fn) => fn(client) };
  const audit = { create: () => ({}), update: () => ({}), softDelete: () => ({ deletedAt: new Date() }), record: async () => undefined };
  const progress = { recalculateInTransaction: async () => { progressCalls += 1; } };
  const service = new EmployeeDailyReportsService(prisma, audit, progress);

  // 1) 全量幂等重试：不应触发任何对账、进度重算、工资台账过期或审计写入
  const replay = await service.createBatch([
    { production_order_id: "order-1", production_order_operation_id: "operation-1", employee_id: "emp-1", report_date: "2026-09-03", wage_mode: "piece_rate", quantity: "10", unit_price: "2", idempotency_key: "idem-emp1" },
  ], { id: "user-1" });
  assert.equal(replay.length, 1);
  assert.equal(replay[0].id, "rep-existing-1");
  assert.equal(emp1LedgerStatus, "confirmed", "纯幂等重放绝不能把已确认工资台账打成 expired");
  assert.deepEqual(auditActions, [], "纯幂等重放绝不能写入台账过期审计事件");
  assert.equal(reconcileCalls, 0);
  assert.equal(progressCalls, 0);

  // 2) 部分幂等命中（emp-1 命中旧幂等键 + emp-2 新增）：仅对新增的 emp-2 同步薪资，emp-1 的已确认台账仍保持不动
  const mixed = await service.createBatch([
    { production_order_id: "order-1", production_order_operation_id: "operation-1", employee_id: "emp-1", report_date: "2026-09-03", wage_mode: "piece_rate", quantity: "10", unit_price: "2", idempotency_key: "idem-emp1" },
    { production_order_id: "order-1", production_order_operation_id: "operation-1", employee_id: "emp-2", report_date: "2026-09-03", wage_mode: "piece_rate", quantity: "5", unit_price: "2", idempotency_key: "idem-emp2-new" },
  ], { id: "user-1" });
  assert.equal(mixed.length, 2);
  assert.equal(emp1LedgerStatus, "confirmed", "混合批次中幂等命中的 emp-1 台账也不得被误伤过期");
  assert.deepEqual(auditActions, []);
  assert.equal(progressCalls, 1);
});
