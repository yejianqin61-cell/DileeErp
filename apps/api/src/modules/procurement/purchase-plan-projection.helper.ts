import { NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type { AuditActorService } from "../../platform/audit/audit-actor.service";
import type { PrismaService } from "../../platform/database/prisma.service";
import { itemNoKey } from "../sales/item-no";
import type { PurchaseOrdersService } from "./purchase-orders.service";
import {
  countBomMaterialsMissingFromPlan,
  DEFAULT_PLAN_CURRENCY,
  planCandidateReasons,
  planLineAmount,
  planStatusFromItems,
  planStatusOf,
  PURCHASE_PLAN_STATUS_LABELS,
  sumPlanAmounts,
  type PurchasePlanStatus,
} from "./purchase-plans.domain";

export type PlanListQuery = {
  order_no?: string;
  item_no?: string;
  status?: string;
  q?: string;
};

export type PlanSummarySource = {
  id: string;
  planNo: string;
  orderNo: string;
  bomId: string;
  bomVersion: number | null;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string;
  updatedBy: string;
  items: Array<{
    id: string;
    purchaseOrderItemId: string | null;
    quantity: Prisma.Decimal;
    unitPrice: Prisma.Decimal;
    currency: string;
  }>;
  salesOrder: { orderNo: string; itemNo: string | null; customerSnapshot: unknown } | null;
};

type PlanListLineSource = {
  id: string;
  materialId: string;
  materialSnapshot: unknown;
  model: string | null;
  unitSnapshot: unknown;
  quantity: Prisma.Decimal;
  unitPrice: Prisma.Decimal;
  currency: string;
  purchaseOrderItemId: string | null;
  expectedDate: Date | null;
  supplierId: string | null;
  supplierSnapshot: unknown;
  material?: { id: string; materialCode: string; name: string } | null;
  unit?: { id: string; name: string } | null;
  supplier?: { id: string; name: string } | null;
  purchaseOrderItem?: { purchaseOrder: { purchaseOrderNo: string } | null } | null;
};

export function snapshotField(snapshot: unknown, key: string): string | null {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return null;
  const value = (snapshot as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

export const snapshotName = (snapshot: unknown) => snapshotField(snapshot, "name");

export function contactLine(
  supplier: { contactName?: string | null; phone?: string | null } | null | undefined,
): string | null {
  if (!supplier) return null;
  const parts = [supplier.contactName?.trim(), supplier.phone?.trim()].filter(
    (part): part is string => Boolean(part),
  );
  return parts.length ? parts.join(" / ") : null;
}

export function planListLines(items: readonly PlanListLineSource[]) {
  return items.map((item) => ({
    id: item.id,
    materialId: item.materialId,
    materialCode: item.material?.materialCode ?? snapshotField(item.materialSnapshot, "materialCode"),
    materialName: item.material?.name ?? snapshotName(item.materialSnapshot) ?? "",
    model: item.model,
    unitName: item.unit?.name ?? snapshotName(item.unitSnapshot),
    quantity: item.quantity.toFixed(4),
    unitPrice: item.unitPrice.toFixed(4),
    amount: planLineAmount(item.quantity, item.unitPrice).toFixed(4),
    currency: item.currency ?? DEFAULT_PLAN_CURRENCY,
    supplierId: item.supplierId,
    supplierName: item.supplier?.name ?? snapshotName(item.supplierSnapshot),
    expectedDate: item.expectedDate,
    ordered: Boolean(item.purchaseOrderItemId),
    purchaseOrderNo: item.purchaseOrderItem?.purchaseOrder?.purchaseOrderNo ?? null,
  }));
}

export function buildPlanSummary(row: PlanSummarySource) {
  const lineCount = row.items.length;
  const unorderedCount = row.items.filter((item) => !item.purchaseOrderItemId).length;
  const status: PurchasePlanStatus = planStatusOf(lineCount, unorderedCount);
  return {
    id: row.id,
    planNo: row.planNo,
    orderNo: row.orderNo,
    itemNo: row.salesOrder?.itemNo ?? null,
    customerName: snapshotName(row.salesOrder?.customerSnapshot),
    bomId: row.bomId,
    bomVersion: row.bomVersion,
    lineCount,
    unorderedCount,
    orderedCount: lineCount - unorderedCount,
    status,
    statusLabel: PURCHASE_PLAN_STATUS_LABELS[status],
    amounts: sumPlanAmounts(row.items),
    unorderedAmounts: sumPlanAmounts(row.items.filter((item) => !item.purchaseOrderItemId)),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
  };
}

export async function listPurchasePlans(
  prisma: PrismaService,
  actors: AuditActorService,
  query: PlanListQuery = {},
) {
  const orderNo = query.order_no?.trim();
  const rows = await prisma.purchasePlan.findMany({
    where: { deletedAt: null, ...(orderNo ? { orderNo } : {}) },
    include: {
      items: {
        where: { deletedAt: null },
        orderBy: [{ sequence: "asc" }, { createdAt: "asc" }],
        select: {
          id: true,
          materialId: true,
          materialSnapshot: true,
          model: true,
          unitSnapshot: true,
          quantity: true,
          unitPrice: true,
          currency: true,
          purchaseOrderItemId: true,
          expectedDate: true,
          supplierId: true,
          supplierSnapshot: true,
          material: { select: { id: true, materialCode: true, name: true } },
          unit: { select: { id: true, name: true } },
          supplier: { select: { id: true, name: true } },
          purchaseOrderItem: {
            select: { purchaseOrder: { select: { purchaseOrderNo: true } } },
          },
        },
      },
      salesOrder: {
        select: { orderNo: true, itemNo: true, customerSnapshot: true, deletedAt: true },
      },
    },
    orderBy: { updatedAt: "desc" },
  });
  const summaries = rows.map((row) => buildPlanSummary(row as PlanSummarySource));
  const names = rows.length
    ? await actors.namesOf(rows.flatMap((row) => [row.updatedBy, row.createdBy]))
    : new Map<string, string>();
  const withNames = summaries.map((row, index) => ({
    ...row,
    updatedByName: names.get(rows[index].updatedBy) ?? null,
    createdByName: names.get(rows[index].createdBy) ?? null,
    lines: planListLines(rows[index].items),
    orphaned: Boolean(rows[index].salesOrder?.deletedAt),
  }));
  const status = query.status?.trim();
  const key = itemNoKey(query.item_no);
  const text = query.q?.trim().toLowerCase();
  return withNames.filter((row) => {
    if (status && status !== "all" && row.status !== status) return false;
    if (key && itemNoKey(row.itemNo) !== key) return false;
    if (
      text &&
      !`${row.planNo} ${row.orderNo} ${row.itemNo ?? ""} ${row.customerName ?? ""}`
        .toLowerCase()
        .includes(text)
    ) {
      return false;
    }
    return true;
  });
}

export async function buildPlanCandidateReport(prisma: PrismaService) {
  const boms = await prisma.bom.findMany({
    where: { deletedAt: null },
    include: {
      salesOrder: {
        select: {
          orderNo: true,
          itemNo: true,
          customerSnapshot: true,
          deliveryDate: true,
          status: true,
          deletedAt: true,
        },
      },
      items: { where: { deletedAt: null }, select: { id: true } },
      purchasePlans: {
        where: { deletedAt: null },
        select: {
          id: true,
          planNo: true,
          items: { where: { deletedAt: null }, select: { purchaseOrderItemId: true } },
        },
      },
    },
    orderBy: [{ orderNo: "asc" }, { version: "desc" }],
  });
  const eligible: Array<{
    bomId: string;
    orderNo: string;
    bomVersion: number;
    itemNo: string | null;
    customerName: string | null;
    deliveryDate: Date | null;
    itemCount: number;
  }> = [];
  const blocked: Array<{
    bomId: string;
    orderNo: string;
    bomVersion: number;
    itemNo: string | null;
    customerName: string | null;
    itemCount: number;
    reasons: ReturnType<typeof planCandidateReasons>;
    existingPlan: {
      id: string;
      planNo: string;
      status: PurchasePlanStatus;
      statusLabel: string;
    } | null;
  }> = [];
  for (const bom of boms) {
    const plan = bom.purchasePlans?.[0] ?? null;
    const existingPlan = plan
      ? {
          id: plan.id,
          planNo: plan.planNo,
          status: planStatusFromItems(plan.items ?? []),
          statusLabel: PURCHASE_PLAN_STATUS_LABELS[planStatusFromItems(plan.items ?? [])],
        }
      : null;
    const reasons = planCandidateReasons({
      salesOrderDeleted: Boolean(bom.salesOrder?.deletedAt),
      salesOrderStatus: bom.salesOrder?.status ?? "",
      existingPlan,
    });
    const shape = {
      bomId: bom.id,
      orderNo: bom.orderNo,
      bomVersion: bom.version,
      itemNo: bom.salesOrder?.itemNo ?? null,
      customerName: snapshotName(bom.salesOrder?.customerSnapshot),
      itemCount: bom.items?.length ?? 0,
    };
    if (!reasons.length) {
      eligible.push({ ...shape, deliveryDate: bom.salesOrder?.deliveryDate ?? null });
      continue;
    }
    if (blocked.length < 50) blocked.push({ ...shape, reasons, existingPlan });
  }
  return { eligible, blocked };
}

export async function getPurchasePlanDetail(
  prisma: PrismaService,
  orders: PurchaseOrdersService,
  id: string,
) {
  const plan = await prisma.purchasePlan.findFirst({
    where: { id, deletedAt: null },
    include: {
      salesOrder: {
        select: {
          orderNo: true,
          itemNo: true,
          customerSnapshot: true,
          deliveryDate: true,
          status: true,
          deletedAt: true,
        },
      },
      bom: { select: { id: true, version: true, status: true, deletedAt: true } },
      items: {
        where: { deletedAt: null },
        orderBy: [{ sequence: "asc" }, { createdAt: "asc" }],
        include: {
          material: {
            select: {
              id: true,
              materialCode: true,
              name: true,
              specificationModel: true,
              color: true,
            },
          },
          unit: { select: { id: true, name: true } },
          supplier: {
            select: {
              id: true,
              supplierCode: true,
              name: true,
              contactName: true,
              phone: true,
              address: true,
              isActive: true,
            },
          },
          purchaseOrderItem: {
            select: {
              id: true,
              purchaseOrderId: true,
              purchaseOrder: { select: { purchaseOrderNo: true, status: true } },
            },
          },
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
  const bomItems =
    plan.bom && !plan.bom.deletedAt
      ? await prisma.bomItem.findMany({
          where: { bomId: plan.bomId, deletedAt: null },
          select: { materialId: true, referenceUnitPrice: true, referenceCurrency: true },
        })
      : [];
  const referenceByMaterial = new Map<string, { unitPrice: string; currency: string }>();
  for (const row of bomItems) {
    if (
      !row.referenceUnitPrice ||
      !row.referenceUnitPrice.gt(0) ||
      referenceByMaterial.has(row.materialId)
    ) {
      continue;
    }
    referenceByMaterial.set(row.materialId, {
      unitPrice: row.referenceUnitPrice.toFixed(4),
      currency: row.referenceCurrency || DEFAULT_PLAN_CURRENCY,
    });
  }
  const linkedOrderItemIds = plan.items.flatMap((item) =>
    item.purchaseOrderItemId ? [item.purchaseOrderItemId] : [],
  );
  const openPurchaseOrders = linkedOrderItemIds.length
    ? await orders.openOrdersForPlan({
        orderNo: plan.orderNo,
        bomId: plan.bomId,
        linkedOrderItemIds,
      })
    : [];
  return {
    ...buildPlanSummary(plan as unknown as PlanSummarySource),
    deliveryDate: plan.salesOrder?.deliveryDate ?? null,
    orphaned: Boolean(plan.salesOrder?.deletedAt),
    bomDeleted: Boolean(plan.bom?.deletedAt),
    bomExtraMaterialCount: countBomMaterialsMissingFromPlan(
      bomItems.map((row) => row.materialId),
      plan.items.map((row) => row.materialId),
    ),
    openPurchaseOrders,
    items: plan.items.map((item) => ({
      id: item.id,
      materialId: item.materialId,
      materialSnapshot: item.materialSnapshot,
      materialCode: item.material?.materialCode ?? snapshotField(item.materialSnapshot, "materialCode"),
      materialName: item.material?.name ?? snapshotName(item.materialSnapshot) ?? "",
      model: item.model ?? item.material?.specificationModel ?? null,
      unitId: item.unitId,
      unitName: item.unit?.name ?? snapshotName(item.unitSnapshot),
      quantity: item.quantity.toFixed(4),
      unitPrice: item.unitPrice.toFixed(4),
      amount: planLineAmount(item.quantity, item.unitPrice).toFixed(4),
      currency: item.currency ?? DEFAULT_PLAN_CURRENCY,
      bomReferenceUnitPrice: referenceByMaterial.get(item.materialId)?.unitPrice ?? null,
      bomReferenceCurrency: referenceByMaterial.get(item.materialId)?.currency ?? null,
      bomItemId: item.bomItemId,
      supplierId: item.supplierId,
      supplierName: item.supplier?.name ?? snapshotName(item.supplierSnapshot),
      supplierCode: item.supplier?.supplierCode ?? snapshotField(item.supplierSnapshot, "supplierCode"),
      supplierAddress: item.supplier?.address ?? null,
      supplierContact: contactLine(item.supplier),
      supplierActive: item.supplier ? item.supplier.isActive : null,
      expectedDate: item.expectedDate,
      purchaseOrderItemId: item.purchaseOrderItemId,
      purchaseOrderNo: item.purchaseOrderItem?.purchaseOrder?.purchaseOrderNo ?? null,
      purchaseOrderStatus: item.purchaseOrderItem?.purchaseOrder?.status ?? null,
      extensionData: item.extensionData,
    })),
  };
}
