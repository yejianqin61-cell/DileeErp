import { Prisma } from "@prisma/client";
import type { AuditService } from "../../platform/audit/audit.service";
import type { CurrentUser } from "../../platform/auth/auth.service";
import type { PrismaService } from "../../platform/database/prisma.service";
import { matchesLedgerFilter, type LedgerFilter } from "./ledger-filter";
import { coveringPayableReconciliation } from "./supplier-payable.domain";
import {
  accrualStatusOf,
  ledgerSubjectName,
  parsePayableTaxRate,
  payableInvoiceAmounts,
  payableNotFound,
  type AccrualStatus,
} from "./supplier-payable-invoice.helper";
import { SOURCE_PAYABLE } from "./voucher.service";

export async function accrualStatusBySource(
  prisma: PrismaService,
  ids: readonly string[],
): Promise<Map<string, AccrualStatus>> {
  const unique = [...new Set(ids.filter(Boolean))];
  const status = new Map<string, AccrualStatus>();
  if (!unique.length) return status;
  const rows = await prisma.voucher.findMany({
    where: { sourceType: SOURCE_PAYABLE, sourceId: { in: unique }, deletedAt: null },
    select: { sourceId: true, status: true },
  });
  const statuses = new Map<string, string[]>();
  for (const row of rows) {
    if (!row.sourceId) continue;
    const list = statuses.get(row.sourceId) ?? [];
    list.push(row.status);
    statuses.set(row.sourceId, list);
  }
  for (const id of unique) status.set(id, accrualStatusOf(statuses.get(id) ?? []));
  return status;
}

