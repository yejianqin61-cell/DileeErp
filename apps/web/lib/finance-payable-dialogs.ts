import type { ActionField } from "../components/ui/action-dialog";
import { ApiClientError } from "./api-client";
import { currencyOptions, currencyOptionsWithCurrent, type CurrencyOption } from "./currency-catalogue";
import { financeStatus } from "../components/finance/finance-status";
import { money } from "../components/finance/record-detail-dialog";
import {
  commonDraftSubjectId,
  commonInvoiceTaxRate,
  commonInvoiceType,
  CONFIRM_ACCRUAL_INFO,
  day,
  deleteLockReason,
  INVOICE_TYPE_UNSET,
  invoiceEditPayloadOf,
  invoiceFields,
  invoicePayloadOf,
  invoiceTypeLabel,
  isCashTransfer,
  isDraft,
  monthRange,
  SUBJECT_CLEAR,
  taxRatePercent,
  taxRateText,
  type ConfirmResult,
  type OtherPayableImportResult,
  type PayableDialogState,
  type PayableEntry,
  type SupplierReconciliation,
} from "./finance-payable";

export type PayableActionRunner = <T = unknown>(
  path: string,
  body: unknown,
  success: string | ((data: T) => string),
  method?: "post" | "patch" | "delete",
) => Promise<T>;

export type PayableConfirmRunner = (
  path: string,
  body: Record<string, unknown>,
  describe: (data: ConfirmResult) => { success: string; warning: string },
  failure: string,
) => Promise<void>;

export const subjectCreateField = (
  label: string,
  subjectOptions: Array<{ value: string; label: string }>,
): ActionField => ({
  name: "subject_id",
  label,
  type: "searchable-select",
  options: subjectOptions,
});

export const subjectEditField = (
  label: string,
  subjectOptions: Array<{ value: string; label: string }>,
  current?: string | null,
): ActionField => ({
  name: "subject_id",
  label,
  type: "searchable-select",
  options: [{ value: SUBJECT_CLEAR, label: "（不指定会计科目）" }, ...subjectOptions],
  defaultValue: current ?? "",
});

export const subjectValue = (value: string | undefined) =>
  value === SUBJECT_CLEAR ? null : value || undefined;

export function formatReceivePayableMessage(
  entries: readonly PayableEntry[],
  created: PayableEntry,
): string {
  const existing = entries.find((entry) => entry.id === created.id);
  if (!existing) {
    return `已接收为应付草稿 ${created.payableNo}；下一步：到「应付对账」按供应商 + 月份创建对账`;
  }
  const where = existing.reconciliation
    ? `已纳入对账单 ${existing.reconciliation.reconciliation_no}`
    : "尚未纳入对账单，在「应付对账 → 待创建对账」里";
  return `该来源此前已接收（${existing.payableNo} / ${financeStatus(existing.status, "payable")}），未重复创建；${where}`;
}

export function buildReceiveSourceDialog(
  kind: "raw_material_inbound" | "outsource_receipt",
  source: { id: string; amount: string; currency: string },
  entries: readonly PayableEntry[],
  submitAction: PayableActionRunner,
): PayableDialogState {
  return {
    title: "接收应付",
    fields: [
      { name: "amount", label: "应付金额", type: "number", required: true, defaultValue: source.amount },
      { name: "amount_reason", label: "金额差异原因（金额与来源不一致时必填）", type: "textarea" },
      {
        name: "confirmation_date",
        label: "确认日期",
        type: "date",
        defaultValue: new Date().toISOString().slice(0, 10),
      },
      { name: "remark", label: "备注", type: "textarea" },
    ],
    submit: (v) =>
      submitAction<PayableEntry>(
        "/finance/payable-entries/from-source",
        {
          source_type: kind,
          source_id: source.id,
          amount: v.amount,
          amount_reason: v.amount_reason || undefined,
          confirmation_date: v.confirmation_date || undefined,
          remark: v.remark || undefined,
        },
        (created) => formatReceivePayableMessage(entries, created),
      ).then(() => undefined),
  };
}

