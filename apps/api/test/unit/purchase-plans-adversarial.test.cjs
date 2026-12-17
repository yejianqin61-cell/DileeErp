// 采购计划服务对抗性回归测试套件（覆盖并发竞态、重复 ID 绕锁、已软删/已作废明细补价、非有限 Decimal、孤儿行 sequence 与 MVCC 堆序）。
const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
require("reflect-metadata");
const { Prisma } = require("@prisma/client");
const { PurchasePlansService } = require("../../dist/modules/procurement/purchase-plans.service.js");
const {
  decimalEquals,
  isPositiveDecimal,
  isNonNegativeDecimal,
  pendingPriceOf,
} = require("../../dist/modules/procurement/purchase-plan-items.helper.js");
const { PrismaService } = require("../../dist/platform/database/prisma.service.js");
const { AuditService } = require("../../dist/platform/audit/audit.service.js");
const { PurchaseOrdersService } = require("../../dist/modules/procurement/purchase-orders.service.js");
const { AuditActorService } = require("../../dist/platform/audit/audit-actor.service.js");

const user = { id: "adv-user-1" };

function createHarness({
  boms = [],
  bomItems = [],
  plans = [],
  planItems = [],
  purchaseOrders = [],
  purchaseOrderItems = [],
  receipts = [],
  mergeTargets = [],
  p2002OnCreateCount = 0,
  onPlanCreateDuringRace = null,
  deletePlanBeforeForUpdate = false,
} = {}) {
  const auditEvents = [];
  const rawQueries = [];
  const planItemUpdates = [];
  let remainingP2002 = p2002OnCreateCount;

  const audit = {
    create: (u) => ({ createdBy: u.id, updatedBy: u.id }),
    update: (u) => ({ updatedBy: u.id }),
    softDelete: (u) => ({ deletedAt: new Date("2026-12-13T04:00:00Z"), deletedBy: u.id }),
    record: async (...args) => {
      auditEvents.push(args);
    },
  };

  const units = [
    { id: "unit-pcs", name: "个", isActive: true, deletedAt: null },
    { id: "unit-m", name: "米", isActive: true, deletedAt: null },
  ];
  const suppliers = [
    {
      id: "sup-1",
      supplierCode: "SUP-1",
      name: "五金厂",
      contactName: "张伟",
      phone: "13800000000",
      address: "浙江金华",
      isActive: true,
      deletedAt: null,
    },
    {
      id: "sup-2",
      supplierCode: "SUP-2",
      name: "辅料厂",
      contactName: "李四",
      phone: "13900000000",
      address: "广东东莞",
      isActive: true,
      deletedAt: null,
    },
  ];
  const salesOrders = new Map([
    [
      "SO-1",
      {
        orderNo: "SO-1",
        itemNo: "27621",
        customerSnapshot: { name: "测试客户" },
        deliveryDate: null,
        status: "confirmed",
        deletedAt: null,
      },
    ],
  ]);
  const materialOf = (id) => ({
    id,
    materialCode: `M-${id}`,
    name: `物料 ${id}`,
    specificationModel: null,
    color: null,
  });

  const createdOrders = [];
  const createdOrderItems = [];
  const mergeQueries = [];
  let recordedSplit = null;

  const findOrderItem = (id) =>
    purchaseOrderItems.find((r) => r.id === id) ??
    createdOrderItems.find((r) => r.id === id) ??
    null;

  const sortItemsIfRequested = (rows, orderBy) => {
    const copy = [...rows];
    if (!orderBy) return copy;
    return copy.sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
  };

  const hydrateItem = (item) => {
    const poItem = item.purchaseOrderItemId ? findOrderItem(item.purchaseOrderItemId) : null;
    const po = poItem
      ? poItem.purchaseOrder ?? purchaseOrders.find((o) => o.id === poItem.purchaseOrderId) ?? null
      : null;
    return {
      ...item,
      quantity: new Prisma.Decimal(item.quantity ?? "0"),
      unitPrice: new Prisma.Decimal(item.unitPrice ?? "0"),
      currency: item.currency ?? "CNY",
      material: materialOf(item.materialId),
      unit: units.find((u) => u.id === item.unitId) ?? null,
      supplier: item.supplierId ? suppliers.find((s) => s.id === item.supplierId) ?? null : null,
      purchaseOrderItem: poItem
        ? {
            id: poItem.id,
            purchaseOrderId: poItem.purchaseOrderId,
            purchaseOrder: po ? { purchaseOrderNo: po.purchaseOrderNo, status: po.status } : null,
          }
        : null,
    };
  };

  const hydratePlan = (plan, itemsOrderBy) => ({
    ...plan,
    salesOrder: salesOrders.get(plan.orderNo) ?? null,
    bom: { id: plan.bomId, version: plan.bomVersion ?? 1, status: "draft", deletedAt: null },
    items: sortItemsIfRequested(
      planItems.filter((item) => item.planId === plan.id && item.deletedAt === null),
      itemsOrderBy,
    ).map(hydrateItem),
  });

  const prisma = {
    bom: {
      findFirst: async ({ where }) =>
        boms.find((b) => {
          if (where.id && b.id !== where.id) return false;
          if (where.deletedAt === null && b.deletedAt !== null) return false;
          if (where.salesOrder?.status?.in) {
            if (!where.salesOrder.status.in.includes(b.salesOrder?.status)) return false;
          }
          if (where.salesOrder?.deletedAt === null && b.salesOrder?.deletedAt !== null) return false;
          return true;
        }) ?? null,
      findMany: async ({ where } = {}) =>
        boms.filter((b) => (where?.deletedAt === null ? b.deletedAt === null : true)),
    },
    bomItem: {
      findMany: async ({ where }) =>
        bomItems.filter((i) => i.bomId === where.bomId && i.deletedAt === null),
    },
    unit: { findMany: async () => units },
    material: {
      findMany: async ({ where }) => (where.id?.in ?? []).map(materialOf),
    },
    supplier: {
      findMany: async ({ where }) =>
        suppliers.filter((s) => (where.id?.in ?? []).includes(s.id) && s.isActive && !s.deletedAt),
    },
    purchasePlan: {
      findMany: async ({ where, include }) =>
        plans
          .filter((p) => p.deletedAt === null && (!where.orderNo || p.orderNo === where.orderNo))
          .map((p) => hydratePlan(p, include?.items?.orderBy)),
      findFirst: async ({ where, include, select }) => {
        const plan = plans.find(
          (p) =>
            p.deletedAt === null &&
            ((where.id && p.id === where.id) || (where.bomId && p.bomId === where.bomId)),
        );
        if (!plan) return null;
        const orderBy = include?.items?.orderBy ?? select?.items?.orderBy;
        return hydratePlan(plan, orderBy);
      },
      create: async ({ data }) => {
        if (remainingP2002 > 0) {
          remainingP2002 -= 1;
          if (onPlanCreateDuringRace) onPlanCreateDuringRace(plans, planItems);
          const err = new Error("Unique constraint failed on the fields: (`bom_id`)");
          err.code = "P2002";
          throw err;
        }
        const plan = {
          id: `plan-${plans.length + 1}`,
          deletedAt: null,
          createdAt: new Date("2026-12-01T00:00:00Z"),
          updatedAt: new Date("2026-12-01T00:00:00Z"),
          createdBy: user.id,
          updatedBy: user.id,
          ...data,
        };
        plans.push(plan);
        return { ...plan };
      },
      update: async ({ where, data }) => {
        const plan = plans.find((p) => p.id === where.id);
        Object.assign(plan, data);
        return { ...plan };
      },
    },
    purchasePlanItem: {
      findMany: async ({ where }) =>
        planItems
          .filter((row) => {
            if (where.deletedAt === null && row.deletedAt !== null) return false;
            if (where.planId && row.planId !== where.planId) return false;
            if (where.purchaseOrderItemId?.in) {
              return where.purchaseOrderItemId.in.includes(row.purchaseOrderItemId);
            }
            return true;
          })
          .map((row) => ({ ...row })),
      createMany: async ({ data }) => {
        for (const row of data) {
          planItems.push({
            id: `pi-${planItems.length + 1}`,
            purchaseOrderItemId: null,
            deletedAt: null,
            ...row,
            quantity: new Prisma.Decimal(row.quantity),
            unitPrice: new Prisma.Decimal(row.unitPrice),
          });
        }
        return { count: data.length };
      },
      create: async ({ data }) => {
        const row = {
          id: `pi-${planItems.length + 1}`,
          purchaseOrderItemId: null,
          deletedAt: null,
          ...data,
          quantity: new Prisma.Decimal(data.quantity),
          unitPrice: new Prisma.Decimal(data.unitPrice),
        };
        planItems.push(row);
        return { ...row };
      },
      updateMany: async ({ where, data }) => {
        const hit = planItems.filter((row) => {
          if (where.id?.in) return where.id.in.includes(row.id) && row.deletedAt === null;
          if (row.planId !== where.planId || row.deletedAt !== null) return false;
          return where.purchaseOrderItemId === null ? row.purchaseOrderItemId === null : true;
        });
        for (const row of hit) Object.assign(row, data);
        return { count: hit.length };
      },
      update: async ({ where, data }) => {
        planItemUpdates.push({ where, data });
        const row = planItems.find((r) => r.id === where.id);
        Object.assign(row, data);
        if (data.unitPrice !== undefined) row.unitPrice = new Prisma.Decimal(data.unitPrice);
        return { ...row };
      },
    },
    purchaseOrderItem: {
      findUnique: async ({ where }) => {
        const row = purchaseOrderItems.find((r) => r.id === where.id);
        if (!row) return null;
        const order =
          row.purchaseOrder ?? purchaseOrders.find((o) => o.id === row.purchaseOrderId) ?? null;
        return {
          id: row.id,
          deletedAt: row.deletedAt ?? null,
          quantity: new Prisma.Decimal(row.quantity ?? "0"),
          extraFee: row.extraFee != null ? new Prisma.Decimal(row.extraFee) : null,
          purchaseOrderId: row.purchaseOrderId,
          purchaseOrder: order
            ? {
                purchaseOrderNo: order.purchaseOrderNo,
                status: order.status ?? "ordered",
                deletedAt: order.deletedAt ?? null,
              }
            : null,
        };
      },
      findMany: async ({ where }) => {
        const all = [
          ...purchaseOrderItems,
          ...createdOrderItems,
          ...purchaseOrders.flatMap((o) => o.items ?? []),
        ].filter((row, idx, arr) => arr.findIndex((c) => c.id === row.id) === idx);
        if (where.id?.in) {
          return all
            .filter((r) => where.id.in.includes(r.id))
            .map((r) => {
              const order =
                r.purchaseOrder ?? purchaseOrders.find((o) => o.id === r.purchaseOrderId) ?? null;
              const itemReceipts = (
                r.receipts ?? receipts.filter((rc) => rc.purchaseOrderItemId === r.id)
              ).filter((rc) => !rc.deletedAt);
              return {
                id: r.id,
                deletedAt: r.deletedAt ?? null,
                purchaseOrder: order
                  ? {
                      purchaseOrderNo: order.purchaseOrderNo,
                      status: order.status ?? "ordered",
                      deletedAt: order.deletedAt ?? null,
                    }
                  : null,
                receipts: itemReceipts,
              };
            });
        }
        const active = all.filter((r) => !r.deletedAt);
        if (typeof where.purchaseOrderId === "string") {
          return active
            .filter((r) => r.purchaseOrderId === where.purchaseOrderId)
            .map((r) => ({ id: r.id, amount: r.amount ?? "0", extensionData: r.extensionData }));
        }
        return active;
      },
      update: async ({ where, data }) => {
        const row =
          purchaseOrderItems.find((r) => r.id === where.id) ??
          purchaseOrders.flatMap((o) => o.items ?? []).find((r) => r.id === where.id);
        if (!row) throw new Error(`Missing purchaseOrderItem ${where.id}`);
        Object.assign(row, data);
        return { ...row };
      },
      updateMany: async ({ where, data }) => {
        const pool = [...purchaseOrderItems, ...purchaseOrders.flatMap((o) => o.items ?? [])];
        const hit = pool.filter(
          (r) => r.purchaseOrderId === where.purchaseOrderId && !r.deletedAt,
        );
        for (const r of hit) Object.assign(r, data);
        return { count: hit.length };
      },
    },
    purchaseReceipt: {
      count: async ({ where }) =>
        receipts.filter(
          (r) => r.purchaseOrderItemId === where.purchaseOrderItemId && !r.deletedAt,
        ).length,
    },
    purchaseOrder: {
      findFirst: async ({ where }) => {
        const order = purchaseOrders.find((o) => o.id === where.id && !o.deletedAt);
        if (!order) return null;
        return {
          ...order,
          items: (order.items ?? [])
            .filter((i) => !i.deletedAt)
            .map((i) => ({
              ...i,
              quantity: new Prisma.Decimal(i.quantity),
              unitPrice: new Prisma.Decimal(i.unitPrice),
              receipts: (i.receipts ?? []).filter((rc) => !rc.deletedAt),
            })),
        };
      },
      update: async ({ where, data }) => {
        const row = purchaseOrders.find((o) => o.id === where.id);
        Object.assign(row, data);
        return { ...row };
      },
    },
    $queryRaw: async (strings, ...values) => {
      rawQueries.push({ sql: strings.join("?"), values });
      if (deletePlanBeforeForUpdate) {
        const target = plans.find((p) => p.id === values[0]);
        if (target) target.deletedAt = new Date("2026-12-13T04:01:00Z");
      }
      return [];
    },
    $transaction: async (fn) => fn(prisma),
  };

  const fakeOrders = {
    collectGroups: async (input, placeOrder) => {
      recordedSplit = { input, placeOrder };
      return input.groups.map((g) => ({
        input: { ...input, supplier_id: g.supplier_id, currency: g.currency, items: g.items },
        prepared: { refs: {}, items: g.items, total: "0" },
      }));
    },
    createOrdersFromGroups: async (_tx, merged, status) =>
      merged.map((entry) => {
        const order = {
          id: `po-new-${createdOrders.length + 1}`,
          purchaseOrderNo: `PO-NEW-${createdOrders.length + 1}`,
          currency: entry.input.currency ?? "CNY",
          status,
          totalAmount: new Prisma.Decimal("50.0000"),
        };
        createdOrders.push(order);
        for (const item of entry.input.items ?? []) {
          createdOrderItems.push({
            id: `poi-new-${createdOrderItems.length + 1}`,
            purchaseOrderId: order.id,
            deletedAt: null,
            extensionData: item.extension_data,
            purchaseOrder: {
              purchaseOrderNo: order.purchaseOrderNo,
              status,
              currency: order.currency,
            },
          });
        }
        return order;
      }),
    findMergeTarget: async (_tx, query) => {
      mergeQueries.push(query);
      const hit = mergeTargets.find(
        (t) =>
          !t.deletedAt &&
          t.status === "ordered" &&
          t.supplierId === query.supplierId &&
          t.currency === query.currency &&
          t.items.some((i) => query.linkedOrderItemIds.includes(i.id)) &&
          t.items.every((i) => (i.receipts ?? []).length === 0),
      );
      return hit ? { id: hit.id, purchaseOrderNo: hit.purchaseOrderNo } : null;
    },
    appendItems: async (_tx, orderId, entry) => {
      const target = mergeTargets.find((t) => t.id === orderId);
      const appended = [];
      for (const item of entry.input.items ?? []) {
        const row = {
          id: `poi-appended-${createdOrderItems.length + 1}`,
          purchaseOrderId: target.id,
          deletedAt: null,
          extensionData: item.extension_data,
          purchaseOrder: {
            purchaseOrderNo: target.purchaseOrderNo,
            status: target.status,
            currency: target.currency,
          },
        };
        target.items.push(row);
        createdOrderItems.push(row);
        appended.push({ id: row.id, extensionData: row.extensionData });
      }
      return {
        order: {
          id: target.id,
          purchaseOrderNo: target.purchaseOrderNo,
          currency: target.currency,
          totalAmount: target.totalAmount,
          status: target.status,
        },
        items: appended,
      };
    },
    openOrdersForPlan: async () => [],
  };

  const service = new PurchasePlansService(prisma, audit, fakeOrders, {
    namesOf: async () => new Map([[user.id, "对抗测试员"]]),
  });

  return {
    service,
    plans,
    planItems,
    purchaseOrders,
    purchaseOrderItems,
    auditEvents,
    rawQueries,
    planItemUpdates,
    createdOrders,
    createdOrderItems,
    mergeQueries,
    recordedSplit: () => recordedSplit,
  };
}