export async function listSupplierPayables(
  prisma: PrismaService,
  orderNo?: string,
  supplierId?: string,
  status?: string,
  filter: LedgerFilter = {},
) {
  const rows = await prisma.supplierPayableEntry.findMany({
    where: {
      deletedAt: null,
      ...(orderNo ? { orderNo } : {}),
      ...(supplierId ? { supplierId } : {}),
      ...(status ? { status } : {}),
    },
    include: {
      supplier: { select: { id: true, name: true, supplierCode: true } },
      subject: { select: { category: true, name: true } },
      allocations: {
        where: { deletedAt: null },
        include: { payment: { select: { status: true } } },
      },
      payableSource: {
        include: {
          purchaseReceipt: { select: { receiptNo: true, extensionData: true } },
          rawMaterialInbound: { select: { inboundNo: true } },
          purchaseOrder: { select: { purchaseOrderNo: true } },
          purchaseOrderItem: {
            select: {
              materialSnapshot: true,
              material: {
                select: {
                  materialCode: true,
                  name: true,
                  specificationModel: true,
                  color: true,
                },
              },
              unit: { select: { name: true } },
            },
          },
        },
      },
      outsourcePayableSource: {
        include: {
          outsourceReceipt: { select: { id: true } },
          purchaseOrder: { select: { purchaseOrderNo: true } },
          logisticsBatch: {
            select: {
              material: {
                select: {
                  materialCode: true,
                  name: true,
                  specificationModel: true,
                  color: true,
                },
              },
              unit: { select: { name: true } },
            },
          },
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });
  const accrualStatuses = await accrualStatusBySource(
    prisma,
    rows.map((row) => row.id),
  );
  const supplierIds = [...new Set(rows.map((row) => row.supplierId))];
  const scopes = supplierIds.length
    ? await prisma.supplierPayableReconciliation.findMany({
        where: { deletedAt: null, supplierId: { in: supplierIds } },
        select: {
          id: true,
          reconciliationNo: true,
          status: true,
          supplierId: true,
          currency: true,
          orderNo: true,
          purchaseOrderId: true,
          periodStart: true,
          periodEnd: true,
          subjectId: true,
        },
        orderBy: { createdAt: "desc" },
      })
    : [];
  const coverageSubjectIds = [
    ...new Set(scopes.map((row) => row.subjectId).filter((id): id is string => Boolean(id))),
  ];
  const coverageSubjects = coverageSubjectIds.length
    ? await prisma.accountingSubject.findMany({
        where: { id: { in: coverageSubjectIds } },
        select: { id: true, category: true, name: true },
      })
    : [];
  const coverageSubjectById = new Map(coverageSubjects.map((row) => [row.id, row]));
  const mapped = rows.map((row) => {
    const receiptData = row.payableSource?.purchaseReceipt?.extensionData as
      | { batch_sequence?: number }
      | null
      | undefined;
    const item = row.payableSource?.purchaseOrderItem;
    const material =
      item?.material ?? row.outsourcePayableSource?.logisticsBatch?.material ?? null;
    const snapshot =
      (item?.materialSnapshot as { name?: string } | null | undefined)?.name ?? null;
    const paid = row.allocations
      .filter(
        (allocation) =>
          allocation.status === "active" && allocation.payment?.status === "posted",
      )
      .reduce((sum, allocation) => sum.plus(allocation.amount), new Prisma.Decimal(0));
    const outstanding = row.amount.minus(paid);
    const covering = coveringPayableReconciliation(row, scopes);
    return {
      ...row,
      source_no:
        row.payableSource?.rawMaterialInbound?.inboundNo ??
        row.payableSource?.purchaseReceipt?.receiptNo ??
        row.outsourcePayableSource?.outsourceReceipt?.id ??
        row.sourceNoSnapshot,
      subject_name: ledgerSubjectName(
        row.subject,
        covering?.subjectId ? coverageSubjectById.get(covering.subjectId) : undefined,
        row.sourceType,
      ),
      purchase_order_no:
        row.payableSource?.purchaseOrder?.purchaseOrderNo ??
        row.outsourcePayableSource?.purchaseOrder?.purchaseOrderNo ??
        null,
      batch_sequence: receiptData?.batch_sequence ?? null,
      material_name: material?.name ?? snapshot,
      material_code: material?.materialCode ?? null,
      material_specification: material?.specificationModel ?? null,
      material_color: material?.color ?? null,
      unit_name:
        item?.unit?.name ?? row.outsourcePayableSource?.logisticsBatch?.unit?.name ?? null,
      supplier_name: row.supplier?.name ?? null,
      supplier_code: row.supplier?.supplierCode ?? null,
      paid_amount: paid.toFixed(4),
      outstanding_amount: outstanding.toFixed(4),
      invoice_type: row.invoiceType ?? null,
      tax_rate:
        row.invoiceType && row.invoiceType.trim().toLowerCase() !== "special"
          ? null
          : (parsePayableTaxRate(row.taxRate).value?.toFixed(4) ?? null),
      ...payableInvoiceAmounts(row.amount, row.invoiceType, row.taxRate),
      accrual_status: accrualStatuses.get(row.id) ?? "none",
      reconciliation: covering
        ? {
            id: covering.id,
            reconciliation_no: covering.reconciliationNo,
            status: covering.status,
            period_start: covering.periodStart,
            period_end: covering.periodEnd,
          }
        : null,
    };
  });
  return mapped.filter((row) =>
    matchesLedgerFilter(
      {
        status: row.status,
        date: row.confirmationDate,
        search: [
          row.payableNo,
          row.orderNo,
          row.supplier_name,
          row.material_name,
          row.material_code,
          row.purchase_order_no,
          row.source_no,
          row.sourceNoSnapshot,
          row.subject_name,
        ],
      },
      filter,
    ),
  );
}

export async function getSupplierPayableDetail(prisma: PrismaService, id: string) {
  const row = await prisma.supplierPayableEntry.findFirst({
    where: { id, deletedAt: null },
    include: {
      allocations: { where: { deletedAt: null }, include: { payment: true } },
      payableSource: true,
      outsourcePayableSource: true,
    },
  });
  if (!row) throw payableNotFound("SUPPLIER_PAYABLE_NOT_FOUND", "应付确认不存在");
  const accrualStatuses = await accrualStatusBySource(prisma, [id]);
  return {
    ...row,
    invoice_type: row.invoiceType ?? null,
    tax_rate:
      row.invoiceType && row.invoiceType.trim().toLowerCase() !== "special"
        ? null
        : (parsePayableTaxRate(row.taxRate).value?.toFixed(4) ?? null),
    ...payableInvoiceAmounts(row.amount, row.invoiceType, row.taxRate),
    accrual_status: accrualStatuses.get(id) ?? "none",
  };
}

export async function computePayableAllocationBalance(
  client: PrismaService | Prisma.TransactionClient,
  id: string,
) {
  const entry = await client.supplierPayableEntry.findFirst({ where: { id, deletedAt: null } });
  if (!entry) throw payableNotFound("SUPPLIER_PAYABLE_NOT_FOUND", "应付确认不存在");
  const result = await client.supplierPaymentAllocation.aggregate({
    where: {
      payableEntryId: id,
      deletedAt: null,
      status: "active",
      payment: { status: "posted" },
    },
    _sum: { amount: true },
  });
  const allocated = new Prisma.Decimal(result._sum.amount ?? 0);
  return { entry, allocated, available: entry.amount.minus(allocated) };
}

export async function refreshPayableAllocationStatus(
  client: Prisma.TransactionClient,
  audit: AuditService,
  id: string,
  user: CurrentUser,
) {
  const { entry, available } = await computePayableAllocationBalance(client, id);
  if (["reversed", "voided"].includes(entry.status)) return entry;
  const next = available.eq(0)
    ? "paid"
    : available.lt(entry.amount)
      ? "partially_paid"
      : "confirmed";
  return client.supplierPayableEntry.update({
    where: { id },
    data: { status: next, ...audit.update(user) },
  });
}

export async function summarizeOrderPayables(prisma: PrismaService, orderNo: string) {
  const entries = await prisma.supplierPayableEntry.findMany({
    where: { orderNo, deletedAt: null },
    include: {
      allocations: { where: { deletedAt: null, status: "active" }, include: { payment: true } },
    },
  });
  const activeEntries = entries.filter((entry) => !["reversed", "voided"].includes(entry.status));
  const amount = activeEntries.reduce((sum, entry) => sum.plus(entry.amount), new Prisma.Decimal(0));
  const allocated = activeEntries.reduce(
    (sum, entry) =>
      sum.plus(
        entry.allocations
          .filter((allocation) => allocation.payment.status === "posted")
          .reduce((inner, allocation) => inner.plus(allocation.amount), new Prisma.Decimal(0)),
      ),
    new Prisma.Decimal(0),
  );
  return {
    order_no: orderNo,
    payable_entry_count: entries.length,
    payable_amount: amount.toString(),
    allocated_amount: allocated.toString(),
    outstanding_amount: amount.minus(allocated).toString(),
    status:
      amount.eq(0) || allocated.eq(0)
        ? "unpaid"
        : allocated.gte(amount)
          ? "paid"
          : "partially_paid",
  };
}
