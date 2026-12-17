/**
 * 薪资工作台（工资台账 / 工资付款）—— 纯领域模型、BigInt 1e-4 金额精度护栏、银行归属与表单字段构造（无 `"use client"`）。
 */

import type { ActionField } from "../components/ui/action-dialog";
import type { AuditRow } from "../components/data/audit-columns";
import { ApiClientError } from "./api-client";
import { formatBeijingDate } from "./audit-time";
import {
  currencyOptions,
  currencyOptionsWithCurrent,
  type CurrencyOption,
} from "./currency-catalogue";

/** 工作区模式：工资台账 / 工资付款。 */
export type SalaryMode = "ledger" | "payments";

export type SalaryEmployee = {
  id: string;
  employeeNo: string;
  name: string;
  employeeType: string;
  department?: { id: string; name: string } | null;
  position?: { id: string; name: string } | null;
};

export type SalaryBankRef = {
  id: string;
  bankCode: string;
  bankName: string;
  accountName?: string;
  accountNumber: string;
  currency: string;
  isActive: boolean;
};

export type SalaryBankLink = {
  id: string;
  bankCode?: string;
  bankName: string;
  accountNumber: string;
};

export type SalaryDepartment = { id: string; name: string; code: string };
export type SalaryPosition = { id: string; name: string; code: string; departmentId: string };
export type PayrollPayable = {
  id: string;
  ledgerId: string;
  payableNo: string;
  amount: string;
  currency: string;
  status: string;
};

export type SalarySnapshotLine = {
  report_date?: string;
  order_no?: string;
  operation_name?: string;
  wage_mode?: string;
  report_count?: number;
  quantity?: string;
  duration_hours?: string;
  amount?: string;
};

export type SalaryAdjustmentRow = {
  id: string;
  adjustmentNo: string;
  adjustmentType: string;
  effect: string;
  amount: string;
  reason: string;
  status: string;
};

export type SalaryAllocationRow = {
  id: string;
  amount: string;
  status: string;
  payment?: {
    paymentNo: string;
    status: string;
    paymentDate: string;
    bankId?: string | null;
    bank?: SalaryBankLink | null;
  } | null;
};

export type SalaryLedger = AuditRow & {
  id: string;
  ledgerNo: string;
  employeeId: string;
  periodStart: string;
  periodEnd: string;
  currency: string;
  baseSalary: string;
  productionSourceAmount: string;
  overtimeAmount: string;
  attendanceDeduction: string;
  lateDeduction: string;
  absenceDeduction: string;
  earlyLeaveDeduction: string;
  performanceAmount: string;
  allowanceAmount: string;
  housingAllowance: string;
  socialInsurance: string;
  individualTax: string;
  otherAdjustment: string;
  basicSalaryAmount: string;
  otherAdjustmentAmount: string;
  payableAmount: string;
  paidAmount: string;
  outstandingAmount: string;
  status: string;
  remark: string | null;
  sourceSnapshot?: SalarySnapshotLine[];
  adjustments?: SalaryAdjustmentRow[];
  allocations?: SalaryAllocationRow[];
  employee: SalaryEmployee;
};

export type SalaryImportResult = {
  month: string;
  period_start: string;
  period_end: string;
  currency: string;
  candidates: number;
  created: number;
  existing: number;
  not_employed: number;
  report_count: number;
  ledgers: Array<{
    id: string;
    ledger_no: string;
    employee_no: string;
    employee_name: string;
    employee_type: string;
    production_amount: string;
    report_count: number;
    day_count: number;
    order_count: number;
    operation_count: number;
  }>;
  skipped: Array<{
    employee_no: string;
    employee_name: string;
    ledger_no: string;
    status: string;
    period_start: string;
    period_end: string;
  }>;
};

export type SalaryBatchPayResult = {
  requested_count: number;
  succeeded_count: number;
  failed_count: number;
  total_amount: string;
  bank: { id: string; bank_name: string; account_number: string };
  succeeded: Array<{ ledger_id: string; employee_no: string; employee_name: string; amount: string }>;
  failed: Array<{ ledger_id: string; employee_no: string; employee_name: string; amount: string; code: string; message: string }>;
};

export type SalaryDialogState = {
  title: string;
  fields: ActionField[];
  submit: (values: Record<string, string>) => Promise<void> | void;
};

export const SALARY_STATUS_LABELS: Record<string, string> = {
  draft: "草稿",
  confirmed: "已确认",
  expired: "已过期",
  partially_paid: "部分支付",
  paid: "已支付",
  closed: "已关闭",
};

