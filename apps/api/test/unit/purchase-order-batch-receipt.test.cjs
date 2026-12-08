// T-0039：采购单列表勾选多张单，一次性按剩余数量登记到货。
//
// 这里钉住四件事（都是「批量」才会出问题的地方）：
//   1. 多张单、多条明细各生成一条到货批次，并同步生成待质检的 incoming_inspection；
//   2. 已经全部到货的单跳过并点名，不重复生成到货；
//   3. 任何一张单有 0 价待收明细 → 整批拒绝，**一条到货都不写**（不留下半批事实）；
//   4. 到货已关闭的单 → 整批拒绝。
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Prisma } = require("@prisma/client");
const { UnprocessableEntityException } = require("@nestjs/common");
const { PurchaseOrdersService } = require("../../dist/modules/procurement/purchase-orders.service.js");

function makeAudit() {
  const events = [];
  return {
    events,
    create: () => ({}),
    update: () => ({}),
    record: async (...args) => { events.push(args); },
  };
}

function item(id, quantity, unitPrice = "2", receipts = []) {
  return {
    id,
    quantity: new Prisma.Decimal(quantity),
    unitPrice: new Prisma.Decimal(unitPrice),
    material: { materialType: "raw_material" },
    receipts,
  };
}

function order(id, purchaseOrderNo, items, overrides = {}) {
  return { id, purchaseOrderNo, orderNo: `SO-${id}`, status: "ordered", extensionData: {}, items, ...overrides };
}

function makeService(orders) {
  const receipts = [];
  const inspections = [];
  const updates = [];
  const tx = {
    $queryRaw: async () => [],
    purchaseOrder: {
      findMany: async ({ where }) => orders.filter((row) => where.id.in.includes(row.id)),
      update: async ({ where, data }) => {
        updates.push({ id: where.id, data });
        const target = orders.find((row) => row.id === where.id);
        if (target) target.status = data.status;
        return { ...target, status: data.status };
      },
    },
    purchaseReceipt: {
      create: async ({ data }) => {
        const created = { id: `receipt-${receipts.length + 1}`, receiptNo: `GR-${receipts.length + 1}`, ...data };
        receipts.push(created);
        return created;
      },
    },
    incomingInspection: {
      create: async ({ data }) => {
        inspections.push(data);
        return { id: `inspection-${inspections.length}`, ...data };
      },
    },
  };
  const audit = makeAudit();
  const service = new PurchaseOrdersService({ $transaction: async (fn) => fn(tx) }, audit);
  return { service, audit, receipts, inspections, updates };
}

test("批量到货：两张单各按剩余数量生成到货与待质检批次，整批共用仓库", async () => {
  const first = order("po-1", "PO-1", [item("item-1", "10")]);
  const second = order("po-2", "PO-2", [item("item-2", "5"), item("item-3", "3", "4")]);
  // 第二张单的第一条明细已经到过 1，这次只补 4。
  second.items[0].receipts = [{ id: "old-1", quantity: new Prisma.Decimal("1"), extensionData: { batch_sequence: 1 } }];
  const { service, audit, receipts, inspections, updates } = makeService([first, second]);

  const result = await service.batchReceiptV2({
    purchase_order_ids: ["po-1", "po-2"],
    received_date: "2026-12-07T00:00:00.000Z",
    warehouse_code: "jinjiang",
    reference_no: "  BATCH-01  ",
    remark: "供应商一次送到",
  }, { id: "user-1" });

  assert.equal(result.order_count, 2);
  assert.equal(result.receipt_count, 3);
  assert.equal(result.warehouse_code, "jinjiang");
  assert.equal(result.warehouse_name, "晋江仓");
  assert.deepEqual(result.skipped_purchase_order_nos, []);

  assert.deepEqual(receipts.map((row) => row.quantity.toString()), ["10", "4", "3"]);
  assert.ok(receipts.every((row) => row.extensionData.warehouse_code === "jinjiang"));
  assert.equal(receipts[1].extensionData.batch_sequence, 2, "已有 1 批的单，新批次序号接在后面");
  assert.equal(receipts[1].extensionData.payable_amount, "8.0000", "批量到货的应付金额同样按 数量 × 单价");
  assert.equal(receipts[0].referenceNo, "BATCH-01", "参考号去首尾空白后整批共用");
  assert.equal(inspections.length, 3, "每条到货都生成一条 pending 的来料质检");
  assert.ok(inspections.every((row) => row.status === "pending"));
  assert.deepEqual(updates.map((row) => row.data.status), ["arrived_complete", "arrived_complete"]);
  assert.equal(result.orders[0].receipts[0].quantity, "10");
  assert.ok(audit.events.some(([action]) => action === "purchase_receipt.batch_create"), "批量动作要有汇总审计");
});

test("批量到货：已全部到货的单跳过并点名，不重复生成到货", async () => {
  const complete = order("po-1", "PO-1", [item("item-1", "5", "2", [{ id: "r-1", quantity: new Prisma.Decimal("5"), extensionData: { batch_sequence: 1 } }])], { status: "arrived_complete" });
  const partial = order("po-2", "PO-2", [item("item-2", "5", "2", [{ id: "r-2", quantity: new Prisma.Decimal("2"), extensionData: {} }])], { status: "partially_arrived" });
  const { service, receipts } = makeService([complete, partial]);

  const result = await service.batchReceiptV2({ purchase_order_ids: ["po-1", "po-2"], received_date: "2026-12-07" }, { id: "user-1" });

  assert.equal(result.order_count, 1);
  assert.equal(result.receipt_count, 1);
  assert.deepEqual(result.skipped_purchase_order_nos, ["PO-1"]);
  assert.equal(receipts[0].quantity.toString(), "3");
});

test("批量到货：任一张单有 0 价明细就整批拒绝，一条到货都不写", async () => {
  const good = order("po-1", "PO-1", [item("item-1", "10", "2")]);
  const pendingPrice = order("po-2", "PO-2", [item("item-2", "10", "0")]);
  const { service, receipts } = makeService([good, pendingPrice]);

  await assert.rejects(
    () => service.batchReceiptV2({ purchase_order_ids: ["po-1", "po-2"], received_date: "2026-12-07" }, { id: "user-1" }),
    (error) => error instanceof UnprocessableEntityException && error.getResponse().code === "PURCHASE_ITEM_PRICE_PENDING",
  );
  assert.equal(receipts.length, 0, "整批校验在写库之前完成，不能只写对的那张");
});

test("批量到货：到货已关闭的单整批拒绝", async () => {
  const closed = order("po-1", "PO-1", [item("item-1", "10")], { extensionData: { arrival_closed: true } });
  const { service, receipts } = makeService([closed]);

  await assert.rejects(
    () => service.batchReceiptV2({ purchase_order_ids: ["po-1"], received_date: "2026-12-07" }, { id: "user-1" }),
    (error) => error instanceof UnprocessableEntityException && error.getResponse().code === "INVALID_PURCHASE_STATE",
  );
  assert.equal(receipts.length, 0);
});

test("批量到货：缺少采购单时整批拒绝，并列出缺失的 id", async () => {
  const { service, receipts } = makeService([order("po-1", "PO-1", [item("item-1", "10")])]);

  await assert.rejects(
    () => service.batchReceiptV2({ purchase_order_ids: ["po-1", "po-missing"], received_date: "2026-12-07" }, { id: "user-1" }),
    (error) => error instanceof UnprocessableEntityException && error.getResponse().code === "PURCHASE_ORDER_NOT_FOUND",
  );
  assert.equal(receipts.length, 0);
});
