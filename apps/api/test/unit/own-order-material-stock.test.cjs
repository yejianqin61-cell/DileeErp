// 普通领料只能动本订单名下与不属于任何订单的库存（2026-12-30）。
//
// 线上案例：DL260135 入库 4000、领 2000，DL260199（这款料零入库）按全仓总数领走 933，
// DL260135 再领 1600 时报「还差 533」，而它自己的领料单里查不到去向。
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Prisma } = require("@prisma/client");
const { isSharedMaterial, ownOrderStock } = require("../../dist/modules/production/raw-material-own-stock.helper.js");
const { buildInsufficientInventoryError } = require("../../dist/modules/production/raw-material-cross-order.helper.js");

const fact = (orderNo, quantity, supplierId = null) => ({ orderNo, supplierId, quantityDelta: new Prisma.Decimal(quantity) });
const borrow = (from, to, quantity, status = "posted") => ({
  context: { material_id: "m", unit_id: "u", source_order_no: from, quantity },
  movement: { orderNo: to, status },
});
function client({ facts, borrows = [], orders = ["DL260135", "DL260199"] }) {
  const find = async ({ where }) => orders.filter((no) => where.orderNo.in.includes(no)).map((orderNo) => ({ orderNo }));
  return {
    inventoryFact: { findMany: async () => facts },
    rawMaterialMovementRisk: { findMany: async () => borrows },
    productionOrder: { findMany: find },
    salesOrder: { findMany: async () => [] },
  };
}
const stock = (orderNo, options, supplierId = null) => ownOrderStock(client(options), { orderNo, materialId: "m", unitId: "u", supplierId });

test("没有本订单入库的订单领不到别人的料", async () => {
  const options = { facts: [fact("DL260135", "4000"), fact("DL260135", "-2000")] };
  const result = await stock("DL260199", options);
  assert.equal(result.available.toString(), "0");
  assert.deepEqual(result.others, [{ order_no: "DL260135", quantity: "2000" }]);
  assert.equal((await stock("DL260135", options)).available.toString(), "2000");
});

test("盘点/调拨与对不上任何订单的入库是通用库存，谁都能领", async () => {
  const result = await stock("DL260199", { facts: [fact(null, "30"), fact("26815", "20"), fact("DL260135", "100")] });
  assert.equal(result.available.toString(), "50");
});

test("通用库存被某订单领过之后不能再领一次", async () => {
  const result = await stock("DL260135", { facts: [fact(null, "100"), fact("DL260199", "-80")] });
  assert.equal(result.available.toString(), "20");
});

test("跨订单调料：来源方扣减，借入方的通用额度不受影响", async () => {
  const facts = [fact("DL260135", "100"), fact("DL260199", "-40"), fact(null, "10")];
  const borrows = [borrow("DL260135", "DL260199", "40")];
  assert.equal((await stock("DL260135", { facts, borrows })).available.toString(), "70");
  assert.equal((await stock("DL260199", { facts, borrows })).available.toString(), "10");
});

test("待出库的跨订单调料先在来源方扣住", async () => {
  const result = await stock("DL260135", { facts: [fact("DL260135", "100")], borrows: [borrow("DL260135", "DL260199", "40", "pending_outbound")] });
  assert.equal(result.available.toString(), "60");
});

test("带供应商的行只算该供应商那一档", async () => {
  const result = await stock("DL260135", { facts: [fact("DL260135", "100", "s1"), fact("DL260135", "50", "s2")] }, "s1");
  assert.equal(result.available.toString(), "100");
});

test("报错写明料在哪个订单名下、从哪里调", () => {
  const error = buildInsufficientInventoryError({ lines: [{
    material_id: "m", material_name: "天蓝色碰击布", unit: "码", quantity: "800",
    available_before: new Prisma.Decimal("0"), available_after: new Prisma.Decimal("-800"),
    held_by_others: [{ order_no: "DL260135", quantity: "400" }],
  }] }, "提交后");
  const { message } = error.getResponse();
  assert.match(message, /本订单可领 0码/);
  assert.match(message, /DL260135 400码/);
  assert.match(message, /从其他生产订单调料/);
});

test("通用辅料只认「线」和 OPP，面料与其他辅料仍限本订单", () => {
  for (const name of ["线", "opp", "OPP贴纸", "opp（30*50MM）", "opp-透明自粘袋"]) assert.equal(isSharedMaterial(name), true, name);
  for (const name of ["75D 190T天蓝色素色黑胶全遮光碰击布", "内标", "吊牌", "外箱", "线圈", "oppo配件"]) assert.equal(isSharedMaterial(name), false, name);
});
