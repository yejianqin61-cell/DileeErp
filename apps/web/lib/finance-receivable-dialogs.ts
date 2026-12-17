import type { ActionField } from "../components/ui/action-dialog";
import { currencyOptions, currencyOptionsWithCurrent, type CurrencyOption } from "./currency-catalogue";
import { paymentNatureOptions } from "./payment-natures";
import {
  BANK_CLEAR,
  CONFIRM_ACCRUAL_INFO,
  monthRange,
  SUBJECT_CLEAR,
  type ConfirmResult,
  type ReceivableDialogState,
  type ReceivableSource,
  type Reconciliation,
} from "./finance-receivable";

export type ReceivableActionRunner = (
  path: string,
  body: unknown,
  success: string,
  method?: "post" | "patch",
) => Promise<void>;

export type ReceivableConfirmRunner = (
  path: string,
  body: Record<string, unknown>,
  describe: (data: ConfirmResult) => { success: string; warning: string },
  failure: string,
) => Promise<void>;

const bankField = (
  label: string,
  bankOptions: Array<{ value: string; label: string }>,
  current?: string | null,
): ActionField => ({
  name: "bank_id",
  label: `${label}（可选）`,
  type: "select",
  options: [{ value: BANK_CLEAR, label: "（不指定银行）" }, ...bankOptions],
  defaultValue: current || BANK_CLEAR,
});

const bankValue = (value: string | undefined) =>
  value === BANK_CLEAR ? null : value || undefined;

const subjectCreateField = (
  label: string,
  subjectOptions: Array<{ value: string; label: string }>,
): ActionField => ({
  name: "subject_id",
  label,
  type: "searchable-select",
  options: subjectOptions,
});