export function buildEditPayableDraftDialog(
  item: PayableEntry,
  currencyCatalogue: CurrencyOption[],
  submitAction: PayableActionRunner,
): PayableDialogState {
  return {
    title: `编辑应付草稿：${item.payableNo}`,
    fields: [
      { name: "amount", label: "应付金额", type: "number", required: true, defaultValue: item.amount },
      {
        name: "currency",
        label: "币种",
        type: "select",
        required: true,
        options: currencyOptionsWithCurrent(currencyCatalogue, item.currency),
        defaultValue: item.currency,
      },
      {
        name: "confirmation_date",
        label: "确认日期",
        type: "date",
        required: true,
        defaultValue: item.confirmationDate.slice(0, 10),
      },
      ...invoiceFields({
        type: item.invoice_type,
        rate: item.invoice_type === "special" ? item.tax_rate : null,
        note: "发票类型/税率只在草稿可改（已确认需先红冲挂账凭证再回退）；专票必须填税率",
      }),
      { name: "remark", label: "备注", type: "textarea", defaultValue: item.remark ?? "" },
    ],
    submit: (v) => {
      const typeSelected = (v.invoice_type ?? "").trim() || INVOICE_TYPE_UNSET;
      const typeCurrent = item.invoice_type ?? INVOICE_TYPE_UNSET;
      const rateCurrent = item.invoice_type === "special" ? taxRatePercent(item.tax_rate) : "";
      const invoiceTouched =
        typeSelected !== typeCurrent || (v.tax_rate ?? "").trim() !== rateCurrent;
      let invoice: { invoice_type: string | null; tax_rate?: string } | Record<string, never> = {};
      if (invoiceTouched) {
        const parsed = invoiceEditPayloadOf(v);
        if ("error" in parsed) return Promise.reject(new Error(parsed.error));
        invoice = parsed;
      }
      return submitAction(
        `/finance/payable-entries/${item.id}`,
        {
          amount: v.amount,
          currency: v.currency,
          confirmation_date: v.confirmation_date,
          ...invoice,
          remark: v.remark || undefined,
        },
        "应付草稿已更新",
        "patch",
      ).then(() => undefined);
    },
  };
}

export function buildDeleteOtherPayableDialog(
  item: PayableEntry,
  submitAction: PayableActionRunner,
): PayableDialogState {
  return {
    title: `删除其他应付：${item.payableNo}`,
    fields: [
      {
        name: "info",
        label: `将从台账删除「${item.sourceNoSnapshot}」${money(item.amount, item.currency)}${item.status === "confirmed" ? "；这条已确认，删除前会先校验挂账凭证：已过账的需先在「凭证管理」红冲那张凭证，再删除（确认不涉及收支流水，钱未支付）" : ""}。记录与删除原因保留在审计里，不会真的从数据库消失`,
        type: "info" as const,
      },
      { name: "reason", label: "删除原因（录错了请写清错在哪）", type: "textarea", required: true },
    ],
    submit: (v) =>
      submitAction(
        `/finance/payable-entries/${item.id}`,
        { reason: v.reason },
        `其他应付 ${item.payableNo} 已删除`,
        "delete",
      ).then(() => undefined),
  };
}

export function buildDeleteReconciliationDialog(
  item: SupplierReconciliation,
  submitAction: PayableActionRunner,
): PayableDialogState {
  return {
    title: `删除应付对账：${item.reconciliationNo}`,
    fields: [
      {
        name: "info",
        label: `将从应付对账删除 ${item.reconciliationNo}（${item.supplier?.name ?? item.supplierId}，期间 ${day(item.periodStart)} 至 ${day(item.periodEnd)}，系统余额 ${money(item.systemBalance, item.currency)}）。被它覆盖的草稿应付会重新回到「待创建对账」`,
        type: "info" as const,
      },
      { name: "reason", label: "删除原因（录错了请写清错在哪）", type: "textarea", required: true },
    ],
    submit: (v) =>
      submitAction(
        `/finance/supplier-payable-reconciliations/${item.id}`,
        { reason: v.reason },
        `应付对账单 ${item.reconciliationNo} 已删除`,
        "delete",
      ).then(() => undefined),
  };
}