const baseBom = {
  id: "bom-1",
  orderNo: "SO-1",
  salesOrderId: "so-1",
  version: 2,
  status: "draft",
  deletedAt: null,
  salesOrder: { status: "confirmed", deletedAt: null },
};

const makeBomItem = (id, materialId, overrides = {}) => ({
  id,
  bomId: "bom-1",
  materialId,
  materialName: `物料 ${materialId}`,
  materialSnapshot: { id: materialId, name: `物料 ${materialId}` },
  model: null,
  specificationModel: null,
  unitId: "unit-pcs",
  unit: "个",
  requiredQuantity: new Prisma.Decimal("4.0000"),
  sequence: overrides.sequence ?? 1,
  deletedAt: null,
  supplierId: null,
  supplier: null,
  referenceUnitPrice: null,
  referenceCurrency: null,
  ...overrides,
});

test("DI 元数据与导出类型契约在拆解后完整保留", () => {
  const paramTypes = Reflect.getMetadata("design:paramtypes", PurchasePlansService);
  assert.deepEqual(paramTypes, [
    PrismaService,
    AuditService,
    PurchaseOrdersService,
    AuditActorService,
  ]);
  const dts = fs.readFileSync(
    path.resolve(__dirname, "../../dist/modules/procurement/purchase-plans.service.d.ts"),
    "utf8",
  );
  for (const typeName of [
    "PlanInput",
    "PlanItemInput",
    "PlanListQuery",
    "PlanOrderGroup",
    "PlanOrderInput",
    "PlanSummarySource",
  ]) {
    assert.match(dts, new RegExp(`\\b${typeName}\\b`), `缺少导出类型 ${typeName}`);
  }
});