export const SALARY_PAYABLE_STATUS_LABELS: Record<string, string> = {
  draft: "应付草稿",
  confirmed: "应付已确认",
  partially_paid: "应付部分支付",
  paid: "应付已支付",
  reversed: "应付已冲销",
  voided: "应付已作废",
};

export const SALARY_EDITABLE_STATUSES = ["draft", "expired"];
export const SALARY_LOCKED_HINT = "已确认/已付款台账不能直接改：请先「回到草稿」（需填原因），或用工资调整单";
export const SALARY_AUTO_HINT = "由系统按类目自动计算，不可手改";

export const SALARY_CATEGORY_FIELDS: Record<string, string> = {
  baseSalary: "base_salary",
  performance: "performance_amount",
  housing: "housing_allowance",
  late: "late_deduction",
  absence: "absence_deduction",
  earlyLeave: "early_leave_deduction",
  social: "social_insurance",
  tax: "individual_tax",
};

export const SALARY_CATEGORY_LABELS: Record<string, string> = {
  baseSalary: "基本工资",
  performance: "绩效",
  housing: "房补",
  late: "迟到扣款",
  absence: "旷工扣款",
  earlyLeave: "早退扣款",
  social: "社保",
  tax: "个税",
};

export const SUBJECT_KEEP_SOURCE = "__keep_source__";

export const salarySubjectValue = (value: string | undefined): string | undefined =>
  !value || value === SUBJECT_KEEP_SOURCE ? undefined : value;

export const salaryMessageOf = (cause: unknown, fallback: string) =>
  cause instanceof ApiClientError ? cause.message : fallback;

export const salaryDay = (value: string | null | undefined) => (value ? value.slice(0, 10) : "-");

/** 北京时间今天（YYYY-MM-DD）与当前月份（YYYY-MM），避免 00:00–07:59 CST 因 UTC 滞后回退一天/一月。 */
export const currentSalaryDate = () => formatBeijingDate(new Date());
export const currentSalaryMonth = () => currentSalaryDate().slice(0, 7);

/** 金额格式：非负、最多 4 位小数（与后端 Decimal(18,4) 同量纲）。 */
export const SALARY_MONEY_REGEX = /^\d+(?:\.\d{1,4})?$/;
const SIGNED_DECIMAL_RE = /^([+-]?)(\d+)(?:\.(\d+))?$/;

/** 将合法有符号十进制字符串或有限数字解析为精确 1e-4 BigInt 单位（拒绝 Infinity / NaN / 科学计数法 / 十六进制）。 */
export function parseSignedSalaryUnits(value: string | number | undefined | null): bigint | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return parseSignedSalaryUnits(value.toFixed(4));
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const match = SIGNED_DECIMAL_RE.exec(trimmed);
  if (!match) return null;
  const sign = match[1] === "-" ? -1n : 1n;
  const intPart = BigInt(match[2]);
  const fracPadded = (match[3] ?? "").padEnd(5, "0");
  let frac4 = BigInt(fracPadded.slice(0, 4));
  if (fracPadded[4] >= "5") frac4 += 1n;
  return sign * (intPart * 10000n + frac4);
}

/** 严格非负、最多 4 位小数且 > 0 的付款金额解析为 1e-4 BigInt 单位。 */
export function parseStrictPositiveSalaryUnits(raw: string | undefined | null): bigint | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!SALARY_MONEY_REGEX.test(trimmed)) return null;
  const units = parseSignedSalaryUnits(trimmed);
  return units !== null && units > 0n ? units : null;
}

export function formatSalaryUnits(units: bigint): string {
  if (units === 0n) return "0";
  const neg = units < 0n ? "-" : "";
  const abs = units < 0n ? -units : units;
  const intStr = (abs / 10000n).toString();
  const rem = abs % 10000n;
  if (rem === 0n) return `${neg}${intStr}`;
  const fracStr = rem.toString().padStart(4, "0").replace(/0+$/, "");
  return `${neg}${intStr}.${fracStr}`;
}

/** 金额显示：支持 DECIMAL(18,4) 全量纲无损精度，最多 4 位小数、去掉尾随零。 */
export function formatSalaryDecimal(value: string | number | undefined): string {
  const units = parseSignedSalaryUnits(value);
  return units === null ? "0" : formatSalaryUnits(units);
}

export const salaryBankLabel = (bank: SalaryBankLink | null) =>
  bank ? `${bank.bankName}（${bank.accountNumber}）` : "-";

