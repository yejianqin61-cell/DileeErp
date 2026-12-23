import { ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { AuditService } from "../../platform/audit/audit.service";
import type { CurrentUser } from "../../platform/auth/auth.service";
import { advisoryXactLock, lockRowForUpdate } from "../../platform/database/pg-locks";
import { PrismaService } from "../../platform/database/prisma.service";
import { InventoryService } from "../../platform/inventory/inventory.service";
// 预估列要与领取单打印件同名同值，口径与导出服务共用一份实现（material-slip-quantity.ts）。
import { currentStockQuantity as currentStockQuantityOf, issueReferenceQuantity as issueReferenceQuantityOf, issuedBeforeQuantity, remainingQuantity as remainingQuantityOf } from "./material-slip-quantity";
import {
  CROSS_ORDER_SOURCE,
  type DerivedInput,
  type IssueInput,
  type IssueLineInput,
  type MovementDbClient,
  RISK_REASON_NOT_REQUIRED,
  type ReplenishmentInput,
  assertCrossOrderPermission,
  buildCrossOrderSourceRisks,
  buildInsufficientInventoryError,
  crossOrderAvailable as computeCrossOrderAvailable,
  hasCrossOrderLines,
  hasCrossOrderMovement,
  hydrateLinesWithCrossOrderSource,
  requireInHouseProductionOrder,
  searchCrossOrderStockCandidates,
} from "./raw-material-cross-order.helper";
import {
  executeReopenPostedMovement,
  executeReversePostedMovement,
  resolveDerivedMovementLines,
  rethrowMovementPersistenceConflict,
} from "./raw-material-derived.helper";
import { buildRawMaterialPreviewLines } from "./raw-material-preview.helper";

type MovementDateInput = { notice_date?: string; business_date?: string };

/** 领料单/补料单的【通知日期】沿用既有 business_date 日期列存储（仓库不允许新增迁移）。 */
function resolveMovementDate(input: MovementDateInput): Date {
  const raw = input.notice_date ?? input.business_date;
  if (raw === undefined) return new Date();
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    throw new UnprocessableEntityException({ code: "INVALID_NOTICE_DATE", message: "通知日期必须是有效日期", details: [] });
  }
  return date;
}

function optionalMovementDate(input: MovementDateInput): Date | undefined {
  const raw = input.notice_date ?? input.business_date;
  if (raw === undefined) return undefined;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    throw new UnprocessableEntityException({ code: "INVALID_NOTICE_DATE", message: "通知日期必须是有效日期", details: [] });
  }
  return date;
}

function noticeDateText(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  const text = String(value).slice(0, 10);
  return text || null;
}

function withNoticeDate<T extends { businessDate?: Date | string | null }>(movement: T): T & { noticeDate: string | null; notice_date: string | null } {
  const text = noticeDateText(movement.businessDate);
  return { ...movement, noticeDate: text, notice_date: text };
}

