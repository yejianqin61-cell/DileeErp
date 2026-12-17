import { Prisma } from "@prisma/client";
import type { AuditService } from "../../platform/audit/audit.service";
import type { CurrentUser } from "../../platform/auth/auth.service";
import type { PrismaService } from "../../platform/database/prisma.service";
import { PAYABLE_CONFIRM_SUBJECT_NAMES, paymentSubjectNames } from "./accounting-subject-catalog";
import { requireActiveBank } from "./bank-selection";
import type { CashFlowService } from "./cash-flow.service";
import { coveringPayableReconciliation } from "./supplier-payable.domain";
import {
  payableInvalid,
  payableNotFound,
  payableTodayUtc,
  resolvePayableInvoice,
  type ResolvedPayableInvoice,
} from "./supplier-payable-invoice.helper";
import { SOURCE_PAYABLE, type VoucherService } from "./voucher.service";

export type PayableConfirmOptions = {
  bank_id?: string | null;
  subject_id?: string | null;
  invoice_type?: string | null;
  tax_rate?: string | null;
};

export type PayableAccrualDeps = {
  prisma: PrismaService;
  audit: AuditService;
  cashFlow: CashFlowService;
  getAccruals: () => VoucherService;
};

function accruePayableEntry(
  accruals: VoucherService,
  row: {
    id: string;
    payableNo: string;
    amount: Prisma.Decimal;
    currency: string;
    sourceType?: string | null;
    subjectId?: string | null;
  },
  counterpartyName: string,
  user: CurrentUser,
  options: {
    bank_id?: string | null;
    subject_id?: string | null;
    invoiceType?: string | null;
    taxRate?: Prisma.Decimal | null;
    businessSubjectId?: string | null;
  },
  client?: Prisma.TransactionClient,
) {
  return accruals.createAccrual(
    {
      source_type: SOURCE_PAYABLE,
      source_id: row.id,
      document_no: row.payableNo,
      voucher_date: payableTodayUtc(),
      currency: row.currency,
      amount: row.amount,
      counterparty_name: counterpartyName,
      contra_subject_names: row.sourceType
        ? paymentSubjectNames(row.sourceType)
        : PAYABLE_CONFIRM_SUBJECT_NAMES,
      contra_subject_id: row.subjectId ?? options.subject_id ?? undefined,
      invoice_type: options.invoiceType ?? null,
      tax_rate: options.invoiceType === "special" ? (options.taxRate ?? null) : null,
      business_subject_id: options.businessSubjectId ?? null,
    },
    user,
    { client, post: true },
  );
}

function appendBoundedRemark(existing: string | null | undefined, suffix: string): string {
  const combined = existing ? `${existing}\n${suffix}` : suffix;
  if (combined.length <= 1000) return combined;
  if (suffix.length >= 1000) return suffix.slice(0, 1000);
  return `${existing!.slice(0, 1000 - suffix.length - 1)}\n${suffix}`;
}

async function loadReconciliationScopesForSuppliers(
  tx: Prisma.TransactionClient,
  supplierIds: readonly string[],
) {
  const uniqueSuppliers = [...new Set(supplierIds.filter(Boolean))];
  if (!uniqueSuppliers.length || typeof tx.supplierPayableReconciliation?.findMany !== "function") {
    return [];
  }
  return tx.supplierPayableReconciliation.findMany({
    where: { deletedAt: null, supplierId: { in: uniqueSuppliers } },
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
  });
}

