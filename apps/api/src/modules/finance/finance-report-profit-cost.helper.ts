import { Prisma } from "@prisma/client";
import type { PrismaService } from "../../platform/database/prisma.service";
import type { BomMaterialCostService } from "./finance-report-cost.service";
import { localRevenueOf, salesAmountOf, toDecimal } from "./finance-report.domain";
import { financeDayRange } from "./finance-period";
import { allocationPeriodOf, allocationSpansMonths, allocationUnitMatches } from "./overhead-allocation.domain";
import type { OverheadAllocationService } from "./overhead-allocation.service";
import { footnoteLines } from "./finance-report.tables";
import type { FinanceReportFilter } from "./finance-report.types";
import type { CostAccountingSource, SalesGrossProfitSource } from "./finance-report.tables";
import { assertWithinReportLimit, reportStatuses } from "./finance-report-reconciliation.helper";

/** 默认纳入利润表与核算表的销售单状态（draft 未确认，closed 是已交付关闭）。 */
export const SALES_ORDER_STATUSES = ["confirmed", "closed"] as const;

/** 一批销售单的出货事实：行集过滤 + 表尾「部分出货」用。 */
export type ShipmentFacts = {
  /** 已出过货的销售单 id。 */
  shipped: Set<string>;
  /** 销售单 id → 累计出货量（同一个销售单的多张出库单按十进制相加）。 */
  shippedQuantity: Map<string, Prisma.Decimal>;
};

export type ShippedStatusesConfig = {
  shippedOutboundStatuses: readonly string[];
  dispatchedDirectShipmentStatuses: readonly string[];
};

/** 读回这批销售单的出货事实（成品出库单 + 外加工直装柜两个数据源合并）。 */
export async function queryShipmentFacts(
  prisma: PrismaService,
  orders: ReadonlyArray<{ id: string; orderNo: string }>,
  statuses: ShippedStatusesConfig,
): Promise<ShipmentFacts> {
  const shipped = new Set<string>();
  const shippedQuantity = new Map<string, Prisma.Decimal>();
  if (!orders.length) return { shipped, shippedQuantity };
  const [outbounds, directShipments] = await Promise.all([
    prisma.finishedGoodsOutbound.findMany({
      where: {
        salesOrderId: { in: orders.map((order) => order.id) },
        deletedAt: null,
        status: { in: [...statuses.shippedOutboundStatuses] },
      },
      select: { salesOrderId: true, quantity: true },
    }),
    prisma.outsourceDirectShipment.findMany({
      where: {
        orderNo: { in: orders.map((order) => order.orderNo) },
        deletedAt: null,
        status: { in: [...statuses.dispatchedDirectShipmentStatuses] },
      },
      select: { orderNo: true, quantity: true },
    }),
  ]);
  const idByOrderNo = new Map(orders.map((order) => [order.orderNo, order.id]));
  const add = (salesOrderId: string, quantity: Prisma.Decimal) => {
    shipped.add(salesOrderId);
    shippedQuantity.set(salesOrderId, (shippedQuantity.get(salesOrderId) ?? new Prisma.Decimal(0)).plus(quantity));
  };
  for (const row of outbounds) add(row.salesOrderId, row.quantity);
  for (const row of directShipments) {
    const salesOrderId = idByOrderNo.get(row.orderNo);
    if (salesOrderId) add(salesOrderId, row.quantity);
  }
  return { shipped, shippedQuantity };
}

/** 把「订单全集」收窄成「真的出了货的单」，并生成未出货与部分出货的表尾说明。 */
export function resolveShippedScope<
  T extends { id: string; orderNo: string; quantity: Prisma.Decimal; unit?: string | null },
>(orders: readonly T[], facts: ShipmentFacts): { orders: T[]; footnotes: string[] } {
  const included = orders.filter((order) => facts.shipped.has(order.id));
  const excluded = orders.filter((order) => !facts.shipped.has(order.id));
  const partial = included
    .map((order) => ({ order, shippedQuantity: facts.shippedQuantity.get(order.id) }))
    .filter((row): row is { order: T; shippedQuantity: Prisma.Decimal } => Boolean(row.shippedQuantity))
    .filter((row) => row.order.quantity.gt(0) && row.shippedQuantity.lt(row.order.quantity))
    .map(
      (row) =>
        `${row.order.orderNo}（已出 ${row.shippedQuantity.toString()} / 订单 ${row.order.quantity.toString()}${row.order.unit ? ` ${row.order.unit}` : ""}）`,
    );
  return {
    orders: included,
    footnotes: [
      ...footnoteLines(
        "尚未出货的销售单（未计入本表）",
        excluded.map((order) => order.orderNo),
        10,
        3,
        "这些单还没有出货，等出货后会出现在出货月对应的报表里",
      ),
      ...footnoteLines(
        "部分出货的销售单（本表按整单计入）",
        partial,
        10,
        3,
        "这些单只出了一部分，本表按整单数量计入，出货量以出库单为准",
      ),
    ],
  };
}