/** 「能不能付款」的唯一判据：台账已确认/部分支付，且未付是合法的正十进制金额。 */
export const canPaySalaryLedger = (ledger: Pick<SalaryLedger, "status" | "outstandingAmount">) =>
  ["confirmed", "partially_paid"].includes(ledger.status) &&
  parseStrictPositiveSalaryUnits(ledger.outstandingAmount) !== null;

/** 能不能被勾选：可付款 + 有可用发放银行账户。 */
export const isSalaryLedgerSelectable = (
  ledger: Pick<SalaryLedger, "status" | "outstandingAmount">,
  activeBankCount: number,
) => canPaySalaryLedger(ledger) && activeBankCount > 0;

/** 付款金额本地校验（精确 1e-4 BigInt 比对，防止大额浮点精度坍缩绕过与非法未付余额 NaN 绕过）。 */
export function validateSalaryPayAmount(
  ledger: Pick<SalaryLedger, "outstandingAmount">,
  raw: string,
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  const payUnits = parseStrictPositiveSalaryUnits(trimmed);
  if (payUnits === null) {
    return { ok: false, error: "付款金额必须是不小于 0 的数字，最多 4 位小数" };
  }
  const outstandingUnits = parseStrictPositiveSalaryUnits(ledger.outstandingAmount);
  if (outstandingUnits === null || payUnits > outstandingUnits) {
    return { ok: false, error: `付款金额不能超过未付 ${formatSalaryDecimal(ledger.outstandingAmount)}` };
  }
  return { ok: true, value: trimmed };
}

/** 该台账下已过账的有效付款核销。 */
export const postedSalaryAllocations = (ledger: Pick<SalaryLedger, "allocations">): SalaryAllocationRow[] =>
  (ledger.allocations ?? []).filter((item) => item.status === "active" && item.payment?.status === "posted");

/** 解析单条核销记录上的发放银行（优先关联 bank，其次从银行池按 bankId 查找）。 */
export function resolveSalaryAllocationBank(
  allocation: SalaryAllocationRow,
  banks: readonly SalaryBankRef[],
): SalaryBankLink | null {
  if (allocation.payment?.bank) return allocation.payment.bank;
  const id = allocation.payment?.bankId;
  if (!id) return null;
  const bank = banks.find((item) => item.id === id);
  return bank ? { id: bank.id, bankName: bank.bankName, accountNumber: bank.accountNumber } : null;
}

/** 该台账最后一次已过账付款所用的发放银行。 */
export function resolvePostedSalaryBank(
  ledger: Pick<SalaryLedger, "allocations">,
  banks: readonly SalaryBankRef[],
): SalaryBankLink | null {
  const used = postedSalaryAllocations(ledger)
    .map((item) => resolveSalaryAllocationBank(item, banks))
    .filter((bank): bank is SalaryBankLink => Boolean(bank));
  return used.length ? used[used.length - 1] : null;
}

/** 不可付款时的原因说明。 */
export function salaryPayableHint(ledger: Pick<SalaryLedger, "status" | "outstandingAmount">): string {
  if (ledger.status === "draft") return "待确认：请先到「工资台账」确认本月台账";
  if (ledger.status === "expired") return "台账已过期：请先重新结算并确认";
  const outstanding = parseSignedSalaryUnits(ledger.outstandingAmount);
  if (outstanding !== null && outstanding <= 0n) return "已付清";
  if (ledger.status === "paid" || ledger.status === "closed") return "已结清";
  return "不可付款";
}

/** 勾选金额合计（BigInt 1e-4 整数单位累加；编辑态非法的负数/非十进制输入按 0 忽略，不倒扣其它员工）。 */
export function computeSelectedSalaryTotal(amounts: readonly string[]): string {
  let totalUnits = 0n;
  for (const amount of amounts) {
    const units = parseStrictPositiveSalaryUnits(amount);
    if (units !== null) totalUnits += units;
  }
  return formatSalaryUnits(totalUnits);
}

export function defaultMonthEndIso(month: string): string {
  if (!/^\d{4}-\d{2}$/.test(month)) return "";
  const year = Number(month.slice(0, 4));
  const mon = Number(month.slice(5, 7));
  if (!Number.isFinite(year) || year < 1900 || year > 9999 || mon < 1 || mon > 12) return "";
  return new Date(Date.UTC(year, mon, 0)).toISOString().slice(0, 10);
}