@Injectable()
export class RawMaterialMovementsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly inventory: InventoryService,
  ) {}

  async list(orderNo?: string, filter?: { productionOrderId?: string; productionOrderOperationId?: string }) {
    const rows = await this.prisma.rawMaterialMovement.findMany({
      where: {
        deletedAt: null,
        ...(orderNo ? { orderNo } : {}),
        ...(filter?.productionOrderId ? { productionOrderId: filter.productionOrderId } : {}),
        ...(filter?.productionOrderOperationId ? { productionOrderOperationId: filter.productionOrderOperationId } : {}),
      },
      include: {
        productionOrder: { include: { executionLocation: true } },
        productionOrderOperation: true,
        lines: { where: { deletedAt: null }, include: { material: true, unit: true, risks: { where: { deletedAt: null } } } },
        risks: { where: { deletedAt: null } },
      },
      orderBy: { createdAt: "desc" },
    });
    return rows.map((row) => withNoticeDate(row));
  }

  async get(id: string) {
    const movement = await this.prisma.rawMaterialMovement.findFirst({
      where: { id, deletedAt: null },
      include: {
        productionOrder: { include: { executionLocation: true, salesOrder: true } },
        productionOrderOperation: true,
        lines: { where: { deletedAt: null }, include: { material: true, unit: true, risks: { where: { deletedAt: null } } } },
        risks: { where: { deletedAt: null } },
      },
    });
    if (!movement) throw new NotFoundException({ code: "MATERIAL_MOVEMENT_NOT_FOUND", message: "原料领料单不存在", details: [] });
    return withNoticeDate(movement);
  }

  async auditEvents(id: string) {
    await this.get(id);
    const events = await this.prisma.auditEvent.findMany({
      where: { entityType: "raw_material_movement", entityId: id },
      orderBy: { createdAt: "desc" },
    });
    const actorIds = [...new Set(events.flatMap((event) => (event.actorId ? [event.actorId] : [])))];
    const actors = actorIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, displayName: true } })
      : [];
    const names = new Map(actors.map((actor) => [actor.id, actor.displayName]));
    return events.map((event) => ({ ...event, actor_name: (event.actorId ? names.get(event.actorId) : null) ?? null }));
  }

  async preview(input: IssueInput, user?: CurrentUser) {
    const order = await this.requireInHouseOrder(input.production_order_id);
    if (hasCrossOrderLines(input.lines)) await assertCrossOrderPermission(this.prisma, user);
    return this.previewLines(order, input.lines);
  }

  async createIssue(input: IssueInput, user: CurrentUser) {
    const order = await this.requireInHouseOrder(input.production_order_id);
    if (hasCrossOrderLines(input.lines)) await assertCrossOrderPermission(this.prisma, user);
    const preview = await this.previewLines(order, input.lines);
    const crossOrderRisks = buildCrossOrderSourceRisks(this.audit, preview.lines, user);
    const movement = await this.prisma.rawMaterialMovement.create({
      data: {
        movementNo: `MI-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${randomUUID().slice(0, 8).toUpperCase()}`,
        documentType: "issue",
        productionOrderId: order.id,
        orderNo: order.orderNo,
        businessDate: resolveMovementDate(input),
        reason: input.reason,
        remark: input.remark,
        idempotencyKey: `draft:${randomUUID()}`,
        lines: { create: this.mapPreviewCreateLines(preview.lines, user) },
        ...(crossOrderRisks.length ? { risks: { create: crossOrderRisks } } : {}),
        ...this.audit.create(user),
      },
      include: { lines: true, risks: true },
    });
    await this.audit.record("raw_material_movement.create", "raw_material_movement", user.id, movement.id, {
      order_no: order.orderNo,
      production_order_id: order.id,
      document_type: "issue",
      notice_date: noticeDateText(movement.businessDate),
    });
    return withNoticeDate(movement);
  }

  async createReturn(input: DerivedInput, user: CurrentUser) { return this.createDerived("return", input, user); }
  async createScrap(input: DerivedInput, user: CurrentUser) { return this.createDerived("scrap", input, user); }

  async createReplenishment(input: ReplenishmentInput, user: CurrentUser) {
    const order = await this.requireInHouseOrder(input.production_order_id);
    if (!input.reason?.trim()) {
      throw new UnprocessableEntityException({ code: "REPLENISHMENT_REASON_REQUIRED", message: "补料必须填写补料原因", details: [] });
    }
    if (hasCrossOrderLines(input.lines)) {
      throw new UnprocessableEntityException({ code: "CROSS_ORDER_SOURCE_NOT_ALLOWED", message: "补料单不支持跨订单调料，请用领料单", details: [] });
    }
    const preview = await this.previewLines(order, input.lines);
    const movement = await this.prisma.rawMaterialMovement.create({
      data: {
        movementNo: `MC-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${randomUUID().slice(0, 8).toUpperCase()}`,
        documentType: "replenishment",
        productionOrderId: order.id,
        orderNo: order.orderNo,
        businessDate: resolveMovementDate(input),
        reason: input.reason.trim(),
        remark: input.remark,
        idempotencyKey: `draft:${randomUUID()}`,
        lines: { create: this.mapPreviewCreateLines(preview.lines, user) },
        ...this.audit.create(user),
      },
      include: { lines: true },
    });
    await this.audit.record("raw_material_movement.create", "raw_material_movement", user.id, movement.id, {
      order_no: order.orderNo,
      production_order_id: order.id,
      document_type: "replenishment",
      reason: input.reason.trim(),
      notice_date: noticeDateText(movement.businessDate),
    });
    return withNoticeDate(movement);
  }

  async updateIssue(id: string, input: Partial<IssueInput>, user: CurrentUser) {
    const movement = await this.get(id);
    if (movement.status !== "draft") {
      throw new UnprocessableEntityException({ code: "MATERIAL_MOVEMENT_NOT_EDITABLE", message: "只有草稿领料单可以编辑", details: [] });
    }
    const order = await this.requireInHouseOrder(movement.productionOrderId);
    if (hasCrossOrderLines(input.lines)) await assertCrossOrderPermission(this.prisma, user);
    const preview = input.lines ? await this.previewLines(order, input.lines) : null;
    const crossOrderRisks = preview ? buildCrossOrderSourceRisks(this.audit, preview.lines, user) : [];
    const noticeDate = optionalMovementDate(input);
    const updated = await this.prisma.$transaction(async (tx) => {
      await lockRowForUpdate(tx, "raw_material_movements", id);
      const current = await tx.rawMaterialMovement.findFirst({ where: { id, deletedAt: null }, select: { status: true } });
      if (!current || current.status !== "draft") {
        throw new ConflictException({ code: "MATERIAL_MOVEMENT_NOT_EDITABLE", message: "领料单已被其他操作处理，请刷新后重试", details: [] });
      }
      if (preview) {
        await tx.rawMaterialMovementLine.updateMany({ where: { movementId: id, deletedAt: null }, data: this.audit.softDelete(user) });
        await tx.rawMaterialMovementRisk.updateMany({ where: { movementId: id, deletedAt: null }, data: this.audit.softDelete(user) });
      }
      return tx.rawMaterialMovement.update({
        where: { id },
        data: {
          ...(noticeDate === undefined ? {} : { businessDate: noticeDate }),
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          ...(input.remark === undefined ? {} : { remark: input.remark }),
          ...(preview ? { lines: { create: this.mapPreviewCreateLines(preview.lines, user) } } : {}),
          ...(crossOrderRisks.length ? { risks: { create: crossOrderRisks } } : {}),
          ...this.audit.update(user),
        },
      });
    });
    await this.audit.record("raw_material_movement.update", "raw_material_movement", user.id, id, { order_no: movement.orderNo, notice_date: noticeDateText(noticeDate ?? movement.businessDate) });
    return withNoticeDate(updated);
  }

  async removeIssue(id: string, user: CurrentUser) {
    const movement = await this.get(id);
    if (movement.status !== "draft") {
      throw new UnprocessableEntityException({ code: "MATERIAL_MOVEMENT_NOT_DELETABLE", message: "只有草稿领料单可以删除", details: [] });
    }
    const result = await this.prisma.$transaction(async (tx) => {
      await lockRowForUpdate(tx, "raw_material_movements", id);
      const current = await tx.rawMaterialMovement.findFirst({ where: { id, deletedAt: null }, select: { status: true } });
      if (!current || current.status !== "draft") {
        throw new ConflictException({ code: "MATERIAL_MOVEMENT_NOT_DELETABLE", message: "领料单已被其他操作处理，请刷新后重试", details: [] });
      }
      return tx.rawMaterialMovement.update({ where: { id }, data: this.audit.softDelete(user) });
    });
    await this.audit.record("raw_material_movement.delete", "raw_material_movement", user.id, id, { order_no: movement.orderNo });
    return result;
  }

  async impactPreview(id: string) {
    const movement = await this.get(id);
    const preview = await this.previewLines(movement.productionOrder, this.linesWithCrossOrderSource(movement), this.prisma, movement.id);
    return {
      movement_no: movement.movementNo,
      order_no: movement.orderNo,
      production_order_no: movement.productionOrder.productionOrderNo,
      status: movement.status,
      ...preview,
    };
  }

  async pendingOutbound() {
    const rows = await this.prisma.rawMaterialMovement.findMany({
      where: { deletedAt: null, status: "pending_outbound", documentType: { in: ["issue", "replenishment"] } },
      include: {
        productionOrder: { select: { productionOrderNo: true, orderNo: true } },
        lines: {
          where: { deletedAt: null },
          include: {
            material: { select: { materialCode: true, name: true, specificationModel: true } },
            unit: { select: { name: true } },
          },
        },
      },
      orderBy: [{ submittedAt: "asc" }, { createdAt: "asc" }],
    });
    return rows.map((row) => withNoticeDate(row));
  }

  async submitOutbound(id: string, user: CurrentUser) {
    const movement = await this.get(id);
    if (hasCrossOrderMovement(movement)) await assertCrossOrderPermission(this.prisma, user);
    if (!["issue", "replenishment"].includes(movement.documentType)) {
      throw new UnprocessableEntityException({ code: "INVALID_MATERIAL_MOVEMENT_TYPE", message: "只有领料单或补料单需要仓库确认出库", details: [] });
    }
    if (movement.status !== "draft") {
      throw new UnprocessableEntityException({ code: "INVALID_MATERIAL_MOVEMENT_STATE", message: `只有草稿单据可以提交仓库（当前：${movement.status}）`, details: [] });
    }
    const order = await this.requireInHouseOrder(movement.productionOrderId);
    const preview = await this.previewLines(order, this.linesWithCrossOrderSource(movement), this.prisma, id);
    if (preview.lines.some((line) => line.available_after.isNegative())) throw buildInsufficientInventoryError(preview, "提交后");
    const result = await this.prisma.$transaction(async (tx) => {
      await lockRowForUpdate(tx, "raw_material_movements", id);
      const current = await tx.rawMaterialMovement.findFirst({ where: { id, deletedAt: null }, select: { status: true } });
      if (!current || current.status !== "draft") {
        throw new ConflictException({ code: "MATERIAL_MOVEMENT_NOT_SUBMITTABLE", message: "单据已被其他操作处理，请刷新后重试", details: [] });
      }
      return tx.rawMaterialMovement.update({ where: { id }, data: { status: "pending_outbound", submittedAt: new Date(), ...this.audit.update(user) } });
    });
    await this.audit.record("raw_material_movement.submit", "raw_material_movement", user.id, id, {
      order_no: movement.orderNo,
      production_order_id: movement.productionOrderId,
      movement_no: movement.movementNo,
    });
    return result;
  }

  async postIssue(id: string, idempotencyKey: string, user: CurrentUser) { return this.postOutbound("issue", id, idempotencyKey, user); }
  async postReplenishment(id: string, idempotencyKey: string, user: CurrentUser) { return this.postOutbound("replenishment", id, idempotencyKey, user); }

  private async postOutbound(kind: "issue" | "replenishment", id: string, idempotencyKey: string, user: CurrentUser) {
    const label = kind === "issue" ? "领料" : "补料";
    const sourceType = kind === "issue" ? "material_issue" : "material_replenishment";
    if (!idempotencyKey?.trim()) {
      throw new UnprocessableEntityException({ code: "IDEMPOTENCY_KEY_REQUIRED", message: `${label}过账必须提供幂等键`, details: [] });
    }
    const movement = await this.get(id);
    if (hasCrossOrderMovement(movement)) await assertCrossOrderPermission(this.prisma, user);
    if (movement.documentType !== kind) {
      throw new UnprocessableEntityException({ code: "INVALID_MATERIAL_MOVEMENT_TYPE", message: kind === "issue" ? "该单据不是领料单" : "该单据不是补料单", details: [] });
    }
    if (movement.status === "posted" && movement.idempotencyKey === idempotencyKey) return movement;
    if (movement.status !== "pending_outbound") {
      throw new UnprocessableEntityException({
        code: "INVALID_MATERIAL_MOVEMENT_STATE",
        message: `只有已确认待出库的${label}单可以出库；草稿请先由生产「确认提交」，当前状态：${movement.status}`,
        details: [],
      });
    }
    const order = await this.requireInHouseOrder(movement.productionOrderId);
    const preview = await this.previewLines(order, this.linesWithCrossOrderSource(movement), this.prisma, id);
    if (preview.lines.some((line) => line.available_after.isNegative())) throw buildInsufficientInventoryError(preview, label);

    try {
      const posted = await this.prisma.$transaction(async (tx) => {
        const current = await tx.rawMaterialMovement.findFirst({
          where: { id, deletedAt: null },
          include: { lines: { where: { deletedAt: null } }, risks: { where: { deletedAt: null } } },
        });
        if (!current || current.status !== "pending_outbound") {
          throw new ConflictException({ code: "MATERIAL_MOVEMENT_ALREADY_POSTED", message: `${label}单已被其他操作处理`, details: [] });
        }
        const lockedOrder = await this.requireInHouseOrder(current.productionOrderId, tx);
        const materialKeys = current.lines.map((line) => `${line.materialId}|${line.unitId}|${line.supplierId ?? "__none__"}`).sort();
        for (const key of materialKeys) await advisoryXactLock(tx, key);
        const lockedPreview = await this.previewLines(lockedOrder, this.linesWithCrossOrderSource(current), tx, id);
        if (lockedPreview.lines.some((line) => line.available_after.isNegative())) throw buildInsufficientInventoryError(lockedPreview, label);
        const dbLineByMaterialUnit = new Map(current.lines.map((dbLine) => [`${dbLine.materialId}|${dbLine.unitId}|${dbLine.supplierId ?? "__none__"}`, dbLine]));
        const dbLineByMaterial = new Map(current.lines.map((dbLine) => [`${dbLine.materialId}|${dbLine.supplierId ?? "__none__"}`, dbLine]));
        const lockedRisks = lockedPreview.lines.flatMap((line) => line.risks.map((risk) => {
          const dbLine = dbLineByMaterialUnit.get(`${line.material_id}|${line.unit_id}|${line.supplier_id ?? "__none__"}`)
            ?? dbLineByMaterial.get(`${line.material_id}|${line.supplier_id ?? "__none__"}`);
          return { line_id: dbLine?.id ?? null, risk_type: risk.type, context: risk.context };
        }));
        const updated = await tx.rawMaterialMovement.update({ where: { id }, data: { status: "posted", idempotencyKey, ...this.audit.update(user) } });
        for (const line of current.lines) {
          await tx.inventoryFact.create({
            data: {
              materialId: line.materialId,
              unitId: line.unitId,
              supplierId: line.supplierId ?? null,
              inventoryCategory: "raw_material",
              quantityDelta: `-${line.quantity}`,
              sourceType,
              sourceId: current.id,
              orderNo: current.orderNo,
              productionOrderId: current.productionOrderId,
              rawMaterialMovementLineId: line.id,
              createdBy: user.id,
            },
          });
        }
        for (const risk of lockedRisks) {
          await tx.rawMaterialMovementRisk.create({
            data: {
              movementId: current.id,
              lineId: risk.line_id,
              riskType: risk.risk_type,
              context: risk.context,
              reason: current.reason?.trim() || RISK_REASON_NOT_REQUIRED,
              confirmedBy: user.id,
              ...this.audit.create(user),
            },
          });
        }
        return updated;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      await this.audit.record("raw_material_movement.post", "raw_material_movement", user.id, id, {
        order_no: movement.orderNo,
        production_order_id: movement.productionOrderId,
        idempotency_key: idempotencyKey,
      });
      return posted;
    } catch (error) {
      rethrowMovementPersistenceConflict(error, "库存已被其他操作更新，请刷新后重试", "领料单号或幂等键冲突，请检查后重试");
    }
  }

  async postReturn(id: string, idempotencyKey: string, user: CurrentUser) { return this.postDerived("return", id, idempotencyKey, user); }
  async postScrap(id: string, idempotencyKey: string, user: CurrentUser) { return this.postDerived("scrap", id, idempotencyKey, user); }

  async reversalPreview(id: string) {
    const movement = await this.get(id);
    if (movement.documentType === "reversal") {
      throw new UnprocessableEntityException({ code: "INVALID_MATERIAL_MOVEMENT_TYPE", message: "冲销单不能再次冲销", details: [] });
    }
    if (movement.status !== "posted") {
      throw new UnprocessableEntityException({ code: "INVALID_MATERIAL_MOVEMENT_STATE", message: "只有已过账单据可以冲销", details: [] });
    }
    const dependentCount = movement.documentType === "issue"
      ? await this.prisma.rawMaterialMovementLine.count({
          where: {
            sourceIssueLineId: { in: movement.lines.map((line) => line.id) },
            deletedAt: null,
            movement: { is: { status: "posted", deletedAt: null } },
          },
        })
      : 0;
    const facts = await this.prisma.inventoryFact.findMany({ where: { sourceId: movement.id } });
    return {
      movement_no: movement.movementNo,
      order_no: movement.orderNo,
      document_type: movement.documentType,
      can_reverse: dependentCount === 0,
      dependent_record_count: dependentCount,
      inventory_facts: facts.map((fact) => ({
        material_id: fact.materialId,
        inventory_category: fact.inventoryCategory,
        quantity_delta: fact.quantityDelta.negated().toString(),
      })),
    };
  }

  async reopen(id: string, reason: string, user: CurrentUser) {
    if (!reason?.trim()) throw new UnprocessableEntityException({ code: "REOPEN_REASON_REQUIRED", message: "回退草稿必须填写原因", details: [] });
    const movement = await this.get(id);
    if (!["issue", "replenishment"].includes(movement.documentType)) {
      throw new UnprocessableEntityException({ code: "INVALID_MATERIAL_MOVEMENT_TYPE", message: "只有领料单或补料单可以回退草稿", details: [] });
    }
    if (movement.status === "pending_outbound") {
      try {
        const withdrawn = await this.prisma.$transaction(async (tx) => {
          await lockRowForUpdate(tx, "raw_material_movements", id);
          const current = await tx.rawMaterialMovement.findFirst({ where: { id, status: "pending_outbound", deletedAt: null } });
          if (!current) {
            throw new ConflictException({ code: "MATERIAL_MOVEMENT_NOT_PENDING", message: "单据已被其他操作处理（可能已被仓库出库），请刷新后重试", details: [] });
          }
          return tx.rawMaterialMovement.update({
            where: { id },
            data: { status: "draft", submittedAt: null, remark: `${current.remark ?? ""}\n撤回提交：${reason.trim()}`, ...this.audit.update(user) },
          });
        });
        await this.audit.record("raw_material_movement.withdraw", "raw_material_movement", user.id, id, {
          order_no: movement.orderNo,
          production_order_id: movement.productionOrderId,
          reason: reason.trim(),
          from_movement_no: movement.movementNo,
        });
        return withdrawn;
      } catch (error) {
        rethrowMovementPersistenceConflict(error, "单据已被其他操作更新，请刷新后重试", "单据号或幂等键冲突，请检查后重试");
      }
    }
    if (movement.status !== "posted") {
      throw new UnprocessableEntityException({ code: "INVALID_MATERIAL_MOVEMENT_STATE", message: "只有已过账或已提交待出库的单据可以回退草稿", details: [] });
    }
    const preview = await this.reversalPreview(id);
    if (!preview.can_reverse) {
      throw new UnprocessableEntityException({ code: "DOWNSTREAM_RECORD_EXISTS", message: "存在后续退料或报废记录，不能回退草稿", details: [{ count: preview.dependent_record_count }] });
    }
    try {
      const result = await this.prisma.$transaction(
        (tx) => executeReopenPostedMovement(tx, this.audit, id, reason, user),
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
      await this.audit.record("raw_material_movement.reopen", "raw_material_movement", user.id, id, {
        order_no: movement.orderNo,
        production_order_id: movement.productionOrderId,
        reason,
        from_movement_no: movement.movementNo,
      });
      return result;
    } catch (error) {
      rethrowMovementPersistenceConflict(error, "单据或库存已被其他操作更新，请刷新后重试", "单据号或幂等键冲突，请检查后重试");
    }
  }

  async reverse(id: string, reason: string, idempotencyKey: string, user: CurrentUser) {
    if (!reason?.trim()) throw new UnprocessableEntityException({ code: "REVERSAL_REASON_REQUIRED", message: "冲销必须填写原因", details: [] });
    if (!idempotencyKey?.trim()) throw new UnprocessableEntityException({ code: "IDEMPOTENCY_KEY_REQUIRED", message: "冲销必须提供幂等键", details: [] });
    const movement = await this.get(id);
    if (movement.documentType === "reversal") {
      throw new UnprocessableEntityException({ code: "INVALID_MATERIAL_MOVEMENT_TYPE", message: "冲销单不能再次冲销", details: [] });
    }
    if (movement.status === "reversed") {
      const existingReversal = await this.prisma.rawMaterialMovement.findFirst({
        where: { idempotencyKey, documentType: "reversal", productionOrderId: movement.productionOrderId, deletedAt: null },
        include: { lines: true },
      });
      if (existingReversal && existingReversal.documentType === "reversal" && existingReversal.idempotencyKey === idempotencyKey) {
        return existingReversal;
      }
    }
    if (movement.status !== "posted") throw new UnprocessableEntityException({ code: "INVALID_MATERIAL_MOVEMENT_STATE", message: "只有已过账单据可以冲销", details: [] });
    const preview = await this.reversalPreview(id);
    if (!preview.can_reverse) {
      throw new UnprocessableEntityException({ code: "DOWNSTREAM_RECORD_EXISTS", message: "存在后续退料或报废记录，不能冲销来源领料", details: [{ count: preview.dependent_record_count }] });
    }
    try {
      const reversal = await this.prisma.$transaction(
        (tx) => executeReversePostedMovement(tx, this.inventory, this.audit, id, reason, idempotencyKey, user),
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
      await this.audit.record("raw_material_movement.reverse", "raw_material_movement", user.id, id, {
        order_no: movement.orderNo,
        production_order_id: movement.productionOrderId,
        reversal_movement_id: reversal.id,
        reason,
      });
      return reversal;
    } catch (error) {
      rethrowMovementPersistenceConflict(error, "库存已被其他操作更新，请刷新后重试", "冲销单号或幂等键冲突，请检查后重试");
    }
  }

  async searchCrossOrderStock(productionOrderId: string, keyword: string) {
    const order = await this.requireInHouseOrder(productionOrderId);
    return searchCrossOrderStockCandidates(this.prisma, order, keyword);
  }

  private async createDerived(documentType: "return" | "scrap", input: DerivedInput, user: CurrentUser) {
    const order = await this.requireInHouseOrder(input.production_order_id);
    const lines = await resolveDerivedMovementLines(this.prisma, order.id, input.lines);
    const prefix = documentType === "return" ? "MR" : "MS";
    const movement = await this.prisma.rawMaterialMovement.create({
      data: {
        movementNo: `${prefix}-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${randomUUID().slice(0, 8).toUpperCase()}`,
        documentType,
        productionOrderId: order.id,
        orderNo: order.orderNo,
        businessDate: input.business_date ? new Date(input.business_date) : new Date(),
        reason: input.reason,
        remark: input.remark,
        idempotencyKey: `draft:${randomUUID()}`,
        lines: {
          create: lines.map((line) => ({
            materialId: line.materialId,
            unitId: line.unitId,
            supplierId: line.supplierId ?? null,
            quantity: line.quantity,
            bomReferenceQuantity: line.bomReferenceQuantity,
            sourceIssueLineId: line.sourceIssueLineId,
            remark: line.remark,
            ...this.audit.create(user),
          })),
        },
        ...this.audit.create(user),
      },
      include: { lines: true },
    });
    await this.audit.record("raw_material_movement.create", "raw_material_movement", user.id, movement.id, {
      order_no: order.orderNo,
      production_order_id: order.id,
      document_type: documentType,
    });
    return movement;
  }

  private async postDerived(documentType: "return" | "scrap", id: string, idempotencyKey: string, user: CurrentUser) {
    if (!idempotencyKey?.trim()) throw new UnprocessableEntityException({ code: "IDEMPOTENCY_KEY_REQUIRED", message: "过账必须提供幂等键", details: [] });
    const movement = await this.get(id);
    if (movement.documentType !== documentType) throw new UnprocessableEntityException({ code: "INVALID_MATERIAL_MOVEMENT_TYPE", message: "单据类型不匹配", details: [] });
    if (movement.status === "posted" && movement.idempotencyKey === idempotencyKey) return movement;
    if (movement.status !== "draft") throw new UnprocessableEntityException({ code: "INVALID_MATERIAL_MOVEMENT_STATE", message: "只有草稿单据可以过账", details: [] });
    await this.requireInHouseOrder(movement.productionOrderId);
    try {
      const posted = await this.prisma.$transaction(async (tx) => {
        const current = await tx.rawMaterialMovement.findFirst({
          where: { id, deletedAt: null, status: "draft", documentType },
          include: { lines: { where: { deletedAt: null } } },
        });
        if (!current) throw new ConflictException({ code: "MATERIAL_MOVEMENT_ALREADY_POSTED", message: "单据已被其他操作处理", details: [] });
        await this.requireInHouseOrder(current.productionOrderId, tx);
        const derivedKeys = current.lines.map((line) => `derived:${line.sourceIssueLineId}`).sort();
        for (const key of derivedKeys) await advisoryXactLock(tx, key);
        await resolveDerivedMovementLines(
          tx,
          current.productionOrderId,
          current.lines.map((line) => ({ source_issue_line_id: line.sourceIssueLineId!, quantity: line.quantity.toString(), remark: line.remark ?? undefined })),
        );
        const updated = await tx.rawMaterialMovement.update({ where: { id }, data: { status: "posted", idempotencyKey, ...this.audit.update(user) } });
        for (const line of current.lines) {
          await tx.inventoryFact.create({
            data: {
              materialId: line.materialId,
              unitId: line.unitId,
              supplierId: line.supplierId ?? null,
              inventoryCategory: documentType === "return" ? "raw_material" : "scrap",
              quantityDelta: documentType === "return" ? line.quantity : line.quantity.negated(),
              sourceType: documentType === "return" ? "material_return" : "material_scrap",
              sourceId: current.id,
              orderNo: current.orderNo,
              productionOrderId: current.productionOrderId,
              rawMaterialMovementLineId: line.id,
              createdBy: user.id,
            },
          });
        }
        return updated;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      await this.audit.record("raw_material_movement.post", "raw_material_movement", user.id, id, {
        order_no: movement.orderNo,
        production_order_id: movement.productionOrderId,
        document_type: documentType,
        idempotency_key: idempotencyKey,
      });
      return posted;
    } catch (error) {
      rethrowMovementPersistenceConflict(error, "物料流转已被其他操作更新，请刷新后重试", "单据号或幂等键冲突，请检查后重试");
    }
  }

  private mapPreviewCreateLines(
    lines: Array<{ material_id: string; unit_id: string; supplier_id?: string | null; quantity: string; bom_reference_quantity: string | null; remark?: string }>,
    user: CurrentUser,
  ) {
    return lines.map((line) => ({
      materialId: line.material_id,
      unitId: line.unit_id,
      supplierId: line.supplier_id ?? null,
      quantity: line.quantity,
      bomReferenceQuantity: line.bom_reference_quantity,
      remark: line.remark,
      ...this.audit.create(user),
    }));
  }

  private async requireInHouseOrder(id: string, client: MovementDbClient = this.prisma) {
    return requireInHouseProductionOrder(client, id);
  }

  private async crossOrderAvailable(
    client: MovementDbClient,
    source: { id: string; orderNo: string },
    materialId: string,
    unitId: string,
    supplierId: string | null,
    excludeMovementId?: string,
  ) {
    return computeCrossOrderAvailable(client, source, materialId, unitId, supplierId, excludeMovementId);
  }

  private linesWithCrossOrderSource(movement: {
    lines: Array<{ materialId: string; unitId: string; supplierId: string | null; quantity: Prisma.Decimal; remark: string | null }>;
    risks?: Array<{ riskType: string; context: Prisma.JsonValue }>;
  }) {
    return hydrateLinesWithCrossOrderSource(movement);
  }

  private async previewLines(
    order: { id: string; orderNo: string; bomId: string | null },
    lines: IssueLineInput[],
    client: MovementDbClient = this.prisma,
    excludeMovementId?: string,
  ) {
    return buildRawMaterialPreviewLines({
      inventory: this.inventory,
      client,
      order,
      lines,
      excludeMovementId,
      slipQuantities: {
        issueReferenceQuantity: issueReferenceQuantityOf,
        issuedBeforeQuantity: (cumulativeIssued) => issuedBeforeQuantity(cumulativeIssued, 0, false),
        currentStockQuantity: currentStockQuantityOf,
        remainingQuantity: remainingQuantityOf,
      },
      computeCrossOrderAvailable: (db, source, materialId, unitId, supplierId, excluded) =>
        this.crossOrderAvailable(db, source, materialId, unitId, supplierId, excluded),
    });
  }
}