/** 每个销售单的计件人工合计（人民币），一次 groupBy 取回全部订单避免 N+1。 */
export async function queryLaborByOrder(
  prisma: PrismaService,
  orderNos: readonly string[],
  period: { gte?: Date; lte?: Date } | null,
): Promise<Map<string, Prisma.Decimal>> {
  const totals = new Map<string, Prisma.Decimal>();
  if (!orderNos.length) return totals;
  const grouped = await prisma.employeeDailyReport.groupBy({
    by: ["orderNo"],
    where: {
      deletedAt: null,
      orderNo: { in: [...orderNos] },
      ...(period ? { reportDate: period } : {}),
    },
    _sum: { calculatedAmount: true },
  });
  for (const row of grouped) {
    totals.set(row.orderNo, row._sum.calculatedAmount ?? new Prisma.Decimal(0));
  }
  return totals;
}

/** 销售利润报表(毛利)取数：一个已出货销售单一行，成本 = BOM 原料成本。 */
export async function querySalesGrossProfit(
  deps: { prisma: PrismaService; cost: BomMaterialCostService },
  filter: FinanceReportFilter,
  shippedStatuses: ShippedStatusesConfig,
  maxRows: number,
): Promise<{ rows: SalesGrossProfitSource[]; footnotes: string[] }> {
  const period = financeDayRange(filter.from, filter.to);
  const orders = await deps.prisma.salesOrder.findMany({
    where: {
      deletedAt: null,
      status: { in: reportStatuses(SALES_ORDER_STATUSES, filter.includeDraft) },
      ...(filter.customerId ? { customerId: filter.customerId } : {}),
      ...(filter.orderNo ? { orderNo: filter.orderNo } : {}),
      ...(filter.currency ? { currency: filter.currency } : {}),
      ...(period ? { orderDate: period } : {}),
    },
    select: {
      id: true,
      orderNo: true,
      orderDate: true,
      currency: true,
      quantity: true,
      unit: true,
      totalAmount: true,
      receivableAmount: true,
      localCurrencyAmount: true,
      customer: { select: { name: true } },
    },
    orderBy: [{ orderDate: "asc" }, { orderNo: "asc" }],
  });
  assertWithinReportLimit(orders.length, maxRows);

  const scope = resolveShippedScope(orders, await queryShipmentFacts(deps.prisma, orders, shippedStatuses));
  const shipped = scope.orders;
  const costs = await deps.cost.materialCosts(
    shipped.map((order) => ({ salesOrderId: order.id, quantity: order.quantity })),
  );
  const rows: SalesGrossProfitSource[] = shipped.map((order) => ({
    date: order.orderDate,
    orderNo: order.orderNo,
    customerName: order.customer?.name ?? null,
    currency: order.currency,
    salesAmount: salesAmountOf(order),
    costAmount: costs.get(order.id)?.cost ?? new Prisma.Decimal(0),
    order: {
      currency: order.currency,
      totalAmount: order.totalAmount,
      receivableAmount: order.receivableAmount,
      localCurrencyAmount: order.localCurrencyAmount,
    },
  }));

  const missing = new Map<string, string>();
  for (const order of shipped) {
    for (const item of costs.get(order.id)?.missingPrice ?? []) {
      missing.set(
        `${item.materialCode}|${item.materialName}`,
        item.materialCode ? `${item.materialCode} ${item.materialName}` : item.materialName,
      );
    }
  }
  const footnotes = [
    ...scope.footnotes,
    ...footnoteLines("缺采购价物料（成本按 0 计入，毛利偏高）", [...missing.values()]),
    ...replenishmentFootnotes(shipped, costs),
    ...footnoteLines(
      "没有 BOM 或 BOM 无明细的销售单（成本按 0 计入，毛利偏高）",
      shipped.filter((order) => !costs.get(order.id)?.hasBom).map((order) => order.orderNo),
    ),
  ];
  return { rows, footnotes };
}

/** 哪些单的成本里含补料、各多少：成本比 BOM 高出的部分要在表上说得清来历。 */
function replenishmentFootnotes(
  orders: ReadonlyArray<{ id: string; orderNo: string }>,
  costs: Awaited<ReturnType<BomMaterialCostService["materialCosts"]>>,
): string[] {
  return footnoteLines(
    "含补料采购金额的销售单（已计入成本；若补料用量又改进了 BOM，会重复计算）",
    orders.flatMap((order) =>
      (costs.get(order.id)?.replenishment ?? []).map((item) => `${order.orderNo} ${item.currency} ${item.amount.toFixed(2)}`),
    ),
  );
}

