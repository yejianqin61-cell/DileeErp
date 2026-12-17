import { NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import {
  accountingSubjectLabel,
  catalogSubjectLabel,
  PAYABLE_CONFIRM_SUBJECT_NAMES,
  paymentSubjectNames,
} from "./accounting-subject-catalog";

export type SubjectRef = { category: string; name: string };

/**
 * 应付台账「会计科目」显示值：条目手选 > 覆盖对账单科目 > 来源类型候选首位。
 */
export function ledgerSubjectName(
  entrySubject: SubjectRef | null | undefined,
  coverageSubject: SubjectRef | undefined,
  sourceType: string | null | undefined,
): string {
  if (entrySubject) return accountingSubjectLabel(entrySubject.category, entrySubject.name);
  if (coverageSubject) {
    return accountingSubjectLabel(coverageSubject.category, coverageSubject.name);
  }
  return catalogSubjectLabel(
    (sourceType ? paymentSubjectNames(sourceType) : PAYABLE_CONFIRM_SUBJECT_NAMES)[0],
  );
}

export type PayableInvoiceType = "special" | "general" | "none";
export const PAYABLE_INVOICE_TYPES: readonly PayableInvoiceType[] = ["special", "general", "none"];

export function payableNotFound(code: string, message: string) {
  return new NotFoundException({ code, message, details: [] });
}

export function payableInvalid(
  code: string,
  message: string,
  details: Array<Record<string, unknown>> = [],
) {
  return new UnprocessableEntityException({ code, message, details });
}

/** 发票类型归一：空 → null；不在白名单 → 422 INVALID_INVOICE_TYPE。 */
export function normalizePayableInvoiceType(
  value: string | null | undefined,
): PayableInvoiceType | null {
  const text = (value ?? "").trim().toLowerCase();
  if (!text) return null;
  if (!(PAYABLE_INVOICE_TYPES as readonly string[]).includes(text)) {
    throw payableInvalid(
      "INVALID_INVOICE_TYPE",
      `发票类型只能是 special（专票）/ general（普票）/ none（无票），收到「${value}」`,
    );
  }
  return text as PayableInvoiceType;
}

/**
 * 税率边界归一：
 * - 空 / 0 / 负数 → 未录（value=null, invalid=false）；
 * - 非有限或无法解析 → invalid=true；
 * - > 1 视为百分数（13 → 0.13）；
 * - 归一后必须满足 0 < rate < 1。
 */
export function parsePayableTaxRate(
  raw: string | number | Prisma.Decimal | null | undefined,
): { raw: string | null; value: Prisma.Decimal | null; invalid: boolean } {
  const rawText = raw === null || raw === undefined ? "" : String(raw).trim();
  if (!rawText) return { raw: null, value: null, invalid: false };
  let parsed: Prisma.Decimal;
  try {
    parsed = new Prisma.Decimal(rawText);
  } catch {
    return { raw: rawText, value: null, invalid: true };
  }
  if (!parsed.isFinite()) return { raw: rawText, value: null, invalid: true };
  if (parsed.lte(0)) return { raw: rawText, value: null, invalid: false };
  const value = parsed.gt(1) ? parsed.div(100) : parsed;
  if (value.gte(1) || value.lte(0)) return { raw: rawText, value: null, invalid: true };
  // 库列 supplier_payable_entries.tax_rate 为 Decimal(8,4)，四舍五入后退化为 0.0000 或 1.0000 的畸形税率必须当场拒绝
  const rounded = value.toDecimalPlaces(4, Prisma.Decimal.ROUND_HALF_UP);
  if (rounded.gte(1) || rounded.lte(0)) return { raw: rawText, value: null, invalid: true };
  return { raw: rawText, value, invalid: false };
}

export type ResolvedPayableInvoice = {
  invoiceType: PayableInvoiceType | null;
  taxRate: Prisma.Decimal | null;
  taxRateRaw: string | null;
  ignoredTaxRate: string | null;
  persist: { invoiceType?: PayableInvoiceType; taxRate?: Prisma.Decimal } | null;
};

/**
 * 确认 / 批量确认 / 对账确认三条入口共用的发票与税率解析。
 */
export function resolvePayableInvoice(input: {
  invoiceType?: string | null;
  taxRate?: string | number | Prisma.Decimal | null;
  entryInvoiceType?: string | null;
  entryTaxRate?: string | number | Prisma.Decimal | null;
}): ResolvedPayableInvoice {
  const persistOf = (fields: {
    invoiceType?: PayableInvoiceType;
    taxRate?: Prisma.Decimal;
  }): ResolvedPayableInvoice["persist"] => (Object.keys(fields).length ? fields : null);
  const callerType = normalizePayableInvoiceType(input.invoiceType);
  const entryType = normalizePayableInvoiceType(input.entryInvoiceType);
  const invoiceType = entryType ?? callerType;
  const provided = parsePayableTaxRate(input.taxRate);
  const persistType: { invoiceType?: PayableInvoiceType } =
    !entryType && callerType ? { invoiceType: callerType } : {};
  if (invoiceType !== "special") {
    return {
      invoiceType,
      taxRate: null,
      taxRateRaw: null,
      ignoredTaxRate: provided.raw,
      persist: persistOf(persistType),
    };
  }
  const existing = parsePayableTaxRate(input.entryTaxRate);
  if (entryType === "special" && existing.invalid) {
    throw payableInvalid(
      "INVALID_TAX_RATE",
      "该应付已录入的税率无效（专票税率归一后必须落在 0~1 之间），请先在草稿上更正税率",
      [{ tax_rate_raw: existing.raw, tax_rate_normalized: null }],
    );
  }
  // 仅当条目自身已明确标记为专票（entryType === "special"）时才令条目已有税率优先于弹窗入参；
  // 若条目此前未录发票类型（!entryType），且本次确认由调用方显式指定 special + tax_rate，则优先采纳调用方填的新税率。
  if (entryType === "special" && existing.value) {
    const stored =
      input.entryTaxRate === null || input.entryTaxRate === undefined
        ? null
        : new Prisma.Decimal(String(input.entryTaxRate));
    const needsNormalize = !stored || !stored.isFinite() || !stored.eq(existing.value);
    return {
      invoiceType,
      taxRate: existing.value,
      taxRateRaw: existing.raw,
      ignoredTaxRate: provided.raw,
      persist: persistOf({
        ...persistType,
        ...(needsNormalize ? { taxRate: existing.value } : {}),
      }),
    };
  }
  if (provided.raw !== null) {
    if (provided.invalid || !provided.value) {
      throw payableInvalid(
        "INVALID_TAX_RATE",
        "专票税率缺失或无效：税率必须是 0~1 的小数（或 >1 的百分数，如 13），不能为空",
        [{ tax_rate_raw: provided.raw, tax_rate_normalized: provided.value?.toString() ?? null }],
      );
    }
    return {
      invoiceType,
      taxRate: provided.value,
      taxRateRaw: provided.raw,
      ignoredTaxRate: null,
      persist: persistOf({ ...persistType, taxRate: provided.value }),
    };
  }
  if (existing.invalid) {
    throw payableInvalid(
      "INVALID_TAX_RATE",
      "该应付已录入的税率无效（专票税率归一后必须落在 0~1 之间），请先在草稿上更正税率",
      [{ tax_rate_raw: existing.raw, tax_rate_normalized: null }],
    );
  }
  if (!existing.value) {
    throw payableInvalid(
      "INVALID_TAX_RATE",
      "专票税率缺失或无效：税率必须是 0~1 的小数（或 >1 的百分数，如 13），不能为空",
      [{ tax_rate_raw: provided.raw, tax_rate_normalized: null }],
    );
  }
  const stored =
    input.entryTaxRate === null || input.entryTaxRate === undefined
      ? null
      : new Prisma.Decimal(String(input.entryTaxRate));
  const needsNormalize = !stored || !stored.isFinite() || !stored.eq(existing.value);
  return {
    invoiceType,
    taxRate: existing.value,
    taxRateRaw: existing.raw,
    ignoredTaxRate: null,
    persist: persistOf({
      ...persistType,
      ...(needsNormalize ? { taxRate: existing.value } : {}),
    }),
  };
}

export type AccrualStatus = "posted" | "draft" | "reversed" | "none";

export function accrualStatusOf(statuses: readonly string[]): AccrualStatus {
  if (statuses.includes("posted")) return "posted";
  if (statuses.includes("draft")) return "draft";
  if (statuses.includes("reversed")) return "reversed";
  return "none";
}

/**
 * 专票价税分离：net = round(amount / (1 + r), 4, HALF_UP)，tax = amount - net。
 */
export function payableInvoiceAmounts(
  amount: Prisma.Decimal | string | number,
  invoiceType: string | null | undefined,
  taxRate: Prisma.Decimal | string | null | undefined,
) {
  const type = (invoiceType ?? "").trim().toLowerCase();
  const rate = parsePayableTaxRate(taxRate).value;
  if (type !== "special" || !rate) {
    return { amount_net: null as string | null, tax_amount: null as string | null };
  }
  const total = new Prisma.Decimal(amount);
  const net = total
    .div(new Prisma.Decimal(1).plus(rate))
    .toDecimalPlaces(4, Prisma.Decimal.ROUND_HALF_UP);
  return { amount_net: net.toFixed(4), tax_amount: total.minus(net).toFixed(4) };
}

export function parsePositivePayableDecimal(value: string, code: string): Prisma.Decimal {
  try {
    const result = new Prisma.Decimal(value);
    if (!result.isFinite() || result.lte(0)) throw new Error("non-positive-or-non-finite");
    return result;
  } catch {
    throw payableInvalid(code, "金额必须是大于零的十进制数");
  }
}

export function parsePayableConfirmationDate(value: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw payableInvalid("INVALID_CONFIRMATION_DATE", "确认日期无效");
  }
  const result = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(result.valueOf()) || result.toISOString().slice(0, 10) !== value) {
    throw payableInvalid("INVALID_CONFIRMATION_DATE", "确认日期无效");
  }
  return result;
}

export function generatePayableNo(prefix: string): string {
  return `${prefix}-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${randomUUID().slice(0, 8).toUpperCase()}`;
}

export function payableTodayUtc(): Date {
  return new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
}
