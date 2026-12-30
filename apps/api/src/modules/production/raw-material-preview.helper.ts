/**
 * 原料流转 —— 领料/补料预估明细计算与风险识别辅助。
 *
 * 从 `raw-material-movements.service.ts` 拆出，计算每行物料的：
 *   - 有效单位（显式 `unit_id` > BOM 单位 > 默认单位）与跨订单来源可用量硬门禁；
 *   - 可用余量：普通行只算本订单名下与通用库存（见 `raw-material-own-stock.helper.ts`），跨订单行看全仓与来源可用量；
 *   - 采购下单量、实际已过账入库量、已领量与打印件同名余下数量；
 *   - 非 BOM 告警（`MATERIAL_NOT_IN_BOM_WARNING`）与超领告警（`OVER_ISSUE_WARNING`）。
 */

import { NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type { InventoryService } from "../../platform/inventory/inventory.service";
import {
  type IssueLineInput,
  type MovementDbClient,
  crossOrderAvailable,
  normalizeMovementQuantity,
  requireCrossOrderSource,
} from "./raw-material-cross-order.helper";
import { isSharedMaterial, ownOrderStock } from "./raw-material-own-stock.helper";

export type SlipQuantityCalculator = {
  issueReferenceQuantity: (actualInboundQuantity: number, bomQuantity: number | null) => number | null;
  issuedBeforeQuantity: (cumulativeIssued: number) => number;
  currentStockQuantity: (actualInboundQuantity: number, issuedBefore: number, current: number) => number;
  remainingQuantity: (issueReference: number | null, issuedBefore: number, current: number) => number | null;
};

export async function buildRawMaterialPreviewLines(params: {
  inventory: InventoryService;
  client: MovementDbClient;
  order: { id: string; orderNo: string; bomId: string | null };
  lines: IssueLineInput[];
  excludeMovementId?: string;
  slipQuantities: SlipQuantityCalculator;
  computeCrossOrderAvailable?: (
    client: MovementDbClient,
    source: { id: string; orderNo: string },
    materialId: string,
    unitId: string,
    supplierId: string | null,
    excludeMovementId?: string,
  ) => Promise<Prisma.Decimal>;
}) {
  const {
    inventory,
    client,
    order,
    lines,
    excludeMovementId,
    slipQuantities,
    computeCrossOrderAvailable = crossOrderAvailable,
  } = params;

  if (!Array.isArray(lines) || lines.length === 0) {
    throw new UnprocessableEntityException({ code: "MATERIAL_MOVEMENT_LINES_REQUIRED", message: "领料单至少需要一条物料明细", details: [] });
  }
  const seen = new Set<string>();
  const previewLines = [];
  const bucketsByKey = new Map<string, Promise<Array<{ supplier_id: string | null; supplier_name: string | null; quantity: Prisma.Decimal }>>>();
  const getBuckets = async (materialId: string, unitId: string) => {
    const key = `${materialId}|${unitId}`;
    if (!bucketsByKey.has(key)) bucketsByKey.set(key, inventory.rawMaterialSupplierBuckets(client, materialId, unitId));
    return bucketsByKey.get(key)!;
  };

  for (const line of lines) {
    const normalizedQuantity = line ? normalizeMovementQuantity(line.quantity) : null;
    if (!line?.material_id || !normalizedQuantity) {
      throw new UnprocessableEntityException({ code: "INVALID_MATERIAL_MOVEMENT_LINE", message: "领料物料和数量必须有效且不可重复", details: [] });
    }
    const material = await client.material.findFirst({ where: { id: line.material_id, isActive: true, deletedAt: null } });
    if (!material) throw new NotFoundException({ code: "MATERIAL_NOT_FOUND", message: "物料不存在或已停用", details: [] });
    if (material.materialType !== "raw_material") {
      throw new UnprocessableEntityException({ code: "MATERIAL_NOT_RAW", message: "生产领料只能使用原料物料", details: [{ material_id: material.id }] });
    }
    const crossOrder = line.source_production_order_id ? await requireCrossOrderSource(client, order, line.source_production_order_id) : null;
    const unitOverride = line.unit_id ? await client.unit.findFirst({ where: { id: line.unit_id, deletedAt: null }, select: { id: true, name: true } }) : null;
    if (line.unit_id && !unitOverride) {
      throw new UnprocessableEntityException({ code: "UNIT_NOT_FOUND", message: "领料单位不存在", details: [{ unit_id: line.unit_id }] });
    }
    const bomItem = order.bomId ? await client.bomItem.findFirst({ where: { bomId: order.bomId, materialId: material.id, deletedAt: null } }) : null;
    const sourceBomItem = crossOrder?.bomId ? await client.bomItem.findFirst({ where: { bomId: crossOrder.bomId, materialId: material.id, deletedAt: null } }) : null;
    const resolvedUnitId = unitOverride?.id ?? (crossOrder ? sourceBomItem?.unitId : bomItem?.unitId) ?? material.defaultUnitId;
    const resolvedUnitName = unitOverride?.name ?? (crossOrder ? sourceBomItem?.unit : bomItem?.unit) ?? null;
    const sourceAvailable = crossOrder ? await computeCrossOrderAvailable(client, crossOrder, material.id, resolvedUnitId, line.supplier_id ?? null, excludeMovementId) : null;
    const requestedQuantity = new Prisma.Decimal(normalizedQuantity);
    if (crossOrder && sourceAvailable && requestedQuantity.greaterThan(sourceAvailable)) {
      throw new UnprocessableEntityException({
        code: "CROSS_ORDER_SOURCE_INSUFFICIENT",
        message: `来源生产单 ${crossOrder.productionOrderNo}（订单 ${crossOrder.orderNo}）该物料可用 ${sourceAvailable.toString()}${resolvedUnitName ?? ""}，本次领用 ${requestedQuantity.toString()}${resolvedUnitName ?? ""} 超出可用量`,
        details: [{
          source_production_order_id: crossOrder.id,
          source_production_order_no: crossOrder.productionOrderNo,
          source_order_no: crossOrder.orderNo,
          material_id: material.id,
          unit_id: resolvedUnitId,
          supplier_id: line.supplier_id ?? null,
          available_quantity: sourceAvailable.toString(),
          requested_quantity: requestedQuantity.toString(),
        }],
      });
    }
    const dedupKey = `${material.id}|${resolvedUnitId}|${line.supplier_id ?? "__none__"}|${crossOrder?.id ?? "__self__"}`;
    if (seen.has(dedupKey)) {
      throw new UnprocessableEntityException({ code: "INVALID_MATERIAL_MOVEMENT_LINE", message: "同一物料 + 同一单位 + 同一供应商 + 同一来源订单只能有一行：请合并数量后再保存", details: [] });
    }
    seen.add(dedupKey);
    const warehouseStock = line.supplier_id
      ? await inventory.rawMaterialBalanceBySupplier(client, material.id, resolvedUnitId, line.supplier_id)
      : await inventory.rawMaterialBalance(client, material.id, resolvedUnitId);
    // 仓里没那么多料时仍以全仓实物数为上限。
    const ownStock = crossOrder || isSharedMaterial(material.name) ? null : await ownOrderStock(client, { orderNo: order.orderNo, materialId: material.id, unitId: resolvedUnitId, supplierId: line.supplier_id ?? null, excludeMovementId });
    const limitedByOrder = ownStock !== null && ownStock.available.lessThan(warehouseStock);
    const availableBefore = limitedByOrder ? ownStock.available : warehouseStock;
    const issued = await client.inventoryFact.aggregate({
      where: {
        productionOrderId: order.id,
        materialId: material.id,
        unitId: resolvedUnitId,
        inventoryCategory: "raw_material",
        ...(excludeMovementId ? { NOT: { rawMaterialMovementLine: { is: { movementId: excludeMovementId } } } } : {}),
      },
      _sum: { quantityDelta: true },
    });
    const cumulativeIssued = (issued._sum.quantityDelta ?? new Prisma.Decimal(0)).negated();
    const quantity = new Prisma.Decimal(normalizedQuantity);
    const cumulativeAfter = cumulativeIssued.plus(quantity);
    const [purchased, received] = await Promise.all([
      client.purchaseOrderItem.aggregate({ where: { materialId: material.id, deletedAt: null, purchaseOrder: { orderNo: order.orderNo, deletedAt: null } }, _sum: { quantity: true } }),
      client.rawMaterialInbound.aggregate({ where: { materialId: material.id, orderNo: order.orderNo, deletedAt: null, status: "posted" }, _sum: { quantity: true } }),
    ]);
    const purchaseOrdered = new Prisma.Decimal(purchased._sum.quantity ?? 0);
    const purchaseReceived = new Prisma.Decimal(received._sum.quantity ?? 0);
    const approvedQuantity = bomItem?.approvedUsage ?? bomItem?.requiredQuantity ?? null;
    const purchaseOutstanding = purchaseOrdered.minus(purchaseReceived);
    const bomQuantity = approvedQuantity === null ? null : approvedQuantity.toNumber();
    const actualInboundQuantity = purchaseReceived.toNumber();
    const issueReferenceQuantity = slipQuantities.issueReferenceQuantity(actualInboundQuantity, bomQuantity);
    const issueReferenceDecimal = issueReferenceQuantity === null ? null : new Prisma.Decimal(issueReferenceQuantity);
    const productionOutstanding = issueReferenceDecimal ? issueReferenceDecimal.minus(cumulativeIssued) : null;
    const issuedQuantity = slipQuantities.issuedBeforeQuantity(cumulativeIssued.toNumber());
    const currentQuantity = quantity.toNumber();
    const currentStockQuantity = slipQuantities.currentStockQuantity(actualInboundQuantity, issuedQuantity, currentQuantity);
    const remainingQuantity = slipQuantities.remainingQuantity(issueReferenceQuantity, issuedQuantity, currentQuantity);
    const risks = [] as { type: string; context: Prisma.InputJsonValue }[];
    if (!bomItem) risks.push({ type: "MATERIAL_NOT_IN_BOM_WARNING", context: { material_id: material.id, quantity: normalizedQuantity } });
    if (bomItem && issueReferenceDecimal && cumulativeAfter.greaterThan(issueReferenceDecimal)) {
      risks.push({
        type: "OVER_ISSUE_WARNING",
        context: {
          material_id: material.id,
          bom_reference_quantity: bomItem.requiredQuantity.toString(),
          actual_inbound_quantity: purchaseReceived.toString(),
          issue_reference_quantity: issueReferenceDecimal.toString(),
          cumulative_issue_quantity: cumulativeAfter.toString(),
        },
      });
    }
    const buckets = await getBuckets(material.id, resolvedUnitId);
    previewLines.push({
      id: undefined as string | undefined,
      material_id: material.id,
      material_name: material.name,
      material_code: material.materialCode,
      model: bomItem?.specificationModel ?? bomItem?.model ?? null,
      color: bomItem?.color ?? null,
      unit_id: resolvedUnitId,
      unit: resolvedUnitName,
      supplier_id: line.supplier_id ?? null,
      supplier_name: buckets.find((b) => b.supplier_id === line.supplier_id)?.supplier_name ?? null,
      source_production_order_id: crossOrder?.id ?? null,
      source_production_order_no: crossOrder?.productionOrderNo ?? null,
      source_order_no: crossOrder?.orderNo ?? null,
      source_available_quantity: sourceAvailable?.toString() ?? null,
      quantity: normalizedQuantity,
      remark: line.remark,
      bom_reference_quantity: bomItem?.requiredQuantity?.toString() ?? null,
      approved_usage: approvedQuantity?.toString() ?? null,
      available_before: availableBefore,
      available_after: availableBefore.minus(quantity),
      held_by_others: limitedByOrder ? ownStock.others : [],
      inventory_quantity: availableBefore.toString(),
      purchase_received_quantity: purchaseReceived.toString(),
      actual_inbound_quantity: purchaseReceived.toString(),
      issue_reference_quantity: issueReferenceQuantity,
      purchase_outstanding_quantity: purchaseOutstanding.toString(),
      cumulative_issued_before: cumulativeIssued,
      cumulative_issued_after: cumulativeAfter,
      production_outstanding_quantity: productionOutstanding?.toString() ?? null,
      available_by_supplier: buckets.map((b) => ({ supplier_id: b.supplier_id, supplier_name: b.supplier_name ?? null, quantity: b.quantity.toString() })),
      material_quantity: bomQuantity,
      issued_quantity: issuedQuantity,
      current_quantity: currentQuantity,
      current_stock_quantity: currentStockQuantity,
      remaining_quantity: remainingQuantity,
      requested_replenishment_quantity: "0",
      risks,
    });
  }
  return { lines: previewLines };
}
