// T-0036 追加：未关联订单生产计量的「更正 / 删除」。
//
// 不连数据库：Prisma 用手写替身，钉住
//   1) PATCH 是部分更新：没传的字段保留原值，传了数量/单价就按同一套规则重算金额；
//   2) 更正只作用于带 standalone_measurement 标记的空订单来源行；
//   3) 删除是软删除（deletedAt / deletedBy / updatedBy），并记审计；
//   4) 更正/删除都能把可选原因写进审计详情。
const assert = require("node:assert/strict");
const test = require("node:test");
const { Prisma } = require("@prisma/client");
const { ProductionMeasurementsService } = require("../../dist/modules/production/production-measurements.service.js");

const user = { id: "user-1" };

function source(overrides = {}) {
  return {
    id: "measurement-1",
    employeeId: "employee-1",
    productionOrderId: null,
    orderNo: null,
    periodStart: new Date("2026-11-27T00:00:00.000Z"),
    periodEnd: new Date("2026-11-27T00:00:00.000Z"),
    wageMode: "piece_rate",
    quantity: new Prisma.Decimal("2"),
    durationMinutes: new Prisma.Decimal("0"),
    amount: new Prisma.Decimal("4"),
    sourceSnapshot: {
      kind: "standalone_measurement",
      employee_name: "张三",
      measurement_type: "piece_rate",
      specification_model: "50×8K",
      measurement_date: "2026-11-27",
      duration_hours: "",
      quantity: "2",
      unit_price: "2",
      amount: "4",
    },
    remark: "原备注",
    createdAt: new Date("2026-11-27T02:00:00.000Z"),
    updatedAt: new Date("2026-11-27T02:00:00.000Z"),
    employee: { id: "employee-1", employeeNo: "E001", name: "张三" },
    ...overrides,
  };
}

function build({ current = source(), employee = { id: "employee-1", name: "张三", employmentStatus: "active" } } = {}) {
  const writes = [];
  const audits = [];
  const prisma = {
    employee: { findFirst: async () => employee },
    productionPayrollSource: {
      findFirst: async ({ where }) => (where.id === current.id ? current : null),
      update: async ({ where, data }) => {
        writes.push(data);
        return { ...current, ...data, id: where.id };
      },
    },
  };
  const audit = {
    create: () => ({ createdBy: user.id, updatedBy: user.id }),
    update: () => ({ updatedBy: user.id }),
    softDelete: () => ({ deletedAt: new Date("2026-12-01T00:00:00.000Z"), deletedBy: user.id, updatedBy: user.id }),
    record: async (...args) => audits.push(args),
  };
  return { service: new ProductionMeasurementsService(prisma, audit), writes, audits };
}

test("更正：只传数量与单价时保留工人/类型/日期/规格，并按同一口径重算金额与快照", async () => {
  const { service, writes, audits } = build();
  const result = await service.update("measurement-1", { quantity: "5", unit_price: "3", reason: "数量录错" }, user);

  assert.equal(writes.length, 1);
  assert.equal(writes[0].employeeId, "employee-1");
  assert.equal(writes[0].wageMode, "piece_rate");
  assert.equal(writes[0].periodStart.toISOString().slice(0, 10), "2026-11-27");
  assert.equal(writes[0].quantity.toString(), "5");
  assert.equal(writes[0].amount.toString(), "15", "金额 = 数量 × 单价");
  assert.equal(writes[0].durationMinutes.toString(), "0");
  assert.equal(writes[0].remark, "原备注", "没传备注时保留原值");
  assert.equal(writes[0].sourceSnapshot.quantity, "5");
  assert.equal(writes[0].sourceSnapshot.unit_price, "3");
  assert.equal(writes[0].sourceSnapshot.amount, "15");
  assert.equal(writes[0].sourceSnapshot.measurement_date, "2026-11-27");
  assert.equal(writes[0].updatedBy, user.id);

  assert.equal(result.quantity, "5");
  assert.equal(result.amount, "15");
  assert.equal(audits[0][0], "production_measurement.update");
  assert.equal(audits[0][3], "measurement-1");
  assert.equal(audits[0][4].reason, "数量录错");
  assert.equal(audits[0][4].before.quantity, "2");
  assert.equal(audits[0][4].before.amount, "4");
});

test("更正：换成停用工人被拒绝；原工人后来停用则仍可改数量", async () => {
  const other = { id: "employee-2", name: "李四", employmentStatus: "left" };
  const { service } = build({ employee: other });
  await assert.rejects(
    () => service.update("measurement-1", { employee_id: "employee-2" }, user),
    (error) => error.getResponse().code === "PRODUCTION_MEASUREMENT_EMPLOYEE_INACTIVE",
  );

  const { service: sameEmployee } = build({ employee: { id: "employee-1", name: "张三", employmentStatus: "left" } });
  const result = await sameEmployee.update("measurement-1", { quantity: "6" }, user);
  assert.equal(result.quantity, "6", "没换工人时，历史计量的数量仍可更正");
});

test("删除：只做软删除并记审计，未关联订单/工序行才允许", async () => {
  const { service, writes, audits } = build();
  const result = await service.remove("measurement-1", user, "重复录入");

  assert.equal(writes.length, 1);
  assert.ok(writes[0].deletedAt instanceof Date, "必须写 deletedAt，不能物理删除");
  assert.equal(writes[0].deletedBy, user.id);
  assert.equal(writes[0].updatedBy, user.id);
  assert.equal(result.id, "measurement-1");
  assert.equal(audits[0][0], "production_measurement.delete");
  assert.equal(audits[0][4].reason, "重复录入");
  assert.equal(audits[0][4].quantity, "2");
});

test("非 standalone / 已关联订单的行：更正与删除都按不存在处理", async () => {
  for (const current of [source({ sourceSnapshot: { kind: "something_else" } }), source({ productionOrderId: "production-order-1", orderNo: "DL260001" })]) {
    const { service } = build({ current });
    await assert.rejects(() => service.update(current.id, { quantity: "5" }, user), (error) => error.getResponse().code === "PRODUCTION_MEASUREMENT_NOT_FOUND");
    await assert.rejects(() => service.remove(current.id, user), (error) => error.getResponse().code === "PRODUCTION_MEASUREMENT_NOT_FOUND");
  }
});
