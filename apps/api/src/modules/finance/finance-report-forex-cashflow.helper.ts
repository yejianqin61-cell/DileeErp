import { Prisma } from "@prisma/client";
import type { PrismaService } from "../../platform/database/prisma.service";
import { compareAccountingSubjects } from "./accounting-subject-catalog";
import { cashFlowBusinessSubject, cashFlowSubjectWhere } from "./cash-flow.domain";
import { LOCAL_CURRENCY } from "./finance-report.domain";
import { financeDayRange } from "./finance-period";
import {
  compareText,
  forexOutstanding,
  forexUnattributedFootnotes,
  lastDate,
  sumDecimals,
} from "./finance-report-forex.tables";
import type { FinanceReportFilter } from "./finance-report.types";
import type { CashFlowDetailSource, CashFlowSummaryAmount } from "./finance-report.tables";
import type {
  ForexOutbound,
  ForexReceiptEntry,
  ForexReceiptRow,
  ForexUnattributed,
  ForexUnattributedReason,
} from "./finance-report-forex.tables";
import { assertWithinReportLimit } from "./finance-report-reconciliation.helper";

/** 外汇一览表的归属输入（一次性读回来的三张表 + 两个派生索引）。 */
export type ForexAttributionInputs = {
  sourcesById: Map<string, { id: string; orderNo: string; customerId: string; currency: string }>;
  reconciliationsById: Map<string, { id: string; orderNo: string | null; customerId: string }>;
  sourcesByOrder: Map<string, ForexOutbound[]>;
  sourcesByIdAll: Map<string, string>;
  orderCustomer: Map<string, string>;
  orderNos: string[];
};

/** 日期是否落在期间内。没给期间 = 全都算落在期间内。 */
export function withinPeriod(date: Date, period: { gte?: Date; lte?: Date } | null): boolean {
  if (!period) return true;
  if (period.gte && date.valueOf() < period.gte.valueOf()) return false;
  if (period.lte && date.valueOf() > period.lte.valueOf()) return false;
  return true;
}

/** 收入流水（`posted` + 收入方向），按期间与可选的「订单 / 应收来源」范围收窄。 */
export async function queryForexEntries(
  prisma: PrismaService,
  filter: FinanceReportFilter,
  range: { gte?: Date; lte?: Date } | undefined,
  scope?: { orderNos: string[]; sourceIds: string[] },
) {
  if (scope && !scope.orderNos.length && !scope.sourceIds.length) {
    return [];
  }
  const orderNos = scope?.orderNos ?? [];
  const sourceIds = scope?.sourceIds ?? [];
  return prisma.cashFlowEntry.findMany({
    where: {
      deletedAt: null,
      status: "posted",
      direction: "income",
      ...(filter.currency ? { currency: filter.currency } : {}),
      ...(range?.gte || range?.lte
        ? { entryDate: { ...(range.gte ? { gte: range.gte } : {}), ...(range.lte ? { lte: range.lte } : {}) } }
        : {}),
      ...(orderNos.length || sourceIds.length
        ? {
            OR: [
              ...(orderNos.length ? [{ orderNo: { in: orderNos } }] : []),
              ...(sourceIds.length ? [{ sourceType: "receivable_source", sourceId: { in: sourceIds } }] : []),
            ],
          }
        : {}),
    },
    select: {
      id: true,
      entryNo: true,
      entryDate: true,
      amount: true,
      currency: true,
      paymentNature: true,
      orderNo: true,
      sourceType: true,
      sourceId: true,
    },
    orderBy: [{ entryDate: "asc" }, { createdAt: "asc" }],
  });
}

