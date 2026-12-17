"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActionDialog, type ActionField } from "../ui/action-dialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SearchableSelect } from "../ui/searchable-select";
import { ErrorState, LoadingState } from "../feedback/states";
import { apiGet, apiPatch, apiPost, apiRequest } from "../../lib/api-client";
import { fuzzyMatch } from "../../lib/fuzzy-search";
import { ACCOUNTING_SUBJECTS_PATH, toSubjectOptions, type AccountingSubject } from "../../lib/accounting-subjects";
import { currencyOptions, fetchCurrencyOptions, type CurrencyOption } from "../../lib/currency-catalogue";
import { downloadFile } from "../../lib/download";
import {
  SALARY_AUTO_HINT,
  SALARY_CATEGORY_FIELDS,
  SALARY_CATEGORY_LABELS,
  SALARY_EDITABLE_STATUSES,
  SALARY_LOCKED_HINT,
  SALARY_PAYABLE_STATUS_LABELS,
  SALARY_STATUS_LABELS,
  SUBJECT_KEEP_SOURCE,
  buildCreateSalaryLedgerFields,
  buildEditSalaryLedgerFields,
  canPaySalaryLedger,
  computeSelectedSalaryTotal,
  currentSalaryDate,
  currentSalaryMonth,
  formatSalaryDecimal,
  isSalaryLedgerSelectable,
  postedSalaryAllocations,
  resolvePostedSalaryBank,
  salaryBankLabel,
  salaryDay,
  salaryMessageOf,
  salaryPayableHint,
  salarySubjectValue,
  validateSalaryPayAmount,
  type PayrollPayable,
  type SalaryAllocationRow,
  type SalaryBankRef,
  type SalaryBatchPayResult,
  type SalaryDepartment,
  type SalaryDialogState,
  type SalaryEmployee,
  type SalaryImportResult,
  type SalaryLedger,
  type SalaryMode,
  type SalaryPosition,
} from "../../lib/finance-salary";
import { notifyError, notifySuccess } from "../ui/toaster";
import { PayrollSheet, type PayrollSheetColumn } from "./payroll-sheet";
import { SalaryDetailDialog } from "./salary-detail-dialog";

export type { SalaryMode };

