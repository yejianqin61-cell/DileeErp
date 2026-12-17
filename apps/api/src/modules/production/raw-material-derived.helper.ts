/**
 * 原料流转 —— 退料/报废派生明细校验、回退草稿与冲销事务辅助。
 *
 * 从 `raw-material-movements.service.ts` 拆出，承接：
 *   1. `resolveDerivedMovementLines`：退料/报废单对来源领料明细的可处分余量核验；
 *   2. `aggregateReversalNetGroups`：冲销单按「物料+单位+库存类别+供应商」求净额；
 *   3. `executeReopenPostedMovement` / `executeReversePostedMovement`：已过账单据回退草稿与冲销的事务体；
 *   4. `rethrowMovementPersistenceConflict`：P2034 / P2002 数据库并发冲突统一映射为 HTTP 409。
 */

import { ConflictException, UnprocessableEntityException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import type { AuditService } from "../../platform/audit/audit.service";
import type { CurrentUser } from "../../platform/auth/auth.service";
import { lockRowForUpdate, tryAdvisoryXactLock } from "../../platform/database/pg-locks";
import type { InventoryService } from "../../platform/inventory/inventory.service";
import {
  CROSS_ORDER_SOURCE,
  type DerivedLineInput,
  type MovementDbClient,
  normalizeMovementQuantity,
} from "./raw-material-cross-order.helper";

export async function resolveDerivedMovementLines(
  client: MovementDbClient,
  productionOrderId: string,
  lines: DerivedLineInput[],
) {
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new UnprocessableEntityException({ code: "MATERIAL_MOVEMENT_LINES_REQUIRED", message: "单据至少需要一条物料明细", details: [] });
  }
  const seen = new Set<string>();
  const result = [];
  for (const line of lines) {
    const normalizedQuantity = line ? normalizeMovementQuantity(line.quantity) : null;
    if (!line?.source_issue_line_id || seen.has(line.source_issue_line_id) || !normalizedQuantity) {
      throw new UnprocessableEntityException({ code: "INVALID_MATERIAL_MOVEMENT_LINE", message: "来源领料明细和数量必须有效且不可重复", details: [] });
    }
    seen.add(line.source_issue_line_id);
    const source = await client.rawMaterialMovementLine.findFirst({
      where: {
        id: line.source_issue_line_id,
        deletedAt: null,
        movement: { productionOrderId, documentType: "issue", status: "posted", deletedAt: null },
      },
    });
    if (!source) {
      throw new UnprocessableEntityException({ code: "SOURCE_ISSUE_LINE_INVALID", message: "来源领料明细不存在、未过账或不属于该生产单", details: [] });
    }
    const derived = await client.rawMaterialMovementLine.findMany({
      where: { sourceIssueLineId: source.id, deletedAt: null },
      include: { movement: true },
    });
    const consumed = derived
      .filter((item) => item.movement.deletedAt === null && item.movement.status === "posted" && ["return", "scrap"].includes(item.movement.documentType))
      .reduce((sum, item) => sum.plus(item.quantity), new Prisma.Decimal(0));
    const available = new Prisma.Decimal(source.quantity).minus(consumed);
    if (available.lessThan(normalizedQuantity)) {
      throw new UnprocessableEntityException({
        code: "DERIVED_QUANTITY_EXCEEDED",
        message: "退料或报废数量超过来源领料可处分数量",
        details: [{ source_issue_line_id: source.id, available_quantity: available.toString() }],
      });
    }
    result.push({
      materialId: source.materialId,
      unitId: source.unitId,
      supplierId: source.supplierId ?? null,
      quantity: normalizedQuantity,
      bomReferenceQuantity: source.bomReferenceQuantity,
      sourceIssueLineId: source.id,
      remark: line.remark,
    });
  }
  return result;
}

export type ReversalNetGroup = {
  materialId: string;
  unitId: string;
  inventoryCategory: string;
  supplierId: string | null;
  delta: Prisma.Decimal;
};