const subjectEditField = (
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

const subjectValue = (value: string | undefined) =>
  value === SUBJECT_CLEAR ? null : value || undefined;

const paymentNatureField = (): ActionField => ({
  name: "payment_nature",
  label: "款项性质（收入用）",
  type: "select",
  options: paymentNatureOptions(),
  defaultValue: "balance",
});

const paymentNatureValue = (value: string | undefined) => value || null;

export function buildEditReceivableDraftDialog(
  item: ReceivableSource,
  currencyCatalogue: CurrencyOption[],
  runAction: ReceivableActionRunner,
): ReceivableDialogState {
  return {
    title: `编辑应收草稿：${item.sourceNo}`,
    fields: [
      { name: "amount", label: "应收金额", type: "number", required: true, defaultValue: item.amount },
      {
        name: "currency",
        label: "币种",
        type: "select",
        required: true,
        options: currencyOptionsWithCurrent(currencyCatalogue, item.currency),
        defaultValue: item.currency,
      },
      {
        name: "due_date",
        label: "到期日期",
        type: "date",
        defaultValue: item.dueDate ? item.dueDate.slice(0, 10) : "",
      },
      { name: "amount_reason", label: "金额原因", type: "textarea", defaultValue: item.amountReason ?? "" },
      { name: "remark", label: "备注", type: "textarea", defaultValue: item.remark ?? "" },
    ],
    submit: (v) =>
      runAction(
        `/finance/receivable-sources/${item.id}`,
        {
          amount: v.amount,
          currency: v.currency,
          due_date: v.due_date || undefined,
          amount_reason: v.amount_reason || undefined,
          remark: v.remark || undefined,
        },
        "应收草稿已更新",
        "patch",
      ),
  };
}

export function buildConfirmReceivableSourceDialog(
  item: ReceivableSource,
  subjectOptions: Array<{ value: string; label: string }>,
  submitConfirm: ReceivableConfirmRunner,
): ReceivableDialogState {
  return {
    title: `确认应收：${item.sourceNo}`,
    fields: [
      {
        name: "confirm",
        label: `确认应收 ${item.sourceNo}：${item.amount} ${item.currency}`,
        type: "info" as const,
      },
      { name: "info", label: CONFIRM_ACCRUAL_INFO, type: "info" as const },
      subjectEditField("会计科目", subjectOptions),
      paymentNatureField(),
    ],
    submit: (v) =>
      submitConfirm(
        `/finance/receivable-sources/${item.id}/confirm`,
        {
          subject_id: subjectValue(v.subject_id),
          payment_nature: paymentNatureValue(v.payment_nature),
        },
        (data) => ({
          success: `应收 ${item.sourceNo} 已确认（${data.amount ?? item.amount} ${data.currency ?? item.currency}），已生成挂账凭证（借 应收账款，贷 收入）；钱未到账`,
          warning:
            "确认已完成，但接口报告资金归属异常（bank_missing）：本次确认只生成挂账凭证、不写收支流水，请刷新核对",
        }),
        "确认应收失败",
      ),
  };
}

export function buildBatchConfirmReceivablesDialog(
  sources: readonly ReceivableSource[],
  ids: readonly string[],
  subjectOptions: Array<{ value: string; label: string }>,
  submitConfirm: ReceivableConfirmRunner,
): ReceivableDialogState {
  const drafts = sources.filter(
    (source) => source.status === "draft" && ids.includes(source.id),
  );
  const totals = new Map<string, number>();
  for (const draft of drafts) {
    totals.set(draft.currency, (totals.get(draft.currency) ?? 0) + Number(draft.amount));
  }
  return {
    title: `批量确认应收（${drafts.length} 条）`,
    fields: [
      {
        name: "confirm",
        label: `确认 ${drafts.length} 条草稿应收（合计 ${[...totals.entries()].map(([currency, amount]) => `${amount.toFixed(4)} ${currency}`).join("、")}）`,
        type: "info" as const,
      },
      { name: "info", label: CONFIRM_ACCRUAL_INFO, type: "info" as const },
      subjectEditField("会计科目", subjectOptions),
      paymentNatureField(),
    ],
    submit: (v) =>
      submitConfirm(
        "/finance/receivable-sources/batch-confirm",
        {
          ids: drafts.map((draft) => draft.id),
          subject_id: subjectValue(v.subject_id),
          payment_nature: paymentNatureValue(v.payment_nature),
        },
        (data) => {
          const amount = data.amounts?.length
            ? data.amounts.map((item) => `${item.amount} ${item.currency}`).join("、")
            : "-";
          const skipped = data.skipped_count ? `；跳过 ${data.skipped_count} 条` : "";
          return {
            success: `已确认 ${data.confirmed_count ?? drafts.length} 条应收（${amount}）${skipped}，已生成挂账凭证（借 应收账款，贷 收入）；钱未到账`,
            warning:
              "确认已完成，但接口报告资金归属异常（bank_missing）：本次确认只生成挂账凭证、不写收支流水，请刷新核对",
          };
        },
        "批量确认应收失败",
      ),
  };
}

export function buildCreateReceivableReconciliationDialog(
  preset: { customerId: string; month: string } | undefined,
  customerOptions: Array<{ value: string; label: string }>,
  orderOptions: Array<{ value: string; label: string }>,
  bankOptions: Array<{ value: string; label: string }>,
  subjectOptions: Array<{ value: string; label: string }>,
  currencyCatalogue: CurrencyOption[],
  defaultCurrency: string,
  runAction: ReceivableActionRunner,
): ReceivableDialogState {
  const range = preset ? monthRange(preset.month) : undefined;
  return {
    title: "创建应收对账",
    fields: [
      {
        name: "customer_id",
        label: "客户",
        type: "select",
        required: true,
        canAddCategory: true,
        options: customerOptions,
        defaultValue: preset?.customerId,
      },
      { name: "order_no", label: "订单号（可选）", type: "select", options: orderOptions },
      { name: "period_start", label: "期间开始", type: "date", required: true, defaultValue: range?.start },
      { name: "period_end", label: "期间结束", type: "date", required: true, defaultValue: range?.end },
      { name: "external_balance", label: "外部余额", type: "number", required: true },
      {
        name: "currency",
        label: "币种",
        type: "select",
        required: true,
        options: currencyOptions(currencyCatalogue),
        defaultValue: defaultCurrency,
      },
      bankField("回款银行", bankOptions),
      subjectCreateField("会计科目", subjectOptions),
      { name: "remark", label: "备注", type: "textarea" },
    ],
    submit: (v) =>
      runAction(
        "/finance/reconciliations",
        {
          customer_id: v.customer_id,
          order_no: v.order_no || undefined,
          period_start: v.period_start,
          period_end: v.period_end,
          external_balance: v.external_balance,
          currency: v.currency,
          bank_id: bankValue(v.bank_id),
          subject_id: v.subject_id || undefined,
          remark: v.remark || undefined,
        },
        "对账单已创建",
      ),
  };
}

export function buildConfirmReceivableReconciliationDialog(
  item: Reconciliation,
  subjectOptions: Array<{ value: string; label: string }>,
  submitConfirm: ReceivableConfirmRunner,
): ReceivableDialogState {
  const count = item.details?.draft_count ?? item.flow?.draft_count ?? 0;
  const amount = item.details?.draft_amount ?? item.flow?.draft_amount;
  return {
    title: `确认应收：${item.reconciliationNo}`,
    fields: [
      {
        name: "confirm",
        label: `确认 ${count} 条草稿应收${amount ? `（合计 ${amount} ${item.currency}）` : ""}`,
        type: "info" as const,
      },
      { name: "info", label: CONFIRM_ACCRUAL_INFO, type: "info" as const },
      subjectEditField("会计科目", subjectOptions, item.subjectId),
      paymentNatureField(),
    ],
    submit: (v) =>
      submitConfirm(
        `/finance/reconciliations/${item.id}/confirm-receivables`,
        {
          subject_id: subjectValue(v.subject_id),
          payment_nature: paymentNatureValue(v.payment_nature),
        },
        (data) => {
          const confirmedCount = data.confirmed_count ?? data.count ?? 0;
          const confirmedAmount = data.confirmed_amount ?? data.amount ?? "-";
          const currency = data.currency ?? item.currency;
          return {
            success: `${item.reconciliationNo} 已确认 ${confirmedCount} 条应收（${confirmedAmount} ${currency}），已生成挂账凭证（借 应收账款，贷 收入）；钱未到账`,
            warning:
              "确认已完成，但接口报告资金归属异常（bank_missing）：本次确认只生成挂账凭证、不写收支流水，请刷新核对",
          };
        },
        "批量确认应收失败",
      ),
  };
}