test("并发创建 P2002 转 409 且 ensurePlanForBom 在并发竞争下复用已有计划", async () => {
  const h1 = createHarness({
    boms: [baseBom],
    bomItems: [makeBomItem("bi-1", "mat-1")],
    p2002OnCreateCount: 1,
  });
  await assert.rejects(
    () => h1.service.create({ bom_id: "bom-1" }, user),
    (err) =>
      err.status === 409 &&
      err.getResponse().code === "PURCHASE_PLAN_ALREADY_EXISTS" &&
      Array.isArray(err.getResponse().details),
  );
  assert.equal(h1.auditEvents.length, 0);

  const po = {
    id: "po-race",
    purchaseOrderNo: "PO-RACE-1",
    orderNo: "SO-1",
    bomId: "bom-1",
    status: "ordered",
    currency: "USD",
    deletedAt: null,
    items: [
      {
        id: "poi-race-1",
        purchaseOrderId: "po-race",
        materialId: "mat-1",
        materialSnapshot: { id: "mat-1", name: "物料 mat-1" },
        unitId: "unit-pcs",
        unitSnapshot: { id: "unit-pcs", name: "个" },
        bomItemId: "bi-1",
        supplierId: "sup-1",
        supplierSnapshot: { id: "sup-1", name: "五金厂" },
        model: null,
        quantity: "5.0000",
        unitPrice: "8.0000",
        expectedDate: null,
        extensionData: {},
        deletedAt: null,
        receipts: [],
      },
    ],
  };
  const h2 = createHarness({
    boms: [baseBom],
    bomItems: [makeBomItem("bi-1", "mat-1")],
    purchaseOrders: [po],
    p2002OnCreateCount: 1,
    onPlanCreateDuringRace: (plans, planItems) => {
      plans.push({
        id: "plan-raced",
        planNo: "PP-RACED-001",
        orderNo: "SO-1",
        bomId: "bom-1",
        bomVersion: 2,
        deletedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        createdBy: "other-user",
        updatedBy: "other-user",
      });
      planItems.push({
        id: "pi-raced-1",
        planId: "plan-raced",
        materialId: "mat-1",
        unitId: "unit-pcs",
        supplierId: "sup-1",
        quantity: new Prisma.Decimal("5.0000"),
        unitPrice: new Prisma.Decimal("8.0000"),
        currency: "USD",
        purchaseOrderItemId: "poi-race-1",
        bomItemId: "bi-1",
        sequence: 1,
        deletedAt: null,
      });
    },
  });

  const reverted = await h2.service.revertPurchaseOrder("po-race", "并发退回复用", user);
  assert.equal(reverted.planId, "plan-raced");
  assert.equal(reverted.planNo, "PP-RACED-001");
  assert.equal(reverted.returnedLineCount, 1);
  assert.equal(h2.planItems[0].purchaseOrderItemId, null);
});