export function aggregateReversalNetGroups(
  facts: Array<{
    materialId: string | null;
    unitId: string;
    inventoryCategory: string;
    supplierId?: string | null;
    quantityDelta: Prisma.Decimal;
  }>,
): ReversalNetGroup[] {
  const netByKey = new Map<string, ReversalNetGroup>();
  for (const fact of facts) {
    if (!fact.materialId) continue;
    const key = `${fact.materialId}|${fact.unitId}|${fact.inventoryCategory}|${fact.supplierId ?? "__none__"}`;
    const current = netByKey.get(key);
    if (current) current.delta = current.delta.plus(fact.quantityDelta);
    else {
      netByKey.set(key, {
        materialId: fact.materialId,
        unitId: fact.unitId,
        inventoryCategory: fact.inventoryCategory,
        supplierId: fact.supplierId ?? null,
        delta: fact.quantityDelta,
      });
    }
  }
  return [...netByKey.values()].filter((group) => !group.delta.isZero());
}

export async function executeReopenPostedMovement(
  tx: Prisma.TransactionClient,
  audit: AuditService,
  id: string,
  reason: string,
  user: CurrentUser,
) {
  await lockRowForUpdate(tx, "raw_material_movements", id);
  const current = await tx.rawMaterialMovement.findFirst({
    where: { id, status: "posted", deletedAt: null },
    include: { lines: { where: { deletedAt: null } } },
  });
  if (!current) throw new ConflictException({ code: "MATERIAL_MOVEMENT_NOT_POSTED", message: "单据已被其他操作处理，请刷新后重试", details: [] });
  if (current.documentType === "issue") {
    const derived = await tx.rawMaterialMovementLine.count({
      where: { sourceIssueLineId: { in: current.lines.map((line) => line.id) }, deletedAt: null, movement: { is: { status: "posted", deletedAt: null } } },
    });
    if (derived) {
      throw new UnprocessableEntityException({ code: "DOWNSTREAM_RECORD_EXISTS", message: "存在后续退料或报废记录，不能回退草稿", details: [{ count: derived }] });
    }
  }
  if (typeof tx.rawMaterialMovementRisk?.updateMany === "function") {
    await tx.rawMaterialMovementRisk.updateMany({
      where: { movementId: id, deletedAt: null, riskType: { not: CROSS_ORDER_SOURCE } },
      data: audit.softDelete(user),
    });
  }
  const facts = await tx.inventoryFact.findMany({ where: { sourceId: current.id } });
  for (const fact of facts) {
    if (!fact.materialId) continue;
    await tx.inventoryFact.create({
      data: {
        materialId: fact.materialId,
        unitId: fact.unitId,
        supplierId: fact.supplierId ?? null,
        inventoryCategory: fact.inventoryCategory,
        quantityDelta: fact.quantityDelta.negated(),
        sourceType: "material_movement_reopen",
        sourceId: current.id,
        orderNo: current.orderNo,
        productionOrderId: current.productionOrderId,
        rawMaterialMovementLineId: fact.rawMaterialMovementLineId,
        createdBy: user.id,
      },
    });
  }
  return tx.rawMaterialMovement.update({
    where: { id },
    data: { status: "draft", idempotencyKey: `draft:${randomUUID()}`, remark: `${current.remark ?? ""}\n回退过账：${reason}`, ...audit.update(user) },
  });
}

