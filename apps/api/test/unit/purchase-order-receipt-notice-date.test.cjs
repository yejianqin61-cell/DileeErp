// 工单 T-0053：采购到货登记新增「通知日期」。
//
// 这里钉住：
//   1. 单批 / 批量到货不传通知日期时默认北京时间当天，传了按所选日期存到货批次 extension_data；
//   2. 非法日期或晚于今天在写库前拒绝，不留下半套到货 / 质检 / 状态事实；
//   3. 编辑到货批次可修改通知日期，不传保持原值；
//   4. 采购单详情与原料入库列表都能读到通知日期。
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Prisma } = require("@prisma/client");
const { UnprocessableEntityException } = require("@nestjs/common");
const { PurchaseOrdersService } = require("../../dist/modules/procurement/purchase-orders.service.js");
const { RawMaterialInboundsService } = require("../../dist/modules/procurement/raw-material-inbounds.service.js");
const { beijingDate } = require("../../dist/platform/time/beijing-time.js");

const audit = { create: () => ({}), update: () => ({}), record: async () => undefined };

function receiptFixture(receipts = []) {
  return {
    id: "po-1",
    orderNo: "SO-1",
    status: "ordered",
    extensionData: {},
    currency: "CNY",
    items: [{
      id: "item-1",
      quantity: new Prisma.Decimal("10"),
      unitPrice: new Prisma.Decimal("2"),
      material: { materialType: "raw_material" },
      receipts,
    }],
  };
}

function transactionFor({ receipts = [], create }) {
  return {
    $queryRaw: async () => [],
    purchaseOrder: {
      findFirst: async () => receiptFixture(receipts),
      update: async () => ({ id: "po-1" }),
      findMany: async ({ where }) => [{ id: where.id, purchaseOrderNo: "PO-1", orderNo: "SO-1", status: "ordered", extensionData: {}, items: [] }],
    },
    purchaseReceipt: { create },
    incomingInspection: { create: async () => ({ id: "inspection-1" }) },
    purchaseOrderItem: { findMany: async () => [] },
  };
}

test("登记到货：通知日期默认北京时间当天，传了就按所选日期保存", async () => {
  const createdRows = [];
  const tx = transactionFor({
    create: async ({ data }) => {
      const created = { id: `receipt-${createdRows.length + 1}`, quantity: data.quantity, extensionData: data.extensionData };
      createdRows.push(data);
      return created;
    },
  });
  const service = new PurchaseOrdersService({ $transaction: async (fn) => fn(tx) }, audit);

  const defaults = await service.receiptV2("po-1", "item-1", { quantity: "2", received_date: "2026-12-01" }, { id: "user-1" });
  assert.equal(createdRows[0].extensionData.notice_date, beijingDate(new Date()));
  assert.equal(defaults.noticeDate, beijingDate(new Date()));

  const chosen = await service.receiptV2("po-1", "item-1", { quantity: "2", received_date: "2026-12-01", notice_date: "2026-01-02" }, { id: "user-1" });
  assert.equal(createdRows[1].extensionData.notice_date, "2026-01-02");
  assert.equal(chosen.noticeDate, "2026-01-02");
});

test("登记到货：非法或晚于今天的通知日期在写库前拒绝", async () => {
  for (const notice_date of ["2026-02-31", "not-a-date", "2999-01-01"]) {
    let writes = 0;
    const tx = transactionFor({
      create: async () => {
        writes += 1;
        return { id: "receipt-1", extensionData: {} };
      },
    });
    const service = new PurchaseOrdersService({ $transaction: async (fn) => fn(tx) }, audit);
    await assert.rejects(
      () => service.receiptV2("po-1", "item-1", { quantity: "2", received_date: "2026-12-01", notice_date }, { id: "user-1" }),
      (error) => error instanceof UnprocessableEntityException && error.getResponse().code === "INVALID_RECEIPT_NOTICE_DATE",
    );
    assert.equal(writes, 0, `notice_date=${notice_date} 不能留下任何到货写入`);
  }
});

