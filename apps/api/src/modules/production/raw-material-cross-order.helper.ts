/**
 * 原料流转 —— 跨订单调料、数量护栏、库存不足错误构造与跨订单库存检索辅助。
 *
 * 从 `raw-material-movements.service.ts` 拆出，集中管理：
 *   1. 输入契约类型与数量解析护栏（`parseMovementQuantity` / `isPositiveMovementQuantity`）；
 *   2. 跨订单调料权限核验、来源生产单归属校验、已借用量与可用量计算；
 *   3. 跨订单来源风险上下文的序列化与明细还原（`crossOrderSourceRisks` / `hydrateLinesWithCrossOrderSource`）；
 *   4. 库存不足可读 422 报文与跨订单可用库存检索查询。
 */

import { ForbiddenException, NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type { AuditService } from "../../platform/audit/audit.service";
import type { CurrentUser } from "../../platform/auth/auth.service";
import type { PrismaService } from "../../platform/database/prisma.service";

export type IssueLineInput = {
  material_id: string;
  quantity: string;
  supplier_id?: string | null;
  unit_id?: string | null;
  source_production_order_id?: string | null;
  remark?: string;
};
export type IssueInput = {
  production_order_id: string;
  business_date?: string;
  notice_date?: string;
  reason?: string;
  remark?: string;
  lines: IssueLineInput[];
};
export type ReplenishmentInput = IssueInput;
export type DerivedLineInput = { source_issue_line_id: string; quantity: string; remark?: string };
export type DerivedInput = {
  production_order_id: string;
  business_date?: string;
  reason?: string;
  remark?: string;
  lines: DerivedLineInput[];
};

export const RISK_REASON_NOT_REQUIRED = "未填写（超领/非BOM原因门禁已取消）";
export const CROSS_ORDER_SOURCE = "CROSS_ORDER_SOURCE";
export const CROSS_ORDER_REASON = "跨订单领料来源留痕";

export type MovementDbClient = PrismaService | Prisma.TransactionClient;

/** 统一数量解析护栏：正十进制、拒绝指数/符号/十六进制、小数位 ≤4、不超出 numeric(18,4)（整数 ≤14 位）。 */
export function parseMovementQuantity(value: string): Prisma.Decimal | null {
  if (typeof value !== "string" || value.length === 0 || !/^\d+(?:\.\d+)?$/.test(value)) return null;
  const [integerPart, fractionPart = ""] = value.split(".");
  if (fractionPart.length > 4 || (integerPart.replace(/^0+/, "").length || 1) > 14) return null;
  try {
    const parsed = new Prisma.Decimal(value);
    return parsed.gt(0) ? parsed : null;
  } catch {
    return null;
  }
}

export function normalizeMovementQuantity(value: string): string | null {
  if (!parseMovementQuantity(value)) return null;
  return value.replace(/^0+(?=\d)/, "");
}

export function isPositiveMovementQuantity(value: string): boolean {
  return parseMovementQuantity(value) !== null;
}

export function hasCrossOrderLines(lines?: IssueLineInput[]): boolean {
  return Boolean(lines?.some((line) => line?.source_production_order_id));
}

export function hasCrossOrderMovement(movement: { risks?: Array<{ riskType: string }> }): boolean {
  return Boolean(movement.risks?.some((risk) => risk.riskType === CROSS_ORDER_SOURCE));
}

export async function assertCrossOrderPermission(prisma: PrismaService, user?: CurrentUser): Promise<void> {
  if (!user) throw new ForbiddenException("跨订单调料需要仓库模块权限");
  const roles = await prisma.userRole.findMany({
    where: { userId: user.id, role: { deletedAt: null } },
    include: { role: { include: { permissions: true } } },
  });
  const allowed = roles.some(({ role }) => role.key === "administrator" || role.permissions.some((permission) => permission.moduleKey === "warehouse"));
  if (!allowed) throw new ForbiddenException("跨订单调料需要仓库模块权限：请让管理员在角色里授予仓库模块");
}

export async function requireInHouseProductionOrder(client: MovementDbClient, id: string) {
  const order = await client.productionOrder.findFirst({
    where: { id, deletedAt: null },
    include: { bom: true, executionLocation: true },
  });
  if (!order) throw new NotFoundException({ code: "PRODUCTION_ORDER_NOT_FOUND", message: "生产单不存在", details: [] });
  if (order.executionMode !== "in_house" || order.status !== "in_progress") {
    throw new UnprocessableEntityException({ code: "PRODUCTION_ORDER_NOT_ISSUABLE", message: "只有生产中的厂内生产单可以领料", details: [] });
  }
  return order;
}

export async function requireCrossOrderSource(
  client: MovementDbClient,
  order: { id: string; orderNo: string },
  sourceProductionOrderId: string,
) {
  const source = await client.productionOrder.findFirst({
    where: { id: sourceProductionOrderId, deletedAt: null },
    select: { id: true, productionOrderNo: true, orderNo: true, status: true, executionMode: true, bomId: true },
  });
  if (!source) {
    throw new NotFoundException({
      code: "CROSS_ORDER_SOURCE_NOT_FOUND",
      message: "来源生产单不存在",
      details: [{ source_production_order_id: sourceProductionOrderId }],
    });
  }
  if (source.id === order.id || source.orderNo === order.orderNo) {
    throw new UnprocessableEntityException({
      code: "CROSS_ORDER_SOURCE_SAME_ORDER",
      message: "来源生产单不能是本单或本单所属订单：跨订单调料只能调其他订单的库存",
      details: [],
    });
  }
  if (source.executionMode !== "in_house") {
    throw new UnprocessableEntityException({
      code: "CROSS_ORDER_SOURCE_NOT_IN_HOUSE",
      message: "来源生产单不是厂内生产单，没有本厂原料库存",
      details: [],
    });
  }
  if (["draft", "cancelled"].includes(source.status)) {
    throw new UnprocessableEntityException({
      code: "CROSS_ORDER_SOURCE_NOT_AVAILABLE",
      message: "来源生产单尚未开始或已取消，没有可领用的库存",
      details: [],
    });
  }
  return source;
}

export async function crossOrderBorrowed(
  client: MovementDbClient,
  sourceProductionOrderId: string,
  materialId: string,
  unitId: string,
  supplierId: string | null,
  excludeMovementId?: string,
): Promise<Prisma.Decimal> {
  const risks = await client.rawMaterialMovementRisk.findMany({
    where: {
      riskType: CROSS_ORDER_SOURCE,
      deletedAt: null,
      movement: {
        is: {
          documentType: "issue",
          status: { in: ["posted", "pending_outbound"] },
          deletedAt: null,
          ...(excludeMovementId ? { id: { not: excludeMovementId } } : {}),
        },
      },
      context: { path: ["source_production_order_id"], equals: sourceProductionOrderId },
    },
    select: { context: true },
  });
  let borrowed = new Prisma.Decimal(0);
  for (const risk of risks) {
    const context = (risk.context && typeof risk.context === "object" ? risk.context : {}) as Record<string, unknown>;
    if (context.material_id !== materialId) continue;
    if (String(context.unit_id ?? "") !== unitId) continue;
    if ((typeof context.supplier_id === "string" ? context.supplier_id : null) !== supplierId) continue;
    const quantity = new Prisma.Decimal(String(context.quantity ?? "0"));
    if (quantity.isPositive()) borrowed = borrowed.plus(quantity);
  }
  return borrowed;
}

export async function crossOrderAvailable(
  client: MovementDbClient,
  source: { id: string; orderNo: string },
  materialId: string,
  unitId: string,
  supplierId: string | null,
  excludeMovementId?: string,
): Promise<Prisma.Decimal> {
  if (!supplierId) return new Prisma.Decimal(0);
  const [inbound, facts, borrowed] = await Promise.all([
    client.rawMaterialInbound.aggregate({
      where: { materialId, orderNo: source.orderNo, unitId, supplierId, status: "posted", deletedAt: null },
      _sum: { quantity: true },
    }),
    client.inventoryFact.aggregate({
      where: { productionOrderId: source.id, materialId, unitId, supplierId, inventoryCategory: { in: ["raw_material", "scrap"] } },
      _sum: { quantityDelta: true },
    }),
    crossOrderBorrowed(client, source.id, materialId, unitId, supplierId, excludeMovementId),
  ]);
  return new Prisma.Decimal(inbound._sum?.quantity ?? 0).plus(facts._sum?.quantityDelta ?? 0).minus(borrowed);
}

export function buildCrossOrderSourceRisks(
  audit: AuditService,
  lines: Array<{
    material_id: string;
    unit_id: string;
    supplier_id?: string | null;
    quantity: string;
    source_production_order_id?: string | null;
    source_production_order_no?: string | null;
    source_order_no?: string | null;
  }>,
  user: CurrentUser,
) {
  return lines
    .filter((line) => line.source_production_order_id)
    .map((line) => ({
      riskType: CROSS_ORDER_SOURCE,
      context: {
        material_id: line.material_id,
        unit_id: line.unit_id,
        supplier_id: line.supplier_id ?? null,
        source_production_order_id: line.source_production_order_id,
        source_production_order_no: line.source_production_order_no ?? null,
        source_order_no: line.source_order_no ?? null,
        quantity: line.quantity,
      } as Prisma.InputJsonValue,
      reason: CROSS_ORDER_REASON,
      confirmedBy: user.id,
      ...audit.create(user),
    }));
}

export function hydrateLinesWithCrossOrderSource(movement: {
  lines: Array<{ id?: string; materialId: string; unitId: string; supplierId: string | null; quantity: Prisma.Decimal; remark: string | null }>;
  risks?: Array<{ lineId?: string | null; riskType: string; context: Prisma.JsonValue }>;
}): IssueLineInput[] {
  type PendingSourceRisk = { lineId: string | null; context: Record<string, unknown>; consumed: boolean };
  const bucketKey = (materialId: string, unitId: string, supplierId: string | null | undefined) =>
    `${materialId}|${unitId}|${supplierId ?? "__none__"}`;

  const queueByKey = new Map<string, PendingSourceRisk[]>();
  for (const risk of movement.risks ?? []) {
    if (risk.riskType !== CROSS_ORDER_SOURCE) continue;
    const context = (risk.context && typeof risk.context === "object" ? risk.context : {}) as Record<string, unknown>;
    if (typeof context.material_id !== "string") continue;
    const key = bucketKey(
      context.material_id,
      String(context.unit_id ?? ""),
      typeof context.supplier_id === "string" ? context.supplier_id : null,
    );
    const list = queueByKey.get(key) ?? [];
    list.push({ lineId: risk.lineId ?? null, context, consumed: false });
    queueByKey.set(key, list);
  }

  const assigned = new Array<Record<string, unknown> | null>(movement.lines.length).fill(null);

  // 第一轮：优先按 lineId 或精确数量匹配，避免同键的普通行与跨订单行混排时错配
  for (let idx = 0; idx < movement.lines.length; idx += 1) {
    const line = movement.lines[idx];
    const candidates = queueByKey.get(bucketKey(line.materialId, line.unitId, line.supplierId));
    if (!candidates?.length) continue;
    const byLineId = line.id ? candidates.find((item) => !item.consumed && item.lineId && item.lineId === line.id) : undefined;
    if (byLineId) {
      byLineId.consumed = true;
      assigned[idx] = byLineId.context;
      continue;
    }
    const lineQty = new Prisma.Decimal(line.quantity);
    const byQuantity = candidates.find((item) => {
      if (item.consumed || item.context.quantity === undefined || item.context.quantity === null) return false;
      try {
        return new Prisma.Decimal(String(item.context.quantity)).eq(lineQty);
      } catch {
        return false;
      }
    });
    if (byQuantity) {
      byQuantity.consumed = true;
      assigned[idx] = byQuantity.context;
    }
  }

  // 第二轮：剩余未消费的风险上下文按 FIFO 顺序回填给同键未匹配行
  for (let idx = 0; idx < movement.lines.length; idx += 1) {
    if (assigned[idx]) continue;
    const line = movement.lines[idx];
    const candidates = queueByKey.get(bucketKey(line.materialId, line.unitId, line.supplierId));
    const next = candidates?.find((item) => !item.consumed);
    if (next) {
      next.consumed = true;
      assigned[idx] = next.context;
    }
  }

  return movement.lines.map((line, idx) => {
    const source = assigned[idx];
    return {
      material_id: line.materialId,
      unit_id: line.unitId,
      supplier_id: line.supplierId,
      quantity: line.quantity.toString(),
      remark: line.remark ?? undefined,
      ...(source && source.source_production_order_id
        ? { source_production_order_id: String(source.source_production_order_id) }
        : {}),
    };
  });
}

export function buildInsufficientInventoryError(
  preview: {
    lines: Array<{
      material_id: string;
      material_name?: string;
      unit?: string | null;
      quantity?: string;
      available_before: Prisma.Decimal;
      available_after: Prisma.Decimal;
      held_by_others?: Array<{ order_no: string; quantity: string }>;
    }>;
  },
  label = "",
) {
  const bad = preview.lines.filter((line) => line.available_after.isNegative());
  const first = bad[0];
  const unit = first.unit ?? "";
  const material = first.material_name || first.material_id;
  const available = first.available_before.toString();
  const requested = first.quantity;
  const shortfall = first.available_after.negated().toString();
  const more = bad.length > 1 ? `；另有 ${bad.length - 1} 个物料同样不足` : "";
  // 仓里有料、但在别的订单名下：说清在谁那里、从哪个入口调。
  const held = first.held_by_others ?? [];
  const scope = held.length ? "本订单可领" : "当前可领";
  const heldText = held.length
    ? `其他订单名下另有 ${held.slice(0, 3).map((row) => `${row.order_no} ${row.quantity}${unit}`).join("、")}${held.length > 3 ? " 等" : ""}，要用请走「从其他生产订单调料」`
    : "请先补货，或把数量改到可领范围内";
  return new UnprocessableEntityException({
    code: "INSUFFICIENT_INVENTORY",
    message: `${label}原料库存不足：${material} ${scope} ${available}${unit}、本次需领 ${requested}${unit}、还差 ${shortfall}${unit}${more}。${heldText}`,
    details: bad.map((line) => ({
      material_id: line.material_id,
      material_name: line.material_name,
      unit: line.unit,
      available_quantity: line.available_before.toString(),
      requested_quantity: line.quantity,
      shortfall_quantity: line.available_after.negated().toString(),
      held_by_others: line.held_by_others ?? [],
    })),
  });
}

export async function searchCrossOrderStockCandidates(
  prisma: PrismaService,
  order: { id: string; orderNo: string },
  keyword: string,
) {
  const query = (keyword ?? "").trim();
  if (query.length > 100) {
    throw new UnprocessableEntityException({ code: "CROSS_ORDER_KEYWORD_TOO_LONG", message: "物料名称关键词不能超过 100 个字符", details: [] });
  }
  if (!query) return { items: [] };
  const materials = await prisma.material.findMany({
    where: { deletedAt: null, isActive: true, materialType: "raw_material", name: { contains: query, mode: "insensitive" } },
    select: { id: true, materialCode: true, name: true, specificationModel: true, color: true, defaultUnitId: true },
    orderBy: { name: "asc" },
    take: 20,
  });
  const candidates: Array<{
    material_id: string; material_code: string; material_name: string; specification_model: string | null; color: string | null;
    unit_id: string; unit_name: string; supplier_id: string | null; supplier_name: string | null;
    source_production_order_id: string; source_production_order_no: string; source_order_no: string;
    source_available_quantity: string; inventory_quantity: string;
  }> = [];
  for (const material of materials) {
    const [bomItems, inbounds, facts] = await Promise.all([
      prisma.bomItem.findMany({ where: { materialId: material.id, deletedAt: null }, select: { bomId: true, unitId: true }, orderBy: { bomId: "asc" } }),
      prisma.rawMaterialInbound.findMany({
        where: { materialId: material.id, status: "posted", deletedAt: null },
        select: { orderNo: true, unitId: true, supplierId: true, quantity: true, unit: { select: { name: true } }, supplier: { select: { name: true } } },
      }),
      prisma.inventoryFact.findMany({
        where: { materialId: material.id, inventoryCategory: { in: ["raw_material", "scrap"] } },
        select: { productionOrderId: true, unitId: true, supplierId: true, quantityDelta: true },
      }),
    ]);
    const bomIds = [...new Set(bomItems.map((item) => item.bomId))];
    if (!bomIds.length) continue;
    const sourceOrders = await prisma.productionOrder.findMany({
      where: {
        id: { not: order.id },
        orderNo: { not: order.orderNo },
        bomId: { in: bomIds },
        deletedAt: null,
        executionMode: "in_house",
        status: { in: ["in_progress", "paused", "completed", "closed"] },
      },
      select: { id: true, productionOrderNo: true, orderNo: true, bomId: true },
      orderBy: { productionOrderNo: "asc" },
    });
    for (const source of sourceOrders) {
      const sourceInbounds = inbounds.filter((inbound) => inbound.orderNo === source.orderNo);
      if (!sourceInbounds.length) continue;
      const buckets = new Map<string, { unitId: string; unitName: string; supplierId: string | null; supplierName: string | null; received: Prisma.Decimal }>();
      for (const inbound of sourceInbounds) {
        const key = `${inbound.unitId}|${inbound.supplierId ?? "__none__"}`;
        const current = buckets.get(key);
        if (current) current.received = current.received.plus(inbound.quantity);
        else {
          buckets.set(key, {
            unitId: inbound.unitId,
            unitName: inbound.unit?.name ?? "",
            supplierId: inbound.supplierId ?? null,
            supplierName: inbound.supplier?.name ?? null,
            received: new Prisma.Decimal(inbound.quantity),
          });
        }
      }
      for (const bucket of buckets.values()) {
        const issued = facts
          .filter((fact) => fact.productionOrderId === source.id && fact.unitId === bucket.unitId && (fact.supplierId ?? null) === bucket.supplierId)
          .reduce((sum, fact) => sum.plus(fact.quantityDelta), new Prisma.Decimal(0));
        const borrowed = await crossOrderBorrowed(prisma, source.id, material.id, bucket.unitId, bucket.supplierId);
        const available = bucket.received.plus(issued).minus(borrowed);
        const global = facts
          .filter((fact) => fact.unitId === bucket.unitId && (fact.supplierId ?? null) === bucket.supplierId)
          .reduce((sum, fact) => sum.plus(fact.quantityDelta), new Prisma.Decimal(0));
        if (available.lte(0) || global.lte(0)) continue;
        if (candidates.some((item) => item.material_id === material.id && item.unit_id === bucket.unitId && (item.supplier_id ?? null) === bucket.supplierId && item.source_production_order_id === source.id)) continue;
        candidates.push({
          material_id: material.id,
          material_code: material.materialCode,
          material_name: material.name,
          specification_model: material.specificationModel ?? null,
          color: material.color ?? null,
          unit_id: bucket.unitId,
          unit_name: bucket.unitName,
          supplier_id: bucket.supplierId,
          supplier_name: bucket.supplierName,
          source_production_order_id: source.id,
          source_production_order_no: source.productionOrderNo,
          source_order_no: source.orderNo,
          source_available_quantity: available.toString(),
          inventory_quantity: global.toString(),
        });
      }
    }
  }
  return { items: candidates.slice(0, 50) };
}
