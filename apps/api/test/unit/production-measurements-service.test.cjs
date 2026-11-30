// T-0035：未关联订单生产计量的服务行为测试。
//
// 不连数据库：Prisma 用手写替身，重点钉住
//   1) 计件/计时的金额与时长换算口径；
//   2) 必填校验（计件数量、计时时长、单价、计量类型）；
//   3) 落库时订单字段必须为空，扩展字段写进 source_snapshot，并带 standalone_measurement 标记；
//   4) 列表只返回带标记的未关联订单行，不把别的空订单来源混进来。
const assert = require("node:assert/strict");
const test = require("node:test");
const { Prisma } = require("@prisma/client");
const { ProductionMeasurementsService } = require("../../dist/modules/production/production-measurements.service.js");

const user = { id: "user-1" };

function auditStub() {
  const records = [];
  return { records, create: () => ({ createdBy: user.id, updatedBy: user.id }), update: () => ({ updatedBy: user.id }), record: async (...args) => records.push(args) };
}

function serviceWith({ employee = { id: "employee-1", name: "张三", employmentStatus: "active" }, rows = [] } = {}) {
  const writes = [];
  const prisma = {
    employee: { findFirst: async () => employee },
    productionPayrollSource: {
      create: async ({ data }) => {
        writes.push(data);
        return { ...data, id: `measurement-${writes.length}`, createdAt: new Date("2026-11-27T02:00:00.000Z"), employee };
      },
      findMany: async () => rows,
    },
  };
  const audit = auditStub();
  return { service: new ProductionMeasurementsService(prisma, audit), writes, audit };
}

test("计件计量：数量 × 单价，订单字段为空，扩展字段进快照并记审计", async () => {
  const { service, writes, audit } = serviceWith();
  const result = await service.create({
    employee_id: "employee-1",
    measurement_type: "piece_rate",
    specification_model: " 50×8K / 黑色 ",
    measurement_date: "2026-11-27",
    quantity: "12.5",
    unit_price: "2.4",
    remark: " 无订单返工 ",
  }, user);

  assert.equal(writes.length, 1);
  assert.equal(writes[0].productionOrderId, null, "未关联订单：生产单必须为空");
  assert.equal(writes[0].orderNo, null, "未关联订单：订单号必须为空");
  assert.equal(writes[0].wageMode, "piece_rate");
  assert.equal(writes[0].quantity.toString(), "12.5");
  assert.equal(writes[0].durationMinutes.toString(), "0");
  assert.equal(writes[0].amount.toString(), "30");
  assert.equal(writes[0].remark, "无订单返工");
  assert.equal(writes[0].sourceSnapshot.kind, "standalone_measurement");
  assert.equal(writes[0].sourceSnapshot.employee_name, "张三");
  assert.equal(writes[0].sourceSnapshot.specification_model, "50×8K / 黑色");
  assert.equal(writes[0].sourceSnapshot.unit_price, "2.4");
  assert.equal(result.amount, "30");
  assert.equal(audit.records[0][0], "production_measurement.create");
  assert.equal(audit.records[0][1], "production_measurement");
});

test("计时计量：时长（小时）× 单价，落库分钟数 = 小时 × 60", async () => {
  const { service, writes } = serviceWith();
  const result = await service.create({
    employee_id: "employee-1",
    measurement_type: "time_rate",
    measurement_date: "2026-11-27",
    duration_hours: "1.5",
    unit_price: "20",
  }, user);

  assert.equal(writes[0].wageMode, "time_rate");
  assert.equal(writes[0].durationMinutes.toString(), "90");
  assert.equal(writes[0].quantity.toString(), "0");
  assert.equal(writes[0].amount.toString(), "30");
  assert.equal(writes[0].sourceSnapshot.duration_hours, "1.5");
  assert.equal(result.duration_hours, "1.5");
});

test("必填校验：计件缺数量、计时缺时长、类型无效、单价缺失都返回 422 业务码", async () => {
  const { service } = serviceWith();
  const cases = [
    [{ employee_id: "employee-1", measurement_type: "piece_rate", unit_price: "2" }, "PRODUCTION_MEASUREMENT_QUANTITY_REQUIRED"],
    [{ employee_id: "employee-1", measurement_type: "time_rate", unit_price: "2" }, "PRODUCTION_MEASUREMENT_DURATION_REQUIRED"],
    [{ employee_id: "employee-1", measurement_type: "other", quantity: "1", unit_price: "2" }, "INVALID_PRODUCTION_MEASUREMENT_TYPE"],
    [{ employee_id: "employee-1", measurement_type: "piece_rate", quantity: "1" }, "PRODUCTION_MEASUREMENT_UNIT_PRICE_REQUIRED"],
  ];
  for (const [input, code] of cases) {
    await assert.rejects(() => service.create(input, user), (error) => error.getResponse().code === code, code);
  }
});

test("停用/离职工人不能新登记", async () => {
  const { service } = serviceWith({ employee: { id: "employee-1", name: "张三", employmentStatus: "left" } });
  await assert.rejects(
    () => service.create({ employee_id: "employee-1", measurement_type: "piece_rate", quantity: "1", unit_price: "2" }, user),
    (error) => error.getResponse().code === "PRODUCTION_MEASUREMENT_EMPLOYEE_INACTIVE",
  );
});

test("列表只返回 standalone_measurement 标记的未关联订单行，并按条数给出 total", async () => {
  const standalone = {
    id: "m1",
    employeeId: "employee-1",
    periodStart: new Date("2026-11-27T00:00:00.000Z"),
    wageMode: "piece_rate",
    quantity: new Prisma.Decimal("2"),
    durationMinutes: new Prisma.Decimal("0"),
    amount: new Prisma.Decimal("4"),
    sourceSnapshot: { kind: "standalone_measurement", employee_name: "张三", measurement_type: "piece_rate", specification_model: "50×8K", measurement_date: "2026-11-27", duration_hours: "", quantity: "2", unit_price: "2", amount: "4" },
    remark: null,
    createdAt: new Date("2026-11-27T02:00:00.000Z"),
    employee: { id: "employee-1", employeeNo: "E001", name: "张三" },
  };
  const unrelated = { ...standalone, id: "m2", sourceSnapshot: { kind: "something_else" } };
  const { service } = serviceWith({ rows: [standalone, unrelated] });
  const result = await service.list({ page: 1, page_size: 20 });
  assert.equal(result.total, 1);
  assert.equal(result.data.length, 1);
  assert.equal(result.data[0].id, "m1");
  assert.equal(result.data[0].worker_name, "张三");
  assert.equal(result.data[0].specification_model, "50×8K");
  assert.equal(result.data[0].amount, "4");
});