/** 归属所需的三张表：应收来源（→ 出库/客户/订单）、对账单（→ 客户/订单）、销售订单（→ 数量/客户）。 */
export async function queryForexAttributionInputs(
  prisma: PrismaService,
  entries: readonly Omit<ForexReceiptEntry, "inPeriod">[],
): Promise<ForexAttributionInputs> {
  const linkedSourceIds = [
    ...new Set(
      entries
        .filter((entry) => entry.sourceType === "receivable_source" && entry.sourceId)
        .map((entry) => entry.sourceId as string),
    ),
  ];
  const reconciliationIds = [
    ...new Set(
      entries
        .filter((entry) => entry.sourceType === "receivable_reconciliation" && entry.sourceId)
        .map((entry) => entry.sourceId as string),
    ),
  ];
  const [sources, reconciliations] = await Promise.all([
    linkedSourceIds.length
      ? prisma.receivableSource.findMany({
          where: { id: { in: linkedSourceIds } },
          select: { id: true, orderNo: true, customerId: true, currency: true },
        })
      : Promise.resolve([] as Array<{ id: string; orderNo: string; customerId: string; currency: string }>),
    reconciliationIds.length
      ? prisma.receivableReconciliation.findMany({
          where: { id: { in: reconciliationIds } },
          select: { id: true, orderNo: true, customerId: true },
        })
      : Promise.resolve([] as Array<{ id: string; orderNo: string | null; customerId: string }>),
  ]);
  const sourcesById = new Map(sources.map((row) => [row.id, row]));
  const reconciliationsById = new Map(reconciliations.map((row) => [row.id, row]));

  const orderNoSet = new Set<string>();
  for (const entry of entries) {
    if (entry.orderNo) orderNoSet.add(entry.orderNo);
    const source = entry.sourceId ? sourcesById.get(entry.sourceId) : undefined;
    if (source?.orderNo) orderNoSet.add(source.orderNo);
    const reconciliation = entry.sourceId ? reconciliationsById.get(entry.sourceId) : undefined;
    if (reconciliation?.orderNo) orderNoSet.add(reconciliation.orderNo);
  }
  const orderNos = [...orderNoSet];

  const [sourcesOfOrders, orders] = await Promise.all([
    orderNos.length
      ? prisma.receivableSource.findMany({
          where: { orderNo: { in: orderNos }, deletedAt: null, status: { not: "cancelled" } },
          select: {
            id: true,
            outboundId: true,
            orderNo: true,
            currency: true,
            amount: true,
            unitPrice: true,
            unit: true,
            remark: true,
            customer: { select: { id: true, name: true } },
            outbound: { select: { outboundNo: true, shipmentDate: true, quantity: true } },
            salesOrder: { select: { quantity: true, customerId: true } },
          },
        })
      : Promise.resolve([]),
    orderNos.length
      ? prisma.salesOrder.findMany({
          where: { orderNo: { in: orderNos }, deletedAt: null },
          select: { orderNo: true, customerId: true },
        })
      : Promise.resolve([]),
  ]);

  const sourcesByOrder = new Map<string, ForexOutbound[]>();
  const sourcesByIdAll = new Map<string, string>();
  for (const row of sourcesOfOrders) {
    const outbound: ForexOutbound = {
      outboundId: row.outboundId,
      outboundNo: row.outbound?.outboundNo ?? row.outboundId,
      orderNo: row.orderNo,
      customerId: row.customer?.id ?? null,
      customerName: row.customer?.name ?? "（客户已删除）",
      currency: row.currency,
      amount: row.amount,
      unitPrice: row.unitPrice,
      unit: row.unit,
      quantity: row.outbound?.quantity ?? null,
      shipmentDate: row.outbound?.shipmentDate ?? null,
      orderQuantity: row.salesOrder?.quantity ?? null,
      remark: row.remark,
    };
    const list = sourcesByOrder.get(row.orderNo) ?? [];
    list.push(outbound);
    sourcesByOrder.set(row.orderNo, list);
    sourcesByIdAll.set(row.id, row.outboundId);
    if (!sourcesById.has(row.id)) {
      sourcesById.set(row.id, {
        id: row.id,
        orderNo: row.orderNo,
        customerId: row.customer?.id ?? row.salesOrder?.customerId ?? "",
        currency: row.currency,
      });
    }
  }
  for (const list of sourcesByOrder.values()) {
    list.sort(
      (left, right) =>
        (left.shipmentDate?.valueOf() ?? Number.MAX_SAFE_INTEGER) -
          (right.shipmentDate?.valueOf() ?? Number.MAX_SAFE_INTEGER) || compareText(left.outboundNo, right.outboundNo),
    );
  }
  return {
    sourcesById,
    reconciliationsById,
    sourcesByOrder,
    sourcesByIdAll,
    orderCustomer: new Map(orders.map((row) => [row.orderNo, row.customerId])),
    orderNos,
  };
}

