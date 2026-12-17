import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { AuditService } from "../../platform/audit/audit.service";
import { AuditActorService } from "../../platform/audit/audit-actor.service";
import type { CurrentUser } from "../../platform/auth/auth.service";
import { PrismaService } from "../../platform/database/prisma.service";
import {
  PurchaseOrdersService,
  type PurchaseOrderItemInput,
  type SplitGroup,
  type SplitInput,
} from "./purchase-orders.service";
import { DEFAULT_PLAN_CURRENCY } from "./purchase-plans.domain";
import {
  buildPlanCandidateReport,
  getPurchasePlanDetail,
  listPurchasePlans,
  type PlanListQuery,
  type PlanSummarySource,
} from "./purchase-plan-projection.helper";
import {
  createPurchasePlanRecord,
  loadBomForNewPlan,
  loadBomForRevert,
  loadPlanForWrite,
  removePurchasePlan,
  resolveBomItemId,
  updatePurchasePlanItems,
  type PlanInput,
  type PlanItemInput,
} from "./purchase-plan-items.helper";

export type { PlanInput, PlanItemInput, PlanListQuery, PlanSummarySource };

export type PlanOrderGroup = {
  supplier_id?: string;
  currency?: string;
  expected_date?: string;
  remark?: string;
  items: string[];
};

export type PlanOrderInput = {
  purchase_date?: string;
  remark?: string;
  extension_data?: Record<string, unknown>;
  groups: PlanOrderGroup[];
};

