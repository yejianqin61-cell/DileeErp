import { Injectable, UnprocessableEntityException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../platform/database/prisma.service";
import {
  buildMaterialIssueOrderDetailRows,
  EFFECTIVE_PURCHASE_ORDER_STATUSES,
  MATERIAL_ISSUE_ORDER_DETAIL_ROW_LIMIT,
  RAW_MATERIAL_STOCK_CATEGORIES,
  type MaterialIssueDetailLine,
  type MaterialIssueDetailQuantity,
  type MaterialIssueDetailStock,
  type MaterialIssueOrderDetailFilter,
  type MaterialIssueOrderDetailRow
} from "./material-issue-order-detail.domain";

export type MaterialIssueOrderDetailMeta = {
  generated_at: string;
  row_count: number;
  row_limit: number;
  filters: { order_no: string | null };
};

export type MaterialIssueOrderDetailData = {
  rows: MaterialIssueOrderDetailRow[];
  generatedAt: Date;
  filters: { order_no: string | null };
};

const trimmedOrUndefined = (value: string | undefined | null): string | undefined => {
  const text = value?.trim();
  return text ? text : undefined;
};

const containsInsensitive = (value: string): Prisma.StringFilter => ({ contains: value, mode: Prisma.QueryMode.insensitive });

/**
 * 「按订单号查询领料 / 补料明细」的取数。
 *
 * 只读四类既有事实：
 *   采购数量   ← 已下单采购明细（草稿/已取消不计）
 *   采购入库量 ← 已过账原料入库单（草稿/已冲销不计）
 *   领用明细   ← 已过账的领料 / 补料单据明细（按业务日期分行）
 *   库存量     ← 原料仓 + 报废仓的当前结存（与原料库存余额接口同口径）
 *
 * 不写任何事实、不加表、不加迁移。查询次数固定（最多 5 条），不按行循环查库。
 */
@Injectable()
export class MaterialIssueOrderDetailService {
  constructor(private readonly prisma: PrismaService) {}

  async report(filter: MaterialIssueOrderDetailFilter = {}): Promise<{ data: MaterialIssueOrderDetailRow[]; meta: MaterialIssueOrderDetailMeta }> {
    const result = await this.build(filter);
    return {
      data: result.rows,
      meta: {
        generated_at: result.generatedAt.toISOString(),
        row_count: result.rows.length,
        row_limit: MATERIAL_ISSUE_ORDER_DETAIL_ROW_LIMIT,
        filters: result.filters
      }
    };
  }

  /** 屏幕取数与 xlsx 导出共用这一份结果，避免「看到的」和「导出的」不是同一批。 */
  async build(filter: MaterialIssueOrderDetailFilter = {}): Promise<MaterialIssueOrderDetailData> {
    const generatedAt = new Date();
    const orderNo = trimmedOrUndefined(filter.order_no);
    const rows = orderNo ? await this.fetchRows(orderNo) : [];
    if (rows.length > MATERIAL_ISSUE_ORDER_DETAIL_ROW_LIMIT) {
      throw new UnprocessableEntityException({
        code: "MATERIAL_ISSUE_ORDER_DETAIL_ROW_LIMIT_EXCEEDED",
        message: `明细超过 ${MATERIAL_ISSUE_ORDER_DETAIL_ROW_LIMIT} 行，请输入更精确的订单号`,
        details: [{ row_count: rows.length, row_limit: MATERIAL_ISSUE_ORDER_DETAIL_ROW_LIMIT }]
      });
    }
    return { rows, generatedAt, filters: { order_no: orderNo ?? null } };
  }

  private async fetchRows(orderNo: string): Promise<MaterialIssueOrderDetailRow[]> {
    // ① 明细来源：只取已过账的领料 / 补料单。退料、报废、冲销不是「领用」，不混进这张表。
    const movements = await this.prisma.rawMaterialMovement.findMany({
      where: {
        deletedAt: null,
        documentType: { in: ["issue", "replenishment"] },
        status: "posted",
        orderNo: containsInsensitive(orderNo)
      },
      select: {
        orderNo: true,
        businessDate: true,
        lines: {
          where: { deletedAt: null },
          select: {
            quantity: true,
            materialId: true,
            unitId: true,
            material: { select: { name: true, color: true, materialType: true, deletedAt: true } },
            unit: { select: { name: true, deletedAt: true } }
          }
        }
      },
      orderBy: [{ orderNo: "asc" }, { businessDate: "asc" }]
    });
    if (!movements.length) return [];

    const issueLines: MaterialIssueDetailLine[] = [];
    const materialMeta = new Map<string, { materialType: string; deletedAt: Date | null }>();
    const unitMeta = new Map<string, { deletedAt: Date | null }>();
    for (const movement of movements) {
      for (const line of movement.lines) {
        // 外键保证物料 / 单位存在；防御性跳过而不是把一行写成空名字。
        if (!line.material || !line.unit) continue;
        issueLines.push({
          orderNo: movement.orderNo,
          materialId: line.materialId,
          unitId: line.unitId,
          businessDate: movement.businessDate,
          quantity: line.quantity,
          materialName: line.material.name,
          color: line.material.color ?? "",
          unitName: line.unit.name
        });
        materialMeta.set(line.materialId, { materialType: line.material.materialType, deletedAt: line.material.deletedAt });
        unitMeta.set(line.unitId, { deletedAt: line.unit.deletedAt });
      }
    }
    if (!issueLines.length) return [];

    const materialIds = [...materialMeta.keys()];
    const unitIds = [...unitMeta.keys()];

    // ② 采购单（只认已下单）+ ③ 原料入库（只认已过账）。两条都可并行。
    const [effectiveOrders, inboundGroups] = await Promise.all([
      this.prisma.purchaseOrder.findMany({
        where: {
          deletedAt: null,
          status: { in: [...EFFECTIVE_PURCHASE_ORDER_STATUSES] },
          orderNo: containsInsensitive(orderNo)
        },
        select: { id: true, orderNo: true }
      }),
      this.prisma.rawMaterialInbound.groupBy({
        by: ["orderNo", "materialId", "unitId"],
        where: {
          deletedAt: null,
          status: "posted",
          orderNo: containsInsensitive(orderNo),
          materialId: { in: materialIds }
        },
        _sum: { quantity: true }
      })
    ]);

    const orderNoById = new Map(effectiveOrders.map((order) => [order.id, order.orderNo]));
    const purchaseGroups = effectiveOrders.length
      ? await this.prisma.purchaseOrderItem.groupBy({
        by: ["purchaseOrderId", "materialId", "unitId"],
        where: {
          deletedAt: null,
          purchaseOrderId: { in: effectiveOrders.map((order) => order.id) },
          materialId: { in: materialIds }
        },
        _sum: { quantity: true }
      })
      : [];

    // ④ 库存量：只对「未删除的原料物料 + 未删除的单位」求和，与原料库存余额接口一致。
    //    库存不按订单拆账，所以这里不带 orderNo 条件。
    const stockMaterialIds = materialIds.filter((id) => {
      const meta = materialMeta.get(id);
      return meta?.materialType === "raw_material" && meta.deletedAt === null;
    });
    const stockUnitIds = unitIds.filter((id) => unitMeta.get(id)?.deletedAt === null);
    const stockGroups = stockMaterialIds.length && stockUnitIds.length
      ? await this.prisma.inventoryFact.groupBy({
        by: ["materialId", "unitId"],
        where: {
          materialId: { in: stockMaterialIds },
          unitId: { in: stockUnitIds },
          inventoryCategory: { in: [...RAW_MATERIAL_STOCK_CATEGORIES] }
        },
        _sum: { quantityDelta: true }
      })
      : [];

    const purchase: MaterialIssueDetailQuantity[] = [];
    for (const group of purchaseGroups) {
      const order = orderNoById.get(group.purchaseOrderId);
      if (!order) continue;
      purchase.push({ orderNo: order, materialId: group.materialId, unitId: group.unitId, quantity: group._sum.quantity ?? new Prisma.Decimal(0) });
    }
    const inbound: MaterialIssueDetailQuantity[] = [];
    for (const group of inboundGroups) {
      if (group.orderNo === null) continue;
      inbound.push({ orderNo: group.orderNo, materialId: group.materialId, unitId: group.unitId, quantity: group._sum.quantity ?? new Prisma.Decimal(0) });
    }
    const stock: MaterialIssueDetailStock[] = [];
    for (const group of stockGroups) {
      if (group.materialId === null) continue;
      stock.push({ materialId: group.materialId, unitId: group.unitId, quantity: group._sum.quantityDelta ?? new Prisma.Decimal(0) });
    }

    return buildMaterialIssueOrderDetailRows({ issueLines, purchase, inbound, stock });
  }
}
