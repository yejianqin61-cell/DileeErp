import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import {
  buildRawMaterialInboundReportRows,
  filterRawMaterialInboundReportRows,
  type RawMaterialInboundReportFilter,
  type RawMaterialInboundReportRow,
  type RawMaterialInboundReportSource,
} from "@dilee/shared";
import { PrismaService } from "../database/prisma.service";
import { warehouseOf } from "../../modules/procurement/warehouse-catalog";

export type RawMaterialInboundReportResult = {
  rows: RawMaterialInboundReportRow[];
  filters: {
    order_no: string | null;
    customer_name: string | null;
    supplier_name: string | null;
    inbound_no: string | null;
    warehouse_name: string | null;
    material_name: string | null;
    color: string | null;
    inbound_date_from: string | null;
    inbound_date_to: string | null;
  };
  generatedAt: Date;
};

const trimmed = (value: string | null | undefined): string | null => {
  const text = (value ?? "").trim();
  return text || null;
};

const textOf = (value: string | null | undefined): string => String(value ?? "").trim();

/** 已下单采购单状态：草稿不是下单承诺，已取消更不是（与既有报表同一口径）。 */
const EFFECTIVE_PURCHASE_ORDER_STATUSES = ["ordered", "partially_arrived", "arrived_complete"] as const;

const customerNameOf = (customer: { name?: string | null } | null | undefined, snapshot: Prisma.JsonValue | null | undefined): string => {
  const current = textOf(customer?.name);
  if (current) return current;
  if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)) {
    const name = (snapshot as { name?: unknown }).name;
    if (typeof name === "string") return name.trim();
  }
  return "";
};

const keyOf = (orderNo: string, materialId: string, unitId: string): string =>
  `${orderNo}\u0000${materialId}\u0000${unitId}`;

/**
 * 「原料入库单明细表」的只读取数服务。
 *
 * 口径：
 *   - 行 = 已过账（posted）、未删除的原料入库单，逐笔分行不汇总；
 *   - 采购数量 = 同一订单 + 物料 + 单位下已下单采购明细的 quantity 合计；
 *   - 入库数量 = 本行入库单 quantity；未入库数量 = 采购数量 − 该订单对应物料（含颜色）的总入库数量；
 *   - 客户名称、供应商、仓库名称、物料/颜色/单位按对应入库单及订单信息带出；
 *   - 只读查询，不写任何事实。
 */
@Injectable()
export class RawMaterialInboundReportService {
  constructor(private readonly prisma: PrismaService) {}

  async report(filter: RawMaterialInboundReportFilter = {}): Promise<{
    data: RawMaterialInboundReportRow[];
    meta: { generated_at: string; row_count: number; filters: RawMaterialInboundReportResult["filters"] };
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
  async build(filter: RawMaterialInboundReportFilter = {}): Promise<RawMaterialInboundReportResult> {
    const generatedAt = new Date();
    const filters: RawMaterialInboundReportResult["filters"] = {
      order_no: trimmed(filter.order_no),
      customer_name: trimmed(filter.customer_name),
      supplier_name: trimmed(filter.supplier_name),
      inbound_no: trimmed(filter.inbound_no),
      warehouse_name: trimmed(filter.warehouse_name),
      material_name: trimmed(filter.material_name),
      color: trimmed(filter.color),
      inbound_date_from: trimmed(filter.inbound_date_from),
      inbound_date_to: trimmed(filter.inbound_date_to),
    };

    const inbounds = await this.prisma.rawMaterialInbound.findMany({
      where: { deletedAt: null, status: "posted" },
      select: {
        inboundNo: true,
        orderNo: true,
        quantity: true,
        updatedAt: true,
        createdAt: true,
        materialId: true,
        unitId: true,
        material: { select: { name: true, specificationModel: true, color: true } },
        unit: { select: { name: true } },
        supplier: { select: { name: true, supplierCode: true } },
        purchaseReceipt: { select: { extensionData: true } },
        salesOrder: { select: { customer: { select: { name: true } }, customerSnapshot: true } },
        purchaseOrder: {
          select: {
            orderNo: true,
            salesOrder: { select: { customer: { select: { name: true } }, customerSnapshot: true } },
          },
        },
      },
      orderBy: [{ orderNo: "asc" }, { createdAt: "asc" }],
    });

    const orderNos = [...new Set(inbounds.map((row) => textOf(row.orderNo)).filter(Boolean))];
    const materialIds = [...new Set(inbounds.map((row) => row.materialId).filter(Boolean))];
    const unitIds = [...new Set(inbounds.map((row) => row.unitId).filter(Boolean))];

    const purchaseItems = orderNos.length && materialIds.length && unitIds.length
      ? await this.prisma.purchaseOrderItem.findMany({
        where: {
          deletedAt: null,
          materialId: { in: materialIds },
          unitId: { in: unitIds },
          purchaseOrder: {
            deletedAt: null,
            status: { in: [...EFFECTIVE_PURCHASE_ORDER_STATUSES] },
            orderNo: { in: orderNos },
          },
        },
        select: {
          materialId: true,
          unitId: true,
          quantity: true,
          purchaseOrder: { select: { orderNo: true } },
        },
      })
      : [];

    const purchaseByKey = new Map<string, Prisma.Decimal>();
    for (const item of purchaseItems) {
      const orderNo = textOf(item.purchaseOrder?.orderNo);
      if (!orderNo) continue;
      const key = keyOf(orderNo, item.materialId, item.unitId);
      const current = purchaseByKey.get(key);
      purchaseByKey.set(key, current ? current.plus(item.quantity) : new Prisma.Decimal(item.quantity));
    }

    const sources: RawMaterialInboundReportSource[] = inbounds.map((row) => {
      const orderNo = textOf(row.orderNo);
      const key = keyOf(orderNo, row.materialId, row.unitId);
      const purchase = purchaseByKey.get(key) ?? new Prisma.Decimal(0);
      const order = row.salesOrder ?? row.purchaseOrder?.salesOrder ?? null;
      return {
        order_no: orderNo,
        customer_name: customerNameOf(order?.customer, order?.customerSnapshot),
        supplier_name: textOf(row.supplier?.name) || textOf(row.supplier?.supplierCode),
        inbound_no: textOf(row.inboundNo),
        warehouse_name: warehouseOf(row.purchaseReceipt?.extensionData).name,
        material_name: textOf(row.material?.name),
        specification_model: textOf(row.material?.specificationModel),
        color: textOf(row.material?.color),
        unit: textOf(row.unit?.name),
        purchase_quantity: purchase.toFixed(4),
        inbound_time: row.updatedAt ?? row.createdAt,
        inbound_quantity: row.quantity.toString(),
      };
    });

    const rows = filterRawMaterialInboundReportRows(
      buildRawMaterialInboundReportRows(sources),
      filters,
    );
    return { rows, filters, generatedAt };
  }
}
