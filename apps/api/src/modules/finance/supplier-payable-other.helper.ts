import { HttpException, UnprocessableEntityException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import * as XLSX from "xlsx";
import type { AuditService } from "../../platform/audit/audit.service";
import type { CurrentUser } from "../../platform/auth/auth.service";
import { dailyCodePrefix, nextSequenceCode } from "../../platform/database/daily-sequence-code";
import type { CurrencyService } from "../../platform/currency/currency.service";
import type { PrismaService } from "../../platform/database/prisma.service";
import type { CashFlowService } from "./cash-flow.service";
import {
  OTHER_PAYABLE_MAX_ROWS,
  parseOtherPayableRows,
  type OtherPayableImportError,
} from "./other-payable-import";
import { coveringPayableReconciliation } from "./supplier-payable.domain";
import {
  generatePayableNo,
  normalizePayableInvoiceType,
  parsePayableConfirmationDate,
  parsePayableTaxRate,
  parsePositivePayableDecimal,
  payableInvalid,
  payableNotFound,
} from "./supplier-payable-invoice.helper";
import { SOURCE_PAYABLE, type VoucherService } from "./voucher.service";

export const OTHER_PAYABLE_BATCH_DELETE_MAX = 200;

export type UploadedWorkbook = { buffer?: Buffer; originalname?: string };

export type OtherPayableImportResult = {
  status: "ok" | "partial" | "failed";
  total: number;
  imported: number;
  successCount: number;
  errorCount: number;
  headerRow: number;
  errors: OtherPayableImportError[];
  missingColumns: string[];
  ignoredColumns: string[];
  ignoredTrailingRows: number;
  createdSuppliers: Array<{ name: string; supplierCode: string; rows: number }>;
  hints: string[];
};

export function buildOtherPayableEntryData(
  audit: AuditService,
  input: {
    supplierId: string;
    amount: Prisma.Decimal;
    currency: string;
    description: string;
    confirmationDate: Date;
    subjectId: string | null;
    invoiceType?: string | null;
    taxRate?: Prisma.Decimal | null;
    attachment?: unknown[];
    remark?: string;
  },
  user: CurrentUser,
) {
  return {
    payableNo: generatePayableNo("APO"),
    orderNo: null,
    supplierId: input.supplierId,
    sourceType: "other",
    payableSourceId: null,
    outsourcePayableSourceId: null,
    purchaseOrderId: null,
    purchaseOrderItemId: null,
    outsourceLogisticsBatchId: null,
    sourceNoSnapshot: `其他应付-${input.description.slice(0, 30)}`,
    quantity: new Prisma.Decimal(1),
    unitPrice: input.amount,
    taxRate: input.taxRate ?? new Prisma.Decimal(0),
    amount: input.amount,
    currency: input.currency,
    invoiceType: input.invoiceType ?? null,
    confirmationDate: input.confirmationDate,
    subjectId: input.subjectId,
    attachment: (input.attachment ?? []) as Prisma.InputJsonValue,
    remark: input.remark,
    ...audit.create(user),
  };
}

export async function createOtherPayable(
  deps: {
    prisma: PrismaService;
    audit: AuditService;
    cashFlow: CashFlowService;
    currencies?: CurrencyService;
  },
  input: {
    supplier_id: string;
    amount: string;
    currency: string;
    description: string;
    confirmation_date?: string;
    subject_id?: string;
    invoice_type?: string | null;
    tax_rate?: string | null;
    attachment?: unknown[];
    remark?: string;
  },
  user: CurrentUser,
) {
  const { prisma, audit, cashFlow, currencies } = deps;
  const currency = input.currency.trim().toUpperCase();
  await currencies?.assertSupported(currency, "应付币种");
  const supplier = await prisma.supplier.findFirst({
    where: { id: input.supplier_id, deletedAt: null },
    select: { id: true, name: true },
  });
  if (!supplier) throw payableNotFound("SUPPLIER_NOT_FOUND", "供应商不存在");
  const amount = parsePositivePayableDecimal(input.amount, "INVALID_PAYABLE_AMOUNT");
  const subject = await cashFlow.requireSubject(
    input.subject_id,
    "会计科目不存在或已停用，请在「收支管理 → 会计科目」里确认",
  );
  const invoiceType = normalizePayableInvoiceType(input.invoice_type);
  const parsedRate = parsePayableTaxRate(input.tax_rate);
  let taxRate: Prisma.Decimal | null = new Prisma.Decimal(0);
  let ignoredTaxRate: string | null = null;
  if (invoiceType === "special") {
    if (parsedRate.invalid || !parsedRate.value) {
      throw payableInvalid(
        "INVALID_TAX_RATE",
        "其他应付选专票时必须填写税率（0~1 的小数，或 >1 的百分数，如房租 9）",
        [
          {
            tax_rate_raw: parsedRate.raw,
            tax_rate_normalized: parsedRate.value?.toString() ?? null,
          },
        ],
      );
    }
    taxRate = parsedRate.value;
  } else {
    ignoredTaxRate = parsedRate.raw;
  }
  const row = await prisma.supplierPayableEntry.create({
    data: buildOtherPayableEntryData(
      audit,
      {
        supplierId: supplier.id,
        amount,
        currency,
        description: input.description,
        confirmationDate: input.confirmation_date
          ? parsePayableConfirmationDate(input.confirmation_date)
          : new Date(),
        attachment: input.attachment,
        remark: input.remark,
        subjectId: subject?.id ?? null,
        invoiceType,
        taxRate,
      },
      user,
    ),
  });
  await audit.record("supplier_payable.create_other", "supplier_payable_entry", user.id, row.id, {
    payable_no: row.payableNo,
    description: input.description,
    amount: row.amount.toString(),
    supplier_name: supplier.name,
    subject_id: subject?.id ?? null,
    invoice_type: invoiceType,
    tax_rate: invoiceType === "special" ? (taxRate?.toFixed(4) ?? null) : null,
    tax_rate_raw: invoiceType === "special" ? parsedRate.raw : null,
    ignored_tax_rate: ignoredTaxRate,
  });
  return row;
}

export async function removeOtherPayable(
  deps: {
    prisma: PrismaService;
    audit: AuditService;
    cashFlow: CashFlowService;
    getAccruals: () => VoucherService;
  },
  id: string,
  reason: string,
  user: CurrentUser,
) {
  if (!reason?.trim()) throw payableInvalid("DELETION_REASON_REQUIRED", "删除必须填写原因");
  const note = reason.trim();
  const { prisma, audit, cashFlow, getAccruals } = deps;
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM supplier_payable_entries WHERE id = ${id}::uuid FOR UPDATE`;
    const current = await tx.supplierPayableEntry.findFirst({
      where: { id, deletedAt: null },
      include: {
        allocations: {
          where: { deletedAt: null, status: "active" },
          include: { payment: { select: { status: true } } },
        },
      },
    });
    if (!current) throw payableNotFound("SUPPLIER_PAYABLE_NOT_FOUND", "应付确认不存在");
    if (current.sourceType !== "other") {
      throw payableInvalid(
        "SUPPLIER_PAYABLE_NOT_OTHER",
        "只有「其他应付」可以删除；原料入库 / 外加工签收形成的应付请用冲销",
      );
    }
    if (current.allocations.some((allocation) => allocation.payment.status === "posted")) {
      throw payableInvalid(
        "SUPPLIER_PAYABLE_HAS_ALLOCATIONS",
        "该应付已被付款核销，请先冲销那些付款再删除",
      );
    }
    if (!["draft", "confirmed"].includes(current.status)) {
      throw payableInvalid(
        "SUPPLIER_PAYABLE_NOT_DELETABLE",
        "只有草稿与已确认（尚未付款）的其他应付可以删除",
      );
    }
    const scopes = await tx.supplierPayableReconciliation.findMany({
      where: { deletedAt: null, supplierId: current.supplierId },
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
      },
    });
    const covering = coveringPayableReconciliation(current, scopes);
    if (covering) {
      throw payableInvalid(
        "SUPPLIER_PAYABLE_IN_RECONCILIATION",
        `该应付已纳入对账单 ${covering.reconciliationNo}，请先在「应付对账」里删除那张对账单，再删除这条应付`,
      );
    }
    const accruals = current.status === "confirmed" ? getAccruals() : null;
    const postedAccrual = accruals
      ? await accruals.postedAccrualOf(SOURCE_PAYABLE, id, tx)
      : null;
    if (postedAccrual) {
      throw payableInvalid(
        "SUPPLIER_PAYABLE_HAS_POSTED_ACCRUAL",
        `该应付的挂账凭证 ${postedAccrual.voucherNo} 已过账：请先在「凭证」页红冲该凭证，再删除`,
      );
    }
    const discardedAccrualNo = accruals
      ? await accruals.discardDraftAccrual(
          SOURCE_PAYABLE,
          id,
          `删除其他应付 ${current.payableNo}：${note}`,
          user,
          tx,
        )
      : null;
    const reversedFlows =
      current.status === "confirmed"
        ? await cashFlow.reverseSourceFlowInTransaction(
            tx,
            "supplier_payable_entry",
            id,
            `删除其他应付 ${current.payableNo}：${note}`,
            user,
          )
        : [];
    const row = await tx.supplierPayableEntry.update({
      where: { id },
      data: {
        remark: `${current.remark ?? ""}\n删除原因：${note}`.trim().slice(0, 1000),
        ...audit.softDelete(user),
      },
    });
    return { row, reversedFlows, discardedAccrualNo };
  });
  for (const flow of result.reversedFlows) {
    await audit.record("cash_flow_entry.reverse", "cash_flow_entry", user.id, flow.id, {
      entry_no: flow.entryNo,
      reason: note,
      amount: flow.amount.toString(),
      because: "supplier_payable.delete_other",
    });
  }
  await audit.record("supplier_payable.delete_other", "supplier_payable_entry", user.id, id, {
    payable_no: result.row.payableNo,
    amount: result.row.amount.toString(),
    currency: result.row.currency,
    status_when_deleted: result.row.status,
    reversed_cash_flow_entry_nos: result.reversedFlows.map((flow) => flow.entryNo),
    discarded_accrual_voucher_no: result.discardedAccrualNo,
    reason: note,
  });
  return result.row;
}

export async function batchRemoveOtherPayables(
  prisma: PrismaService,
  removeOne: (id: string) => Promise<{
    id: string;
    payableNo: string;
    amount: Prisma.Decimal;
    currency: string;
    status: string;
  }>,
  ids: readonly string[],
  reason: string,
) {
  if (!reason?.trim()) throw payableInvalid("DELETION_REASON_REQUIRED", "删除必须填写原因");
  const unique = [...new Set((ids ?? []).filter(Boolean))];
  if (!unique.length) {
    throw payableInvalid("PAYABLE_BATCH_DELETE_EMPTY", "请先勾选要删除的其他应付");
  }
  if (unique.length > OTHER_PAYABLE_BATCH_DELETE_MAX) {
    throw payableInvalid(
      "PAYABLE_BATCH_DELETE_TOO_MANY",
      `一次最多删除 ${OTHER_PAYABLE_BATCH_DELETE_MAX} 条其他应付，请分批操作`,
    );
  }
  const known = await prisma.supplierPayableEntry.findMany({
    where: { id: { in: unique } },
    select: { id: true, payableNo: true },
  });
  const payableNoById = new Map(known.map((row) => [row.id, row.payableNo]));
  const deleted: Array<{
    id: string;
    payable_no: string;
    amount: string;
    currency: string;
    was_confirmed: boolean;
  }> = [];
  const failed: Array<{ id: string; payable_no: string | null; code: string; message: string }> = [];
  for (const id of unique) {
    try {
      const row = await removeOne(id);
      deleted.push({
        id: row.id,
        payable_no: row.payableNo,
        amount: row.amount.toString(),
        currency: row.currency,
        was_confirmed: row.status === "confirmed",
      });
    } catch (error) {
      const payload = error instanceof HttpException ? error.getResponse() : null;
      if (!payload || typeof payload !== "object") throw error;
      const { code, message } = payload as { code?: string; message?: string };
      failed.push({
        id,
        payable_no: payableNoById.get(id) ?? null,
        code: code ?? "PAYABLE_DELETE_FAILED",
        message: message ?? "删除失败",
      });
    }
  }
  return { deleted, failed, deleted_count: deleted.length, failed_count: failed.length };
}

async function resolveSubjectByName(
  prisma: PrismaService,
  name: string,
): Promise<string | undefined | "ambiguous"> {
  const candidates = await prisma.accountingSubject.findMany({
    where: { name, deletedAt: null, isActive: true },
    select: { id: true },
  });
  if (candidates.length === 1) return candidates[0].id;
  if (candidates.length > 1) return "ambiguous";
  return undefined;
}

function readOtherPayableImportSheet(file: UploadedWorkbook): unknown[][] {
  try {
    const book = XLSX.read(file.buffer, { type: "buffer", cellDates: false });
    const sheet = book.Sheets[book.SheetNames[0]];
    if (!sheet) throw new Error("sheet-missing");
    const range = sheet["!ref"] ? XLSX.utils.decode_range(sheet["!ref"]!) : null;
    if (range) {
      const rowCount = range.e.r - range.s.r + 1;
      if (rowCount > OTHER_PAYABLE_MAX_ROWS + 20) {
        throw payableInvalid(
          "PAYABLE_IMPORT_ROWS_EXCEEDED",
          `单次最多导入${OTHER_PAYABLE_MAX_ROWS}行`,
        );
      }
    }
    return XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: "" }) as unknown[][];
  } catch (error) {
    if (error instanceof UnprocessableEntityException) throw error;
    throw payableInvalid(
      "PAYABLE_IMPORT_INVALID_FILE",
      "Excel文件无法解析，请使用「下载模板」得到的模板填写",
    );
  }
}

export async function importOtherPayables(
  prisma: PrismaService,
  audit: AuditService,
  file: UploadedWorkbook | undefined,
  user: CurrentUser,
): Promise<OtherPayableImportResult> {
  if (!file?.buffer?.length) {
    throw payableInvalid("PAYABLE_IMPORT_FILE_REQUIRED", "请上传Excel文件（仅支持 .xlsx/.xls）");
  }
  if (file.originalname && !/\.(xlsx|xls)$/i.test(file.originalname)) {
    throw payableInvalid(
      "PAYABLE_IMPORT_INVALID_FILE",
      "只支持 .xlsx / .xls 文件，请使用「下载模板」得到的模板填写",
    );
  }
  const sheetRows = readOtherPayableImportSheet(file);
  const parsed = parseOtherPayableRows(sheetRows);
  const empty = {
    imported: 0,
    successCount: 0,
    createdSuppliers: [] as OtherPayableImportResult["createdSuppliers"],
  };
  if (parsed.status === "failed" && !parsed.rows.length) {
    return {
      ...empty,
      status: "failed",
      total: parsed.total,
      errorCount: parsed.errors.length,
      headerRow: parsed.headerRow,
      errors: parsed.errors,
      missingColumns: parsed.missingColumns,
      ignoredColumns: parsed.ignoredColumns,
      ignoredTrailingRows: parsed.ignoredTrailingRows,
      hints: parsed.hints,
    };
  }

  const subjectErrors: OtherPayableImportError[] = [];
  const subjectIds = new Map<number, string | null>();
  for (const row of parsed.rows) {
    if (!row.subjectName) {
      subjectIds.set(row.row, null);
      continue;
    }
    const resolved = await resolveSubjectByName(prisma, row.subjectName);
    if (resolved === "ambiguous") {
      subjectErrors.push({
        row: row.row,
        field: "会计科目",
        reason: `「${row.subjectName}」有多个同类名科目，无法确定是哪一个，请改用唯一的名字或在【收支管理 → 会计科目】里改名`,
      });
      continue;
    }
    if (!resolved) {
      subjectErrors.push({
        row: row.row,
        field: "会计科目",
        reason: `会计科目「${row.subjectName}」不存在或已停用（名称要与【收支管理 → 会计科目】里的完全一致；也可以留空按来源自动归类）`,
      });
      continue;
    }
    subjectIds.set(row.row, resolved);
  }
  const writableRows = parsed.rows.filter((row) => subjectIds.has(row.row));
  const allErrors = [...parsed.errors, ...subjectErrors];

  const created: string[] = [];
  const createdSuppliers = new Map<string, { name: string; supplierCode: string; rows: number }>();
  const key = (value: string) => value.replace(/\s+/g, "").toLowerCase();

  await prisma.$transaction(async (tx) => {
    const supplierClient = tx.supplier ?? prisma.supplier;
    const suppliers = await supplierClient.findMany({
      where: { deletedAt: null },
      select: { id: true, supplierCode: true, name: true },
    });
    const byCode = new Map(suppliers.map((row) => [key(row.supplierCode), row]));
    const byName = new Map(suppliers.map((row) => [key(row.name), row]));
    const existingCodes = await supplierClient.findMany({
      where: { supplierCode: { startsWith: dailyCodePrefix("SUP") } },
      select: { supplierCode: true },
    });
    const usedCodes = existingCodes.map((row) => row.supplierCode);

    for (const row of writableRows) {
      const codeKey = row.supplierCode ? key(row.supplierCode) : "";
      const nameKey = row.supplierName ? key(row.supplierName) : "";
      let supplier =
        (codeKey ? byCode.get(codeKey) : undefined) ??
        (nameKey ? byName.get(nameKey) : undefined) ??
        (!nameKey && codeKey ? byName.get(codeKey) : undefined);
      if (!supplier) {
        const name = row.supplierName || row.supplierCode;
        const supplierCode = nextSequenceCode(dailyCodePrefix("SUP"), usedCodes);
        usedCodes.push(supplierCode);
        const createdRow = await tx.supplier.create({
          data: { supplierCode, name, ...audit.create(user) },
        });
        supplier = { id: createdRow.id, supplierCode: createdRow.supplierCode, name: createdRow.name };
        byCode.set(key(supplierCode), supplier);
        if (codeKey) byCode.set(codeKey, supplier);
        byName.set(key(name), supplier);
        createdSuppliers.set(supplier.id, { name, supplierCode, rows: 0 });
      }
      const tracked = createdSuppliers.get(supplier.id);
      if (tracked) tracked.rows += 1;
      const entry = await tx.supplierPayableEntry.create({
        data: buildOtherPayableEntryData(
          audit,
          {
            supplierId: supplier.id,
            amount: new Prisma.Decimal(row.amount),
            currency: row.currency,
            description: row.description,
            confirmationDate: row.confirmationDate
              ? parsePayableConfirmationDate(row.confirmationDate)
              : new Date(),
            subjectId: subjectIds.get(row.row) ?? null,
            remark: row.remark || undefined,
          },
          user,
        ),
      });
      created.push(entry.payableNo);
    }
  });

  for (const createdSupplier of createdSuppliers.values()) {
    await audit.record("supplier.create_from_payable_import", "supplier", user.id, undefined, {
      supplier_code: createdSupplier.supplierCode,
      name: createdSupplier.name,
      rows: createdSupplier.rows,
    });
  }
  await audit.record("supplier_payable.import_other", "supplier_payable_entry", user.id, undefined, {
    imported: created.length,
    total: parsed.total,
    error_count: allErrors.length,
    created_suppliers: [...createdSuppliers.values()],
    subject_error_count: subjectErrors.length,
  });

  const hints = [...parsed.hints];
  if (subjectErrors.length) {
    hints.push(
      `${subjectErrors.length} 行填的会计科目认不出或重名，这些行没有入库（见下方逐行说明）`,
    );
  }
  if (createdSuppliers.size) {
    hints.push(
      `新增了 ${createdSuppliers.size} 个供应商（${[...createdSuppliers.values()].map((item) => item.name).join("、")}）：请到【采购 → 供应商池】补联系方式`,
    );
  }
  hints.push(
    "导入的是应付草稿：可在【应付对账 → 待创建对账】继续对账，也可直接在【确认应付】勾选批量确认",
  );

  return {
    status: allErrors.length ? "partial" : "ok",
    total: parsed.total,
    imported: created.length,
    successCount: created.length,
    errorCount: allErrors.length,
    headerRow: parsed.headerRow,
    errors: allErrors,
    missingColumns: parsed.missingColumns,
    ignoredColumns: parsed.ignoredColumns,
    ignoredTrailingRows: parsed.ignoredTrailingRows,
    createdSuppliers: [...createdSuppliers.values()],
    hints,
  };
}
