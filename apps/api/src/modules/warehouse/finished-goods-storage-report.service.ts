import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type { FinishedGoodsStorageMeta, FinishedGoodsStorageRow } from "@dilee/shared";
import { PrismaService } from "../../platform/database/prisma.service";
import {
  buildFinishedGoodsStorageRows,
  FINISHED_GOODS_STORAGE_INBOUND_STATUSES,
  FINISHED_GOODS_STORAGE_OUTBOUND_STATUSES,
  type FinishedGoodsStorageOrderSource,
  type FinishedGoodsStorageQuantitySource,
} from "./finished-goods-storage-report.domain";

export type FinishedGoodsStorageFilter = { order_no?: string | null; keyword?: string | null };

export type FinishedGoodsStorageReportResult = {
  rows: FinishedGoodsStorageRow[];
  filters: { order_no: string | null; keyword: string | null };
  generatedAt: Date;
};

const trimmed = (value: string | null | undefined): string => (value ?? "").trim();

const customerNameOf = (customer: { name?: string | null } | null | undefined, snapshot: Prisma.JsonValue | null | undefined): string => {
  const current = trimmed(customer?.name);
  if (current) return current;
  if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)) {
    const name = (snapshot as { name?: unknown }).name;
    if (typeof name === "string") return name.trim();
  }
  return "";
};

const specOf = (snapshot: string | null | undefined, productionSpecification: string | null | undefined): string =>
  trimmed(snapshot) || trimmed(productionSpecification);

/**
 * 成品储存情况的取数服务。
 *
 * 屏幕/导出共用这里组装好的同一份结果；只读，不写任何事实。
 */
@Injectable()
export class FinishedGoodsStorageReportService {
  constructor(private readonly prisma: PrismaService) {}

  async report(filter: FinishedGoodsStorageFilter = {}): Promise<{ data: FinishedGoodsStorageRow[]; meta: FinishedGoodsStorageMeta }> {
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

  async build(filter: FinishedGoodsStorageFilter = {}): Promise<FinishedGoodsStorageReportResult> {
    const orderNo = trimmed(filter.order_no) || undefined;
    const keyword = trimmed(filter.keyword) || undefined;
    const orderWhere = orderNo ? { orderNo } : {};
    const [orders, inbounds, outbounds] = await Promise.all([
      this.prisma.salesOrder.findMany({
        where: orderWhere,
        select: {
          orderNo: true,
          productName: true,
          productSpec: true,
          quantity: true,
          unit: true,
          customer: { select: { name: true } },
          customerSnapshot: true,
          deletedAt: true,
          updatedAt: true,
        },
      }),
      this.prisma.finishedGoodsInbound.findMany({
        where: { deletedAt: null, status: { in: [...FINISHED_GOODS_STORAGE_INBOUND_STATUSES] }, ...orderWhere },
        select: {
          orderNo: true,
          productNameSnapshot: true,
          productSpecificationSnapshot: true,
          quantity: true,
          status: true,
          deletedAt: true,
          unit: { select: { name: true } },
          productionOrder: { select: { productSpecification: true } },
        },
      }),
      this.prisma.finishedGoodsOutbound.findMany({
        where: { deletedAt: null, status: { in: [...FINISHED_GOODS_STORAGE_OUTBOUND_STATUSES] }, ...orderWhere },
        select: {
          orderNo: true,
          productNameSnapshot: true,
          productSpecificationSnapshot: true,
          quantity: true,
          status: true,
          deletedAt: true,
          unit: { select: { name: true } },
          productionOrder: { select: { productSpecification: true } },
        },
      }),
    ]);

    const orderSources: FinishedGoodsStorageOrderSource[] = orders.map((order) => ({
      orderNo: order.orderNo,
      customerName: customerNameOf(order.customer, order.customerSnapshot),
      productName: order.productName,
      productSpecification: trimmed(order.productSpec),
      orderQuantity: order.quantity.toString(),
      unit: order.unit,
      deletedAt: order.deletedAt,
      updatedAt: order.updatedAt,
    }));

    const inboundSources: FinishedGoodsStorageQuantitySource[] = inbounds.map((row) => ({
      orderNo: row.orderNo,
      productName: trimmed(row.productNameSnapshot),
      productSpecification: specOf(row.productSpecificationSnapshot, row.productionOrder?.productSpecification),
      unit: trimmed(row.unit?.name),
      quantity: row.quantity.toString(),
      status: row.status,
      deletedAt: row.deletedAt,
    }));

    const outboundSources: FinishedGoodsStorageQuantitySource[] = outbounds.map((row) => ({
      orderNo: row.orderNo,
      productName: trimmed(row.productNameSnapshot),
      productSpecification: specOf(row.productSpecificationSnapshot, row.productionOrder?.productSpecification),
      unit: trimmed(row.unit?.name),
      quantity: row.quantity.toString(),
      status: row.status,
      deletedAt: row.deletedAt,
    }));

    const rows = buildFinishedGoodsStorageRows({
      orders: orderSources,
      inbounds: inboundSources,
      outbounds: outboundSources,
      keyword,
    });
    return {
      rows,
      filters: { order_no: orderNo ?? null, keyword: keyword ?? null },
      generatedAt: new Date(),
    };
  }
}