test("批量到货：整批共用所选通知日期，不传默认当天", async () => {
  const receipts = [];
  const orders = [
    { id: "po-1", purchaseOrderNo: "PO-1", orderNo: "SO-1", status: "ordered", extensionData: {}, items: [{ id: "item-1", quantity: new Prisma.Decimal("10"), unitPrice: new Prisma.Decimal("2"), material: { materialType: "raw_material" }, receipts: [] }] },
    { id: "po-2", purchaseOrderNo: "PO-2", orderNo: "SO-2", status: "ordered", extensionData: {}, items: [{ id: "item-2", quantity: new Prisma.Decimal("5"), unitPrice: new Prisma.Decimal("3"), material: { materialType: "raw_material" }, receipts: [] }] },
  ];
  const tx = {
    $queryRaw: async () => [],
    purchaseOrder: {
      findMany: async ({ where }) => orders.filter((row) => where.id.in.includes(row.id)),
      update: async ({ where, data }) => {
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
    incomingInspection: { create: async ({ data }) => ({ id: `inspection-${receipts.length}`, ...data }) },
  };
  const service = new PurchaseOrdersService({ $transaction: async (fn) => fn(tx) }, audit);

  const chosen = await service.batchReceiptV2({ purchase_order_ids: ["po-1", "po-2"], received_date: "2026-12-01", notice_date: "2026-01-05" }, { id: "user-1" });
  assert.equal(chosen.notice_date, "2026-01-05");
  assert.ok(receipts.every((row) => row.extensionData.notice_date === "2026-01-05"));

  receipts.length = 0;
  for (const row of orders) {
    row.status = "ordered";
    for (const item of row.items) item.receipts = [];
  }
  const defaults = await service.batchReceiptV2({ purchase_order_ids: ["po-1", "po-2"], received_date: "2026-12-01" }, { id: "user-1" });
  assert.equal(defaults.notice_date, beijingDate(new Date()));
  assert.ok(receipts.every((row) => row.extensionData.notice_date === beijingDate(new Date())));
});

test("编辑到货批次：传通知日期就更新，不传保持原值", async () => {
  const writes = [];
  let currentExtensionData = { warehouse_code: "tongan", warehouse_name: "同安仓", notice_date: "2026-11-01" };
  const tx = {
    $queryRaw: async () => [],
    purchaseReceipt: {
      findFirst: async () => ({
        id: "receipt-1",
        purchaseOrderId: "po-1",
        orderNo: "SO-1",
        purchaseOrderItemId: "item-1",
        extensionData: currentExtensionData,
        purchaseOrderItem: { quantity: new Prisma.Decimal("10"), unitPrice: new Prisma.Decimal("2") },
        inspections: [],
        rawMaterialInbounds: [],
        payableSources: [],
      }),
      aggregate: async () => ({ _sum: { quantity: null } }),
      update: async ({ data }) => {
        writes.push(data);
        currentExtensionData = data.extensionData;
        return { id: "receipt-1", ...data };
      },
    },
    purchaseOrder: { findFirst: async () => ({ extensionData: {} }) },
  };
  const service = new PurchaseOrdersService({ $transaction: async (fn) => fn(tx) }, audit);

  await service.updateReceipt("receipt-1", { quantity: "5", reason: "改通知日期", notice_date: "2026-11-05" }, { id: "user-1" });
  assert.equal(writes[0].extensionData.notice_date, "2026-11-05");

  await service.updateReceipt("receipt-1", { quantity: "5", reason: "只改数量" }, { id: "user-1" });
  assert.equal(writes[1].extensionData.notice_date, "2026-11-05");
});

test("采购单详情：到货批次透出通知日期", async () => {
  const service = new PurchaseOrdersService({
    purchaseOrder: {
      findFirst: async () => ({
        id: "po-1",
        items: [{
          id: "item-1",
          receipts: [
            { id: "receipt-1", receiptNo: "GR-1", quantity: "2", extensionData: { notice_date: "2026-11-03" }, inspections: [], rawMaterialInbounds: [], payableSources: [] },
            { id: "receipt-2", receiptNo: "GR-2", quantity: "1", extensionData: {}, inspections: [], rawMaterialInbounds: [], payableSources: [] },
          ],
        }],
      }),
    },
  }, audit);

  const result = await service.get("po-1");
  assert.equal(result.items[0].receipts[0].noticeDate, "2026-11-03");
  assert.equal(result.items[0].batchWorkflows[0].noticeDate, "2026-11-03");
  assert.equal(result.items[0].receipts[1].noticeDate, null);
});

test("原料入库列表：从关联到货批次透出通知日期", async () => {
  const base = {
    id: "ib-1", inboundNo: "IN-1", orderNo: "SO-1", quantity: new Prisma.Decimal("2"), status: "draft", inventoryCategory: "raw_material", remark: null,
    purchaseOrder: { purchaseOrderNo: "PO-1" },
    incomingInspection: { orderNo: "QC-1", status: "accepted", inspectedQuantity: new Prisma.Decimal("2"), extensionData: {} },
    material: { materialCode: "M-1", name: "伞布", specificationModel: null, color: null },
    unit: { name: "码" },
    supplier: { name: "绍兴伞布厂", supplierCode: "S-1" },
  };
  const prisma = {
    rawMaterialInbound: {
      findMany: async () => [
        { ...base, purchaseReceipt: { receiptNo: "GR-1", extensionData: { batch_sequence: 1, notice_date: "2026-11-03", warehouse_code: "tongan" } } },
        { ...base, id: "ib-2", inboundNo: "IN-2", purchaseReceipt: { receiptNo: "GR-2", extensionData: { batch_sequence: 2 } } },
      ],
    },
  };
  const service = new RawMaterialInboundsService(prisma, audit, {});
  const rows = await service.list();
  assert.equal(rows[0].notice_date, "2026-11-03");
  assert.equal(rows[1].notice_date, null);
});