export function buildCreateSalaryLedgerFields(
  employees: readonly SalaryEmployee[],
  month: string,
  currencyCatalogue: readonly CurrencyOption[],
  defaultCurrency: string,
): ActionField[] {
  const monthEnd = defaultMonthEndIso(month);
  return [
    {
      name: "employee_name",
      label: "员工姓名",
      type: "select",
      required: true,
      options: employees.map((item) => ({
        value: item.name,
        label: `${item.employeeNo} / ${item.name} / ${item.employeeType === "workshop" ? "车间" : "非车间"}`,
      })),
    },
    { name: "period_start", label: "周期开始", type: "date", required: true, defaultValue: monthEnd ? `${month}-01` : "" },
    { name: "period_end", label: "周期结束", type: "date", required: true, defaultValue: monthEnd },
    { name: "currency", label: "币种", type: "select", required: true, options: currencyOptions([...currencyCatalogue]), defaultValue: defaultCurrency },
    { name: "base_salary", label: "基本工资", type: "number", defaultValue: "0" },
    { name: "performance_amount", label: "绩效", type: "number", defaultValue: "0" },
    { name: "housing_allowance", label: "房补", type: "number", defaultValue: "0" },
    { name: "late_deduction", label: "迟到扣款", type: "number", defaultValue: "0" },
    { name: "absence_deduction", label: "旷工扣款", type: "number", defaultValue: "0" },
    { name: "early_leave_deduction", label: "早退扣款", type: "number", defaultValue: "0" },
    { name: "overtime_amount", label: "加班工资（历史类目）", type: "number", defaultValue: "0" },
    { name: "attendance_deduction", label: "考勤扣款（历史类目）", type: "number", defaultValue: "0" },
    { name: "allowance_amount", label: "补贴金额（历史类目）", type: "number", defaultValue: "0" },
    { name: "social_insurance", label: "社保", type: "number", defaultValue: "0" },
    { name: "individual_tax", label: "个税", type: "number", defaultValue: "0" },
    { name: "other_adjustment", label: "其他调整", type: "number", defaultValue: "0" },
    { name: "remark", label: "备注", type: "textarea" },
  ];
}

export function buildEditSalaryLedgerFields(
  ledger: SalaryLedger,
  employees: readonly SalaryEmployee[],
  currencyCatalogue: readonly CurrencyOption[],
): ActionField[] {
  return [
    {
      name: "employee_id",
      label: "员工",
      type: "select",
      required: true,
      defaultValue: ledger.employeeId,
      options: employees.map((item) => ({ value: item.id, label: `${item.employeeNo} / ${item.name}` })),
    },
    { name: "period_start", label: "周期开始", type: "date", required: true, defaultValue: ledger.periodStart.slice(0, 10) },
    { name: "period_end", label: "周期结束", type: "date", required: true, defaultValue: ledger.periodEnd.slice(0, 10) },
    {
      name: "currency",
      label: "币种",
      type: "select",
      required: true,
      options: currencyOptionsWithCurrent([...currencyCatalogue], ledger.currency),
      defaultValue: ledger.currency,
    },
    { name: "base_salary", label: "基本工资", type: "number", defaultValue: ledger.baseSalary },
    { name: "performance_amount", label: "绩效", type: "number", defaultValue: ledger.performanceAmount },
    { name: "housing_allowance", label: "房补", type: "number", defaultValue: ledger.housingAllowance },
    { name: "late_deduction", label: "迟到扣款", type: "number", defaultValue: ledger.lateDeduction },
    { name: "absence_deduction", label: "旷工扣款", type: "number", defaultValue: ledger.absenceDeduction },
    { name: "early_leave_deduction", label: "早退扣款", type: "number", defaultValue: ledger.earlyLeaveDeduction },
    { name: "overtime_amount", label: "加班工资（历史类目）", type: "number", defaultValue: ledger.overtimeAmount },
    { name: "attendance_deduction", label: "考勤扣款（历史类目）", type: "number", defaultValue: ledger.attendanceDeduction },
    { name: "allowance_amount", label: "补贴金额（历史类目）", type: "number", defaultValue: ledger.allowanceAmount },
    { name: "social_insurance", label: "社保", type: "number", defaultValue: ledger.socialInsurance },
    { name: "individual_tax", label: "个税", type: "number", defaultValue: ledger.individualTax },
    { name: "other_adjustment", label: "其他调整", type: "number", defaultValue: ledger.otherAdjustment },
    { name: "remark", label: "备注", type: "textarea", defaultValue: ledger.remark ?? "" },
    ...(ledger.status === "confirmed" ? [{ name: "reason", label: "修改原因", type: "textarea", required: true } as ActionField] : []),
  ];
}