/** 把一条收款挂到一次出库上（并在归属解出后统一施加客户/订单号过滤）。 */
export function attributeForexEntry(
  entry: ForexReceiptEntry,
  linked: ForexAttributionInputs,
  filter: FinanceReportFilter,
):
  | { kind: "attributed"; outbound: ForexOutbound }
  | { kind: "unattributed"; reason: ForexUnattributedReason; orderNo: string | null }
  | { kind: "excluded" } {
  const source =
    entry.sourceType === "receivable_source" && entry.sourceId ? linked.sourcesById.get(entry.sourceId) : undefined;
  const reconciliation =
    entry.sourceType === "receivable_reconciliation" && entry.sourceId
      ? linked.reconciliationsById.get(entry.sourceId)
      : undefined;
  const orderNo = entry.orderNo ?? source?.orderNo ?? reconciliation?.orderNo ?? null;
  const customerId =
    source?.customerId ?? reconciliation?.customerId ?? (orderNo ? linked.orderCustomer.get(orderNo) ?? null : null);
  if (filter.orderNo && orderNo !== filter.orderNo) return { kind: "excluded" };
  if (filter.customerId && customerId !== filter.customerId) return { kind: "excluded" };

  if (entry.sourceType === "receivable_reconciliation") {
    return { kind: "unattributed", reason: "reconciliation", orderNo };
  }
  if (!orderNo) return { kind: "unattributed", reason: "no_order", orderNo: null };
  const candidates = linked.sourcesByOrder.get(orderNo) ?? [];
  if (!candidates.length) return { kind: "unattributed", reason: "no_outbound", orderNo };
  if (source) {
    const target = linked.sourcesByIdAll.get(source.id);
    const outbound = candidates.find((candidate) => candidate.outboundId === target);
    if (!outbound) return { kind: "unattributed", reason: "no_outbound", orderNo };
    if (outbound.currency !== entry.currency) return { kind: "unattributed", reason: "currency_mismatch", orderNo };
    return { kind: "attributed", outbound };
  }
  const outbound = candidates.find((candidate) => candidate.currency === entry.currency);
  if (!outbound) return { kind: "unattributed", reason: "currency_mismatch", orderNo };
  return { kind: "attributed", outbound };
}

