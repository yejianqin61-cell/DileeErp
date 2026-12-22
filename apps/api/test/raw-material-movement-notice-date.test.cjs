const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Prisma } = require("@prisma/client");
const { RawMaterialMovementsService } = require("../dist/modules/production/raw-material-movements.service.js");

const user = { id: "1f7d261d-0089-4d32-9aa1-19942c41cb1d", username: "operator", display_name: "操作员" };

function createHarness() {
  const created = [];
  const auditDetails = [];
  const audit = {
    create: () => ({ createdBy: user.id, updatedBy: user.id }),
    update: () => ({ updatedBy: user.id }),
    record: async (_action, _type, _actor, _id, details) => { auditDetails.push(details); },
  };
  const prisma = {
    productionOrder: { findFirst: async () => ({ id: "order-1", orderNo: "DL260001", executionMode: "in_house", status: "in_progress" }) },
    rawMaterialMovement: {
      create: async ({ data }) => { created.push(data); return { id: "movement-1", ...data }; },
    },
  };
  const service = new RawMaterialMovementsService(prisma, audit, {});
  service.previewLines = async () => ({ lines: [{ material_id: "material-1", unit_id: "unit-1", quantity: "2", bom_reference_quantity: null, remark: undefined }] });
  return { service, created, auditDetails };
}

test("新建领料单：notice_date 保存为出库通知日期，并在返回中给出 noticeDate / notice_date 别名", async () => {
  const { service, created, auditDetails } = createHarness();
  const movement = await service.createIssue({
    production_order_id: "order-1",
    notice_date: "2026-02-03",
    lines: [{ material_id: "material-1", quantity: "2" }],
  }, user);

  assert.equal(created.length, 1);
  assert.equal(created[0].businessDate.toISOString().slice(0, 10), "2026-02-03");
  assert.equal(movement.noticeDate, "2026-02-03");
  assert.equal(movement.notice_date, "2026-02-03");
  assert.equal(auditDetails[0].notice_date, "2026-02-03");
});

test("新建领料单：不传通知日期时默认当天（沿用原 business_date 默认口径）", async () => {
  const { service, created } = createHarness();
  const before = Date.now();
  const movement = await service.createIssue({
    production_order_id: "order-1",
    lines: [{ material_id: "material-1", quantity: "2" }],
  }, user);

  assert.ok(created[0].businessDate instanceof Date);
  assert.ok(Math.abs(created[0].businessDate.getTime() - before) < 10_000, "未传 notice_date 时应为当天当前时间");
  assert.equal(movement.notice_date, created[0].businessDate.toISOString().slice(0, 10));
});

test("新建领料单：旧请求字段 business_date 仍兼容，且 notice_date 优先", async () => {
  const { service, created } = createHarness();
  await service.createIssue({
    production_order_id: "order-1",
    business_date: "2026-01-02",
    notice_date: "2026-02-03",
    lines: [{ material_id: "material-1", quantity: "2" }],
  }, user);
  assert.equal(created[0].businessDate.toISOString().slice(0, 10), "2026-02-03");
});

test("补料单同样支持通知日期", async () => {
  const { service, created } = createHarness();
  const movement = await service.createReplenishment({
    production_order_id: "order-1",
    reason: "坏片补料",
    notice_date: "2026-02-04",
    lines: [{ material_id: "material-1", quantity: "2" }],
  }, user);
  assert.equal(created[0].businessDate.toISOString().slice(0, 10), "2026-02-04");
  assert.equal(movement.notice_date, "2026-02-04");
});

test("编辑草稿：修改 notice_date 会更新原单的日期列并返回别名", async () => {
  const updated = [];
  const current = {
    id: "movement-1", movementNo: "MI-1", documentType: "issue", status: "draft", productionOrderId: "order-1", orderNo: "DL260001",
    businessDate: new Date("2026-01-02"),
    lines: [{ id: "line-1", materialId: "material-1", unitId: "unit-1", quantity: new Prisma.Decimal("2"), remark: null }],
  };
  const tx = {
    $queryRaw: async () => [],
    rawMaterialMovement: {
      findFirst: async () => ({ ...current, lines: undefined }),
      update: async ({ data }) => { updated.push(data); return { ...current, ...data }; },
    },
    rawMaterialMovementLine: { updateMany: async () => ({ count: 1 }) },
    rawMaterialMovementRisk: { updateMany: async () => ({ count: 0 }) },
  };
  const audit = { create: () => ({ createdBy: user.id, updatedBy: user.id }), update: () => ({ updatedBy: user.id }), record: async () => {} };
  const prisma = {
    $transaction: async (fn) => fn(tx),
    rawMaterialMovement: { findFirst: async () => current },
    productionOrder: { findFirst: async () => ({ id: "order-1", orderNo: "DL260001", executionMode: "in_house", status: "in_progress" }) },
  };
  const service = new RawMaterialMovementsService(prisma, audit, {});
  service.previewLines = async () => ({ lines: [{ material_id: "material-1", unit_id: "unit-1", quantity: "2", bom_reference_quantity: null, remark: undefined }] });

  const movement = await service.updateIssue("movement-1", { notice_date: "2026-03-04" }, user);
  assert.equal(updated.length, 1);
  assert.equal(updated[0].businessDate.toISOString().slice(0, 10), "2026-03-04");
  assert.equal(movement.notice_date, "2026-03-04");
});

test("详情返回通知日期别名（旧数据只有 businessDate 时也能读）", async () => {
  const movement = {
    id: "movement-1", movementNo: "MI-1", documentType: "issue", status: "posted",
    businessDate: new Date("2026-04-05"),
    productionOrder: { executionLocation: null, salesOrder: null },
    productionOrderOperation: null,
    lines: [],
    risks: [],
  };
  const prisma = { rawMaterialMovement: { findFirst: async () => movement } };
  const service = new RawMaterialMovementsService(prisma, {}, {});
  const result = await service.get("movement-1");
  assert.equal(result.noticeDate, "2026-04-05");
  assert.equal(result.notice_date, "2026-04-05");
});

test("无效的通知日期在服务层返回 422 INVALID_NOTICE_DATE", async () => {
  const { service, created } = createHarness();
  await assert.rejects(
    () => service.createIssue({ production_order_id: "order-1", notice_date: "not-a-date", lines: [{ material_id: "material-1", quantity: "2" }] }, user),
    (error) => error.getResponse?.().code === "INVALID_NOTICE_DATE",
  );
  assert.equal(created.length, 0, "无效日期不得写入");
});
