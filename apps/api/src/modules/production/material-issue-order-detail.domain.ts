import { Prisma } from "@prisma/client";

/**
 * 领料单 / 补料单页面「按订单号查询明细」的纯函数内核。
 *
 * 与采购与仓储报表的区别：那张表是「订单 × 物料」的汇总；这张表是**领料/补料明细**，
 * 一行 = 该订单某物料某颜色在某个生产领用日期上的领料 + 补料合计，
 * 同时把该订单同物料同颜色的**累计领用（全部生产领用日期合计）**和查询时点的库存带在行上。
 * 采购数量 / 入库量 / 未入库量按「订单 × 物料 × 单位」回填，用来判断这批料还差多少回来。
 *
 * 这里不碰数据库、不碰 Nest，只负责把已经查好的事实按口径组装成行，
 * 单测可以直接钉住「日期分行、颜色分行、累计、未入库与负库存」这些最容易写错的规则。
 */

/** 单次查询最多返回的行数；超过说明订单号筛选没给对，返回 422 而不是悄悄截断。 */
export const MATERIAL_ISSUE_ORDER_DETAIL_ROW_LIMIT = 5000;

/**
 * 「已下单」的采购单状态（与 `purchase-orders.service.ts` 的 `ORDERED_PURCHASE_STATUSES`
 * 和采购与仓储报表同一口径）：草稿不是下单承诺，已取消更不是。
 */
export const EFFECTIVE_PURCHASE_ORDER_STATUSES = ["ordered", "partially_arrived", "arrived_complete"] as const;

/** 当前库存口径：原料仓 + 报废仓，与 `GET /inventory/raw-material-balances` 一致。 */
export const RAW_MATERIAL_STOCK_CATEGORIES = ["raw_material", "scrap"] as const;

/** 明细查询的筛选条件（空串 = 未筛选，本接口由页面保证非空）。 */
export type MaterialIssueOrderDetailFilter = { order_no?: string };

/**
 * 屏幕 / 导出共用的一行。
 *
 * 数量字段一律是「去掉无意义尾零的十进制字符串」，由 {@link formatQuantity} 统一输出；
 * `production_issue_date` 是 `YYYY-MM-DD`，不是宿主时区格式化后的日期。
 */
export type MaterialIssueOrderDetailRow = {
  order_no: string;
  material_name: string;
  color: string;
  unit: string;
  purchase_quantity: string;
  inbound_quantity: string;
  pending_inbound_quantity: string;
  production_issue_date: string;
  /** 该生产领用日期上，同订单 + 同物料 + 同颜色的领料 + 补料数量。 */
  issue_quantity: string;
  /** 该订单 + 同物料 + 同颜色在**全部生产领用日期**上的领料 + 补料累计合计（每一行都显示同一个合计）。 */
  issue_total_quantity: string;
  /** 该物料 + 单位的当前结存（查询时点；不按订单拆账）。 */
  stock_quantity: string;
};

/** 聚合行键：订单号 × 物料 × 单位（颜色已经包含在物料主数据里）。 */
export type MaterialIssueDetailKey = { orderNo: string; materialId: string; unitId: string };

/** 已经按行键聚合好的一笔数量。 */
export type MaterialIssueDetailQuantity = MaterialIssueDetailKey & { quantity: Prisma.Decimal };

/** 一条领料 / 补料明细（已过账、未删除），带展示所需的物料与单位快照。 */
export type MaterialIssueDetailLine = MaterialIssueDetailKey & {
  businessDate: Date;
  quantity: Prisma.Decimal;
  materialName: string;
  color: string;
  unitName: string;
};

/** 库存量：物料 + 单位级当前结存，不带订单号。 */
export type MaterialIssueDetailStock = { materialId: string; unitId: string; quantity: Prisma.Decimal };

/** 组装明细行需要的全部来源（由 service 查询后提供，本模块不做任何查询）。 */
export type MaterialIssueDetailSources = {
  issueLines: readonly MaterialIssueDetailLine[];
  purchase: readonly MaterialIssueDetailQuantity[];
  inbound: readonly MaterialIssueDetailQuantity[];
  stock: readonly MaterialIssueDetailStock[];
};

const KEY_SEPARATOR = "\u0000";
const rowKey = (orderNo: string, materialId: string, unitId: string): string => `${orderNo}${KEY_SEPARATOR}${materialId}${KEY_SEPARATOR}${unitId}`;
const dateRowKey = (key: string, date: string): string => `${key}${KEY_SEPARATOR}${date}`;
const stockKey = (materialId: string, unitId: string): string => `${materialId}${KEY_SEPARATOR}${unitId}`;