/** 外汇一览表取数：一行 = 一次成品出库，列的是本次出库应收与归属到它的收款。 */
export async function queryForexReceipts(
  prisma: PrismaService,
  filter: FinanceReportFilter,
  maxRows: number,
): Promise<{ rows: ForexReceiptRow[]; footnotes: string[] }> {
  const period = financeDayRange(filter.from, filter.to);

  const seed = await queryForexEntries(prisma, filter, period ?? undefined);
  if (!seed.length) return { rows: [], footnotes: [] };

  const linked = await queryForexAttributionInputs(prisma, seed);
  const scoped = await queryForexEntries(prisma, filter, period ? { lte: period.lte } : undefined, {
    orderNos: linked.orderNos,
    sourceIds: [...linked.sourcesByIdAll.keys()],
  });
  const seen = new Set(scoped.map((entry) => entry.id));
  const candidates = [...scoped, ...seed.filter((entry) => !seen.has(entry.id))];
  assertWithinReportLimit(candidates.length, maxRows);

  const buckets: Record<ForexUnattributedReason, ForexUnattributed[]> = {
    reconciliation: [],
    no_outbound: [],
    no_order: [],
    currency_mismatch: [],
  };
  const byOutbound = new Map<string, { outbound: ForexOutbound; receipts: ForexReceiptEntry[] }>();

  for (const raw of candidates) {
    const entry: ForexReceiptEntry = { ...raw, inPeriod: withinPeriod(raw.entryDate, period) };
    const target = attributeForexEntry(entry, linked, filter);
    if (target.kind === "excluded") continue;
    if (target.kind === "unattributed") {
      if (entry.inPeriod) {
        buckets[target.reason].push({
          entryNo: entry.entryNo,
          entryDate: entry.entryDate,
          amount: entry.amount,
          currency: entry.currency,
          orderNo: target.orderNo,
        });
      }
      continue;
    }
    const current = byOutbound.get(target.outbound.outboundId) ?? { outbound: target.outbound, receipts: [] };
    current.receipts.push(entry);
    byOutbound.set(target.outbound.outboundId, current);
  }

  const rows: ForexReceiptRow[] = [];
  for (const { outbound, receipts } of byOutbound.values()) {
    const within = receipts.filter((receipt) => receipt.inPeriod);
    if (!within.length) continue;
    const deposit = within.filter((receipt) => receipt.paymentNature === "deposit");
    const balance = within.filter(
      (receipt) => receipt.paymentNature === "balance" || receipt.paymentNature === "final",
    );
    const other = within.filter(
      (receipt) =>
        receipt.paymentNature !== "deposit" &&
        receipt.paymentNature !== "balance" &&
        receipt.paymentNature !== "final",
    );
    const receivedToDate = sumDecimals(receipts.map((receipt) => receipt.amount));
    rows.push({
      customerName: outbound.customerName,
      currency: outbound.currency,
      orderNo: outbound.orderNo,
      orderQuantity: outbound.orderQuantity,
      shipmentDate: outbound.shipmentDate,
      outboundNo: outbound.outboundNo,
      quantity: outbound.quantity,
      unit: outbound.unit,
      unitPrice: outbound.unitPrice,
      amount: outbound.amount,
      depositDate: lastDate(deposit.map((receipt) => receipt.entryDate)),
      depositAmount: sumDecimals(deposit.map((receipt) => receipt.amount)),
      balanceDate: lastDate(balance.map((receipt) => receipt.entryDate)),
      balanceAmount: sumDecimals(balance.map((receipt) => receipt.amount)),
      otherAmount: sumDecimals(other.map((receipt) => receipt.amount)),
      receivedAmount: sumDecimals(within.map((receipt) => receipt.amount)),
      receivedToDate,
      outstanding: forexOutstanding(outbound.amount, receivedToDate),
      remark: outbound.remark,
    });
  }

  assertWithinReportLimit(rows.length, maxRows);
  rows.sort(
    (left, right) =>
      compareText(left.customerName, right.customerName) ||
      (left.shipmentDate?.valueOf() ?? 0) - (right.shipmentDate?.valueOf() ?? 0) ||
      compareText(left.outboundNo, right.outboundNo),
  );

  return { rows, footnotes: forexUnattributedFootnotes(buckets) };
}

/** 收支流水的统一取数（明细与汇总共用同一套筛选，避免两张表口径分叉）。 */
export async function queryCashFlowRows(prisma: PrismaService, filter: FinanceReportFilter) {
  const period = financeDayRange(filter.from, filter.to);
  return prisma.cashFlowEntry.findMany({
    where: {
      deletedAt: null,
      status: "posted",
      ...(filter.subjectId || filter.category
        ? cashFlowSubjectWhere({ subjectId: filter.subjectId, category: filter.category })
        : {}),
      ...(filter.currency ? { currency: filter.currency } : {}),
      ...(filter.direction ? { direction: filter.direction } : {}),
      ...(period ? { entryDate: period } : {}),
    },
    include: {
      settlementAccount: { select: { label: true } },
      subject: { select: { id: true, category: true, name: true } },
      categorySubject: { select: { id: true, category: true, name: true } },
      bank: { select: { bankName: true, accountNumber: true } },
    },
    orderBy: [{ entryDate: "asc" }, { createdAt: "asc" }],
  });
}