test("对抗防护 1：update() 拒绝重复提交同一计划行 ID，阻断绕过已下单锁篡改预计到货期与重复触发补价审计", async () => {
  const h = createHarness({
    boms: [baseBom],
    bomItems: [makeBomItem("bi-1", "mat-1")],
    plans: [
      {
        id: "plan-dup",
        planNo: "PP-DUP",
        orderNo: "SO-1",
        bomId: "bom-1",
        bomVersion: 2,
        deletedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        createdBy: user.id,
        updatedBy: user.id,
      },
    ],
    planItems: [
      {
        id: "pi-ord",
        planId: "plan-dup",
        materialId: "mat-1",
        unitId: "unit-pcs",
        supplierId: "sup-1",
        quantity: new Prisma.Decimal("5.0000"),
        unitPrice: new Prisma.Decimal("0.0000"),
        currency: "CNY",
        model: null,
        expectedDate: null,
        purchaseOrderItemId: "poi-ord",
        bomItemId: "bi-1",
        sequence: 1,
        extensionData: {},
        deletedAt: null,
      },
    ],
    purchaseOrders: [
      {
        id: "po-dup",
        purchaseOrderNo: "PO-DUP-1",
        status: "ordered",
        totalAmount: new Prisma.Decimal("0.0000"),
        deletedAt: null,
        items: [],
      },
    ],
    purchaseOrderItems: [
      {
        id: "poi-ord",
        purchaseOrderId: "po-dup",
        quantity: "5.0000",
        extraFee: "0.0000",
        unitPrice: "0.0000",
        amount: "0.0000",
        expectedDate: null,
        deletedAt: null,
      },
    ],
  });

  await assert.rejects(
    () =>
      h.service.update(
        "plan-dup",
        {
          items: [
            {
              id: "pi-ord",
              material_id: "FORGED-MAT",
              unit_id: "FORGED-UNIT",
              supplier_id: "FORGED-SUP",
              quantity: "999999",
              unit_price: "999999",
              expected_date: "2099-12-31T00:00:00.000Z",
            },
            {
              id: "pi-ord",
              material_id: "mat-1",
              unit_id: "unit-pcs",
              supplier_id: "sup-1",
              quantity: "5.0000",
              unit_price: "10.0000",
            },
          ],
        },
        user,
      ),
    (err) => err.status === 422 && err.getResponse().code === "PURCHASE_PLAN_ITEM_DUPLICATE",
  );
  assert.equal(h.purchaseOrderItems[0].expectedDate, null);
  assert.equal(h.auditEvents.length, 0);
});