/** Decimal → 去掉无意义尾零的十进制字符串；`-0` 归一成 `0`。 */
export function formatQuantity(value: Prisma.Decimal | string | number | null | undefined): string {
  if (value === null || value === undefined || value === "") return "0";
  let decimal: Prisma.Decimal;
  try {
    decimal = value instanceof Prisma.Decimal ? value : new Prisma.Decimal(value);
  } catch {
    // 脏数据不让整张明细表 500；口径宁可保守地显示 0。
    return "0";
  }
  if (!decimal.isFinite() || decimal.isZero()) return "0";
  const fixed = decimal.toFixed(4);
  const trimmed = fixed.includes(".") ? fixed.replace(/0+$/, "").replace(/\.$/, "") : fixed;
  return trimmed === "-0" ? "0" : trimmed;
}

/** `business_date` 是 `@db.Date`，Prisma 给的是 UTC 零点；切片即可，不按宿主时区换算。 */
export function formatBusinessDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

const byCodeUnit = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/**
 * 组装明细行。
 *
 * 口径：
 *   1. 行集合只来自**已过账的领料 / 补料明细**；采购或入库存在但还没领用的物料不出行；
 *   2. 同一物料多个颜色时，物料主数据本身有颜色维度，颜色不同就是不同行；
 *   3. 同一物料同一天有多张领料/补料单时合并成该日期的一行，领用数量是当天合计；
 *   4. 领用合计是「该订单 + 同物料 + 同颜色」**所有日期**的累计（不是截至当天的滚动累计），
 *      因此在每一行上重复出现；
 *   5. 采购未入库 = 采购数量 − 采购入库量，允许为负（超收）；
 *   6. 库存量取查询时点的物料 + 单位结存，不按订单拆账。
 */
export function buildMaterialIssueOrderDetailRows(sources: MaterialIssueDetailSources): MaterialIssueOrderDetailRow[] {
  const purchaseByKey = new Map<string, Prisma.Decimal>();
  for (const row of sources.purchase) {
    const key = rowKey(row.orderNo, row.materialId, row.unitId);
    const current = purchaseByKey.get(key);
    purchaseByKey.set(key, current ? current.plus(row.quantity) : row.quantity);
  }
  const inboundByKey = new Map<string, Prisma.Decimal>();
  for (const row of sources.inbound) {
    const key = rowKey(row.orderNo, row.materialId, row.unitId);
    const current = inboundByKey.get(key);
    inboundByKey.set(key, current ? current.plus(row.quantity) : row.quantity);
  }
  const stockByKey = new Map<string, Prisma.Decimal>();
  for (const row of sources.stock) {
    const key = stockKey(row.materialId, row.unitId);
    const current = stockByKey.get(key);
    stockByKey.set(key, current ? current.plus(row.quantity) : row.quantity);
  }

  const totalByKey = new Map<string, Prisma.Decimal>();
  type DayGroup = {
    key: string;
    orderNo: string;
    materialId: string;
    unitId: string;
    materialName: string;
    color: string;
    unitName: string;
    date: string;
    quantity: Prisma.Decimal;
  };
  const dayGroups = new Map<string, DayGroup>();

  for (const line of sources.issueLines) {
    const key = rowKey(line.orderNo, line.materialId, line.unitId);
    const date = formatBusinessDate(line.businessDate);
    const currentTotal = totalByKey.get(key);
    totalByKey.set(key, currentTotal ? currentTotal.plus(line.quantity) : line.quantity);

    const groupKey = dateRowKey(key, date);
    const current = dayGroups.get(groupKey);
    if (current) {
      current.quantity = current.quantity.plus(line.quantity);
      continue;
    }
    dayGroups.set(groupKey, {
      key,
      orderNo: line.orderNo,
      materialId: line.materialId,
      unitId: line.unitId,
      materialName: line.materialName,
      color: line.color,
      unitName: line.unitName,
      date,
      quantity: line.quantity
    });
  }

  return [...dayGroups.values()]
    .map((group): MaterialIssueOrderDetailRow => {
      const purchase = purchaseByKey.get(group.key) ?? new Prisma.Decimal(0);
      const inbound = inboundByKey.get(group.key) ?? new Prisma.Decimal(0);
      const pending = purchase.minus(inbound);
      const total = totalByKey.get(group.key) ?? group.quantity;
      const stock = stockByKey.get(stockKey(group.materialId, group.unitId)) ?? new Prisma.Decimal(0);
      return {
        order_no: group.orderNo,
        material_name: group.materialName,
        color: group.color,
        unit: group.unitName,
        purchase_quantity: formatQuantity(purchase),
        inbound_quantity: formatQuantity(inbound),
        pending_inbound_quantity: formatQuantity(pending),
        production_issue_date: group.date,
        issue_quantity: formatQuantity(group.quantity),
        issue_total_quantity: formatQuantity(total),
        stock_quantity: formatQuantity(stock)
      };
    })
    .sort((left, right) => (
      byCodeUnit(left.order_no, right.order_no)
      || byCodeUnit(left.material_name, right.material_name)
      || byCodeUnit(left.color, right.color)
      || byCodeUnit(left.unit, right.unit)
      || byCodeUnit(left.production_issue_date, right.production_issue_date)
    ));
}
