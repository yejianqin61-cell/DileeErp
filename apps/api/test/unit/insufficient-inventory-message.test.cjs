// 库存不足的报错必须说清「可领多少 / 本次要多少 / 差多少」（2026-12-01 用户报「有库存，无法领料」）。
//
// 线上真实案例：物料 75D 190T 天蓝色素色黑胶全遮光碰击布 账面 1200，领料单要 1600，
// 差别 400。旧文案只有一句「提交后原料库存不足，请先补货或减少领用数量」，details 里只有一个
// 没标注含义的数字 —— 用户看不懂为什么（他明明看到有料），维护者也查不出（4xx 当时不写服务端日志）。
//
// 这条用例钉住三件事：
//   1. 文案里必须出现三个数字（可领 / 需领 / 差）与物料名、单位；
//   2. details 必须把 shortfall_quantity 单独给出，前端可以直接显示；
//   3. 多个物料不足时要说明还有几个（不能让用户以为只差这一个）。
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Prisma } = require("@prisma/client");
const { RawMaterialMovementsService } = require("../../dist/modules/production/raw-material-movements.service.js");

const user = { id: "1f7d261d-0089-4d32-9aa1-19942c41cb1d", username: "operator" };
const audit = { create: () => ({ createdBy: user.id, updatedBy: user.id }), update: () => ({ updatedBy: user.id }), softDelete: () => ({ deletedAt: new Date(), deletedBy: user.id }), record: async () => {} };

const movement = {
  id: "movement-1", movementNo: "MI-20261201-AA7F00E4", documentType: "issue", status: "draft",
  productionOrderId: "order-1", orderNo: "DL260135", reason: null, remark: null, submittedAt: null,
  lines: [{ id: "line-1", materialId: "material-1", unitId: "unit-1", quantity: new Prisma.Decimal("1600"), remark: null }],
};

/** 造一个 previewLines 桩：直接给出算好的 available_before / available_after。 */
function harness(lines) {
  const service = new RawMaterialMovementsService({ $transaction: async (fn) => fn({}) }, audit, {});
  service.get = async () => movement;
  service.requireInHouseOrder = async () => ({ id: "order-1", orderNo: "DL260135" });
  service.previewLines = async () => ({ lines });
  service.linesWithCrossOrderSource = () => [{ material_id: "material-1", unit_id: "unit-1", quantity: "1600" }];
  return service;
}

function previewLine(over = {}) {
  return {
    id: undefined,
    material_id: "material-1",
    material_name: "75D 190T 天蓝色素色黑胶全遮光碰击布",
    unit: "码",
    quantity: "1600",
    available_before: new Prisma.Decimal("1200"),
    available_after: new Prisma.Decimal("-400"),
    risks: [],
    ...over,
  };
}

test("库存不足：文案给出「可领 / 需领 / 差」三个数字与物料名、单位", async () => {
  const service = harness([previewLine()]);
  await assert.rejects(
    () => service.submitOutbound("movement-1", user),
    (error) => {
      const payload = error.getResponse();
      assert.equal(payload.code, "INSUFFICIENT_INVENTORY");
      assert.match(payload.message, /可领 1200/, "必须说清当前可领多少");
      assert.match(payload.message, /需领 1600/, "必须说清本次要多少");
      assert.match(payload.message, /还差 400/, "必须说清差多少");
      assert.match(payload.message, /75D 190T/, "要点名物料，不能只给 UUID");
      assert.match(payload.message, /码/, "要带单位，否则用户不知道是码还是个");
      assert.ok(!payload.message.includes("material-1"), "文案里不该出现内部 UUID");
      return true;
    },
  );
});

test("库存不足：details 逐行给出 available / requested / shortfall，前端可直接显示", async () => {
  const service = harness([previewLine()]);
  await assert.rejects(
    () => service.submitOutbound("movement-1", user),
    (error) => {
      const details = error.getResponse().details;
      assert.equal(details.length, 1);
      assert.deepEqual(
        { available: details[0].available_quantity, requested: details[0].requested_quantity, shortfall: details[0].shortfall_quantity },
        { available: "1200", requested: "1600", shortfall: "400" },
      );
      assert.equal(details[0].material_name, "75D 190T 天蓝色素色黑胶全遮光碰击布");
      assert.equal(details[0].unit, "码");
      return true;
    },
  );
});

test("库存不足：多个物料同时不足时，文案要说明还有几个（别让人以为只差一个）", async () => {
  const service = harness([
    previewLine(),
    previewLine({ material_id: "material-2", material_name: "里布-白", quantity: "500", available_before: new Prisma.Decimal("0"), available_after: new Prisma.Decimal("-500") }),
    previewLine({ material_id: "material-3", material_name: "拉链-黑", quantity: "30", available_before: new Prisma.Decimal("10"), available_after: new Prisma.Decimal("-20") }),
  ]);
  await assert.rejects(
    () => service.submitOutbound("movement-1", user),
    (error) => {
      const payload = error.getResponse();
      assert.match(payload.message, /另有 2 个物料同样不足/);
      assert.equal(payload.details.length, 3, "三个不足的物料都要进 details");
      return true;
    },
  );
});

test("库存充足时不报这个错（边界：available_after 恰好为 0 仍可提交）", async () => {
  const service = harness([previewLine({ available_before: new Prisma.Decimal("1600"), available_after: new Prisma.Decimal("0") })]);
  // 事务桩是空对象，update 不可用；这里只关心「没有在库存校验处抛 422」。
  await assert.rejects(
    () => service.submitOutbound("movement-1", user),
    (error) => {
      const payload = typeof error.getResponse === "function" ? error.getResponse() : {};
      assert.notEqual(payload.code, "INSUFFICIENT_INVENTORY", "恰好领完不该被判库存不足");
      return true;
    },
  );
});