test("对抗防护 2：update() 0 价补填拒绝写入已软删的采购明细或已作废/已软删的采购单", async () => {
  const makeStalePoHarness = ({ itemDeletedAt, orderStatus, orderDeletedAt }) =>
    createHarness({
      boms: [baseBom],
      bomItems: [makeBomItem("bi-1", "mat-1")],
      plans: [
        {
          id: "plan-stale-po",
          planNo: "PP-STALE",
          orderNo: "SO-1",
          bomId: "bom-1",
          bomVersion: 2,
          deletedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          createdBy: user.id,
          updatedBy: user.id,
        },
      ],
      planItems: [
        {
          id: "pi-stale",
          planId: "plan-stale-po",
          materialId: "mat-1",
          unitId: "unit-pcs",
          supplierId: "sup-1",
          quantity: new Prisma.Decimal("5.0000"),
          unitPrice: new Prisma.Decimal("0.0000"),
          currency: "CNY",
          model: null,
          expectedDate: null,
          purchaseOrderItemId: "poi-target",
          bomItemId: "bi-1",
          sequence: 1,
          extensionData: {},
          deletedAt: null,
        },
      ],
      purchaseOrders: [
        {
          id: "po-target",
          purchaseOrderNo: "PO-TARGET-1",
          status: orderStatus,
          totalAmount: new Prisma.Decimal("0.0000"),
          deletedAt: orderDeletedAt,
          items: [],
        },
      ],
      purchaseOrderItems: [
        {
          id: "poi-target",
          purchaseOrderId: "po-target",
          quantity: "5.0000",
          extraFee: "0.0000",
          unitPrice: "0.0000",
          amount: "0.0000",
          deletedAt: itemDeletedAt,
        },
      ],
    });

  for (const scenario of [
    { itemDeletedAt: new Date("2026-12-05T00:00:00Z"), orderStatus: "ordered", orderDeletedAt: null },
    { itemDeletedAt: null, orderStatus: "cancelled", orderDeletedAt: null },
    { itemDeletedAt: null, orderStatus: "ordered", orderDeletedAt: new Date("2026-12-05T00:00:00Z") },
  ]) {
    const h = makeStalePoHarness(scenario);
    await assert.rejects(
      () =>
        h.service.update(
          "plan-stale-po",
          {
            items: [
              {
                id: "pi-stale",
                material_id: "mat-1",
                unit_id: "unit-pcs",
                supplier_id: "sup-1",
                quantity: "5.0000",
                unit_price: "15.0000",
              },
            ],
          },
          user,
        ),
      (err) => err.status === 422 && err.getResponse().code === "PURCHASE_ORDER_ITEM_NOT_FOUND",
    );
  }
});