export async function confirmSupplierPayable(
  deps: PayableAccrualDeps,
  id: string,
  user: CurrentUser,
  options: PayableConfirmOptions = {},
) {
  const { prisma, audit, cashFlow, getAccruals } = deps;
  if (options.bank_id) {
    await requireActiveBank(prisma, options.bank_id, "支付银行不存在或已停用");
  }
  if (options.subject_id) {
    await cashFlow.requireSubject(
      options.subject_id,
      "会计科目不存在或已停用，请在「收支管理 → 会计科目」里确认",
    );
  }
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM supplier_payable_entries WHERE id = ${id}::uuid FOR UPDATE`;
    const current = await tx.supplierPayableEntry.findFirst({
      where: { id, deletedAt: null },
      include: {
        payableSource: { select: { status: true } },
        outsourcePayableSource: { select: { status: true } },
        supplier: { select: { name: true } },
      },
    });
    if (!current) throw payableNotFound("SUPPLIER_PAYABLE_NOT_FOUND", "应付确认不存在");
    if (current.status !== "draft") {
      throw payableInvalid("SUPPLIER_PAYABLE_NOT_CONFIRMABLE", "只有草稿应付可以确认");
    }
    if (
      current.payableSource?.status === "voided" ||
      current.outsourcePayableSource?.status === "voided"
    ) {
      throw payableInvalid("PAYABLE_SOURCE_VOIDED", "应付来源已作废，不能确认");
    }
    const invoice = resolvePayableInvoice({
      invoiceType: options.invoice_type,
      taxRate: options.tax_rate,
      entryInvoiceType: current.invoiceType,
      entryTaxRate: current.taxRate,
    });
    const data: Prisma.SupplierPayableEntryUpdateInput = {
      status: "confirmed",
      ...audit.update(user),
    };
    if (invoice.persist?.invoiceType !== undefined) data.invoiceType = invoice.persist.invoiceType;
    if (invoice.persist?.taxRate !== undefined) data.taxRate = invoice.persist.taxRate;
    const updated = await tx.supplierPayableEntry.update({ where: { id }, data });
    const scopes =
      !current.subjectId && !options.subject_id
        ? await loadReconciliationScopesForSuppliers(tx, [current.supplierId])
        : [];
    const coveringSubjectId = scopes.length
      ? (coveringPayableReconciliation(current, scopes)?.subjectId ?? null)
      : null;
    const effectiveSubjectId = current.subjectId ?? options.subject_id ?? coveringSubjectId ?? null;
    const accrual = await accruePayableEntry(
      getAccruals(),
      updated,
      current.supplier?.name ?? current.supplierId,
      user,
      {
        subject_id: effectiveSubjectId,
        invoiceType: invoice.invoiceType,
        taxRate: invoice.taxRate,
        businessSubjectId: effectiveSubjectId,
      },
      tx,
    );
    return { updated, accrual, invoice };
  });
  const row = result.updated;
  await audit.recordWithOrderNo(
    "supplier_payable.confirm",
    "supplier_payable_entry",
    row.orderNo ?? "",
    user.id,
    id,
    {
      payable_no: row.payableNo,
      accrual_voucher_id: result.accrual?.id ?? null,
      auto_posted: Boolean(result.accrual),
      invoice_type: result.invoice.invoiceType,
      tax_rate: result.invoice.taxRate?.toFixed(4) ?? null,
      tax_rate_raw: result.invoice.taxRateRaw,
      ignored_tax_rate: result.invoice.ignoredTaxRate,
    },
  );
  return {
    ...row,
    cash_flow_entry_id: null,
    accrual_voucher_id: result.accrual?.id ?? null,
    accrual_replayed: result.accrual?.replayed ?? false,
    bank_missing: false,
  };
}

export async function batchConfirmSupplierPayables(
  deps: PayableAccrualDeps,
  ids: string[],
  user: CurrentUser,
  options: PayableConfirmOptions = {},
) {
  const { prisma, audit, cashFlow, getAccruals } = deps;
  const uniqueIds = [...new Set((ids ?? []).filter(Boolean))];
  if (!uniqueIds.length) {
    throw payableInvalid("PAYABLE_IDS_REQUIRED", "请先勾选要确认的应付条目");
  }
  if (options.bank_id) {
    await requireActiveBank(prisma, options.bank_id, "支付银行不存在或已停用");
  }
  if (options.subject_id) {
    await cashFlow.requireSubject(
      options.subject_id,
      "会计科目不存在或已停用，请在「收支管理 → 会计科目」里确认",
    );
  }
  const result = await prisma.$transaction(async (tx) => {
    for (const id of [...uniqueIds].sort()) {
      await tx.$queryRaw`SELECT id FROM supplier_payable_entries WHERE id = ${id}::uuid FOR UPDATE`;
    }
    const drafts = await tx.supplierPayableEntry.findMany({
      where: { id: { in: uniqueIds }, deletedAt: null, status: "draft" },
      select: {
        id: true,
        payableNo: true,
        orderNo: true,
        amount: true,
        currency: true,
        sourceType: true,
        subjectId: true,
        invoiceType: true,
        taxRate: true,
        supplierId: true,
        purchaseOrderId: true,
        confirmationDate: true,
        supplier: { select: { name: true } },
        payableSource: { select: { status: true } },
        outsourcePayableSource: { select: { status: true } },
      },
    });
    const confirmable = drafts.filter(
      (draft) =>
        draft.payableSource?.status !== "voided" &&
        draft.outsourcePayableSource?.status !== "voided",
    );
    if (!confirmable.length) {
      throw payableInvalid("NO_DRAFT_PAYABLES", "勾选的条目里没有可确认的草稿应付");
    }
    const invoices = new Map<string, ResolvedPayableInvoice>();
    for (const draft of confirmable) {
      const invoice = resolvePayableInvoice({
        invoiceType: options.invoice_type,
        taxRate: options.tax_rate,
        entryInvoiceType: draft.invoiceType,
        entryTaxRate: draft.taxRate,
      });
      invoices.set(draft.id, invoice);
      if (
        invoice.persist &&
        (invoice.persist.invoiceType !== undefined || invoice.persist.taxRate !== undefined)
      ) {
        await tx.supplierPayableEntry.update({
          where: { id: draft.id },
          data: { ...invoice.persist, ...audit.update(user) },
        });
      }
      draft.invoiceType = invoice.invoiceType;
      draft.taxRate = invoice.taxRate;
    }
    const updated = await tx.supplierPayableEntry.updateMany({
      where: {
        id: { in: confirmable.map((draft) => draft.id) },
        deletedAt: null,
        status: "draft",
      },
      data: { status: "confirmed", ...audit.update(user) },
    });
    if (updated.count !== confirmable.length) {
      throw payableInvalid("PAYABLE_CONFIRM_CONFLICT", "勾选的应付已被其他操作改动，请刷新后重试");
    }
    const accrualsService = getAccruals();
    const scopes = !options.subject_id
      ? await loadReconciliationScopesForSuppliers(
          tx,
          confirmable.filter((draft) => !draft.subjectId).map((draft) => draft.supplierId),
        )
      : [];
    const accruals: Array<{ id: string; replayed: boolean } | null> = [];
    for (const draft of confirmable) {
      const invoice = invoices.get(draft.id);
      const coveringSubjectId =
        !draft.subjectId && !options.subject_id && scopes.length
          ? (coveringPayableReconciliation(
              {
                supplierId: draft.supplierId,
                currency: draft.currency,
                orderNo: draft.orderNo,
                purchaseOrderId: draft.purchaseOrderId ?? null,
                confirmationDate: draft.confirmationDate ?? payableTodayUtc(),
              },
              scopes,
            )?.subjectId ?? null)
          : null;
      const effectiveSubjectId = draft.subjectId ?? options.subject_id ?? coveringSubjectId ?? null;
      accruals.push(
        await accruePayableEntry(
          accrualsService,
          draft,
          draft.supplier?.name ?? draft.supplierId,
          user,
          {
            subject_id: effectiveSubjectId,
            invoiceType: invoice?.invoiceType ?? null,
            taxRate: invoice?.taxRate ?? null,
            businessSubjectId: effectiveSubjectId,
          },
          tx,
        ),
      );
    }
    return { confirmable, skipped: uniqueIds.length - confirmable.length, accruals, invoices };
  });
  const accrualVoucherIds: string[] = [];
  const totals = new Map<string, Prisma.Decimal>();
  for (let index = 0; index < result.confirmable.length; index += 1) {
    const draft = result.confirmable[index];
    const accrual = result.accruals[index];
    const invoice = result.invoices.get(draft.id);
    await audit.recordWithOrderNo(
      "supplier_payable.confirm",
      "supplier_payable_entry",
      draft.orderNo ?? "",
      user.id,
      draft.id,
      {
        payable_no: draft.payableNo,
        batch: true,
        accrual_voucher_id: accrual?.id ?? null,
        invoice_type: invoice?.invoiceType ?? null,
        tax_rate: invoice?.taxRate?.toFixed(4) ?? null,
        tax_rate_raw: invoice?.taxRateRaw ?? null,
        ignored_tax_rate: invoice?.ignoredTaxRate ?? null,
      },
    );
    if (accrual) accrualVoucherIds.push(accrual.id);
    totals.set(
      draft.currency,
      (totals.get(draft.currency) ?? new Prisma.Decimal(0)).plus(draft.amount),
    );
  }
  return {
    ids: result.confirmable.map((draft) => draft.id),
    confirmed_count: result.confirmable.length,
    skipped_count: result.skipped,
    amounts: [...totals.entries()].map(([currency, amount]) => ({
      currency,
      amount: amount.toFixed(4),
    })),
    cash_flow_entry_ids: [],
    accrual_voucher_ids: accrualVoucherIds,
    bank_missing: false,
  };
}

export async function reopenSupplierPayable(
  deps: Omit<PayableAccrualDeps, "cashFlow">,
  id: string,
  reason: string,
  user: CurrentUser,
) {
  if (!reason?.trim()) throw payableInvalid("CORRECTION_REASON_REQUIRED", "回退草稿必须填写原因");
  const { prisma, audit, getAccruals } = deps;
  const row = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM supplier_payable_entries WHERE id = ${id}::uuid FOR UPDATE`;
    const current = await tx.supplierPayableEntry.findFirst({
      where: { id, deletedAt: null },
      include: {
        allocations: {
          where: { deletedAt: null, status: "active" },
          include: { payment: true },
        },
      },
    });
    if (!current) throw payableNotFound("SUPPLIER_PAYABLE_NOT_FOUND", "应付确认不存在");
    if (current.status !== "confirmed") {
      throw payableInvalid(
        "SUPPLIER_PAYABLE_NOT_REOPENABLE",
        "只有未发生付款的已确认应付可以回退草稿",
      );
    }
    if (current.allocations.some((allocation) => allocation.payment.status === "posted")) {
      throw payableInvalid(
        "SUPPLIER_PAYABLE_HAS_ALLOCATIONS",
        "应付存在有效付款核销，必须先冲销付款",
      );
    }
    const accruals = getAccruals();
    const postedAccrual = await accruals.postedAccrualOf(SOURCE_PAYABLE, id, tx);
    if (postedAccrual) {
      throw payableInvalid(
        "SUPPLIER_PAYABLE_HAS_POSTED_ACCRUAL",
        `该应付的挂账凭证 ${postedAccrual.voucherNo} 已过账：请先在「凭证」页红冲该凭证，再回退草稿`,
      );
    }
    await accruals.discardDraftAccrual(
      SOURCE_PAYABLE,
      id,
      `回退草稿：${reason.trim()}`,
      user,
      tx,
    );
    return tx.supplierPayableEntry.update({
      where: { id },
      data: {
        status: "draft",
        remark: appendBoundedRemark(current.remark, `回退草稿：${reason.trim()}`),
        ...audit.update(user),
      },
    });
  });
  await audit.recordWithOrderNo(
    "supplier_payable.reopen",
    "supplier_payable_entry",
    row.orderNo ?? "",
    user.id,
    id,
    { reason: reason.trim(), from: "confirmed", to: "draft" },
  );
  return row;
}

