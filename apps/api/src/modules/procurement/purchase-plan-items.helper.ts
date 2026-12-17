import {
  ConflictException,
  NotFoundException,
  UnprocessableEntityException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type { AuditService } from "../../platform/audit/audit.service";
import type { CurrentUser } from "../../platform/auth/auth.service";
import type { PrismaService } from "../../platform/database/prisma.service";
import {
  DEFAULT_PLAN_CURRENCY,
  PLAN_ELIGIBLE_SALES_STATUSES,
  purchasePlanNo,
} from "./purchase-plans.domain";

export type PlanItemInput = {
  id?: string;
  material_id: string;
  unit_id: string;
  bom_item_id?: string;
  supplier_id?: string;
  model?: string;
  quantity: string;
  unit_price: string;
  expected_date?: string;
  extension_data?: Record<string, unknown>;
};

export type PlanInput = {
  bom_id?: string;
  items?: PlanItemInput[];
  extension_data?: Record<string, unknown>;
  expected_updated_at?: string;
  reason?: string;
};

export type WritablePlanItem = {
  id: string;
  materialId: string;
  unitId: string;
  supplierId: string | null;
  quantity: Prisma.Decimal;
  unitPrice: Prisma.Decimal;
  currency: string;
  model: string | null;
  expectedDate: Date | null;
  purchaseOrderItemId: string | null;
  bomItemId: string | null;
  extensionData: unknown;
};

export type PreparedPlanItem = {
  materialId: string;
  materialSnapshot: Prisma.InputJsonValue;
  unitId: string;
  unitSnapshot: Prisma.InputJsonValue;
  bomItemId: string | null;
  supplierId: string | null;
  supplierSnapshot: Prisma.InputJsonValue | typeof Prisma.DbNull;
  model: string | null;
  quantity: string;
  unitPrice: string;
  currency: string;
  expectedDate: Date | null;
  extensionData: Record<string, unknown>;
};

export function parsePlanDate(value: string | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function samePlanDate(current: Date | null, next: Date | null): boolean {
  if (current === null && next === null) return true;
  if (current === null || next === null) return false;
  return current.getTime() === next.getTime();
}

export function decimalEquals(current: Prisma.Decimal, value: string): boolean {
  try {
    const parsed = new Prisma.Decimal(value);
    return parsed.isFinite() && parsed.equals(current);
  } catch {
    return false;
  }
}

export function isPositiveDecimal(value: string): boolean {
  try {
    const parsed = new Prisma.Decimal(value);
    return parsed.isFinite() && parsed.gt(0);
  } catch {
    return false;
  }
}

export function isNonNegativeDecimal(value: string): boolean {
  try {
    const parsed = new Prisma.Decimal(value);
    return parsed.isFinite() && parsed.gte(0);
  } catch {
    return false;
  }
}

export function resolveBomItemId(
  bomItemId: string | null,
  materialId: string,
  bomItems: ReadonlyArray<{ id: string; materialId: string }>,
): string | null {
  if (bomItemId && bomItems.some((row) => row.id === bomItemId)) return bomItemId;
  return bomItems.find((row) => row.materialId === materialId)?.id ?? null;
}

export function orderedLineChanged(
  item: WritablePlanItem,
  next: PlanItemInput,
  options: { allowPrice?: boolean } = {},
): string | null {
  if (next.material_id !== item.materialId) return "物料";
  if (next.unit_id !== item.unitId) return "单位";
  if ((item.supplierId ?? null) !== (next.supplier_id ?? null)) return "供应商";
  if ((item.model ?? "") !== (next.model ?? "")) return "型号";
  if (!decimalEquals(item.quantity, next.quantity)) return "数量";
  if (!options.allowPrice && !decimalEquals(item.unitPrice, next.unit_price)) return "单价";
  return null;
}

export function pendingPriceOf(item: WritablePlanItem, next: PlanItemInput): Prisma.Decimal | null {
  if (item.unitPrice.gt(0)) return null;
  try {
    const price = new Prisma.Decimal(next.unit_price);
    return price.isFinite() && price.gt(0) ? price : null;
  } catch {
    return null;
  }
}

export function planItemCreateData(
  audit: AuditService,
  planId: string,
  item: PreparedPlanItem,
  sequence: number,
  user: CurrentUser,
) {
  return {
    planId,
    materialId: item.materialId,
    materialSnapshot: item.materialSnapshot,
    unitId: item.unitId,
    unitSnapshot: item.unitSnapshot,
    bomItemId: item.bomItemId,
    supplierId: item.supplierId,
    supplierSnapshot: item.supplierSnapshot,
    model: item.model,
    quantity: item.quantity,
    unitPrice: item.unitPrice,
    currency: item.currency,
    expectedDate: item.expectedDate,
    sequence,
    extensionData: item.extensionData as Prisma.InputJsonValue,
    ...audit.create(user),
  };
}

export async function loadBomForNewPlan(prisma: PrismaService, bomId: string | undefined) {
  if (!bomId?.trim()) {
    throw new UnprocessableEntityException({
      code: "PURCHASE_PLAN_BOM_REQUIRED",
      message: "请选择 BOM 表",
      details: [],
    });
  }
  const bom = await prisma.bom.findFirst({
    where: {
      id: bomId,
      deletedAt: null,
      salesOrder: { status: { in: [...PLAN_ELIGIBLE_SALES_STATUSES] }, deletedAt: null },
    },
  });
  if (!bom) {
    throw new NotFoundException({
      code: "BOM_NOT_FOUND",
      message: "BOM 不存在、已删除，或所属销售单还没确认",
      details: [],
    });
  }
  return bom;
}

export async function loadBomForRevert(prisma: PrismaService, bomId: string) {
  const bom = await prisma.bom.findFirst({ where: { id: bomId } });
  if (!bom) {
    throw new NotFoundException({
      code: "BOM_NOT_FOUND",
      message: "BOM 不存在（采购单引用的 BOM 已不在库里）",
      details: [],
    });
  }
  return bom;
}

export async function loadPlanForWrite(prisma: PrismaService, id: string) {
  const plan = await prisma.purchasePlan.findFirst({
    where: { id, deletedAt: null },
    select: {
      id: true,
      planNo: true,
      orderNo: true,
      bomId: true,
      extensionData: true,
      items: {
        where: { deletedAt: null },
        orderBy: [{ sequence: "asc" }, { createdAt: "asc" }],
        select: {
          id: true,
          materialId: true,
          unitId: true,
          supplierId: true,
          quantity: true,
          unitPrice: true,
          currency: true,
          model: true,
          expectedDate: true,
          purchaseOrderItemId: true,
          bomItemId: true,
          extensionData: true,
        },
      },
    },
  });
  if (!plan) {
    throw new NotFoundException({
      code: "PURCHASE_PLAN_NOT_FOUND",
      message: "采购计划不存在",
      details: [],
    });
  }
  return plan;
}

export async function assertPlanNotStale(
  tx: Prisma.TransactionClient,
  id: string,
  expectedUpdatedAt: string | undefined,
) {
  const expected = expectedUpdatedAt?.trim();
  if (!expected) return;
  await tx.$queryRaw`SELECT id FROM purchase_plans WHERE id = ${id}::uuid FOR UPDATE`;
  const fresh = await tx.purchasePlan.findFirst({
    where: { id, deletedAt: null },
    select: { updatedAt: true },
  });
  if (!fresh) {
    throw new NotFoundException({
      code: "PURCHASE_PLAN_NOT_FOUND",
      message: "采购计划不存在",
      details: [],
    });
  }
  if (new Date(expected).getTime() !== fresh.updatedAt.getTime()) {
    throw new UnprocessableEntityException({
      code: "PURCHASE_PLAN_UPDATE_CONFLICT",
      message: "这份采购计划已被他人修改，本次保存没有写入；请重新加载最新版本后再改一次",
      details: [
        {
          expected_updated_at: expected,
          actual_updated_at: fresh.updatedAt.toISOString(),
        },
      ],
    });
  }
}

export async function itemsFromBom(
  prisma: PrismaService,
  bom: { id: string },
): Promise<PreparedPlanItem[]> {
  const [rows, units] = await Promise.all([
    prisma.bomItem.findMany({
      where: { bomId: bom.id, deletedAt: null },
      orderBy: [{ sequence: "asc" }, { createdAt: "asc" }],
      include: {
        supplier: {
          select: { id: true, supplierCode: true, name: true, isActive: true, deletedAt: true },
        },
      },
    }),
    prisma.unit.findMany({ where: { isActive: true }, select: { id: true, name: true } }),
  ]);
  const unitById = new Map(units.map((unit) => [unit.id, unit]));
  const unitByName = new Map(units.map((unit) => [unit.name, unit]));
  const unresolved: string[] = [];
  const items: PreparedPlanItem[] = [];
  for (const row of rows) {
    const unit = (row.unitId ? unitById.get(row.unitId) : undefined) ?? unitByName.get(row.unit);
    if (!unit) {
      unresolved.push(row.materialName);
      continue;
    }
    const supplier =
      row.supplier && row.supplier.isActive && !row.supplier.deletedAt ? row.supplier : undefined;
    const referencePrice =
      row.referenceUnitPrice && row.referenceUnitPrice.gt(0)
        ? row.referenceUnitPrice.toFixed(4)
        : "0";
    items.push({
      materialId: row.materialId,
      materialSnapshot: row.materialSnapshot as Prisma.InputJsonValue,
      unitId: unit.id,
      unitSnapshot: { id: unit.id, name: unit.name } as Prisma.InputJsonValue,
      bomItemId: row.id,
      supplierId: supplier?.id ?? null,
      supplierSnapshot: supplier
        ? ({
            id: supplier.id,
            supplierCode: supplier.supplierCode,
            name: supplier.name,
          } as Prisma.InputJsonValue)
        : Prisma.DbNull,
      model: row.model ?? row.specificationModel ?? null,
      quantity: row.requiredQuantity.toFixed(4),
      unitPrice: referencePrice,
      currency:
        referencePrice === "0"
          ? DEFAULT_PLAN_CURRENCY
          : row.referenceCurrency || DEFAULT_PLAN_CURRENCY,
      expectedDate: null,
      extensionData: {},
    });
  }
  if (unresolved.length) {
    throw new UnprocessableEntityException({
      code: "PURCHASE_PLAN_UNIT_UNRESOLVED",
      message: `有 ${unresolved.length} 个 BOM 行找不到可用单位：${unresolved.slice(0, 5).join("、")}。请先在 BOM 表里补齐单位`,
      details: [{ materials: unresolved.slice(0, 20) }],
    });
  }
  return items;
}

export async function preparePlanItems(
  prisma: PrismaService,
  bom: { id: string },
  items: PlanItemInput[],
  currencyById?: Map<string, string>,
): Promise<PreparedPlanItem[]> {
  const [materials, units, suppliers, bomItems] = await Promise.all([
    prisma.material.findMany({
      where: {
        id: { in: items.map((item) => item.material_id) },
        materialType: "raw_material",
        isActive: true,
        deletedAt: null,
      },
      select: { id: true, materialCode: true, name: true, specificationModel: true, color: true },
    }),
    prisma.unit.findMany({
      where: { id: { in: items.map((item) => item.unit_id) }, isActive: true, deletedAt: null },
      select: { id: true, name: true },
    }),
    prisma.supplier.findMany({
      where: {
        id: { in: items.flatMap((item) => (item.supplier_id ? [item.supplier_id] : [])) },
        isActive: true,
        deletedAt: null,
      },
      select: { id: true, supplierCode: true, name: true },
    }),
    prisma.bomItem.findMany({
      where: { bomId: bom.id, deletedAt: null },
      select: { id: true, materialId: true },
    }),
  ]);
  const materialMap = new Map(materials.map((row) => [row.id, row]));
  const unitMap = new Map(units.map((row) => [row.id, row]));
  const supplierMap = new Map(suppliers.map((row) => [row.id, row]));
  const bomItemMap = new Map(bomItems.map((row) => [row.id, row]));
  return items.map((item) => {
    const material = materialMap.get(item.material_id);
    const unit = unitMap.get(item.unit_id);
    if (!material || !unit) {
      throw new NotFoundException({
        code: "PURCHASE_PLAN_REFERENCE_NOT_FOUND",
        message: "物料或单位不存在或已停用",
        details: [],
      });
    }
    if (!isPositiveDecimal(item.quantity) || !isNonNegativeDecimal(item.unit_price)) {
      throw new UnprocessableEntityException({
        code: "PURCHASE_PLAN_ITEM_INVALID",
        message: "计划行数量必须大于零、单价不能为负",
        details: [],
      });
    }
    const supplier = item.supplier_id ? supplierMap.get(item.supplier_id) : undefined;
    if (item.supplier_id && !supplier) {
      throw new NotFoundException({
        code: "SUPPLIER_NOT_FOUND",
        message: "供应商不存在或已停用",
        details: [],
      });
    }
    const bomItemId = resolveBomItemId(item.bom_item_id ?? null, item.material_id, bomItems);
    if (bomItemId && bomItemMap.get(bomItemId)?.materialId !== item.material_id) {
      throw new UnprocessableEntityException({
        code: "PURCHASE_BOM_ITEM_MISMATCH",
        message: "计划行必须引用当前 BOM 表中的对应物料",
        details: [],
      });
    }
    const outsideReason = item.extension_data?.outside_bom_reason;
    if (!bomItemId && (typeof outsideReason !== "string" || !outsideReason.trim())) {
      throw new UnprocessableEntityException({
        code: "PURCHASE_OUTSIDE_BOM_REASON_REQUIRED",
        message: "计划行不在 BOM 表中（补料/替代料），必须填写新增原因",
        details: [],
      });
    }
    return {
      materialId: material.id,
      materialSnapshot: material as unknown as Prisma.InputJsonValue,
      unitId: unit.id,
      unitSnapshot: { id: unit.id, name: unit.name } as Prisma.InputJsonValue,
      bomItemId,
      supplierId: supplier?.id ?? null,
      supplierSnapshot: supplier
        ? ({
            id: supplier.id,
            supplierCode: supplier.supplierCode,
            name: supplier.name,
          } as Prisma.InputJsonValue)
        : Prisma.DbNull,
      model: item.model ?? material.specificationModel ?? null,
      quantity: new Prisma.Decimal(item.quantity).toFixed(4),
      unitPrice: new Prisma.Decimal(item.unit_price).toFixed(4),
      currency: currencyById?.get(item.id ?? "") ?? DEFAULT_PLAN_CURRENCY,
      expectedDate: parsePlanDate(item.expected_date),
      extensionData: item.extension_data ?? {},
    };
  });
}

export async function createPurchasePlanRecord(
  prisma: PrismaService,
  audit: AuditService,
  bom: Awaited<ReturnType<typeof loadBomForNewPlan>>,
  input: PlanInput,
  user: CurrentUser,
) {
  const items = input.items?.length
    ? await preparePlanItems(prisma, bom, input.items)
    : await itemsFromBom(prisma, bom);
  try {
    const created = await prisma.$transaction(async (tx) => {
      const plan = await tx.purchasePlan.create({
        data: {
          planNo: purchasePlanNo(),
          orderNo: bom.orderNo,
          salesOrderId: bom.salesOrderId,
          bomId: bom.id,
          bomVersion: bom.version,
          bomSnapshot: bom as unknown as Prisma.InputJsonValue,
          extensionData: (input.extension_data ?? {}) as Prisma.InputJsonValue,
          ...audit.create(user),
        },
      });
      if (items.length) {
        await tx.purchasePlanItem.createMany({
          data: items.map((item, index) => planItemCreateData(audit, plan.id, item, index + 1, user)),
        });
      }
      return plan;
    });
    await audit.record("purchase_plan.create", "purchase_plan", user.id, created.id, {
      plan_no: created.planNo,
      order_no: created.orderNo,
      bom_id: bom.id,
      item_count: items.length,
      prefilled_suppliers: items.filter((item) => item.supplierId).length,
    });
    return created;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
      throw new ConflictException({
        code: "PURCHASE_PLAN_ALREADY_EXISTS",
        message: "该 BOM 已经有一份采购计划",
        details: [],
      });
    }
    throw error;
  }
}

export async function updatePurchasePlanItems(
  prisma: PrismaService,
  audit: AuditService,
  id: string,
  input: PlanInput,
  user: CurrentUser,
) {
  const current = await loadPlanForWrite(prisma, id);
  const incoming = input.items ?? [];
  const seenIncomingIds = new Set<string>();
  for (const [index, item] of incoming.entries()) {
    if (!item.id) continue;
    if (seenIncomingIds.has(item.id)) {
      throw new UnprocessableEntityException({
        code: "PURCHASE_PLAN_ITEM_DUPLICATE",
        message: `第 ${index + 1} 行重复提交了相同的计划行 ID，请刷新页面后重试`,
        details: [{ plan_item_id: item.id, row_no: index + 1 }],
      });
    }
    seenIncomingIds.add(item.id);
  }
  const ordered = current.items.filter((item) => item.purchaseOrderItemId);
  const orderedIds = new Set(ordered.map((item) => item.id));
  const incomingById = new Map(
    incoming.flatMap((item) => (item.id ? [[item.id, item] as const] : [])),
  );
  const priceRefills = new Map<string, Prisma.Decimal>();
  ordered.forEach((item, index) => {
    const next = incomingById.get(item.id);
    if (!next) {
      throw new UnprocessableEntityException({
        code: "PURCHASE_PLAN_ORDERED_LINE_REMOVED",
        message: `第 ${index + 1} 行已经下过单，不能从计划里移除；要改先「退回采购计划」`,
        details: [{ plan_item_id: item.id, purchase_order_item_id: item.purchaseOrderItemId }],
      });
    }
    const refillPrice = pendingPriceOf(item, next);
    if (refillPrice) priceRefills.set(item.id, refillPrice);
    const changed = orderedLineChanged(item, next, { allowPrice: refillPrice !== null });
    if (changed) {
      throw new UnprocessableEntityException({
        code: "PURCHASE_PLAN_ORDERED_LINE_LOCKED",
        message: `第 ${index + 1} 行的${changed}已经下过单，不能在计划里改；要改先「退回采购计划」`,
        details: [
          {
            plan_item_id: item.id,
            field: changed,
            purchase_order_item_id: item.purchaseOrderItemId,
          },
        ],
      });
    }
  });
  const currencyById = new Map(current.items.map((item) => [item.id, item.currency]));
  const replacement = incoming.filter((item) => !(item.id && orderedIds.has(item.id)));
  const prepared = await preparePlanItems(prisma, { id: current.bomId }, replacement, currencyById);
  const orderedById = new Map(ordered.map((item) => [item.id, item]));
  let syncedArrivalDates = 0;
  const refilledPrices: Array<{
    plan_item_id: string;
    purchase_order_item_id: string;
    purchase_order_no: string | null;
    unit_price: string;
    amount: string;
  }> = [];
  await prisma.$transaction(async (tx) => {
    await assertPlanNotStale(tx, id, input.expected_updated_at);
    await tx.purchasePlanItem.updateMany({
      where: { planId: id, deletedAt: null, purchaseOrderItemId: null },
      data: { ...audit.softDelete(user) },
    });
    let preparedCursor = 0;
    for (const [index, item] of incoming.entries()) {
      const existing = item.id ? orderedById.get(item.id) : undefined;
      if (existing) {
        const nextDate = parsePlanDate(item.expected_date);
        const dateChanged = !samePlanDate(existing.expectedDate, nextDate);
        const refillPrice = priceRefills.get(existing.id);
        let poItem: {
          id: string;
          deletedAt: Date | null;
          quantity: Prisma.Decimal;
          extraFee: Prisma.Decimal | null;
          purchaseOrderId: string;
          purchaseOrder: {
            purchaseOrderNo: string;
            status: string;
            deletedAt: Date | null;
          } | null;
        } | null = null;
        if (refillPrice && existing.purchaseOrderItemId) {
          poItem = await tx.purchaseOrderItem.findUnique({
            where: { id: existing.purchaseOrderItemId },
            select: {
              id: true,
              deletedAt: true,
              quantity: true,
              extraFee: true,
              purchaseOrderId: true,
              purchaseOrder: {
                select: {
                  purchaseOrderNo: true,
                  status: true,
                  deletedAt: true,
                },
              },
            },
          });
          if (
            !poItem ||
            poItem.deletedAt ||
            !poItem.purchaseOrder ||
            poItem.purchaseOrder.deletedAt ||
            poItem.purchaseOrder.status === "cancelled"
          ) {
            throw new UnprocessableEntityException({
              code: "PURCHASE_ORDER_ITEM_NOT_FOUND",
              message: `第 ${index + 1} 行对应的采购明细已经不存在了，不能补价`,
              details: [
                {
                  plan_item_id: existing.id,
                  purchase_order_item_id: existing.purchaseOrderItemId,
                },
              ],
            });
          }
          const receipts = await tx.purchaseReceipt.count({
            where: { purchaseOrderItemId: poItem.id, deletedAt: null },
          });
          if (receipts > 0) {
            throw new UnprocessableEntityException({
              code: "PURCHASE_ORDER_ITEM_PRICE_LOCKED",
              message: `第 ${index + 1} 行已经有到货记录，不能再从计划里补单价；请走财务的应付调整`,
              details: [{ plan_item_id: existing.id, purchase_order_item_id: poItem.id }],
            });
          }
        }
        await tx.purchasePlanItem.update({
          where: { id: existing.id },
          data: {
            sequence: index + 1,
            ...(dateChanged ? { expectedDate: nextDate } : {}),
            ...(refillPrice ? { unitPrice: refillPrice.toFixed(4) } : {}),
            ...audit.update(user),
          },
        });
        if (dateChanged && existing.purchaseOrderItemId) {
          await tx.purchaseOrderItem.update({
            where: { id: existing.purchaseOrderItemId },
            data: { expectedDate: nextDate, ...audit.update(user) },
          });
          syncedArrivalDates += 1;
        }
        if (refillPrice && poItem) {
          const amount = new Prisma.Decimal(poItem.quantity)
            .mul(refillPrice)
            .plus(new Prisma.Decimal(poItem.extraFee ?? 0));
          await tx.purchaseOrderItem.update({
            where: { id: poItem.id },
            data: {
              unitPrice: refillPrice.toFixed(4),
              amount: amount.toFixed(4),
              ...audit.update(user),
            },
          });
          const siblings = await tx.purchaseOrderItem.findMany({
            where: { purchaseOrderId: poItem.purchaseOrderId, deletedAt: null },
            select: { amount: true },
          });
          const total = siblings.reduce(
            (sum, row) => sum.plus(new Prisma.Decimal(row.amount ?? 0)),
            new Prisma.Decimal(0),
          );
          await tx.purchaseOrder.update({
            where: { id: poItem.purchaseOrderId },
            data: { totalAmount: total.toFixed(4), ...audit.update(user) },
          });
          refilledPrices.push({
            plan_item_id: existing.id,
            purchase_order_item_id: poItem.id,
            purchase_order_no: poItem.purchaseOrder?.purchaseOrderNo ?? null,
            unit_price: refillPrice.toFixed(4),
            amount: amount.toFixed(4),
          });
        }
        continue;
      }
      preparedCursor += 1;
      await tx.purchasePlanItem.create({
        data: planItemCreateData(audit, id, prepared[preparedCursor - 1], index + 1, user),
      });
    }
    await tx.purchasePlan.update({
      where: { id },
      data: {
        extensionData: (input.extension_data ??
          current.extensionData ??
          {}) as Prisma.InputJsonValue,
        ...audit.update(user),
      },
    });
  });
  await audit.record("purchase_plan.update", "purchase_plan", user.id, id, {
    plan_no: current.planNo,
    order_no: current.orderNo,
    item_count: incoming.length,
    ordered_line_count: ordered.length,
    synced_arrival_dates: syncedArrivalDates || undefined,
    refilled_prices: refilledPrices.length || undefined,
    reason: input.reason?.trim() || undefined,
  });
  for (const row of refilledPrices) {
    await audit.record(
      "purchase_order_item.price_refilled",
      "purchase_order_item",
      user.id,
      row.purchase_order_item_id,
      {
        plan_id: id,
        plan_no: current.planNo,
        plan_item_id: row.plan_item_id,
        purchase_order_no: row.purchase_order_no,
        unit_price: row.unit_price,
        amount: row.amount,
      },
    );
  }
}

export async function removePurchasePlan(
  prisma: PrismaService,
  audit: AuditService,
  id: string,
  user: CurrentUser,
) {
  const current = await loadPlanForWrite(prisma, id);
  const ordered = current.items.filter((item) => item.purchaseOrderItemId);
  const linkedIds = ordered.flatMap((item) =>
    item.purchaseOrderItemId ? [item.purchaseOrderItemId] : [],
  );
  const linked = linkedIds.length
    ? await prisma.purchaseOrderItem.findMany({
        where: { id: { in: linkedIds } },
        select: {
          id: true,
          deletedAt: true,
          purchaseOrder: { select: { purchaseOrderNo: true, status: true, deletedAt: true } },
          receipts: { where: { deletedAt: null }, select: { id: true }, take: 1 },
        },
      })
    : [];
  const linkedById = new Map(linked.map((row) => [row.id, row]));
  const openLines = ordered.filter((item) => {
    const link = item.purchaseOrderItemId ? linkedById.get(item.purchaseOrderItemId) : null;
    if (!link || link.deletedAt) return false;
    const order = link.purchaseOrder;
    if (!order || order.deletedAt) return false;
    if (order.status !== "ordered") return false;
    return link.receipts.length === 0;
  });
  if (openLines.length) {
    throw new UnprocessableEntityException({
      code: "PURCHASE_PLAN_HAS_ORDERED_LINES",
      message: `这份计划有 ${openLines.length} 行对应的采购单还没到货，不能直接删除；请先在采购单页「退回采购计划」把这些行收回来（已有到货的采购行不挡删除：删除计划只解除关联，不会动采购单与到货记录）`,
      details: openLines.map((item) => ({
        plan_item_id: item.id,
        purchase_order_item_id: item.purchaseOrderItemId,
        purchase_order_no: item.purchaseOrderItemId
          ? (linkedById.get(item.purchaseOrderItemId)?.purchaseOrder?.purchaseOrderNo ?? null)
          : null,
      })),
    });
  }
  const detachedOrderNos = [
    ...new Set(
      ordered.flatMap((item) => {
        const purchaseOrderNo = item.purchaseOrderItemId
          ? linkedById.get(item.purchaseOrderItemId)?.purchaseOrder?.purchaseOrderNo
          : null;
        return purchaseOrderNo ? [purchaseOrderNo] : [];
      }),
    ),
  ];
  await prisma.$transaction(async (tx) => {
    await tx.purchasePlanItem.updateMany({
      where: { planId: id, deletedAt: null },
      data: { purchaseOrderItemId: null, ...audit.softDelete(user) },
    });
    await tx.purchasePlan.update({
      where: { id },
      data: { ...audit.softDelete(user) },
    });
  });
  await audit.record("purchase_plan.delete", "purchase_plan", user.id, id, {
    plan_no: current.planNo,
    order_no: current.orderNo,
    item_count: current.items.length,
    detached_ordered_line_count: ordered.length,
    detached_purchase_order_nos: detachedOrderNos,
  });
  return {
    id,
    planNo: current.planNo,
    deleted: true,
    detachedLineCount: ordered.length,
  };
}
