import { Prisma } from "@prisma/client";
import { INPUT_TAX_SUBJECT_NAMES } from "./accounting-subject-catalog";
import { resolveInputTaxSubject, voucherInvalid, type DbClient, type VoucherLineInput } from "./voucher-subjects";

export const SOURCE_CASH_FLOW = "cash_flow_entry";
export const SOURCE_VOUCHER = "voucher";
export const SOURCE_MANUAL = "manual";
export const SOURCE_RECEIVABLE = "receivable_source";
export const SOURCE_PAYABLE = "supplier_payable";

export const ACCRUAL_SUBJECT_NAMES: Record<string, string> = {
  [SOURCE_RECEIVABLE]: "应收账款",
  [SOURCE_PAYABLE]: "应付账款",
};

export type AccrualResult = { id: string; voucherNo: string; status: string; replayed: boolean };

export type AccrualTaxSplit = {
  netText: string;
  taxText: string;
  inputTax: { key: string; label: string };
};

export type CreateAccrualInput = {
  source_type: string;
  source_id: string;
  document_no: string;
  voucher_date: string | Date;
  currency?: string;
  amount: string | Prisma.Decimal;
  counterparty_name?: string | null;
  contra_subject_names: readonly string[];
  contra_subject_id?: string | null;
  invoice_type?: string | null;
  tax_rate?: string | Prisma.Decimal | null;
  business_subject_id?: string | null;
  remark?: string;
};

/**
 * 构建应收/应付挂账凭证的摘要与分录（首次生成、草稿重建、重新生成三处共用，确保口径一致）。
 */
export function buildAccrualDraft(input: {
  sourceType: string;
  documentNo: string;
  counterparty: string;
  amountText: string;
  contra: { key: string; label: string };
  accrual: { key: string; label: string };
  taxSplit?: AccrualTaxSplit | null;
  businessSubject?: { id: string; label: string } | null;
}): { summary: string; lines: VoucherLineInput[] } {
  const isReceivable = input.sourceType === SOURCE_RECEIVABLE;
  const business = input.businessSubject ? { business_subject_id: input.businessSubject.id } : {};
  return {
    summary: `${isReceivable ? "确认应收" : "确认应付"} ${input.documentNo}${input.counterparty ? `（${input.counterparty}）` : ""} 挂账`,
    lines: isReceivable
      ? [
          { direction: "debit", subject_key: input.accrual.key, subject_label: input.accrual.label, amount: input.amountText, summary: `应收 ${input.documentNo}` },
          { direction: "credit", subject_key: input.contra.key, subject_label: input.contra.label, amount: input.amountText },
        ]
      : input.taxSplit
        ? [
            { direction: "debit", subject_key: input.contra.key, subject_label: input.contra.label, amount: input.taxSplit.netText, summary: `采购 ${input.documentNo}（不含税）`, ...business },
            { direction: "debit", subject_key: input.taxSplit.inputTax.key, subject_label: input.taxSplit.inputTax.label, amount: input.taxSplit.taxText, summary: `进项税额 ${input.documentNo}` },
            { direction: "credit", subject_key: input.accrual.key, subject_label: input.accrual.label, amount: input.amountText, summary: `应付 ${input.documentNo}` },
          ]
        : [
            { direction: "debit", subject_key: input.contra.key, subject_label: input.contra.label, amount: input.amountText, ...business },
            { direction: "credit", subject_key: input.accrual.key, subject_label: input.accrual.label, amount: input.amountText, summary: `应付 ${input.documentNo}` },
          ],
  };
}

/**
 * 应付侧增值税专票进项税价税分离：
 * - 非 `special`（普票/无票/未录）返回 `null`，全额计入业务科目；
 * - `special` 必须提供 `0 < r < 1` 的价内税率，`net = round(amount / (1 + r), 4, HALF_UP)`，`tax = amount - net`，严格保证借贷相等。
 */
export async function resolveAccrualTaxSplit(input: {
  amount: Prisma.Decimal;
  invoiceType?: string | null;
  taxRate?: string | Prisma.Decimal | null;
  documentNo: string;
  db: DbClient;
}): Promise<AccrualTaxSplit | null> {
  const invoiceType = (input.invoiceType ?? "").trim().toLowerCase();
  if (invoiceType !== "special") return null;
  const rateText = input.taxRate === null || input.taxRate === undefined ? "" : String(input.taxRate).trim();
  let rate: Prisma.Decimal | null = null;
  if (rateText) {
    try {
      rate = new Prisma.Decimal(rateText);
    } catch {
      rate = null;
    }
  }
  if (!rate || !rate.gt(0)) {
    throw voucherInvalid(
      "INVOICE_TAX_RATE_REQUIRED",
      `专票挂账必须填写大于 0 的税率（单号 ${input.documentNo}）：不含税与进项税不能靠猜，请补税率后重新确认`,
    );
  }
  if (rate.gte(1)) {
    throw voucherInvalid(
      "INVALID_TAX_RATE",
      `税率 ${rateText} 不是有效的价内税率（要求 0 < r < 1，如 13% 填 0.13；百分数写法请在应付侧归一）：单号 ${input.documentNo}`,
      [{ tax_rate: rateText }],
    );
  }
  const net = input.amount.div(new Prisma.Decimal(1).plus(rate)).toDecimalPlaces(4, Prisma.Decimal.ROUND_HALF_UP);
  const tax = input.amount.minus(net);
  if (net.lte(0) || tax.lte(0)) return null;
  const inputTax = await resolveInputTaxSubject(input.db);
  if (!inputTax) {
    throw voucherInvalid(
      "INPUT_TAX_SUBJECT_MISSING",
      `专票挂账需要进项税科目（候选：${INPUT_TAX_SUBJECT_NAMES.join(" / ")}），请在「收支管理 → 会计科目」里补上后重新确认`,
      [{ candidates: [...INPUT_TAX_SUBJECT_NAMES] }],
    );
  }
  return { netText: net.toFixed(4), taxText: tax.toFixed(4), inputTax };
}