export async function executeReversePostedMovement(
  tx: Prisma.TransactionClient,
  inventory: InventoryService,
  audit: AuditService,
  id: string,
  reason: string,
  idempotencyKey: string,
  user: CurrentUser,
) {
  await lockRowForUpdate(tx, "raw_material_movements", id);
  const replayed = await tx.rawMaterialMovement.findFirst({
    where: { idempotencyKey, documentType: "reversal", deletedAt: null },
    include: { lines: true },
  });
  if (replayed && replayed.documentType === "reversal" && replayed.idempotencyKey === idempotencyKey) {
    return replayed;
  }
  const current = await tx.rawMaterialMovement.findFirst({
    where: { id, status: "posted", deletedAt: null },
    include: { lines: { where: { deletedAt: null } } },
  });
  if (!current) throw new ConflictException({ code: "MATERIAL_MOVEMENT_ALREADY_REVERSED", message: "单据已被其他操作冲销", details: [] });
  if (current.documentType === "reversal") {
    throw new UnprocessableEntityException({ code: "INVALID_MATERIAL_MOVEMENT_TYPE", message: "冲销单不能再次冲销", details: [] });
  }
  if (current.documentType === "issue") {
    const derived = await tx.rawMaterialMovementLine.count({
      where: { sourceIssueLineId: { in: current.lines.map((line) => line.id) }, deletedAt: null, movement: { is: { status: "posted", deletedAt: null } } },
    });
    if (derived) {
      throw new UnprocessableEntityException({ code: "DOWNSTREAM_RECORD_EXISTS", message: "存在后续退料或报废记录，不能冲销来源领料", details: [{ count: derived }] });
    }
  }
  const facts = await tx.inventoryFact.findMany({ where: { sourceId: current.id } });
  const netGroups = aggregateReversalNetGroups(facts);
  const lockKeys = [
    ...new Set(
      netGroups
        .filter((group) => group.inventoryCategory === "raw_material" && group.delta.isPositive())
        .map((group) => `${group.materialId}|${group.unitId}|${group.supplierId ?? "__none__"}`),
    ),
  ].sort();
  for (const key of lockKeys) await tryAdvisoryXactLock(tx, key);
  for (const group of netGroups) {
    if (group.inventoryCategory === "raw_material" && group.delta.isPositive()) {
      const balance = await inventory.rawMaterialBalanceBySupplier(tx, group.materialId, group.unitId, group.supplierId);
      if (balance.minus(group.delta).isNegative()) {
        throw new UnprocessableEntityException({ code: "INSUFFICIENT_INVENTORY", message: "冲销会造成原料库存不足", details: [{ material_id: group.materialId }] });
      }
    }
  }
  const created = await tx.rawMaterialMovement.create({
    data: {
      movementNo: `RV-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${randomUUID().slice(0, 8).toUpperCase()}`,
      documentType: "reversal",
      status: "posted",
      productionOrderId: current.productionOrderId,
      productionOrderOperationId: current.productionOrderOperationId,
      orderNo: current.orderNo,
      businessDate: new Date(),
      reason,
      remark: `冲销 ${current.movementNo}`,
      idempotencyKey,
      lines: {
        create: current.lines.map((line) => ({
          materialId: line.materialId,
          unitId: line.unitId,
          supplierId: line.supplierId ?? null,
          quantity: line.quantity,
          bomReferenceQuantity: line.bomReferenceQuantity,
          sourceIssueLineId: line.id,
          remark: `冲销 ${current.movementNo}`,
          ...audit.create(user),
        })),
      },
      ...audit.create(user),
    },
    include: { lines: true },
  });
  const reversalLineByMaterialUnit = new Map(
    created.lines.map((line) => [`${line.materialId}|${line.unitId}|${line.supplierId ?? "__none__"}`, line.id]),
  );
  const reversalLineByMaterial = new Map(
    created.lines.map((line) => [`${line.materialId}|${line.supplierId ?? "__none__"}`, line.id]),
  );
  for (const group of netGroups) {
    const matchedLineId =
      reversalLineByMaterialUnit.get(`${group.materialId}|${group.unitId}|${group.supplierId ?? "__none__"}`) ??
      reversalLineByMaterial.get(`${group.materialId}|${group.supplierId ?? "__none__"}`);
    await tx.inventoryFact.create({
      data: {
        materialId: group.materialId,
        unitId: group.unitId,
        supplierId: group.supplierId,
        inventoryCategory: group.inventoryCategory,
        quantityDelta: group.delta.negated(),
        sourceType: "material_movement_reversal",
        sourceId: created.id,
        orderNo: current.orderNo,
        productionOrderId: current.productionOrderId,
        rawMaterialMovementLineId: matchedLineId,
        createdBy: user.id,
      },
    });
  }
  await tx.rawMaterialMovement.update({ where: { id }, data: { status: "reversed", remark: `${current.remark ?? ""}\n冲销：${reason}`, ...audit.update(user) } });
  return created;
}

export function rethrowMovementPersistenceConflict(
  error: unknown,
  versionMessage: string,
  uniqueMessage: string,
): never {
  if (error && typeof error === "object" && "code" in error && error.code === "P2034") {
    throw new ConflictException({ code: "VERSION_CONFLICT", message: versionMessage, details: [] });
  }
  if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
    throw new ConflictException({ code: "UNIQUE_VALUE_CONFLICT", message: uniqueMessage, details: [] });
  }
  throw error;
}