/** 收支明细表取数（一行一条流水，`status = posted` 才计入）。 */
export async function queryCashFlowDetail(
  prisma: PrismaService,
  filter: FinanceReportFilter,
  maxRows: number,
): Promise<CashFlowDetailSource[]> {
  const rows = await queryCashFlowRows(prisma, filter);
  assertWithinReportLimit(rows.length, maxRows);
  return rows.map((row) => {
    const business = cashFlowBusinessSubject(row);
    const contra =
      row.categorySubject && row.subject && row.categorySubject.id !== row.subject.id ? row.subject.name : null;
    return {
      date: row.entryDate,
      counterpartyName: row.counterpartyName,
      currency: row.currency,
      direction: row.direction,
      amount: row.amount,
      category: business?.category ?? null,
      subjectName: business?.name ?? null,
      contraSubjectName: contra,
      bankLabel: row.bank ? `${row.bank.bankName}${row.bank.accountNumber}` : null,
      settlementMethod: row.settlementMethod,
      settlementAccountLabel: row.settlementAccount?.label ?? null,
    };
  });
}

/** 收支汇总表取数：按业务科目（分类 × 科目 × 币种）聚合，合并启用科目与本期出现过的已停用科目。 */
export async function queryCashFlowSummary(
  prisma: PrismaService,
  filter: FinanceReportFilter,
): Promise<{
  items: Array<{ id: string; category: string; name: string }>;
  amounts: CashFlowSummaryAmount[];
  currencies: string[];
}> {
  const rows = await queryCashFlowRows(prisma, filter);
  const enabled = await prisma.accountingSubject.findMany({
    where: { deletedAt: null, isActive: true },
    select: { id: true, category: true, name: true, sortOrder: true },
  });
  const known = new Set(enabled.map((row) => row.id));
  const businessIds = rows
    .map((row) => row.categorySubjectId ?? row.subjectId)
    .filter((id): id is string => Boolean(id));
  const retiredIds = [...new Set(businessIds.filter((id) => !known.has(id)))];
  const retired = retiredIds.length
    ? await prisma.accountingSubject.findMany({
        where: { id: { in: retiredIds } },
        select: { id: true, category: true, name: true, sortOrder: true },
      })
    : [];
  const ordered = [
    ...enabled.map((row) => ({ ...row, retired: false })),
    ...retired.map((row) => ({ ...row, retired: true })),
  ].sort(compareAccountingSubjects);
  const items: Array<{ id: string; category: string; name: string }> = ordered.map((row) => ({
    id: row.id,
    category: row.category,
    name: row.retired ? `${row.name}（已停用）` : row.name,
  }));

  const grouped = new Map<string, CashFlowSummaryAmount>();
  for (const row of rows) {
    const businessId = row.categorySubjectId ?? row.subjectId;
    if (!businessId) continue;
    const key = `${businessId}|${row.currency}`;
    const current = grouped.get(key) ?? {
      subjectId: businessId,
      currency: row.currency,
      income: new Prisma.Decimal(0),
      expense: new Prisma.Decimal(0),
    };
    if (row.direction === "income") current.income = current.income.plus(row.amount);
    else current.expense = current.expense.plus(row.amount);
    grouped.set(key, current);
  }
  const currencies = [...new Set(rows.map((row) => row.currency))].sort();
  return {
    items,
    amounts: [...grouped.values()],
    currencies: currencies.length ? currencies : [LOCAL_CURRENCY],
  };
}