@Injectable()
export class PurchasePlansService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly orders: PurchaseOrdersService,
    private readonly actors: AuditActorService,
  ) {}

  async list(query: PlanListQuery = {}) {
    return listPurchasePlans(this.prisma, this.actors, query);
  }

  async candidates() {
    return (await this.candidateReport()).eligible;
  }

  async candidateReport() {
    return buildPlanCandidateReport(this.prisma);
  }

  async create(input: PlanInput, user: CurrentUser) {
    const bom = await loadBomForNewPlan(this.prisma, input.bom_id);
    const existing = await this.prisma.purchasePlan.findFirst({
      where: { bomId: bom.id, deletedAt: null },
      select: { id: true, planNo: true },
    });
    if (existing) {
      throw new ConflictException({
        code: "PURCHASE_PLAN_ALREADY_EXISTS",
        message: `该 BOM 已经有一份采购计划（${existing.planNo}）`,
        details: [{ plan_id: existing.id, plan_no: existing.planNo }],
      });
    }
    const created = await createPurchasePlanRecord(this.prisma, this.audit, bom, input, user);
    return this.get(created.id);
  }

  async get(id: string) {
    return getPurchasePlanDetail(this.prisma, this.orders, id);
  }

  async update(id: string, input: PlanInput, user: CurrentUser) {
    await updatePurchasePlanItems(this.prisma, this.audit, id, input, user);
    return this.get(id);
  }

  async remove(id: string, user: CurrentUser) {
    return removePurchasePlan(this.prisma, this.audit, id, user);
  }

  private async ensurePlanForBom(bomId: string, user: CurrentUser) {
    const existing = await this.prisma.purchasePlan.findFirst({
      where: { bomId, deletedAt: null },
      select: { id: true, planNo: true },
    });
    if (existing) return existing;
    try {
      const bom = await loadBomForRevert(this.prisma, bomId);
      const created = await createPurchasePlanRecord(this.prisma, this.audit, bom, {}, user);
      return { id: created.id, planNo: created.planNo };
    } catch (error) {
      if (error instanceof ConflictException) {
        const raced = await this.prisma.purchasePlan.findFirst({
          where: { bomId, deletedAt: null },
          select: { id: true, planNo: true },
        });
        if (raced) return raced;
      }
      throw error;
    }
  }

  async revertPurchaseOrder(purchaseOrderId: string, reason: string, user: CurrentUser) {
    if (!reason?.trim()) {
      throw new UnprocessableEntityException({
        code: "CORRECTION_REASON_REQUIRED",
        message: "退回采购计划必须填写原因",
        details: [],
      });
    }
    const order = await this.prisma.purchaseOrder.findFirst({
      where: { id: purchaseOrderId, deletedAt: null },
      include: {
        items: {
          where: { deletedAt: null },
          include: { receipts: { where: { deletedAt: null }, select: { id: true } } },
        },
      },
    });
    if (!order) {
      throw new NotFoundException({
        code: "PURCHASE_ORDER_NOT_FOUND",
        message: "采购单不存在",
        details: [],
      });
    }
    if (order.status !== "ordered" || order.items.some((item) => item.receipts.length)) {
      throw new UnprocessableEntityException({
        code: "PURCHASE_ORDER_NOT_REVERTIBLE",
        message: "仅无到货事实的已下单采购单可以退回采购计划",
        details: [{ status: order.status }],
      });
    }
    if (!order.bomId) {
      throw new UnprocessableEntityException({
        code: "PURCHASE_ORDER_WITHOUT_BOM_NOT_REVERTIBLE",
        message: "这张采购单没有 BOM 表，没有可退回的采购计划",
        details: [],
      });
    }
    const plan = await this.ensurePlanForBom(order.bomId, user);
    const itemIds = order.items.map((item) => item.id);
    const linked = itemIds.length
      ? await this.prisma.purchasePlanItem.findMany({
          where: { purchaseOrderItemId: { in: itemIds }, deletedAt: null },
          select: { id: true, purchaseOrderItemId: true },
        })
      : [];
    const linkedIds = new Set(linked.map((row) => row.purchaseOrderItemId));
    const orphanItems = order.items.filter((item) => !linkedIds.has(item.id));
    const sequenceRows = orphanItems.length
      ? await this.prisma.purchasePlanItem.findMany({
          where: { planId: plan.id, deletedAt: null },
          select: { sequence: true },
        })
      : [];
    const baseSequence = sequenceRows.reduce((max, row) => Math.max(max, row.sequence ?? 0), 0);
    await this.prisma.$transaction(async (tx) => {
      if (linked.length) {
        await tx.purchasePlanItem.updateMany({
          where: { id: { in: linked.map((row) => row.id) } },
          data: { purchaseOrderItemId: null, ...this.audit.update(user) },
        });
      }
      if (orphanItems.length) {
        await tx.purchasePlanItem.createMany({
          data: orphanItems.map((item, index) => ({
            planId: plan.id,
            materialId: item.materialId,
            materialSnapshot: item.materialSnapshot as Prisma.InputJsonValue,
            unitId: item.unitId,
            unitSnapshot: item.unitSnapshot as Prisma.InputJsonValue,
            bomItemId: item.bomItemId,
            supplierId: item.supplierId,
            supplierSnapshot: (item.supplierSnapshot ?? Prisma.DbNull) as
              | Prisma.InputJsonValue
              | typeof Prisma.DbNull,
            model: item.model,
            quantity: item.quantity.toFixed(4),
            unitPrice: item.unitPrice.toFixed(4),
            currency: order.currency,
            expectedDate: item.expectedDate,
            sequence: baseSequence + index + 1,
            extensionData: {
              ...((item.extensionData ?? {}) as Record<string, unknown>),
              restored_from_reverted_order: order.purchaseOrderNo,
            },
            ...this.audit.create(user),
          })),
        });
      }
      await tx.purchaseOrderItem.updateMany({
        where: { purchaseOrderId: order.id, deletedAt: null },
        data: { ...this.audit.softDelete(user) },
      });
      await tx.purchaseOrder.update({
        where: { id: order.id },
        data: { status: "cancelled", ...this.audit.update(user) },
      });
    });
    await this.audit.record("purchase_order.revert_to_plan", "purchase_order", user.id, order.id, {
      order_no: order.orderNo,
      purchase_order_no: order.purchaseOrderNo,
      plan_id: plan.id,
      plan_no: plan.planNo,
      reason: reason.trim(),
      returned_line_count: linked.length,
      restored_line_count: orphanItems.length,
    });
    return {
      purchaseOrderId: order.id,
      purchaseOrderNo: order.purchaseOrderNo,
      planId: plan.id,
      planNo: plan.planNo,
      returnedLineCount: linked.length,
      restoredLineCount: orphanItems.length,
    };
  }

  async revertPurchaseOrderItem(
    purchaseOrderId: string,
    itemId: string,
    reason: string,
    user: CurrentUser,
  ) {
    if (!reason?.trim()) {
      throw new UnprocessableEntityException({
        code: "CORRECTION_REASON_REQUIRED",
        message: "退回这一行必须填写原因",
        details: [],
      });
    }
    const order = await this.prisma.purchaseOrder.findFirst({
      where: { id: purchaseOrderId, deletedAt: null },
      include: {
        items: {
          where: { deletedAt: null },
          include: { receipts: { where: { deletedAt: null }, select: { id: true } } },
        },
      },
    });
    if (!order) {
      throw new NotFoundException({
        code: "PURCHASE_ORDER_NOT_FOUND",
        message: "采购单不存在",
        details: [],
      });
    }
    type RevertibleItem = (typeof order.items)[number];
    const item = order.items.find((row) => row.id === itemId) as RevertibleItem | undefined;
    if (!item) {
      throw new NotFoundException({
        code: "PURCHASE_ORDER_ITEM_NOT_FOUND",
        message: "这一行不属于这张采购单（或已被删除）",
        details: [{ purchase_order_id: purchaseOrderId, purchase_order_item_id: itemId }],
      });
    }
    if (item.receipts.length) {
      throw new UnprocessableEntityException({
        code: "PURCHASE_ORDER_ITEM_NOT_REVERTIBLE",
        message:
          "这一行已经有到货事实，不能退回采购计划：到货之后的数量变更要走质检 / 退货，金额变更走财务的应付调整",
        details: [
          {
            purchase_order_id: purchaseOrderId,
            purchase_order_item_id: itemId,
            receipt_count: item.receipts.length,
          },
        ],
      });
    }
    if (!["ordered", "partially_arrived"].includes(order.status)) {
      throw new UnprocessableEntityException({
        code: "PURCHASE_ORDER_NOT_REVERTIBLE",
        message: "当前状态的采购单不能退回采购计划",
        details: [{ status: order.status }],
      });
    }
    if (!order.bomId) {
      throw new UnprocessableEntityException({
        code: "PURCHASE_ORDER_WITHOUT_BOM_NOT_REVERTIBLE",
        message: "这张采购单没有 BOM 表，没有可退回的采购计划",
        details: [],
      });
    }
    const plan = await this.ensurePlanForBom(order.bomId, user);
    const linked = await this.prisma.purchasePlanItem.findMany({
      where: { purchaseOrderItemId: { in: [itemId] }, deletedAt: null },
      select: { id: true },
    });
    const sequenceRows = linked.length
      ? []
      : await this.prisma.purchasePlanItem.findMany({
          where: { planId: plan.id, deletedAt: null },
          select: { sequence: true },
        });
    const nextSequence =
      sequenceRows.reduce((max, row) => Math.max(max, row.sequence ?? 0), 0) + 1;
    const written = await this.prisma.$transaction(async (tx) => {
      if (linked.length) {
        await tx.purchasePlanItem.updateMany({
          where: { id: { in: linked.map((row) => row.id) } },
          data: { purchaseOrderItemId: null, ...this.audit.update(user) },
        });
      } else {
        await tx.purchasePlanItem.create({
          data: {
            planId: plan.id,
            materialId: item.materialId,
            materialSnapshot: item.materialSnapshot as Prisma.InputJsonValue,
            unitId: item.unitId,
            unitSnapshot: item.unitSnapshot as Prisma.InputJsonValue,
            bomItemId: item.bomItemId,
            supplierId: item.supplierId,
            supplierSnapshot: (item.supplierSnapshot ?? Prisma.DbNull) as
              | Prisma.InputJsonValue
              | typeof Prisma.DbNull,
            model: item.model,
            quantity: item.quantity.toFixed(4),
            unitPrice: item.unitPrice.toFixed(4),
            currency: order.currency,
            expectedDate: item.expectedDate,
            sequence: nextSequence,
            extensionData: {
              ...((item.extensionData ?? {}) as Record<string, unknown>),
              restored_from_reverted_order: order.purchaseOrderNo,
            },
            ...this.audit.create(user),
          },
        });
      }
      await tx.purchaseOrderItem.update({
        where: { id: itemId },
        data: { ...this.audit.softDelete(user) },
      });
      const remaining = await tx.purchaseOrderItem.findMany({
        where: { purchaseOrderId, deletedAt: null },
        select: { amount: true },
      });
      const total = remaining.reduce(
        (sum, row) => sum.plus(new Prisma.Decimal(row.amount ?? 0)),
        new Prisma.Decimal(0),
      );
      if (remaining.length === 0) {
        await tx.purchaseOrder.update({
          where: { id: purchaseOrderId },
          data: {
            status: "cancelled",
            totalAmount: new Prisma.Decimal(0),
            ...this.audit.softDelete(user),
          },
        });
      } else {
        await tx.purchaseOrder.update({
          where: { id: purchaseOrderId },
          data: { totalAmount: total, ...this.audit.update(user) },
        });
      }
      return {
        remainingCount: remaining.length,
        total,
        orderCancelled: remaining.length === 0,
      };
    });
    await this.audit.record(
      "purchase_order_item.revert_to_plan",
      "purchase_order_item",
      user.id,
      itemId,
      {
        order_no: order.orderNo,
        purchase_order_no: order.purchaseOrderNo,
        material_id: item.materialId,
        quantity: item.quantity.toFixed(4),
        plan_id: plan.id,
        plan_no: plan.planNo,
        reason: reason.trim(),
        remaining_line_count: written.remainingCount,
        order_cancelled: written.orderCancelled,
      },
    );
    return {
      purchaseOrderId,
      purchaseOrderNo: order.purchaseOrderNo,
      planId: plan.id,
      planNo: plan.planNo,
      revertedItemId: itemId,
      remainingLineCount: written.remainingCount,
      totalAmount: written.total.toFixed(4),
      orderCancelled: written.orderCancelled,
    };
  }

  async order(id: string, input: PlanOrderInput, user: CurrentUser) {
    const current = await loadPlanForWrite(this.prisma, id);
    const groups = input.groups ?? [];
    if (!groups.length) {
      throw new UnprocessableEntityException({
        code: "PURCHASE_PLAN_ORDER_GROUPS_REQUIRED",
        message: "请至少勾选一行并按供应商分组后再下单",
        details: [],
      });
    }
    const bomItems = await this.prisma.bomItem.findMany({
      where: { bomId: current.bomId, deletedAt: null },
      select: { id: true, materialId: true },
    });
    const lineById = new Map(current.items.map((item) => [item.id, item]));
    const rowNoOf = (lineId: string) =>
      current.items.findIndex((item) => item.id === lineId) + 1;
    const claimed = new Set<string>();
    const splitGroups: SplitGroup[] = [];
    for (const [index, group] of groups.entries()) {
      if (!group.supplier_id) {
        throw new UnprocessableEntityException({
          code: "PURCHASE_PLAN_ORDER_SUPPLIER_REQUIRED",
          message: `第 ${index + 1} 组还没选供应商，不能下单`,
          details: [],
        });
      }
      const ids = group.items ?? [];
      if (!ids.length) {
        throw new UnprocessableEntityException({
          code: "PURCHASE_PLAN_ORDER_ITEMS_REQUIRED",
          message: `第 ${index + 1} 组没有计划行`,
          details: [],
        });
      }
      const items: PurchaseOrderItemInput[] = [];
      for (const lineId of ids) {
        const line = lineById.get(lineId);
        if (!line) {
          throw new UnprocessableEntityException({
            code: "PURCHASE_PLAN_ORDER_LINE_INVALID",
            message: "有采购行不属于这份计划",
            details: [{ plan_item_id: lineId }],
          });
        }
        if (line.purchaseOrderItemId) {
          throw new UnprocessableEntityException({
            code: "PURCHASE_PLAN_ORDER_LINE_ALREADY_ORDERED",
            message: "有采购行已经下过单了，刷新后再试",
            details: [
              {
                plan_item_id: lineId,
                purchase_order_item_id: line.purchaseOrderItemId,
              },
            ],
          });
        }
        if (claimed.has(lineId)) {
          throw new UnprocessableEntityException({
            code: "PURCHASE_PLAN_ORDER_LINE_DUPLICATE",
            message: "同一行被分到了多个供应商组",
            details: [{ plan_item_id: lineId }],
          });
        }
        claimed.add(lineId);
        if (!line.unitPrice.gt(0)) {
          throw new UnprocessableEntityException({
            code: "PURCHASE_PLAN_PRICE_REQUIRED",
            message: `第 ${rowNoOf(lineId)} 行还没填单价，不能下单：应付金额就是按这一行的「数量 × 单价」算出来的。这一行会留在计划里，补上单价后再下一波。`,
            details: [{ plan_item_id: lineId, row_no: rowNoOf(lineId) }],
          });
        }
        const bomItemId = resolveBomItemId(line.bomItemId, line.materialId, bomItems);
        const reason = (line.extensionData as { outside_bom_reason?: unknown } | null)
          ?.outside_bom_reason;
        if (!bomItemId && !(typeof reason === "string" && reason.trim())) {
          throw new UnprocessableEntityException({
            code: "PURCHASE_OUTSIDE_BOM_REASON_REQUIRED",
            message: "这行的物料已经不在 BOM 表里了，请先在计划里填写「BOM 外新增原因」再下单",
            details: [{ plan_item_id: lineId }],
          });
        }
        items.push({
          material_id: line.materialId,
          unit_id: line.unitId,
          bom_item_id: bomItemId ?? undefined,
          supplier_id: group.supplier_id,
          expected_date: line.expectedDate ? line.expectedDate.toISOString() : undefined,
          model: line.model ?? undefined,
          quantity: line.quantity.toFixed(4),
          unit_price: line.unitPrice.toFixed(4),
          extension_data: {
            ...((line.extensionData ?? {}) as Record<string, unknown>),
            purchase_plan_item_id: line.id,
            purchase_plan_no: current.planNo,
          },
        });
      }
      splitGroups.push({
        supplier_id: group.supplier_id,
        currency: group.currency,
        expected_date: group.expected_date,
        remark: group.remark,
        items,
      });
    }
    const splitInput: SplitInput = {
      order_no: current.orderNo,
      bom_id: current.bomId,
      purchase_date: input.purchase_date,
      remark: input.remark,
      place_order: true,
      extension_data: {
        ...(input.extension_data ?? {}),
        purchase_plan: { plan_id: id, plan_no: current.planNo },
      },
      groups: splitGroups,
    };
    const merged = await this.orders.collectGroups(splitInput, true);
    const linkedOrderItemIds = current.items.flatMap((item) =>
      item.purchaseOrderItemId ? [item.purchaseOrderItemId] : [],
    );
    const written = await this.prisma.$transaction(async (tx) => {
      const rows: Array<{
        order: {
          id: string;
          purchaseOrderNo: string;
          currency: string;
          totalAmount: Prisma.Decimal;
        };
        items: Array<{ id: string; extensionData: unknown; currency: string }>;
        merged: boolean;
      }> = [];
      for (const entry of merged) {
        const supplierId = entry.input.supplier_id;
        const currency = entry.input.currency ?? DEFAULT_PLAN_CURRENCY;
        const target = supplierId
          ? await this.orders.findMergeTarget(tx, {
              orderNo: current.orderNo,
              bomId: current.bomId,
              supplierId,
              currency,
              linkedOrderItemIds,
            })
          : null;
        if (target) {
          const appended = await this.orders.appendItems(tx, target.id, entry, user);
          rows.push({
            order: appended.order,
            items: appended.items.map((item) => ({
              id: item.id,
              extensionData: item.extensionData,
              currency: appended.order.currency,
            })),
            merged: true,
          });
          continue;
        }
        const [createdOrder] = await this.orders.createOrdersFromGroups(tx, [entry], "ordered", user);
        const items = await tx.purchaseOrderItem.findMany({
          where: { purchaseOrderId: createdOrder.id, deletedAt: null },
          select: { id: true, extensionData: true },
        });
        rows.push({
          order: createdOrder,
          items: items.map((item) => ({
            id: item.id,
            extensionData: item.extensionData,
            currency: createdOrder.currency,
          })),
          merged: false,
        });
      }
      for (const row of rows) {
        for (const item of row.items) {
          const planItemId = (item.extensionData as { purchase_plan_item_id?: string } | null)
            ?.purchase_plan_item_id;
          if (!planItemId) continue;
          await tx.purchasePlanItem.update({
            where: { id: planItemId },
            data: { purchaseOrderItemId: item.id, currency: item.currency, ...this.audit.update(user) },
          });
        }
      }
      return rows;
    });
    const mergedRows = written.filter((row) => row.merged);
    await this.audit.record("purchase_plan.order", "purchase_plan", user.id, id, {
      plan_no: current.planNo,
      order_no: current.orderNo,
      ordered_line_count: claimed.size,
      remaining_line_count: current.items.length - claimed.size,
      group_count: written.length,
      purchase_order_nos: written.map((row) => row.order.purchaseOrderNo),
      merged_purchase_order_nos: mergedRows.map((row) => row.order.purchaseOrderNo),
      merged_line_count: mergedRows.reduce((sum, row) => sum + row.items.length, 0),
    });
    for (const row of mergedRows) {
      await this.audit.record("purchase_order.append_plan_items", "purchase_order", user.id, row.order.id, {
        purchase_order_no: row.order.purchaseOrderNo,
        plan_id: id,
        plan_no: current.planNo,
        appended_line_count: row.items.length,
      });
    }
    const plan = await this.get(id);
    return {
      plan,
      orders: written.map((row) => ({
        id: row.order.id,
        purchaseOrderNo: row.order.purchaseOrderNo,
        currency: row.order.currency,
        totalAmount: row.order.totalAmount.toFixed(4),
        merged: row.merged,
        lineCount: row.items.length,
      })),
      mergedOrderCount: mergedRows.length,
    };
  }
}