test("对抗防护 3：Decimal 校验器与 pendingPriceOf 拒绝 Infinity / -Infinity / NaN 非有限数值", () => {
  for (const bad of ["Infinity", "-Infinity", "NaN"]) {
    assert.equal(isPositiveDecimal(bad), false);
    assert.equal(isNonNegativeDecimal(bad), false);
    assert.equal(decimalEquals(new Prisma.Decimal("1"), bad), false);
    assert.equal(pendingPriceOf({ unitPrice: new Prisma.Decimal("0") }, { unit_price: bad }), null);
  }
});

test("对抗防护 4：revertPurchaseOrder() 将孤儿采购明细退回已有或自动生成的计划时 sequence 递增不冲突", async () => {
  const po = {
    id: "po-legacy",
    purchaseOrderNo: "PO-LEGACY-1",
    orderNo: "SO-1",
    bomId: "bom-1",
    status: "ordered",
    currency: "CNY",
    deletedAt: null,
    items: [
      {
        id: "poi-legacy-1",
        purchaseOrderId: "po-legacy",
        materialId: "mat-legacy",
        materialSnapshot: { id: "mat-legacy", name: "历史孤儿物料" },
        unitId: "unit-pcs",
        unitSnapshot: { id: "unit-pcs", name: "个" },
        bomItemId: null,
        supplierId: "sup-1",
        supplierSnapshot: { id: "sup-1", name: "五金厂" },
        model: null,
        quantity: "5.0000",
        unitPrice: "3.5000",
        expectedDate: null,
        extensionData: {},
        deletedAt: null,
        receipts: [],
      },
    ],
  };
  const h = createHarness({
    boms: [baseBom],
    bomItems: [
      makeBomItem("bi-1", "mat-1", { sequence: 1 }),
      makeBomItem("bi-2", "mat-2", { sequence: 2 }),
    ],
    plans: [],
    planItems: [],
    purchaseOrders: [po],
  });

  await h.service.revertPurchaseOrder("po-legacy", "历史单整单退回", user);
  const activeSequences = h.planItems.filter((i) => !i.deletedAt).map((i) => i.sequence);
  assert.deepEqual(activeSequences, [1, 2, 3]);
});