/** 核算表取数：一个已出货销售单一行，费用 = 原材料（BOM）+ 计件人工（日报）+ 月度管理费分摊。 */
export async function queryCostAccounting(
  deps: { prisma: PrismaService; cost: BomMaterialCostService; overhead: OverheadAllocationService },
  filter: FinanceReportFilter,
  shippedStatuses: ShippedStatusesConfig,
  maxRows: number,
): Promise<{ rows: CostAccountingSource[]; footnotes: string[] }> {
  const period = financeDayRange(filter.from, filter.to);
  const orders = await deps.prisma.salesOrder.findMany({
    where: {
      deletedAt: null,
      status: { in: reportStatuses(SALES_ORDER_STATUSES, filter.includeDraft) },
      ...(filter.customerId ? { customerId: filter.customerId } : {}),
      ...(filter.orderNo ? { orderNo: filter.orderNo } : {}),
      ...(filter.currency ? { currency: filter.currency } : {}),
      ...(period ? { orderDate: period } : {}),
    },
    select: {
      id: true,
      orderNo: true,
      orderDate: true,
      currency: true,
      quantity: true,
      unit: true,
      productSpec: true,
      totalAmount: true,
      receivableAmount: true,
      localCurrencyAmount: true,
      customer: { select: { name: true } },
    },
    orderBy: [{ orderDate: "asc" }, { orderNo: "asc" }],
  });
  assertWithinReportLimit(orders.length, maxRows);

  const scope = resolveShippedScope(orders, await queryShipmentFacts(deps.prisma, orders, shippedStatuses));
  const shipped = scope.orders;

  const costs = await deps.cost.materialCosts(
    shipped.map((order) => ({ salesOrderId: order.id, quantity: order.quantity })),
  );
  const labor = await queryLaborByOrder(
    deps.prisma,
    shipped.map((order) => order.orderNo),
    period,
  );

  const allocationPeriod = allocationPeriodOf(filter.from, filter.to);
  const allocation = allocationPeriod ? await deps.overhead.resolved(allocationPeriod) : null;
  const overheadUnit = allocation?.unit ?? null;
  const overheadRate = toDecimal(allocation?.rate);

  const rows: CostAccountingSource[] = shipped.map((order) => ({
    date: order.orderDate,
    orderNo: order.orderNo,
    customerName: order.customer?.name ?? null,
    productSpecification: order.productSpec,
    quantity: order.quantity,
    unit: order.unit,
    materialAmount: costs.get(order.id)?.cost ?? new Prisma.Decimal(0),
    laborAmount: labor.get(order.orderNo) ?? new Prisma.Decimal(0),
    overheadUnit,
    overheadRate,
    order: {
      currency: order.currency,
      totalAmount: order.totalAmount,
      receivableAmount: order.receivableAmount,
      localCurrencyAmount: order.localCurrencyAmount,
    },
  }));

  const missingRevenue = shipped
    .filter(
      (order) =>
        !localRevenueOf({
          currency: order.currency,
          totalAmount: order.totalAmount,
          receivableAmount: order.receivableAmount,
          localCurrencyAmount: order.localCurrencyAmount,
        }),
    )
    .map((order) => order.orderNo);
  const missing = new Map<string, string>();
  for (const order of shipped) {
    for (const item of costs.get(order.id)?.missingPrice ?? []) {
      missing.set(
        `${item.materialCode}|${item.materialName}`,
        item.materialCode ? `${item.materialCode} ${item.materialName}` : item.materialName,
      );
    }
  }
  const mismatched = overheadUnit
    ? shipped.filter((order) => !allocationUnitMatches(order.unit, overheadUnit)).map((order) => order.orderNo)
    : [];

  const overheadNotes: string[] = [];
  if (!allocationPeriod) {
    overheadNotes.push("未指定期间，无法取月度管理费率（管理费按月登记）：分摊单位与管理费三列在本表里全部留空。");
  } else {
    if (allocationSpansMonths(filter.from, filter.to)) {
      overheadNotes.push(
        `筛选区间跨月，管理费费率取起始月 ${allocationPeriod} 的登记值（管理费按月登记，一个区间只能用一个月费率）。`,
      );
    }
    if (!allocation?.record) {
      overheadNotes.push(
        `${allocationPeriod} 没有登记管理费：分摊单位与管理费三列留空，可在「财务报表 → 核算表」页面登记后重出本表。`,
      );
    } else if (!overheadRate) {
      overheadNotes.push(
        `${allocationPeriod} 的管理费率算不出来（分摊数量为 0）：该月的自动汇总分摊数量是 ${allocation.auto_quantity ?? "0"}，可在页面上人工覆盖分摊数量（例如填本月实际生产数量）后重出本表。`,
      );
    }
  }

  const footnotes = [
    ...scope.footnotes,
    "本表金额列一律为人民币本位币口径（老表没有币种列）：收入金额取销售单上的本币金额，外币订单没有本币金额时该行收入与利润留空。",
    ...footnoteLines("本币收入缺失的订单（收入金额与利润留空）", missingRevenue),
    ...footnoteLines("缺采购价物料（成本按 0 计入，毛利偏高）", [...missing.values()]),
    ...replenishmentFootnotes(shipped, costs),
    ...footnoteLines(
      "没有 BOM 或 BOM 无明细的销售单（成本按 0 计入，毛利偏高）",
      shipped.filter((order) => !costs.get(order.id)?.hasBom).map((order) => order.orderNo),
    ),
    ...overheadNotes,
    ...footnoteLines("订单单位与分摊单位不一致的订单（管理费三列留空）", mismatched),
  ];
  return { rows, footnotes };
}