export default function SalaryWorkspace({
  mode,
  testId = mode === "payments" ? "page-finance-salary-payments" : "page-finance-salary-ledger",
  initialMonth = "",
  initialDepartmentId = "",
  initialPositionId = "",
}: {
  mode: SalaryMode;
  testId?: string;
  initialMonth?: string;
  initialDepartmentId?: string;
  initialPositionId?: string;
}) {
  const [month, setMonth] = useState(initialMonth || currentSalaryMonth());
  const [departmentId, setDepartmentId] = useState(initialDepartmentId);
  const [positionId, setPositionId] = useState(initialPositionId);
  const [employeeQuery, setEmployeeQuery] = useState("");
  const [departments, setDepartments] = useState<SalaryDepartment[]>([]);
  const [positions, setPositions] = useState<SalaryPosition[]>([]);
  const [employees, setEmployees] = useState<SalaryEmployee[]>([]);
  const [ledgers, setLedgers] = useState<SalaryLedger[]>([]);
  const [payables, setPayables] = useState<PayrollPayable[]>([]);
  const [currencyCatalogue, setCurrencyCatalogue] = useState<CurrencyOption[]>([]);
  const [banks, setBanks] = useState<SalaryBankRef[]>([]);
  const [subjects, setSubjects] = useState<AccountingSubject[]>([]);
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [paying, setPaying] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [paymentDate, setPaymentDate] = useState(() => currentSalaryDate());
  const [paymentMethod, setPaymentMethod] = useState("银行转账");
  const [importResult, setImportResult] = useState<SalaryImportResult | null>(null);
  const [importError, setImportError] = useState("");
  const [importing, setImporting] = useState(false);
  const [readyMonth, setReadyMonth] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [dialog, setDialog] = useState<SalaryDialogState | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);

  const importSeqRef = useRef(0);
  const loadSeqRef = useRef(0);

  const detail = useMemo(
    () => (detailId ? ledgers.find((item) => item.id === detailId) ?? null : null),
    [detailId, ledgers],
  );

  const currencyDefault = (preferred: string) => {
    const options = currencyOptions(currencyCatalogue);
    return options.some((option) => option.value === preferred) ? preferred : (options[0]?.value ?? preferred);
  };
  const bankOptions = useMemo(
    () =>
      banks
        .filter((bank) => bank.isActive)
        .map((bank) => ({ value: bank.id, label: `${bank.bankName} / ${bank.accountNumber}（${bank.currency}）` })),
    [banks],
  );
  const subjectOptions = useMemo(
    () => toSubjectOptions(subjects.filter((subject) => subject.isActive)).map((option) => ({ value: option.id, label: option.label })),
    [subjects],
  );
  const wagePaymentSubjectId = useMemo(
    () => subjects.find((subject) => subject.isActive && subject.name === "工资支付")?.id ?? null,
    [subjects],
  );

  const bankField = (label: string): ActionField => ({
    name: "bank_id",
    label,
    type: "select",
    required: true,
    options: bankOptions,
    placeholder: "请选择发放银行",
  });

  const subjectField = (): ActionField => ({
    name: "subject_id",
    label: "会计科目",
    type: "searchable-select",
    options: [{ value: SUBJECT_KEEP_SOURCE, label: "（不指定，按来源自动归类为「工资支付」）" }, ...subjectOptions],
    defaultValue: wagePaymentSubjectId ?? SUBJECT_KEEP_SOURCE,
    placeholder: "请选择会计科目",
  });

  useEffect(() => {
    let cancelled = false;
    void fetchCurrencyOptions().then((options) => {
      if (!cancelled) setCurrencyCatalogue(options);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      apiGet<SalaryDepartment[]>("/production/departments"),
      apiGet<SalaryPosition[]>(departmentId ? `/production/positions?department_id=${departmentId}` : "/production/positions"),
    ])
      .then(([d, p]) => {
        if (!cancelled) {
          setDepartments(d.data);
          setPositions(p.data);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setDepartments([]);
          setPositions([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [departmentId]);

  const runImport = useCallback(
    async (silent = false) => {
      const seq = ++importSeqRef.current;
      const targetMonth = month;
      setImporting(true);
      setReadyMonth("");
      setImportError("");
      try {
        const result = await apiPost<SalaryImportResult>("/hr/payroll-ledgers/import-month", { month: targetMonth });
        if (seq !== importSeqRef.current) return;
        setImportResult(result.data);
        if (result.data.created && !silent) notifySuccess(`已自动导入本月 ${result.data.created} 名员工的工资台账`);
      } catch (cause) {
        if (seq !== importSeqRef.current) return;
        setImportError(salaryMessageOf(cause, "自动导入本月员工失败"));
      } finally {
        if (seq === importSeqRef.current) {
          setImporting(false);
          setReadyMonth(targetMonth);
        }
      }
    },
    [month],
  );

  useEffect(() => {
    setSelected(new Set());
    setAmounts({});
    void runImport();
  }, [runImport]);

  const load = useCallback(async () => {
    if (readyMonth !== month) return;
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams();
      if (month) params.set("month", month);
      if (departmentId) params.set("department_id", departmentId);
      if (positionId) params.set("position_id", positionId);
      const suffix = params.toString() ? `?${params.toString()}` : "";
      const [ledgerResult, payableResult, employeeResult, bankResult, subjectResult] = await Promise.all([
        apiGet<SalaryLedger[]>(`/hr/payroll-ledgers${suffix}`),
        mode === "ledger" ? apiGet<PayrollPayable[]>("/hr/payroll-payables") : Promise.resolve({ data: [] as PayrollPayable[] }),
        mode === "ledger" ? apiGet<SalaryEmployee[]>("/production/employees") : Promise.resolve({ data: [] as SalaryEmployee[] }),
        apiGet<SalaryBankRef[]>("/finance/banks").catch(() => ({ data: [] as SalaryBankRef[], meta: {} })),
        apiGet<AccountingSubject[]>(ACCOUNTING_SUBJECTS_PATH).catch(() => ({ data: [] as AccountingSubject[], meta: {} })),
      ]);
      if (seq !== loadSeqRef.current) return;
      setLedgers(ledgerResult.data);
      setPayables(payableResult.data);
      setEmployees(employeeResult.data);
      setBanks(bankResult.data);
      setSubjects(subjectResult.data);
    } catch (cause) {
      if (seq !== loadSeqRef.current) return;
      setError(salaryMessageOf(cause, "工资数据加载失败"));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [departmentId, mode, month, positionId, readyMonth]);

  const latestLoadRef = useRef(load);
  latestLoadRef.current = load;

  useEffect(() => {
    void load();
  }, [load]);

  async function run(action: Promise<unknown>, success: string) {
    setError("");
    try {
      await action;
      notifySuccess(success);
      await latestLoadRef.current();
    } catch (cause) {
      notifyError(salaryMessageOf(cause, "操作失败"));
    }
  }

  async function submitDialog(action: Promise<unknown>, success: string) {
    try {
      await action;
      notifySuccess(success);
      await latestLoadRef.current();
    } catch (cause) {
      const message = salaryMessageOf(cause, "操作失败");
      notifyError(message);
      throw new Error(message);
    }
  }

  async function commitCell(ledger: SalaryLedger, key: string, value: string) {
    const field = SALARY_CATEGORY_FIELDS[key];
    if (!field) throw new Error(`未知的工资类目：${key}`);
    try {
      await apiPatch(`/hr/payroll-ledgers/${ledger.id}`, { [field]: value });
      notifySuccess(`${ledger.employee.name} 的${SALARY_CATEGORY_LABELS[key]}已更新为 ${value}`);
      await latestLoadRef.current();
    } catch (cause) {
      const message = salaryMessageOf(cause, "保存失败");
      notifyError(message);
      throw new Error(message);
    }
  }

  function openCreate() {
    setDialog({
      title: "新建工资台账",
      fields: buildCreateSalaryLedgerFields(employees, month, currencyCatalogue, currencyDefault("CNY")),
      submit: (values) => submitDialog(apiPost("/hr/payroll-ledgers/generate", { ...values }), "工资台账已创建"),
    });
  }

  function editLedger(ledger: SalaryLedger) {
    setDialog({
      title: `编辑工资台账：${ledger.ledgerNo}`,
      fields: buildEditSalaryLedgerFields(ledger, employees, currencyCatalogue),
      submit: (values) => submitDialog(apiPatch(`/hr/payroll-ledgers/${ledger.id}`, { ...values }), "工资台账已更新（已回到草稿）"),
    });
  }

  function reopenLedger(ledger: SalaryLedger) {
    setDialog({
      title: `工资台账回退草稿：${ledger.ledgerNo}`,
      fields: [{ name: "reason", label: "回退原因", type: "textarea", required: true }],
      submit: (values) => submitDialog(apiPost(`/hr/payroll-ledgers/${ledger.id}/reopen`, values), "工资台账已回到草稿"),
    });
  }

  const selectable = useCallback(
    (ledger: SalaryLedger) => isSalaryLedgerSelectable(ledger, bankOptions.length),
    [bankOptions.length],
  );

  function checkedAmount(ledger: SalaryLedger, raw: string): string | null {
    const checked = validateSalaryPayAmount(ledger, raw);
    if (!checked.ok) {
      notifyError(checked.error);
      return null;
    }
    return checked.value;
  }

  function openPay(ledger: SalaryLedger) {
    const value = checkedAmount(ledger, amounts[ledger.id] ?? formatSalaryDecimal(ledger.outstandingAmount));
    if (!value) return;
    if (!bankOptions.length) {
      notifyError("请先在【财务 → 银行账户】建一个账户：发工资必须指定发放银行");
      return;
    }
    setDialog({
      title: `工资付款：${ledger.employee.employeeNo} / ${ledger.employee.name}`,
      fields: [
        { name: "pay_summary", label: `将向 ${ledger.employee.name} 发放 ${value}（${paymentDate} · ${paymentMethod}）`, type: "info" },
        bankField("发放银行"),
        subjectField(),
      ],
      submit: (values) => payLedgerRow(ledger, value, values.bank_id, values.subject_id),
    });
  }

  async function payLedgerRow(ledger: SalaryLedger, amount: string, bankId: string, subjectId?: string) {
    if (paying) return;
    if (!bankId) {
      const message = "请选择发放银行：发工资必须指定从哪个银行账户支出";
      notifyError(message);
      throw new Error(message);
    }
    setPaying(ledger.id);
    try {
      await apiPost(`/hr/payroll-ledgers/${ledger.id}/pay`, {
        amount,
        payment_date: paymentDate,
        payment_method: paymentMethod,
        bank_id: bankId,
        subject_id: salarySubjectValue(subjectId),
      });
      notifySuccess(`${ledger.employee.name} 已付款 ${amount}，从所选银行账户支出`);
      setAmounts((current) => {
        const next = { ...current };
        delete next[ledger.id];
        return next;
      });
      await latestLoadRef.current();
    } catch (cause) {
      const message = salaryMessageOf(cause, "付款失败");
      notifyError(message);
      throw new Error(message);
    } finally {
      setPaying("");
    }
  }

  function openUnpay(ledger: SalaryLedger, posted: SalaryAllocationRow[]) {
    const total = computeSelectedSalaryTotal(posted.map((item) => item.amount));
    setDialog({
      title: `冲销工资付款：${ledger.employee.employeeNo} / ${ledger.employee.name}`,
      fields: [{ name: "reason", label: "冲销原因", type: "textarea", required: true }],
      submit: (values) =>
        submitDialog(
          apiPost(`/hr/payroll-ledgers/${ledger.id}/unpay`, values),
          `${ledger.employee.name} 的 ${posted.length} 张工资付款已冲销（合计 ${total}）`,
        ),
    });
  }

  const payableByLedger = useMemo(() => new Map(payables.map((item) => [item.ledgerId, item])), [payables]);

  const actionColumns = (ledger: SalaryLedger) => {
    const payable = payableByLedger.get(ledger.id);
    return (
      <div className="action-row" onClick={(event) => event.stopPropagation()} data-testid={`salary-actions-${ledger.id}`}>
        <Button size="sm" variant="secondary" onClick={() => setDetailId(ledger.id)}>详情</Button>
        {ledger.status === "draft" && (
          <>
            <Button size="sm" variant="secondary" onClick={() => void run(apiPost(`/hr/payroll-ledgers/${ledger.id}/confirm`), "工资台账已确认")}>确认</Button>
            <Button size="sm" variant="secondary" onClick={() => editLedger(ledger)}>编辑</Button>
            <Button size="sm" variant="destructive" onClick={() => void run(apiRequest(`/hr/payroll-ledgers/${ledger.id}`, { method: "DELETE" }), "工资台账已删除")}>删除</Button>
          </>
        )}
        {["confirmed", "expired"].includes(ledger.status) && (
          <>
            <Button size="sm" variant="secondary" onClick={() => reopenLedger(ledger)}>回到草稿</Button>
            <Button size="sm" variant="secondary" onClick={() => editLedger(ledger)}>编辑</Button>
          </>
        )}
        {ledger.status === "confirmed" && !payable && (
          <Button size="sm" variant="secondary" onClick={() => void run(apiPost(`/hr/payroll-ledgers/${ledger.id}/payable`, {}), "工资应付已生成")}>生成应付</Button>
        )}
        {payable?.status === "draft" && (
          <Button size="sm" variant="secondary" onClick={() => void run(apiPost(`/hr/payroll-payables/${payable.id}/confirm`), "工资应付已确认")}>确认应付</Button>
        )}
        {payable && <span data-testid={`salary-payable-status-${ledger.id}`}>{SALARY_PAYABLE_STATUS_LABELS[payable.status] ?? payable.status}</span>}
        {ledger.status === "paid" && (
          <Button size="sm" variant="secondary" onClick={() => void run(apiPost(`/hr/payroll-ledgers/${ledger.id}/close`), "工资台账已关闭")}>关闭</Button>
        )}
      </div>
    );
  };

  const sheetColumns: PayrollSheetColumn<SalaryLedger>[] = [
    { key: "employeeNo", header: "工号", text: (row) => row.employee.employeeNo },
    { key: "name", header: "姓名", text: (row) => row.employee.name },
    { key: "department", header: "部门", text: (row) => row.employee.department?.name ?? "-" },
    { key: "position", header: "岗位", text: (row) => row.employee.position?.name ?? "-" },
    { key: "employeeType", header: "类型", text: (row) => (row.employee.employeeType === "workshop" ? "车间" : "非车间") },
    { key: "period", header: "周期", text: (row) => `${salaryDay(row.periodStart)} 至 ${salaryDay(row.periodEnd)}` },
    {
      key: "currency",
      header: "币种",
      text: (row) => row.currency || "CNY",
      readOnlyHint: () => "工资统一以人民币（CNY）核算；生成或编辑台账时的币种字段与此一致",
    },
    {
      key: "baseSalary",
      header: "基本工资",
      numeric: true,
      total: true,
      text: (row) => formatSalaryDecimal(row.basicSalaryAmount),
      edit: (row) => (row.employee.employeeType !== "workshop" && SALARY_EDITABLE_STATUSES.includes(row.status) ? "money" : undefined),
      readOnlyHint: (row) =>
        row.employee.employeeType === "workshop"
          ? "车间工人的基本工资由生产日报自动汇总（计件/计时），不能手工修改"
          : SALARY_EDITABLE_STATUSES.includes(row.status)
            ? undefined
            : SALARY_LOCKED_HINT,
    },
    { key: "performance", header: "绩效", numeric: true, total: true, text: (row) => formatSalaryDecimal(row.performanceAmount), edit: (row) => (SALARY_EDITABLE_STATUSES.includes(row.status) ? "money" : undefined), readOnlyHint: (row) => (SALARY_EDITABLE_STATUSES.includes(row.status) ? undefined : SALARY_LOCKED_HINT) },
    { key: "housing", header: "房补", numeric: true, total: true, text: (row) => formatSalaryDecimal(row.housingAllowance), edit: (row) => (SALARY_EDITABLE_STATUSES.includes(row.status) ? "money" : undefined), readOnlyHint: (row) => (SALARY_EDITABLE_STATUSES.includes(row.status) ? undefined : SALARY_LOCKED_HINT) },
    { key: "late", header: "迟到扣款", numeric: true, total: true, text: (row) => formatSalaryDecimal(row.lateDeduction), edit: (row) => (SALARY_EDITABLE_STATUSES.includes(row.status) ? "money" : undefined), readOnlyHint: (row) => (SALARY_EDITABLE_STATUSES.includes(row.status) ? undefined : SALARY_LOCKED_HINT) },
    { key: "absence", header: "旷工扣款", numeric: true, total: true, text: (row) => formatSalaryDecimal(row.absenceDeduction), edit: (row) => (SALARY_EDITABLE_STATUSES.includes(row.status) ? "money" : undefined), readOnlyHint: (row) => (SALARY_EDITABLE_STATUSES.includes(row.status) ? undefined : SALARY_LOCKED_HINT) },
    { key: "earlyLeave", header: "早退扣款", numeric: true, total: true, text: (row) => formatSalaryDecimal(row.earlyLeaveDeduction), edit: (row) => (SALARY_EDITABLE_STATUSES.includes(row.status) ? "money" : undefined), readOnlyHint: (row) => (SALARY_EDITABLE_STATUSES.includes(row.status) ? undefined : SALARY_LOCKED_HINT) },
    { key: "social", header: "社保", numeric: true, total: true, text: (row) => formatSalaryDecimal(row.socialInsurance), edit: (row) => (SALARY_EDITABLE_STATUSES.includes(row.status) ? "money" : undefined), readOnlyHint: (row) => (SALARY_EDITABLE_STATUSES.includes(row.status) ? "社保（个人部分）：从应发里扣除，由财务填写" : SALARY_LOCKED_HINT) },
    { key: "tax", header: "个税", numeric: true, total: true, text: (row) => formatSalaryDecimal(row.individualTax), edit: (row) => (SALARY_EDITABLE_STATUSES.includes(row.status) ? "money" : undefined), readOnlyHint: (row) => (SALARY_EDITABLE_STATUSES.includes(row.status) ? "个人所得税：从应发里扣除，由财务填写" : SALARY_LOCKED_HINT) },
    { key: "other", header: "其他增减", numeric: true, total: true, text: (row) => formatSalaryDecimal(row.otherAdjustmentAmount), readOnlyHint: () => "加班/考勤扣款/补贴/其他调整与已过账工资调整的净额（社保与个税已单列，不在这里），详情里可逐项查看" },
    { key: "payable", header: "应发", numeric: true, total: true, text: (row) => formatSalaryDecimal(row.payableAmount), readOnlyHint: () => SALARY_AUTO_HINT },
    { key: "paid", header: "已付", numeric: true, total: true, text: (row) => formatSalaryDecimal(row.paidAmount), readOnlyHint: () => "有效核销且工资付款已过账的金额合计" },
    { key: "outstanding", header: "未付", numeric: true, total: true, text: (row) => formatSalaryDecimal(row.outstandingAmount), readOnlyHint: () => SALARY_AUTO_HINT },
    { key: "status", header: "状态", text: (row) => SALARY_STATUS_LABELS[row.status] ?? row.status },
    { key: "actions", header: "操作", render: (row) => actionColumns(row) },
  ];

  const payActions = (ledger: SalaryLedger) => {
    const posted = postedSalaryAllocations(ledger);
    const noBank = bankOptions.length === 0;
    return (
      <div className="action-row" data-testid={`salary-pay-actions-${ledger.id}`} onClick={(event) => event.stopPropagation()}>
        {canPaySalaryLedger(ledger) ? (
          <>
            <input
              className="payroll-sheet-input salary-pay-input"
              data-testid={`salary-pay-amount-${ledger.id}`}
              aria-label={`付款金额（${ledger.employee.name}）`}
              inputMode="decimal"
              value={amounts[ledger.id] ?? formatSalaryDecimal(ledger.outstandingAmount)}
              onChange={(event) => setAmounts((current) => ({ ...current, [ledger.id]: event.target.value }))}
            />
            <Button size="sm" data-testid={`salary-pay-button-${ledger.id}`} disabled={paying === ledger.id || noBank} onClick={() => openPay(ledger)}>
              {paying === ledger.id ? "付款中…" : "付款"}
            </Button>
            {noBank ? (
              <span className="panel-note" data-testid={`salary-pay-bank-hint-${ledger.id}`}>
                请先在【财务 → 银行账户】建一个账户：发工资必须指定发放银行。
              </span>
            ) : null}
          </>
        ) : (
          <span className="panel-note" data-testid={`salary-pay-hint-${ledger.id}`}>{salaryPayableHint(ledger)}</span>
        )}
        {posted.length ? (
          <Button size="sm" variant="destructive" data-testid={`salary-unpay-button-${ledger.id}`} onClick={() => openUnpay(ledger, posted)}>
            冲销
          </Button>
        ) : null}
      </div>
    );
  };

  const paymentColumns: PayrollSheetColumn<SalaryLedger>[] = [
    {
      key: "select",
      header: "选择",
      render: (row) =>
        selectable(row) ? (
          <input
            type="checkbox"
            className="salary-pay-select"
            data-testid={`salary-pay-select-${row.id}`}
            aria-label={`选择 ${row.employee.name}`}
            checked={selected.has(row.id)}
            onChange={(event) => toggleOne(row.id, event.target.checked)}
          />
        ) : null,
    },
    { key: "employeeNo", header: "工号", text: (row) => row.employee.employeeNo },
    { key: "name", header: "姓名", text: (row) => row.employee.name },
    { key: "department", header: "部门", text: (row) => row.employee.department?.name ?? "-" },
    { key: "position", header: "岗位", text: (row) => row.employee.position?.name ?? "-" },
    { key: "total", header: "总工资", numeric: true, total: true, text: (row) => formatSalaryDecimal(row.payableAmount), readOnlyHint: () => "本月工资台账的应发合计（已扣社保与个税；明细见「工资台账」页）" },
    { key: "social", header: "社保", numeric: true, total: true, text: (row) => formatSalaryDecimal(row.socialInsurance), readOnlyHint: () => "个人部分社保（已在总工资里扣掉，由财务在「工资台账」页填写）" },
    { key: "tax", header: "个税", numeric: true, total: true, text: (row) => formatSalaryDecimal(row.individualTax), readOnlyHint: () => "个人所得税（已在总工资里扣掉，由财务在「工资台账」页填写）" },
    { key: "paid", header: "已付", numeric: true, total: true, text: (row) => formatSalaryDecimal(row.paidAmount), readOnlyHint: () => "有效核销且工资付款已过账的金额合计" },
    { key: "outstanding", header: "未付", numeric: true, total: true, text: (row) => formatSalaryDecimal(row.outstandingAmount), readOnlyHint: () => "总工资 − 已付" },
    {
      key: "bank",
      header: "发放银行",
      text: (row) => salaryBankLabel(resolvePostedSalaryBank(row, banks)),
      readOnlyHint: (row) =>
        resolvePostedSalaryBank(row, banks) ? "该台账已过账工资付款所用的发放银行" : "尚无已过账的工资付款，或该笔付款没有指定发放银行",
    },
    { key: "status", header: "状态", text: (row) => SALARY_STATUS_LABELS[row.status] ?? row.status },
    { key: "currency", header: "币种", text: (row) => row.currency },
    { key: "actions", header: "付款操作", render: (row) => payActions(row) },
  ];

  const visibleLedgers = useMemo(() => {
    const text = employeeQuery.trim().toLowerCase();
    if (!text) return ledgers;
    return ledgers.filter((item) =>
      fuzzyMatch(text, [item.employee.name, item.employee.employeeNo, item.employee.department?.name, item.employee.position?.name]),
    );
  }, [employeeQuery, ledgers]);

  const payableLedgers = visibleLedgers.filter(selectable);
  const selectedLedgers = payableLedgers.filter((ledger) => selected.has(ledger.id));
  const selectedTotal = computeSelectedSalaryTotal(
    selectedLedgers.map((ledger) => amounts[ledger.id] ?? formatSalaryDecimal(ledger.outstandingAmount)),
  );
  const allSelected = payableLedgers.length > 0 && selectedLedgers.length === payableLedgers.length;

  function toggleOne(ledgerId: string, checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(ledgerId);
      else next.delete(ledgerId);
      return next;
    });
  }

  function toggleAll(checked: boolean) {
    setSelected(checked ? new Set(payableLedgers.map((ledger) => ledger.id)) : new Set());
  }

  function openBatch() {
    if (!selectedLedgers.length) {
      notifyError("请先勾选要付款的员工");
      return;
    }
    const items: Array<{ ledger: SalaryLedger; amount: string }> = [];
    for (const ledger of selectedLedgers) {
      const value = checkedAmount(ledger, amounts[ledger.id] ?? formatSalaryDecimal(ledger.outstandingAmount));
      if (!value) return;
      items.push({ ledger, amount: value });
    }
    if (!bankOptions.length) {
      notifyError("请先在【财务 → 银行账户】建一个账户：发工资必须指定发放银行");
      return;
    }
    setDialog({
      title: `批量付款：${items.length} 人`,
      fields: [
        { name: "batch_summary", label: `本次共 ${items.length} 人，合计 ${selectedTotal}（付款日期 ${paymentDate} · ${paymentMethod}）`, type: "info" },
        ...items.map((item, index) => ({
          name: `batch_item_${index}`,
          label: `${item.ledger.employee.employeeNo} / ${item.ledger.employee.name}：${item.amount}`,
          type: "info" as const,
        })),
        bankField("发放银行"),
        subjectField(),
      ],
      submit: (values) => payBatchRows(items, values.bank_id, values.subject_id),
    });
  }

  async function payBatchRows(items: Array<{ ledger: SalaryLedger; amount: string }>, bankId: string, subjectId?: string) {
    if (batchBusy) return;
    if (!bankId) {
      const message = "请选择发放银行：发工资必须从银行账户支出";
      notifyError(message);
      throw new Error(message);
    }
    setBatchBusy(true);
    try {
      const result = await apiPost<SalaryBatchPayResult>("/hr/payroll-ledgers/pay-batch", {
        items: items.map((item) => ({ ledger_id: item.ledger.id, amount: item.amount })),
        payment_date: paymentDate,
        payment_method: paymentMethod,
        bank_id: bankId,
        subject_id: salarySubjectValue(subjectId),
      });
      const data = result.data;
      if (data.succeeded.length) {
        const succeededIds = new Set(data.succeeded.map((item) => item.ledger_id));
        setAmounts((current) => {
          const next = { ...current };
          for (const id of succeededIds) delete next[id];
          return next;
        });
      }
      if (!data.failed_count) {
        notifySuccess(`${data.succeeded_count} 人已付款，合计 ${formatSalaryDecimal(data.total_amount)}`);
        setSelected(new Set());
      } else {
        const reasons = data.failed.map((item) => `${item.employee_name}（${item.message}）`).join("；");
        notifyError(`批量付款：成功 ${data.succeeded_count} 人、失败 ${data.failed_count} 人 —— ${reasons}`);
        setSelected(new Set(data.failed.map((item) => item.ledger_id)));
      }
      await latestLoadRef.current();
    } catch (cause) {
      const message = salaryMessageOf(cause, "批量付款失败");
      notifyError(message);
      throw new Error(message);
    } finally {
      setBatchBusy(false);
    }
  }

  async function exportPaymentSheet() {
    setExporting(true);
    try {
      const params = new URLSearchParams();
      if (month) params.set("month", month);
      if (departmentId) params.set("department_id", departmentId);
      if (positionId) params.set("position_id", positionId);
      const suffix = params.toString() ? `?${params.toString()}` : "";
      await downloadFile(`/api/v1/hr/payroll-ledgers/payment-sheet.xlsx${suffix}`, `迪礼ERP-工资付款-${month}.xlsx`);
      notifySuccess(`已导出 ${month} 工资付款表`);
    } catch (cause) {
      notifyError(cause instanceof Error ? cause.message : "导出失败");
    } finally {
      setExporting(false);
    }
  }

  if (loading) {
    return (
      <div className="page-root page-floating finance-page" data-testid={importing ? "salary-importing" : undefined}>
        <div className="floating-window">
          <header className="floating-window-toolbar">
            <h1 className="floating-window-title">{mode === "ledger" ? "工资台账" : "工资付款"}</h1>
          </header>
          <LoadingState />
        </div>
      </div>
    );
  }

  return (
    <div className="page-root page-floating finance-page" data-testid={testId}>
      <div className="floating-window" data-testid="salary-floating-window">
        <header className="floating-window-toolbar">
          <h1 className="floating-window-title">{mode === "ledger" ? "工资台账" : "工资付款"}</h1>
          <span className="panel-note floating-window-meta">{month} · 币种 人民币（CNY） · 共 {visibleLedgers.length} 条</span>
          <span className="panel-note floating-window-meta" data-testid="salary-import-summary">
            {importing
              ? "正在导入本月员工…"
              : importError
                ? `本月导入失败：${importError}`
                : importResult
                  ? `本月在册 ${importResult.candidates} 人：新建 ${importResult.created} 条、已有 ${importResult.existing} 条、不在职 ${importResult.not_employed} 人、涉及生产日报 ${importResult.report_count} 条。`
                  : "本月尚未导入。"}
          </span>
          <div className="page-actions">
            <Button asChild variant="ghost" size="sm"><Link href="/finance/salary">← 工资管理</Link></Button>
            <Button variant="secondary" size="sm" data-testid="salary-import-button" onClick={() => void runImport(true)}>重新导入本月员工</Button>
            <Button variant="secondary" size="sm" data-testid="salary-refresh-button" onClick={() => void latestLoadRef.current()}>刷新</Button>
            {mode === "payments" ? (
              <Button variant="secondary" size="sm" data-testid="salary-payment-export" disabled={exporting || loading} onClick={() => void exportPaymentSheet()}>
                {exporting ? "导出中…" : "导出 XLSX"}
              </Button>
            ) : null}
            {mode === "ledger" ? (
              <Button size="sm" data-testid="salary-create-ledger" onClick={openCreate}>新建工资台账</Button>
            ) : null}
          </div>
        </header>

        <ActionDialog
          open={Boolean(dialog)}
          onOpenChange={(open) => {
            if (!open) setDialog(null);
          }}
          title={dialog?.title ?? "操作"}
          fields={dialog?.fields ?? []}
          onSubmit={(values) => dialog?.submit(values)}
        />

        <SalaryDetailDialog
          detail={detail}
          banks={banks}
          onClose={() => setDetailId(null)}
          renderActions={actionColumns}
        />

        {error && (
          <section className="panel">
            <ErrorState message={error} onRetry={() => void latestLoadRef.current()} />
          </section>
        )}

        {!error && (
          <>
            <div className="filter-bar floating-window-filters">
              <label>
                月份
                <Input data-testid="salary-month-filter" type="month" value={month} onChange={(event) => setMonth(event.target.value)} />
              </label>
              <label>
                部门
                <SearchableSelect
                  id="salary-department-filter"
                  testId="salary-department-filter"
                  value={departmentId || "__all"}
                  options={[{ value: "__all", label: "全部部门" }, ...departments.map((item) => ({ value: item.id, label: item.name ?? item.id }))]}
                  placeholder="全部部门"
                  label="部门"
                  searchPlaceholder="搜索部门"
                  noResultsText="没有匹配的部门"
                  onChange={(value) => {
                    setDepartmentId(value === "__all" ? "" : value);
                    setPositionId("");
                  }}
                />
              </label>
              <label>
                岗位
                <SearchableSelect
                  id="salary-position-filter"
                  testId="salary-position-filter"
                  value={positionId || "__all"}
                  options={[{ value: "__all", label: "全部岗位" }, ...positions.map((item) => ({ value: item.id, label: item.name ?? item.id }))]}
                  placeholder="全部岗位"
                  label="岗位"
                  searchPlaceholder="搜索岗位"
                  noResultsText="没有匹配的岗位"
                  onChange={(value) => setPositionId(value === "__all" ? "" : value)}
                />
              </label>
              <label>
                员工姓名/工号
                <Input data-testid="salary-employee-filter" value={employeeQuery} onChange={(event) => setEmployeeQuery(event.target.value)} placeholder="本地过滤" />
              </label>
              {mode === "payments" ? (
                <>
                  <label>
                    付款日期
                    <Input data-testid="salary-payment-date" type="date" value={paymentDate} onChange={(event) => setPaymentDate(event.target.value)} />
                  </label>
                  <label>
                    付款方式
                    <Input data-testid="salary-payment-method" value={paymentMethod} onChange={(event) => setPaymentMethod(event.target.value)} placeholder="银行转账" />
                  </label>
                </>
              ) : null}
            </div>

            {mode === "ledger" ? (
              <section className="panel floating-window-table" data-testid="salary-ledger-panel">
                <div className="panel-heading">
                  <h2>工资台账</h2>
                  <span className="panel-note">共 {visibleLedgers.length} 条</span>
                </div>
                <div className="panel-body">
                  <PayrollSheet columns={sheetColumns} rows={visibleLedgers} onCommit={commitCell} rowTestId={(row) => `payroll-row-${row.id}`} />
                </div>
              </section>
            ) : null}

            {mode === "payments" ? (
              <section className="panel floating-window-table" data-testid="salary-payment-panel">
                <div className="panel-heading">
                  <h2>工资付款</h2>
                  <label className="panel-note salary-pay-select-all">
                    <input type="checkbox" data-testid="salary-pay-select-all" checked={allSelected} disabled={!payableLedgers.length} onChange={(event) => toggleAll(event.target.checked)} /> 全选
                  </label>
                  <Button size="sm" variant="secondary" data-testid="salary-pay-batch-clear" disabled={!selectedLedgers.length} onClick={() => setSelected(new Set())}>清除选择</Button>
                  <Button size="sm" data-testid="salary-pay-batch-button" disabled={!selectedLedgers.length || batchBusy || !bankOptions.length} onClick={openBatch}>
                    批量付款（{selectedLedgers.length} 人 / 合计 {selectedTotal}）
                  </Button>
                  <span className="panel-note" data-testid="salary-pay-batch-summary">已选 {selectedLedgers.length} 人 / 合计 {selectedTotal}</span>
                  <span className="panel-note">共 {visibleLedgers.length} 条</span>
                </div>
                <div className="panel-body">
                  <PayrollSheet columns={paymentColumns} rows={visibleLedgers} rowTestId={(row) => `payroll-pay-row-${row.id}`} />
                </div>
              </section>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