test("对抗防护 5：loadPlanForWrite() 按 sequence 升序读取计划行，保证 order() 报错行号与 get()/list() 展示顺序一致", async () => {
  const h = createHarness({
    boms: [baseBom],
    bomItems: [makeBomItem("bi-1", "mat-1"), makeBomItem("bi-2", "mat-2")],
    plans: [
      {
        id: "plan-heap",
        planNo: "PP-HEAP",
        orderNo: "SO-1",
        bomId: "bom-1",
        bomVersion: 2,
        deletedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        createdBy: user.id,
        updatedBy: user.id,
      },
    ],
    planItems: [
      {
        id: "pi-seq-2",
        planId: "plan-heap",
        materialId: "mat-2",
        unitId: "unit-pcs",
        supplierId: "sup-1",
        quantity: new Prisma.Decimal("2.0000"),
        unitPrice: new Prisma.Decimal("10.0000"),
        currency: "CNY",
        purchaseOrderItemId: null,
        bomItemId: "bi-2",
        sequence: 2,
        extensionData: {},
        deletedAt: null,
      },
      {
        id: "pi-seq-1-zero",
        planId: "plan-heap",
        materialId: "mat-1",
        unitId: "unit-pcs",
        supplierId: "sup-1",
        quantity: new Prisma.Decimal("5.0000"),
        unitPrice: new Prisma.Decimal("0.0000"),
        currency: "CNY",
        purchaseOrderItemId: null,
        bomItemId: "bi-1",
        sequence: 1,
        extensionData: {},
        deletedAt: null,
      },
    ],
  });

  const detail = await h.service.get("plan-heap");
  assert.equal(detail.items[0].id, "pi-seq-1-zero");

  await assert.rejects(
    () =>
      h.service.order(
        "plan-heap",
        { groups: [{ supplier_id: "sup-1", currency: "CNY", items: ["pi-seq-1-zero"] }] },
        user,
      ),
    (err) => err.status === 422 && err.getResponse().details[0].row_no === 1,
  );
});
