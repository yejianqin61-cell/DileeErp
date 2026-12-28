import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import {
  buildRawMaterialStockReportRows,
  filterRawMaterialStockReportRows,
  type RawMaterialStockReportBalance,
  type RawMaterialStockReportFilter,
  type RawMaterialStockReportPending,
  type RawMaterialStockReportRow,
} from "@dilee/shared";
import { PrismaService } from "../database/prisma.service";

export type RawMaterialStockReportResult = {
  rows: RawMaterialStockReportRow[];
  filters: { keyword: string | null; order_no: string | null };
  generatedAt: Date;
};

const trimmed = (value: string | null | undefined): string | null => {
  const text = (value ?? "").trim();
  return text || null;
};

const isZeroQuantity = (value: unknown): boolean => {
  const text = String(value ?? "").trim();
  return !text || /^-?0(?:\.0+)?$/.test(text);
};

/**
 * 「物料库存情况明细表」的只读取数服务。
 *
 * 口径与页面「库存汇总」完全一致：
 *   - 已过账库存 = inventory_facts 中原料仓（raw_material）+ 报废仓（scrap）的 quantity_delta 合计；
 *   - 待入库（未过账）= raw_material_inbounds 中未删除的 draft 单数量合计；
 *   - 按物料 + 颜色分行（同一物料不同单位分行，不做单位换算）；
 *   - 查询时点实时计算，不落快照、不写任何事实。
 */
@Injectable()
export class RawMaterialStockReportService {
  constructor(private readonly prisma: PrismaService) {}

  async report(filter: RawMaterialStockReportFilter = {}): Promise<{
    data: RawMaterialStockReportRow[];
    meta: { generated_at: string; row_count: number; filters: { keyword: string | null; order_no: string | null } };
  }> {
    const result = await this.build(filter);
    return {
      data: result.rows,
      meta: {
        generated_at: result.generatedAt.toISOString(),
        row_count: result.rows.length,
        filters: result.filters,
      },
    };
  }

  /** 屏幕 JSON 与 Excel 导出共用同一份取数结果。 */
  async build(filter: RawMaterialStockReportFilter = {}): Promise<RawMaterialStockReportResult> {
    const generatedAt = new Date();
    const keyword = trimmed(filter.keyword);
    const orderNo = trimmed(filter.order_no);

    const [materials, units] = await Promise.all([
      this.prisma.material.findMany({
        where: { deletedAt: null, materialType: "raw_material" },
        select: {
          id: true,
          materialCode: true,
          name: true,
          specificationModel: true,
          color: true,
          remark: true,
          defaultUnitId: true,
        },
        orderBy: { materialCode: "asc" },
      }),
      this.prisma.unit.findMany({
        where: { deletedAt: null },
        select: { id: true, name: true },
        orderBy: { name: "asc" },
      }),
    ]);

    const materialIds = materials.map((material) => material.id);
    const unitIds = units.map((unit) => unit.id);

    const [factGroups, pendingGroups] = materialIds.length && unitIds.length
      ? await Promise.all([
        this.prisma.inventoryFact.groupBy({
          by: ["materialId", "unitId", "orderNo"],
          where: {
            materialId: { in: materialIds },
            unitId: { in: unitIds },
            inventoryCategory: { in: ["raw_material", "scrap"] },
          },
          _sum: { quantityDelta: true },
        }),
        this.prisma.rawMaterialInbound.groupBy({
          by: ["materialId", "unitId"],
          where: {
            deletedAt: null,
            status: "draft",
            materialId: { in: materialIds },
            unitId: { in: unitIds },
          },
          _sum: { quantity: true },
        }),
      ])
      : [[], []];

    const balances: RawMaterialStockReportBalance[] = [];
    for (const group of factGroups as Array<{
      materialId?: string | null;
      unitId?: string | null;
      orderNo?: string | null;
      _sum?: { quantityDelta?: Prisma.Decimal | string | number | null };
    }>) {
      if (!group.materialId || !group.unitId) continue;
      const quantity = group._sum?.quantityDelta;
      if (isZeroQuantity(quantity)) continue;
      balances.push({
        material_id: group.materialId,
        unit_id: group.unitId,
        order_no: group.orderNo ?? null,
        quantity: String(quantity),
      });
    }

    const pending: RawMaterialStockReportPending[] = [];
    for (const group of pendingGroups as Array<{
      materialId?: string | null;
      unitId?: string | null;
      _sum?: { quantity?: Prisma.Decimal | string | number | null };
    }>) {
      if (!group.materialId || !group.unitId) continue;
      const quantity = group._sum?.quantity;
      if (isZeroQuantity(quantity)) continue;
      pending.push({
        material_id: group.materialId,
        unit_id: group.unitId,
        quantity: String(quantity),
      });
    }

    const rows = filterRawMaterialStockReportRows(
      buildRawMaterialStockReportRows({ materials, units, balances, pending }),
      { keyword, order_no: orderNo },
    );
    return { rows, filters: { keyword, order_no: orderNo }, generatedAt };
  }
}