export async function reverseSupplierPayable(
  deps: Omit<PayableAccrualDeps, "cashFlow">,
  id: string,
  reason: string,
  user: CurrentUser,
) {
  if (!reason?.trim()) throw payableInvalid("REVERSAL_REASON_REQUIRED", "冲销必须填写原因");
  const { prisma, audit, getAccruals } = deps;
  const row = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM supplier_payable_entries WHERE id = ${id}::uuid FOR UPDATE`;
    const current = await tx.supplierPayableEntry.findFirst({
      where: { id, deletedAt: null },
      include: {
        allocations: {
          where: { deletedAt: null, status: "active" },
          include: { payment: true },
        },
      },
    });
    if (!current) throw payableNotFound("SUPPLIER_PAYABLE_NOT_FOUND", "应付确认不存在");
    if (!["confirmed", "partially_paid", "paid"].includes(current.status)) {
      throw payableInvalid("SUPPLIER_PAYABLE_NOT_REVERSIBLE", "当前应付不可冲销");
    }
    if (current.allocations.some((allocation) => allocation.payment.status === "posted")) {
      throw payableInvalid(
        "SUPPLIER_PAYABLE_HAS_ALLOCATIONS",
        "应付存在有效付款核销，必须先冲销付款",
      );
    }
    const accruals = getAccruals();
    const postedAccrual = await accruals.postedAccrualOf(SOURCE_PAYABLE, id, tx);
    if (postedAccrual) {
      throw payableInvalid(
        "SUPPLIER_PAYABLE_HAS_POSTED_ACCRUAL",
        `该应付的挂账凭证 ${postedAccrual.voucherNo} 已过账：请先在「凭证」页红冲该凭证，再冲销应付`,
      );
    }
    await accruals.discardDraftAccrual(
      SOURCE_PAYABLE,
      id,
      `冲销应付：${reason.trim()}`,
      user,
      tx,
    );
    return tx.supplierPayableEntry.update({
      where: { id },
      data: {
        status: "reversed",
        remark: appendBoundedRemark(current.remark, `冲销：${reason.trim()}`),
        ...audit.update(user),
      },
    });
  });
  await audit.recordWithOrderNo(
    "supplier_payable.reverse",
    "supplier_payable_entry",
    row.orderNo ?? "",
    user.id,
    id,
    { reason: reason.trim() },
  );
  return row;
}

export async function reaccrueSupplierPayable(
  deps: Omit<PayableAccrualDeps, "cashFlow">,
  id: string,
  user: CurrentUser,
  reason?: string,
) {
  const { prisma, audit, getAccruals } = deps;
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM supplier_payable_entries WHERE id = ${id}::uuid FOR UPDATE`;
    const entry = await tx.supplierPayableEntry.findFirst({
      where: { id },
      include: { supplier: { select: { name: true } } },
    });
    if (!entry) throw payableNotFound("SUPPLIER_PAYABLE_NOT_FOUND", "应付确认不存在");
    if (entry.deletedAt) {
      throw payableInvalid("PAYABLE_NOT_RECALCULABLE", "已删除的应付不能按来源重算挂账");
    }
    if (!["confirmed", "partially_paid"].includes(entry.status)) {
      throw payableInvalid(
        "PAYABLE_NOT_RECALCULABLE",
        "只有已确认（未回退、未取消）的应付可以按来源重算挂账",
      );
    }
    const accruals = getAccruals();
    const posted = await accruals.postedAccrualOf(SOURCE_PAYABLE, id, tx);
    if (posted) {
      throw payableInvalid(
        "ACCRUAL_ALREADY_POSTED",
        `挂账凭证 ${posted.voucherNo} 已过账，不能再按来源重算；要改请先在凭证页红冲该凭证`,
      );
    }
    const invoice = resolvePayableInvoice({
      entryInvoiceType: entry.invoiceType,
      entryTaxRate: entry.taxRate,
    });
    const scopes = await tx.supplierPayableReconciliation.findMany({
      where: { deletedAt: null, supplierId: entry.supplierId },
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
    });
    const coverageSubjectId = coveringPayableReconciliation(entry, scopes)?.subjectId ?? null;
    const businessSubjectId = entry.subjectId ?? coverageSubjectId;
    const accrual = await accruals.createAccrual(
      {
        source_type: SOURCE_PAYABLE,
        source_id: id,
        document_no: entry.payableNo,
        voucher_date: payableTodayUtc(),
        currency: entry.currency,
        amount: entry.amount,
        counterparty_name: entry.supplier?.name ?? entry.supplierId,
        contra_subject_names: entry.sourceType
          ? paymentSubjectNames(entry.sourceType)
          : PAYABLE_CONFIRM_SUBJECT_NAMES,
        contra_subject_id: businessSubjectId,
        invoice_type: invoice.invoiceType,
        tax_rate: invoice.invoiceType === "special" ? invoice.taxRate : null,
        business_subject_id: businessSubjectId,
        remark: `按来源重算挂账${reason?.trim() ? `：${reason.trim()}` : ""}`,
      },
      user,
      { client: tx, post: true },
    );
    if (!accrual) {
      throw payableInvalid(
        "PAYABLE_NOT_RECALCULABLE",
        "该应付没有可重算的挂账（资金搬运 / 0 元应付本来就不挂账）",
      );
    }
    return { entry, accrual, invoice, businessSubjectId };
  });
  await audit.recordWithOrderNo(
    "supplier_payable.reaccrue",
    "supplier_payable_entry",
    result.entry.orderNo ?? "",
    user.id,
    id,
    {
      payable_no: result.entry.payableNo,
      voucher_no: result.accrual.voucherNo,
      replayed: result.accrual.replayed,
      invoice_type: result.invoice.invoiceType,
      tax_rate: result.invoice.taxRate?.toFixed(4) ?? null,
      tax_rate_raw: result.invoice.taxRateRaw,
      business_subject_id: result.businessSubjectId,
      reason: reason?.trim() || null,
    },
  );
  return {
    id: result.accrual.id,
    voucherNo: result.accrual.voucherNo,
    status: result.accrual.status,
    replayed: result.accrual.replayed,
  };
}
