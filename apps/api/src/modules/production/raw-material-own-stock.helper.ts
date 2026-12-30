/**
 * 普通领料/补料能动用多少料（2026-12-30 用户拍板：限制为本订单的料）。
 *
 * 此前只按「物料 + 单位」的全仓总数放行，别的订单买的料会被静默领走，
 * 原订单再领时报「还差 N」却查不到去向。现在的口径：
 *
 *   可领 = 本订单名下的结存 + 不属于任何订单的库存（盘点、调拨、订单号对不上任何订单的入库）
 *
 * 要用别的订单的料走「从其他生产订单调料」（跨订单行不经过这里，另有来源可用量门禁）。
 * 例外：通用辅料（见 `isSharedMaterial`）各订单混着用，仍按全仓总数放行。
 */

import { Prisma } from "@prisma/client";
import { CROSS_ORDER_SOURCE, type MovementDbClient } from "./raw-material-cross-order.helper";

export type OwnOrderStock = {
  available: Prisma.Decimal;
  /** 仍有结存的其他订单：报错时告诉用户料在谁名下。 */
  others: Array<{ order_no: string; quantity: string }>;
};

const ZERO = new Prisma.Decimal(0);

/**
 * 通用辅料：名称是「线」的缝线，和 OPP 袋/贴（名称以 opp 开头）。
 * 物料主数据上没有分类字段，只能按名称认；要增减就改这一条。
 */
const SHARED_MATERIAL_NAME = /^(线$|opp(?![a-z]))/i;

export function isSharedMaterial(name: string): boolean {
  return SHARED_MATERIAL_NAME.test(name.trim());
}

export async function ownOrderStock(
  client: MovementDbClient,
  params: { orderNo: string; materialId: string; unitId: string; supplierId: string | null; excludeMovementId?: string },
): Promise<OwnOrderStock> {
  const { orderNo, materialId, unitId, supplierId, excludeMovementId } = params;
  const [facts, borrows] = await Promise.all([
    client.inventoryFact.findMany({
      where: { materialId, unitId, inventoryCategory: { in: ["raw_material", "scrap"] } },
      select: { orderNo: true, supplierId: true, quantityDelta: true },
    }),
    client.rawMaterialMovementRisk.findMany({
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
      },
      select: { context: true, movement: { select: { orderNo: true, status: true } } },
    }),
  ]);

  const numbers = [...new Set(facts.flatMap((fact) => (fact.orderNo && fact.orderNo !== orderNo ? [fact.orderNo] : [])))];
  const known = new Set<string>([orderNo]);
  if (numbers.length) {
    const where = { orderNo: { in: numbers }, deletedAt: null };
    const [production, sales] = await Promise.all([
      client.productionOrder.findMany({ where, select: { orderNo: true } }),
      client.salesOrder.findMany({ where, select: { orderNo: true } }),
    ]);
    for (const row of [...production, ...sales]) known.add(row.orderNo);
  }

  /** 按一个供应商档（null = 不分供应商）算一遍。 */
  const compute = (supplier: string | null): OwnOrderStock => {
    const net = new Map<string | null, Prisma.Decimal>();
    const add = (key: string | null, delta: Prisma.Decimal) => net.set(key, (net.get(key) ?? ZERO).plus(delta));
    for (const fact of facts) {
      if (supplier && fact.supplierId !== supplier) continue;
      add(fact.orderNo ?? null, new Prisma.Decimal(fact.quantityDelta));
    }
    // 跨订单调料的出库流水记在借入方名下：已过账的从借入方挪回给来源方；待出库的先在来源方扣住。
    for (const borrow of borrows) {
      const context = (borrow.context && typeof borrow.context === "object" ? borrow.context : {}) as Record<string, unknown>;
      if (context.material_id !== materialId || context.unit_id !== unitId) continue;
      if (supplier && context.supplier_id !== supplier) continue;
      const quantity = new Prisma.Decimal(String(context.quantity ?? "0"));
      if (typeof context.source_order_no === "string") add(context.source_order_no, quantity.negated());
      if (borrow.movement?.status === "posted") add(borrow.movement.orderNo, quantity);
    }
    let general = ZERO;
    let own = ZERO;
    const others: OwnOrderStock["others"] = [];
    for (const [key, quantity] of net) {
      if (key === null || !known.has(key)) general = general.plus(quantity);
      else {
        // 某个订单领超了自己名下的数，超出部分吃掉的是通用库存。
        if (quantity.isNegative()) general = general.plus(quantity);
        if (key === orderNo) own = quantity;
        else if (quantity.gt(0)) others.push({ order_no: key, quantity: quantity.toString() });
      }
    }
    return { available: Prisma.Decimal.max(own, ZERO).plus(Prisma.Decimal.max(general, ZERO)), others };
  };

  const all = compute(null);
  if (!supplierId) return all;
  const bySupplier = compute(supplierId);
  return { available: Prisma.Decimal.min(bySupplier.available, all.available), others: bySupplier.others };
}