export function formatBatchDeleteOtherSummary(
  targets: readonly PayableEntry[],
  blocked: readonly PayableEntry[],
): string {
  return [
    `将删除 ${targets.length} 条其他应付：${targets.slice(0, 12).map((entry) => `${entry.payableNo}（${entry.sourceNoSnapshot}）`).join("、")}${targets.length > 12 ? ` 等 ${targets.length} 条` : ""}。`,
    targets.some((entry) => entry.status === "confirmed")
      ? "其中已确认的那些会先校验挂账凭证：已过账的需先在「凭证管理」红冲，再删除（确认不涉及收支流水）。"
      : "",
    blocked.length
      ? `另外 ${blocked.length} 条**本次不会删**：${blocked.slice(0, 6).map((entry) => `${entry.payableNo}——${deleteLockReason(entry)}`).join("；")}${blocked.length > 6 ? " 等" : ""}。`
      : "",
    "记录与删除原因保留在审计里，不会真的从数据库消失。",
  ]
    .filter(Boolean)
    .join(" ");
}

export function buildConfirmPayableEntryDialog(
  item: PayableEntry,
  subjectOptions: Array<{ value: string; label: string }>,
  submitConfirm: PayableConfirmRunner,
): PayableDialogState {
  return {
    title: `确认应付：${item.payableNo}`,
    fields: [
      {
        name: "confirm",
        label: `确认应付 ${item.payableNo}：${item.amount} ${item.currency}`,
        type: "info" as const,
      },
      { name: "info", label: CONFIRM_ACCRUAL_INFO, type: "info" as const },
      subjectEditField("会计科目", subjectOptions, item.subjectId),
      ...(item.invoice_type
        ? [
            {
              name: "invoice_locked",
              label: `发票类型：${invoiceTypeLabel(item.invoice_type)}${item.invoice_type === "special" && item.tax_rate ? ` / 税率 ${taxRateText(item.tax_rate)}` : ""}（已录，确认时不会被覆盖）`,
              type: "info" as const,
            },
          ]
        : invoiceFields({ rate: item.tax_rate })),
    ],
    submit: (v) => {
      const invoice = invoicePayloadOf(v);
      if ("error" in invoice) return Promise.reject(new Error(invoice.error));
      return submitConfirm(
        `/finance/payable-entries/${item.id}/confirm`,
        { subject_id: subjectValue(v.subject_id), ...invoice },
        (data) => ({
          success: isCashTransfer(data)
            ? `应付 ${item.payableNo} 已确认（${data.amount ?? item.amount} ${data.currency ?? item.currency}）：这笔是资金搬运（会计科目是资金科目，如「库存现金（备用金）」），不挂账、不会产生「贷 应付账款」的凭证；付款后按 借 ${item.subject_name ?? "该科目"} / 贷 银行账户 记一张凭证`
            : `应付 ${item.payableNo} 已确认（${data.amount ?? item.amount} ${data.currency ?? item.currency}），已生成挂账凭证（借 成本/费用，贷 应付账款）；钱未支付`,
          warning:
            "确认已完成，但接口报告资金归属异常（bank_missing）：本次确认只生成挂账凭证、不写收支流水，请刷新核对",
        }),
        "确认应付失败",
      );
    },
  };
}

