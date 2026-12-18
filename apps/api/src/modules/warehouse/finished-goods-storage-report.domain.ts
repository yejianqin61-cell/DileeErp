import { Prisma } from "@prisma/client";
import {
  formatFinishedGoodsStorageQuantity,
  type FinishedGoodsStorageRow,
} from "@dilee/shared";

/**
 * 成品储存情况的纯函数内核。
 *
 * 口径：
 *   - 行 = 订单 × 产品 × 颜色/规格 × 单位（颜色/规格来自入库/出库快照，缺省回退生产单/销售单规格）；
 *   - 已入库只算已过账成品入库单；已出库只算已过账/已发出/已签收成品出库单；
 *   - 未入库 = 订单数量 − 已入库；现存 = 已入库 − 已出库（按需求口径直接相减，不做截断）；
 *   - 同一产品多个颜色/规格分行独立统计，不做合并。
 */

export const FINISHED_GOODS_STORAGE_INBOUND_STATUSES = ["posted"] as const;
export const FINISHED_GOODS_STORAGE_OUTBOUND_STATUSES = ["posted", "shipped", "signed"] as const;

export type FinishedGoodsStorageOrderSource = {
  orderNo: string;
  customerName: string;
  productName: string;
  productSpecification: string;
  orderQuantity: string;
  unit: string;
  deletedAt?: Date | null;
  updatedAt?: Date | null;
};

export type FinishedGoodsStorageQuantitySource = {
  orderNo: string;
  productName: string;
  productSpecification: string;
  unit: string;
  quantity: string;
  status: string;
  deletedAt?: Date | null;
};

export type FinishedGoodsStorageSources = {
  orders: readonly FinishedGoodsStorageOrderSource[];
  inbounds: readonly FinishedGoodsStorageQuantitySource[];
  outbounds: readonly FinishedGoodsStorageQuantitySource[];
  keyword?: string;
};

const KEY_SEPARATOR = "\u0000";

const decimalOf = (value: string | null | undefined): Prisma.Decimal => {
  try {
    return new Prisma.Decimal(value ?? "0");
  } catch {
    return new Prisma.Decimal(0);
  }
};

const textOf = (value: string | null | undefined): string => String(value ?? "").trim();

/** 与页面关键字搜索一致：拆词 AND、忽略大小写与空白。 */
function matchesKeyword(query: string | undefined, fields: Array<string | null | undefined>): boolean {
  const tokens = textOf(query).toLowerCase().split(/\s+/).map((token) => token.replace(/\s+/g, "")).filter(Boolean);
  if (!tokens.length) return true;
  const haystack = fields.map((field) => textOf(field).toLowerCase().replace(/\s+/g, "")).join(" ");
  return tokens.every((token) => haystack.includes(token));
}

/** 同一订单号出现多条销售单记录时，优先未删除、其次更新时间较新的那条。 */
export function selectFinishedGoodsStorageOrders(orders: readonly FinishedGoodsStorageOrderSource[]): Map<string, FinishedGoodsStorageOrderSource> {
  const map = new Map<string, FinishedGoodsStorageOrderSource>();
  for (const order of orders) {
    const orderNo = textOf(order.orderNo);
    if (!orderNo) continue;
    const current = map.get(orderNo);
    if (!current) {
      map.set(orderNo, order);
      continue;
    }
    const currentDeleted = Boolean(current.deletedAt);
    const nextDeleted = Boolean(order.deletedAt);
    if (currentDeleted && !nextDeleted) {
      map.set(orderNo, order);
      continue;
    }
    if (!currentDeleted && nextDeleted) continue;
    const currentTime = current.updatedAt instanceof Date ? current.updatedAt.getTime() : 0;
    const nextTime = order.updatedAt instanceof Date ? order.updatedAt.getTime() : 0;
    if (nextTime > currentTime) map.set(orderNo, order);
  }
  return map;
}

export function buildFinishedGoodsStorageRows(sources: FinishedGoodsStorageSources): FinishedGoodsStorageRow[] {
  const orders = selectFinishedGoodsStorageOrders(sources.orders);
  const buckets = new Map<string, {
    orderNo: string;
    productName: string;
    color: string;
    unit: string;
    inbound: Prisma.Decimal;
    outbound: Prisma.Decimal;
  }>();

  const resolveLine = (line: FinishedGoodsStorageQuantitySource) => {
    const order = orders.get(textOf(line.orderNo));
    const orderNo = textOf(line.orderNo);
    const productName = textOf(line.productName) || textOf(order?.productName);
    const color = textOf(line.productSpecification) || textOf(order?.productSpecification);
    const unit = textOf(line.unit) || textOf(order?.unit);
    return { orderNo, productName, color, unit };
  };

  const bucketFor = (line: FinishedGoodsStorageQuantitySource) => {
    const resolved = resolveLine(line);
    const key = [resolved.orderNo, resolved.productName, resolved.color, resolved.unit].join(KEY_SEPARATOR);
    const current = buckets.get(key);
    if (current) return current;
    const created = { ...resolved, inbound: new Prisma.Decimal(0), outbound: new Prisma.Decimal(0) };
    buckets.set(key, created);
    return created;
  };

  for (const line of sources.inbounds) {
    if (line.deletedAt || !(FINISHED_GOODS_STORAGE_INBOUND_STATUSES as readonly string[]).includes(line.status)) continue;
    const bucket = bucketFor(line);
    bucket.inbound = bucket.inbound.plus(decimalOf(line.quantity));
  }
  for (const line of sources.outbounds) {
    if (line.deletedAt || !(FINISHED_GOODS_STORAGE_OUTBOUND_STATUSES as readonly string[]).includes(line.status)) continue;
    const bucket = bucketFor(line);
    bucket.outbound = bucket.outbound.plus(decimalOf(line.quantity));
  }

  const rows: Array<FinishedGoodsStorageRow & { color: string }> = [];
  for (const bucket of buckets.values()) {
    const order = orders.get(bucket.orderNo);
    const orderQuantity = order ? decimalOf(order.orderQuantity) : new Prisma.Decimal(0);
    const inbound = bucket.inbound;
    const outbound = bucket.outbound;
    const row = {
      order_no: bucket.orderNo,
      customer_name: textOf(order?.customerName),
      product_name: textOf(order?.productName) || bucket.productName,
      order_quantity: formatFinishedGoodsStorageQuantity(orderQuantity.toFixed(4)),
      unit: textOf(order?.unit) || bucket.unit,
      inbound_quantity: formatFinishedGoodsStorageQuantity(inbound.toFixed(4)),
      uninbound_quantity: formatFinishedGoodsStorageQuantity(orderQuantity.minus(inbound).toFixed(4)),
      outbound_quantity: formatFinishedGoodsStorageQuantity(outbound.toFixed(4)),
      stock_quantity: formatFinishedGoodsStorageQuantity(inbound.minus(outbound).toFixed(4)),
      color: bucket.color,
    };
    if (!matchesKeyword(sources.keyword, [
      row.order_no, row.customer_name, row.product_name, row.unit,
      row.order_quantity, row.inbound_quantity, row.uninbound_quantity, row.outbound_quantity, row.stock_quantity,
    ])) continue;
    rows.push(row);
  }

  const byCodeUnit = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
  rows.sort((left, right) =>
    byCodeUnit(left.order_no, right.order_no)
    || byCodeUnit(left.product_name, right.product_name)
    || byCodeUnit(left.color, right.color)
    || byCodeUnit(left.unit, right.unit));
  return rows.map(({ color: _color, ...row }) => row);
}
