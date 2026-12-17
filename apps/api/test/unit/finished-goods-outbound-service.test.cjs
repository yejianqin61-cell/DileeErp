const assert = require("node:assert/strict");
const { test } = require("node:test");
const { UnprocessableEntityException } = require("@nestjs/common");
const { Prisma } = require("@prisma/client");
const { FinishedGoodsOutboundService } = require("../../dist/modules/warehouse/finished-goods-outbound.service.js");

test("成品出库通知列表按创建时间倒序，最新的通知在最前", async () => {
  let captured;
  const notice = {
    id: "notice-1",
    noticeNo: "OGN-0001",
    orderNo: "SO-0001",
    noticeQuantity: new Prisma.Decimal(10),
    shippedQuantity: new Prisma.Decimal(0),
    status: "pending",
    notifiedAt: new Date("2026-01-01T00:00:00.000Z"),
    createdAt: new Date("2026-01-02T00:00:00.000Z"),
    salesOrder: { currency: "CNY", unitPrice: null, settlementUnitPrice: null, receivableAmount: null, deletedAt: null, customer: { name: "客户A" } },
    unit: { name: "件" },
    outbounds: [],
  };
  const prisma = {
    finishedGoodsOutboundNotice: {
      findMany: async (args) => { captured = args; return [notice]; },
    },
  };
  const service = new FinishedGoodsOutboundService(prisma, {}, {});
  const rows = await service.listOutboundNotices();

  assert.deepEqual(captured.orderBy, { createdAt: "desc" }, "按创建时间倒序（创建人操作时间），最新在最前");
  assert.equal(captured.where.status.not, "cancelled", "默认仍过滤已取消的通知");
  assert.equal(rows[0].remaining_quantity, "10");
  assert.equal(rows[0].noticeDate, "2026-01-01", "仓库列表回显销售填写的通知日期");
  assert.equal(rows[0].orphaned, false);
});

test("finished-goods outbound posting locks its production order before checking facts", async () => {
  const calls = [];
  const current = { id: "outbound-1", status: "draft", productionOrderId: "production-1", unitId: "unit-1" };
  const prisma = {
    finishedGoodsOutbound: { findFirst: async () => current },
    $transaction: async (fn) => fn({
      // 过账现在按「生产单行 → 出库单行」顺序加锁（后者用于防取消/过账丢失更新）。
      $queryRaw: async (strings) => { calls.push(String(strings[0]).includes("production_orders") ? "lock-production-order" : "lock-outbound"); },
      finishedGoodsOutbound: { findFirst: async () => current },
      inventoryFact: { findFirst: async () => ({ id: "fact-1" }) },
    }),
  };
  const service = new FinishedGoodsOutboundService(prisma, {}, {});
  await assert.rejects(() => service.postOutbound(current.id, { id: "user-1" }), (error) => error instanceof UnprocessableEntityException && error.getResponse().code === "FINISHED_GOODS_OUTBOUND_ALREADY_POSTED");
  assert.deepEqual(calls, ["lock-production-order", "lock-outbound"], "必须先锁生产单行，再锁出库单行");
});


test("finished-goods outbound reversal cancels a draft receivable source", async () => {
  const calls = [];
  let cancelled = false;
  const current = { id: "outbound-1", status: "posted", productionOrderId: "production-1", unitId: "unit-1", quantity: "2", orderNo: "ORD-1", productNameSnapshot: "P", productSpecificationSnapshot: "S", remark: null };
  const prisma = {
    finishedGoodsOutbound: { findFirst: async () => current, update: async () => current },
    $transaction: async (fn) => fn({
      $queryRaw: async () => [],
      finishedGoodsOutbound: { update: async ({ data }) => ({ ...current, ...data }) },
      inventoryFact: { findFirst: async () => null, create: async () => { calls.push("inventory-reversal"); } },
      // 冲销后要把来源出库通知退回待处理（新增链路），替身必须提供该方法。
      finishedGoodsOutboundNotice: { updateMany: async () => ({ count: 0 }) },
      receivableSource: {
        findFirst: async () => ({ id: "receivable-1", status: "draft", remark: null, allocations: [] }),
        update: async ({ data }) => { cancelled = data.status === "cancelled"; },
      },
    }),
  };
  const audit = { update: () => ({ updatedBy: "user-1" }), record: async () => {} };
  const service = new FinishedGoodsOutboundService(prisma, audit, {});
  await service.reverseOutbound("outbound-1", "登记错误", { id: "user-1" });
  assert.equal(cancelled, true);
  assert.deepEqual(calls, ["inventory-reversal"]);
});

test("finished-goods outbound reversal is blocked by a confirmed receivable source", async () => {
  let inventoryReversal = false;
  const current = { id: "outbound-1", status: "posted", productionOrderId: "production-1", unitId: "unit-1", quantity: "2", orderNo: "ORD-1", productNameSnapshot: "P", productSpecificationSnapshot: "S", remark: null };
  const prisma = {
    finishedGoodsOutbound: { findFirst: async () => current, update: async () => current },
    $transaction: async (fn) => fn({
      $queryRaw: async () => [],
      inventoryFact: { findFirst: async () => null, create: async () => { inventoryReversal = true; } },
      finishedGoodsOutboundNotice: { updateMany: async () => ({ count: 0 }) },
      receivableSource: { findFirst: async () => ({ id: "receivable-1", status: "confirmed", remark: null, allocations: [] }) },
    }),
  };
  const audit = { update: () => ({}), record: async () => {} };
  const service = new FinishedGoodsOutboundService(prisma, audit, {});
  await assert.rejects(
    () => service.reverseOutbound("outbound-1", "登记错误", { id: "user-1" }),
    (error) => error.getResponse().code === "OUTBOUND_REVERSAL_HAS_RECEIVABLE",
  );
  assert.equal(inventoryReversal, false);
});

test("finished-goods outbound reversal is blocked by posted receivable payment allocations", async () => {
  const current = { id: "outbound-1", status: "posted", productionOrderId: "production-1", unitId: "unit-1", quantity: "2", orderNo: "ORD-1", productNameSnapshot: "P", productSpecificationSnapshot: "S", remark: null };
  const prisma = {
    finishedGoodsOutbound: { findFirst: async () => current, update: async () => current },
    $transaction: async (fn) => fn({
      $queryRaw: async () => [],
      inventoryFact: { findFirst: async () => null, create: async () => {} },
      receivableSource: { findFirst: async () => ({ id: "receivable-1", status: "partially_paid", remark: null, allocations: [{ payment: { status: "posted" } }] }) },
    }),
  };
  const audit = { update: () => ({}), record: async () => {} };
  const service = new FinishedGoodsOutboundService(prisma, audit, {});
  await assert.rejects(
    () => service.reverseOutbound("outbound-1", "登记错误", { id: "user-1" }),
    (error) => error.getResponse().code === "OUTBOUND_REVERSAL_HAS_RECEIVABLE_PAYMENTS",
  );
});