export function buildBatchConfirmPayablesDialog(
  entries: readonly PayableEntry[],
  ids: readonly string[],
  subjectOptions: Array<{ value: string; label: string }>,
  submitConfirm: PayableConfirmRunner,
): PayableDialogState {
  const drafts = entries.filter((entry) => isDraft(entry) && ids.includes(entry.id));
  const totals = new Map<string, number>();
  for (const draft of drafts) {
    totals.set(draft.currency, (totals.get(draft.currency) ?? 0) + Number(draft.amount));
  }
  return {
    title: `批量确认应付（${drafts.length} 条）`,
    fields: [
      {
        name: "confirm",
        label: `确认 ${drafts.length} 条草稿应付（合计 ${[...totals.entries()].map(([currency, amount]) => `${amount.toFixed(4)} ${currency}`).join("、")}）`,
        type: "info" as const,
      },
      { name: "info", label: CONFIRM_ACCRUAL_INFO, type: "info" as const },
      subjectEditField("会计科目", subjectOptions, commonDraftSubjectId(drafts)),
      ...invoiceFields({
        type: commonInvoiceType(drafts),
        rate: commonInvoiceTaxRate(drafts),
        note: "已有发票类型的条目不会被覆盖：本批只给「未录」的条目补发票类型/税率",
      }),
    ],
    submit: (v) => {
      const invoice = invoicePayloadOf(v);
      if ("error" in invoice) return Promise.reject(new Error(invoice.error));
      return submitConfirm(
        "/finance/payable-entries/batch-confirm",
        {
          ids: drafts.map((draft) => draft.id),
          subject_id: subjectValue(v.subject_id),
          ...invoice,
        },
        (data) => {
          const amount = data.amounts?.length
            ? data.amounts.map((item) => `${item.amount} ${item.currency}`).join("、")
            : "-";
          const skipped = data.skipped_count ? `；跳过 ${data.skipped_count} 条` : "";
          const confirmed = data.confirmed_count ?? drafts.length;
          const transfer = confirmed - (data.accrual_voucher_ids?.length ?? confirmed);
          return {
            success: `已确认 ${confirmed} 条应付（${amount}）${skipped}，已生成挂账凭证（借 成本/费用，贷 应付账款）；钱未支付${transfer > 0 ? `；其中 ${transfer} 条是资金搬运（会计科目是资金科目，如「库存现金（备用金）」），不挂账、不会产生应付账款，付款时按 借 该科目 / 贷 银行账户 记` : ""}`,
            warning:
              "确认已完成，但接口报告资金归属异常（bank_missing）：本次确认只生成挂账凭证、不写收支流水，请刷新核对",
          };
        },
        "批量确认应付失败",
      );
    },
  };
}

export function buildCreateOtherPayableDialog(
  supplierOptions: Array<{ value: string; label: string }>,
  subjectOptions: Array<{ value: string; label: string }>,
  currencyCatalogue: CurrencyOption[],
  defaultCurrency: string,
  submitAction: PayableActionRunner,
): PayableDialogState {
  return {
    title: "新建其他应付（非订单支出）",
    fields: [
      {
        name: "supplier_id",
        label: "供应商",
        type: "select",
        required: true,
        canAddCategory: true,
        options: supplierOptions,
      },
      { name: "amount", label: "应付金额", type: "number", required: true },
      {
        name: "currency",
        label: "币种",
        type: "select",
        required: true,
        options: currencyOptions(currencyCatalogue),
        defaultValue: defaultCurrency,
      },
      { name: "description", label: "支出说明", required: true },
      subjectCreateField("会计科目（留空按来源自动归类）", subjectOptions),
      ...invoiceFields({ note: "选专票必须同时填税率（如房租 9%）；普票 / 无票 / 未录不拆进项税" }),
      {
        name: "confirmation_date",
        label: "确认日期",
        type: "date",
        defaultValue: new Date().toISOString().slice(0, 10),
      },
      { name: "remark", label: "备注", type: "textarea" },
    ],
    submit: (v) => {
      const invoice = invoicePayloadOf(v);
      if ("error" in invoice) return Promise.reject(new Error(invoice.error));
      return submitAction(
        "/finance/payable-entries/other",
        {
          supplier_id: v.supplier_id,
          amount: v.amount,
          currency: v.currency,
          description: v.description,
          subject_id: v.subject_id || undefined,
          ...invoice,
          confirmation_date: v.confirmation_date || undefined,
          remark: v.remark || undefined,
        },
        "其他应付已创建",
      ).then(() => undefined);
    },
  };
}

export function buildCreatePayableReconciliationDialog(
  preset: { supplierId: string; month: string } | undefined,
  supplierOptions: Array<{ value: string; label: string }>,
  orderOptions: Array<{ value: string; label: string }>,
  subjectOptions: Array<{ value: string; label: string }>,
  currencyCatalogue: CurrencyOption[],
  defaultCurrency: string,
  submitAction: PayableActionRunner,
): PayableDialogState {
  const range = preset ? monthRange(preset.month) : undefined;
  return {
    title: "创建应付对账",
    fields: [
      {
        name: "supplier_id",
        label: "供应商",
        type: "select",
        required: true,
        canAddCategory: true,
        options: supplierOptions,
        defaultValue: preset?.supplierId,
      },
      { name: "order_no", label: "订单号（可选）", type: "select", options: orderOptions },
      { name: "period_start", label: "期间开始", type: "date", required: true, defaultValue: range?.start },
      { name: "period_end", label: "期间结束", type: "date", required: true, defaultValue: range?.end },
      { name: "external_balance", label: "外部应付余额", type: "number", required: true },
      {
        name: "currency",
        label: "币种",
        type: "select",
        required: true,
        options: currencyOptions(currencyCatalogue),
        defaultValue: defaultCurrency,
      },
      subjectCreateField("会计科目", subjectOptions),
      { name: "remark", label: "备注", type: "textarea" },
    ],
    submit: (v) =>
      submitAction(
        "/finance/supplier-payable-reconciliations",
        {
          supplier_id: v.supplier_id,
          order_no: v.order_no || undefined,
          period_start: v.period_start,
          period_end: v.period_end,
          external_balance: v.external_balance,
          currency: v.currency,
          subject_id: v.subject_id || undefined,
          remark: v.remark || undefined,
        },
        "应付对账单已创建",
      ).then(() => undefined),
  };
}

export function buildConfirmReconciliationPayablesDialog(
  item: SupplierReconciliation,
  subjectOptions: Array<{ value: string; label: string }>,
  submitConfirm: PayableConfirmRunner,
): PayableDialogState {
  const count = item.details?.draft_count ?? item.flow?.draft_count ?? 0;
  const amount = item.details?.draft_amount ?? item.flow?.draft_amount;
  return {
    title: `确认应付：${item.reconciliationNo}`,
    fields: [
      {
        name: "confirm",
        label: `确认 ${count} 条草稿应付${amount ? `（合计 ${amount} ${item.currency}）` : ""}`,
        type: "info" as const,
      },
      { name: "info", label: CONFIRM_ACCRUAL_INFO, type: "info" as const },
      subjectEditField("会计科目", subjectOptions, item.subjectId),
      ...invoiceFields({
        note: "只给「尚未录发票类型」的草稿应付补值；已有发票类型的条目不会被覆盖",
      }),
    ],
    submit: async (v) => {
      const invoice = invoicePayloadOf(v);
      if ("error" in invoice) throw new Error(invoice.error);
      return submitConfirm(
        `/finance/supplier-payable-reconciliations/${item.id}/confirm-payables`,
        { subject_id: subjectValue(v.subject_id), ...invoice },
        (data) => {
          const confirmedAmount = data.confirmed_amount ?? data.amount ?? "-";
          const skipped = data.skipped_count ? `；跳过 ${data.skipped_count} 条` : "";
          const confirmed = data.confirmed_count ?? 0;
          const transfer = confirmed - (data.accrual_voucher_ids?.length ?? confirmed);
          return {
            success: `${item.reconciliationNo} 已确认 ${confirmed} 条应付（${confirmedAmount}）${skipped}，已生成挂账凭证（借 成本/费用，贷 应付账款）；钱未支付${transfer > 0 ? `；其中 ${transfer} 条是资金搬运（会计科目是资金科目，如「库存现金（备用金）」），不挂账、不会产生应付账款，付款时按 借 该科目 / 贷 银行账户 记` : ""}`,
            warning:
              "确认已完成，但接口报告资金归属异常（bank_missing）：本次确认只生成挂账凭证、不写收支流水，请刷新核对",
          };
        },
        "批量确认应付失败",
      );
    },
  };
}

export async function downloadOtherPayableTemplate(): Promise<void> {
  const response = await fetch("/api/v1/finance/payable-entries/import-template.xlsx", {
    credentials: "include",
    cache: "no-store",
  });
  if (!response.ok) throw new Error("模板下载失败");
  const url = URL.createObjectURL(await response.blob());
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "迪礼ERP-其他应付导入模板.xlsx";
  anchor.click();
  URL.revokeObjectURL(url);
}

export async function uploadOtherPayableImportFile(
  file: File,
): Promise<OtherPayableImportResult> {
  const form = new FormData();
  form.append("file", file);
  const response = await fetch("/api/v1/finance/payable-entries/import", {
    method: "POST",
    credentials: "include",
    body: form,
  });
  const body = await response.json();
  if (!response.ok || body.error) {
    throw new ApiClientError(
      body.error?.code ?? "IMPORT_FAILED",
      body.error?.message ?? "导入失败",
      body.error?.details ?? [],
    );
  }
  return body.data as OtherPayableImportResult;
}
