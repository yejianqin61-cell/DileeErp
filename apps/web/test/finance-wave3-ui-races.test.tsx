/**
 * Wave 3 前端工作台异步竞态与陈旧状态泄漏对抗测试（Vitest + Testing Library，归属 `apps/web/test/`）。
 *
 * 覆盖攻击面：
 *   1. [Race-1] `SalaryWorkspace` 快速切换月份（`2026-08` -> `2026-09` -> `2026-10`）：
 *      - 切月份瞬间旧 `ready=true` 尚未重置，不得在新月 `import-month` 完成前提前抢跑 `GET /hr/payroll-ledgers?month=2026-10`；
 *      - 旧月 `2026-09` 的慢 `import-month` 返回时，不得提前把 `2026-10` 标为 `ready=true` 导致永久空表，也不得覆盖 `2026-10` 的 `importResult`。
 *   2. [Race-2] `SalaryWorkspace` 在途变更（如单元格 PATCH 保存中）期间切换部门筛选（`生产部` -> `行政部`）：
 *      - `commitCell` / `run` 持有的旧闭包 `load()` 或晚到的旧部门 `GET /hr/payroll-ledgers?department_id=dep-1` 绝不能把当前选中的「行政部」列表覆盖回「生产部」。
 *   3. [Leak-1] `SalaryWorkspace` 批量部分付款成功后必须清理已成功行的 `amounts[ledgerId]`（回落到最新未付余额），且切换月份必须清空 `selected` 与 `amounts`。
 *   4. [Leak-2] `SalaryWorkspace` 详情弹窗（`SalaryDetailDialog`）持有静态对象快照，弹窗内点「确认」刷新列表后弹窗仍停留在「草稿」与旧按钮。
 *   5. [Precision-UI] `SalaryWorkspace` 行内「冲销」（`openUnpay`）多笔核销累加：不得出现浮点尾差或与全站不一致的四位尾零（`0.1 + 0.2` 应提示 `合计 0.3`，且大额 `DECIMAL(18,4)` 不失真）。
 *   6. [Deadlock-1] `PayableWorkspace` 跨供应商/跨币种可核销应付并存时点「全选」：不得把异币种/异供应商行强勾进 `checked + disabled` 死锁态，也不得在工具条跨币种求和。
 *   7. [Race-3] `PayableWorkspace` `openPaymentSlip` 乱序竞态：先点第 1 行付款单（慢），关闭后点第 2 行付款单（快），第 1 行慢响应返回时不得覆盖第 2 行的付款单编辑器与 `pendingIds`。
 */

import { describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import PayableWorkspace from "../components/finance/payable-workspace";
import SalaryWorkspace from "../components/finance/salary-workspace";
import { Toaster } from "../components/ui/toaster";
import { apiOk, callsTo, stubApi, type StubbedCall } from "./helpers/api-stub";

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SALARY_EP = {
  employees: "/api/v1/production/employees",
  departments: "/api/v1/production/departments",
  positions: "/api/v1/production/positions",
  ledgers: "/api/v1/hr/payroll-ledgers",
  importMonth: "/api/v1/hr/payroll-ledgers/import-month",
  payBatch: "/api/v1/hr/payroll-ledgers/pay-batch",
  payables: "/api/v1/hr/payroll-payables",
  banks: "/api/v1/finance/banks",
  subjects: "/api/v1/finance/accounting-subjects",
  currencies: "/api/v1/dictionaries/currency/items",
} as const;

const PAYABLE_EP = {
  payableSources: "/api/v1/payable-sources",
  outsourceSources: "/api/v1/production/outsource-logistics-batches/payable-sources",
  payableEntries: "/api/v1/finance/payable-entries",
  payableReconciliations: "/api/v1/finance/supplier-payable-reconciliations",
  suppliers: "/api/v1/suppliers",
  orders: "/api/v1/sales-orders",
  banks: "/api/v1/finance/banks",
  currencies: "/api/v1/dictionaries/currency/items",
  subjects: "/api/v1/finance/accounting-subjects",
} as const;

const wageSubject = {
  id: "subject-wage-payment",
  category: "成本类",
  name: "工资支付",
  balanceDirection: "借",
  sortOrder: 715,
  isActive: true,
};

const sampleBank = {
  id: "bank-1",
  bankCode: "B001",
  bankName: "农业银行",
  accountName: "迪礼公司",
  accountNumber: "5706",
  currency: "CNY",
  isActive: true,
};

const makeSalaryLedger = (overrides: Record<string, unknown> = {}) => ({
  id: "pl-1",
  ledgerNo: "PAYROLL-001",
  employeeId: "emp-1",
  periodStart: "2026-09-01T00:00:00.000Z",
  periodEnd: "2026-09-30T00:00:00.000Z",
  currency: "CNY",
  baseSalary: "5000.0000",
  productionSourceAmount: "0.0000",
  overtimeAmount: "0.0000",
  attendanceDeduction: "0.0000",
  lateDeduction: "0.0000",
  absenceDeduction: "0.0000",
  earlyLeaveDeduction: "0.0000",
  performanceAmount: "0.0000",
  allowanceAmount: "0.0000",
  housingAllowance: "0.0000",
  socialInsurance: "0.0000",
  individualTax: "0.0000",
  otherAdjustment: "0.0000",
  basicSalaryAmount: "5000.0000",
  otherAdjustmentAmount: "0.0000",
  payableAmount: "5000.0000",
  paidAmount: "0.0000",
  outstandingAmount: "5000.0000",
  status: "confirmed",
  remark: null,
  sourceSnapshot: [],
  adjustments: [],
  allocations: [],
  employee: {
    id: "emp-1",
    employeeNo: "E-001",
    name: "张三",
    employeeType: "non_workshop",
    department: { id: "dep-1", name: "生产部" },
    position: { id: "pos-1", name: "厂长" },
  },
  ...overrides,
});

const makeImportRes = (month: string, created: number) => ({
  month,
  period_start: `${month}-01`,
  period_end: `${month}-28`,
  currency: "CNY",
  candidates: created,
  created,
  existing: 0,
  not_employed: 0,
  report_count: 0,
  ledgers: [],
  skipped: [],
});

const makePayableEntry = (overrides: Record<string, unknown> = {}) => ({
  id: "entry-1",
  payableNo: "AP-001",
  orderNo: "SO-1",
  supplierId: "sup-1",
  sourceType: "other",
  sourceNoSnapshot: "仓库房租",
  quantity: "1.0000",
  unitPrice: "100.0000",
  taxRate: null,
  amount: "100.0000",
  currency: "CNY",
  confirmationDate: "2026-10-10T00:00:00.000Z",
  status: "confirmed",
  remark: null,
  createdAt: "2026-10-10T00:00:00.000Z",
  supplier_name: "泉州五金",
  paid_amount: "0.0000",
  outstanding_amount: "100.0000",
  reconciliation: null,
  ...overrides,
});

describe("Wave 3 对抗测试：SalaryWorkspace 异步竞态与状态泄漏", () => {
  it("[Race-1] 快速切月份（2026-08 -> 2026-09 -> 2026-10）：新月不得在 import-month 完成前抢跑拉列表，且旧月慢导入返回不得提前放行或覆盖新月导入结果", async () => {
    const gate09 = createDeferred();
    const gate10 = createDeferred();
    let octImportedInDb = false;
    let prematureOctGetBeforeImport = false;

    const octLedger = makeSalaryLedger({
      id: "pl-oct",
      ledgerNo: "PAYROLL-OCT",
      periodStart: "2026-10-01T00:00:00.000Z",
      periodEnd: "2026-10-31T00:00:00.000Z",
      employee: { id: "emp-oct", employeeNo: "E-OCT", name: "十月员工", employeeType: "non_workshop" },
    });

    stubApi(async (url, call) => {
      if (url.startsWith(SALARY_EP.importMonth) && call.method === "POST") {
        const { month } = JSON.parse(String(call.body)) as { month: string };
        if (month === "2026-08") return apiOk(makeImportRes("2026-08", 1));
        if (month === "2026-09") {
          await gate09.promise;
          return apiOk(makeImportRes("2026-09", 99));
        }
        if (month === "2026-10") {
          await gate10.promise;
          octImportedInDb = true;
          return apiOk(makeImportRes("2026-10", 3));
        }
      }
      if (url.startsWith(SALARY_EP.ledgers) && call.method === "GET") {
        if (url.includes("month=2026-10")) {
          if (!octImportedInDb) prematureOctGetBeforeImport = true;
          return apiOk(octImportedInDb ? [octLedger] : []);
        }
        return apiOk([makeSalaryLedger()]);
      }
      if (url.startsWith(SALARY_EP.subjects)) return apiOk([wageSubject]);
      if (url.startsWith(SALARY_EP.banks)) return apiOk([sampleBank]);
      return apiOk([]);
    });

    render(
      <>
        <SalaryWorkspace mode="ledger" initialMonth="2026-08" />
        <Toaster />
      </>,
    );
    await screen.findByTestId("page-finance-salary-ledger");

    // 第一次切到 2026-09（import-month 挂在 gate09），紧接着再切到 2026-10（import-month 挂在 gate10）
    fireEvent.change(screen.getByTestId("salary-month-filter"), { target: { value: "2026-09" } });
    const monthInput = await screen.findByTestId("salary-month-filter");
    fireEvent.change(monthInput, { target: { value: "2026-10" } });

    // 旧月 2026-09 先返回，此时 2026-10 的 import-month 仍在途！
    gate09.resolve();
    await new Promise((r) => setTimeout(r, 20));

    // 新月 2026-10 随后导入落库完成
    gate10.resolve();

    await waitFor(() =>
      expect(screen.getByTestId("salary-import-summary")).toHaveTextContent("新建 3 条"),
    );
    expect(prematureOctGetBeforeImport).toBe(false);
    expect(screen.getByText("E-OCT")).toBeVisible();
  });

  it("[Race-2] 单元格 PATCH 在途期间切换部门筛选（生产部 -> 行政部）：旧闭包触发的 load() 或晚到响应绝不能把当前行政部表格覆盖回生产部", async () => {
    const gatePatch = createDeferred();
    const departments = [
      { id: "dep-1", name: "生产部", code: "D1" },
      { id: "dep-2", name: "行政部", code: "D2" },
    ];
    const prodLedger = makeSalaryLedger({
      id: "pl-prod",
      status: "draft",
      employee: { id: "e1", employeeNo: "E-PROD", name: "车间老王", employeeType: "non_workshop", department: departments[0] },
    });
    const adminLedger = makeSalaryLedger({
      id: "pl-admin",
      status: "draft",
      employee: { id: "e2", employeeNo: "E-ADMIN", name: "行政小李", employeeType: "non_workshop", department: departments[1] },
    });

    stubApi(async (url, call) => {
      if (url.startsWith(SALARY_EP.importMonth)) return apiOk(makeImportRes("2026-09", 0));
      if (url.startsWith(SALARY_EP.departments)) return apiOk(departments);
      if (url.startsWith(SALARY_EP.subjects)) return apiOk([wageSubject]);
      if (url.startsWith(SALARY_EP.ledgers) && call.method === "PATCH") {
        await gatePatch.promise;
        return apiOk({});
      }
      if (url.startsWith(SALARY_EP.ledgers) && call.method === "GET") {
        if (url.includes("department_id=dep-2")) return apiOk([adminLedger]);
        return apiOk([prodLedger]);
      }
      return apiOk([]);
    });

    render(
      <>
        <SalaryWorkspace mode="ledger" initialMonth="2026-09" initialDepartmentId="dep-1" />
        <Toaster />
      </>,
    );
    await screen.findByTestId("page-finance-salary-ledger");
    expect(screen.getByText("E-PROD")).toBeVisible();

    // 在「生产部」发起一次慢 PATCH（commitCell 捕获了当时的 load 闭包）
    fireEvent.click(screen.getByTestId("payroll-cell-pl-prod-performance"));
    fireEvent.change(screen.getByTestId("payroll-cell-input-pl-prod-performance"), { target: { value: "300" } });
    fireEvent.keyDown(screen.getByTestId("payroll-cell-input-pl-prod-performance"), { key: "Enter" });

    // PATCH 尚未返回时，用户把部门切换到「行政部」
    const depWrapper = screen.getByTestId("salary-department-filter");
    await userEvent.click(depWrapper.querySelector("button") as HTMLElement);
    await userEvent.click(await screen.findByRole("option", { name: "行政部" }));
    await waitFor(() => expect(screen.getByText("E-ADMIN")).toBeVisible());

    // 慢 PATCH 返回并触发刷新：当前筛选已是「行政部」，绝不能把列表刷回「生产部」
    gatePatch.resolve();
    await new Promise((r) => setTimeout(r, 40));

    expect(screen.getByText("E-ADMIN")).toBeVisible();
    expect(screen.queryByText("E-PROD")).toBeNull();
  });

  it("[Leak-1] 批量付款部分支付成功后必须清理已成功行的 amounts 缓存（回落到最新未付余额），且切换月份必须清空勾选与已改金额", async () => {
    let paidOnce = false;
    stubApi(async (url, call) => {
      if (url.startsWith(SALARY_EP.importMonth)) return apiOk(makeImportRes("2026-09", 0));
      if (url.startsWith(SALARY_EP.banks)) return apiOk([sampleBank]);
      if (url.startsWith(SALARY_EP.subjects)) return apiOk([wageSubject]);
      if (url.startsWith(SALARY_EP.payBatch) && call.method === "POST") {
        paidOnce = true;
        return apiOk({
          requested_count: 1,
          succeeded_count: 1,
          failed_count: 0,
          total_amount: "1200.0000",
          bank: { id: "bank-1", bank_name: "农业银行", account_number: "5706" },
          succeeded: [{ ledger_id: "pl-1", employee_no: "E-001", employee_name: "张三", amount: "1200" }],
          failed: [],
        });
      }
      if (url.startsWith(SALARY_EP.ledgers) && call.method === "GET") {
        return apiOk([
          makeSalaryLedger(
            paidOnce
              ? { status: "partially_paid", paidAmount: "1200.0000", outstandingAmount: "3800.0000" }
              : { status: "confirmed", paidAmount: "0.0000", outstandingAmount: "5000.0000" },
          ),
        ]);
      }
      return apiOk([]);
    });

    render(
      <>
        <SalaryWorkspace mode="payments" initialMonth="2026-09" />
        <Toaster />
      </>,
    );
    await screen.findByTestId("page-finance-salary-payments");

    // 1) 行内改金额为 1200 并走批量付款
    fireEvent.change(screen.getByTestId("salary-pay-amount-pl-1"), { target: { value: "1200" } });
    await userEvent.click(screen.getByTestId("salary-pay-select-pl-1"));
    await userEvent.click(screen.getByTestId("salary-pay-batch-button"));
    await userEvent.click(screen.getByTestId("action-field-bank_id"));
    await userEvent.click(await screen.findByRole("option", { name: /农业银行/ }));
    fireEvent.click(screen.getByTestId("action-dialog-submit"));

    // 刷新后未付变为 3800：行内输入框必须同步显示 3800，不能残留上一次编辑的 1200
    await waitFor(() =>
      expect(screen.getByTestId("payroll-cell-pl-1-outstanding")).toHaveTextContent("3800"),
    );
    expect((screen.getByTestId("salary-pay-amount-pl-1") as HTMLInputElement).value).toBe("3800");

    // 2) 再次勾选并改金额，然后切换月份 -> 勾选与临时金额必须清空
    await userEvent.click(screen.getByTestId("salary-pay-select-pl-1"));
    fireEvent.change(screen.getByTestId("salary-pay-amount-pl-1"), { target: { value: "500" } });
    expect(screen.getByTestId("salary-pay-batch-summary")).toHaveTextContent("已选 1 人");

    fireEvent.change(screen.getByTestId("salary-month-filter"), { target: { value: "2026-10" } });
    await waitFor(() =>
      expect(screen.getByTestId("salary-pay-batch-summary")).toHaveTextContent("已选 0 人 / 合计 0"),
    );
    expect((screen.getByTestId("salary-pay-amount-pl-1") as HTMLInputElement).value).toBe("3800");
  });

  it("[Leak-2] SalaryDetailDialog 快照同步：在台账详情弹窗内点击「确认」刷新列表后，弹窗内状态与操作按钮必须同步更新为「已确认」", async () => {
    let confirmed = false;
    stubApi(async (url, call) => {
      if (url.startsWith(SALARY_EP.importMonth)) return apiOk(makeImportRes("2026-09", 0));
      if (url.startsWith(SALARY_EP.subjects)) return apiOk([wageSubject]);
      if (url.endsWith("/hr/payroll-ledgers/pl-1/confirm") && call.method === "POST") {
        confirmed = true;
        return apiOk({});
      }
      if (url.startsWith(SALARY_EP.ledgers) && call.method === "GET") {
        return apiOk([makeSalaryLedger({ status: confirmed ? "confirmed" : "draft" })]);
      }
      return apiOk([]);
    });

    render(
      <>
        <SalaryWorkspace mode="ledger" initialMonth="2026-09" />
        <Toaster />
      </>,
    );
    await screen.findByTestId("page-finance-salary-ledger");

    await userEvent.click(within(screen.getByTestId("salary-actions-pl-1")).getByRole("button", { name: "详情" }));
    const dialog = await screen.findByTestId("finance-record-detail");
    expect(within(dialog).getByText("草稿")).toBeVisible();

    // 在详情弹窗底部的操作栏直接点「确认」
    await userEvent.click(within(dialog).getByRole("button", { name: "确认" }));

    await waitFor(() => expect(within(dialog).getByText("已确认")).toBeVisible());
    expect(within(dialog).queryByRole("button", { name: "确认" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "回到草稿" })).toBeVisible();
  });

  it("[Precision-UI] openUnpay 冲销工资付款合计：大额 DECIMAL(18,4) 多笔核销累加不丢分毫，且按 formatSalaryDecimal 去尾零展示", async () => {
    const highPaidLedger = makeSalaryLedger({
      id: "pl-high",
      status: "partially_paid",
      paidAmount: "10000000000000.0003",
      outstandingAmount: "100.0000",
      allocations: [
        {
          id: "a1",
          amount: "10000000000000.0001",
          status: "active",
          payment: { paymentNo: "SP-1", status: "posted", paymentDate: "2026-09-10", bankId: "bank-1" },
        },
        {
          id: "a2",
          amount: "0.0002",
          status: "active",
          payment: { paymentNo: "SP-2", status: "posted", paymentDate: "2026-09-11", bankId: "bank-1" },
        },
      ],
    });

    stubApi(async (url, call) => {
      if (url.startsWith(SALARY_EP.importMonth)) return apiOk(makeImportRes("2026-09", 0));
      if (url.startsWith(SALARY_EP.banks)) return apiOk([sampleBank]);
      if (url.startsWith(SALARY_EP.subjects)) return apiOk([wageSubject]);
      if (url.endsWith("/hr/payroll-ledgers/pl-high/unpay") && call.method === "POST") return apiOk({});
      if (url.startsWith(SALARY_EP.ledgers) && call.method === "GET") return apiOk([highPaidLedger]);
      return apiOk([]);
    });

    render(
      <>
        <SalaryWorkspace mode="payments" initialMonth="2026-09" />
        <Toaster />
      </>,
    );
    await screen.findByTestId("page-finance-salary-payments");

    await userEvent.click(screen.getByTestId("salary-unpay-button-pl-high"));
    fireEvent.change(screen.getByTestId("action-field-reason"), { target: { value: "账号退汇重发" } });
    fireEvent.click(screen.getByTestId("action-dialog-submit"));

    // Number("10000000000000.0001") + Number("0.0002") 在 IEEE-754 下会算成 10000000000000.0000（丢掉 .0003）
    await waitFor(() =>
      expect(
        screen
          .getAllByTestId("toast-item")
          .some((item) => item.textContent?.includes("合计 10000000000000.0003")),
      ).toBe(true),
    );
  });
});

describe("Wave 3 对抗测试：PayableWorkspace 选择死锁与异步竞态", () => {
  function stubPayableEnv(
    entries: unknown[],
    extra?: (url: string, call: StubbedCall) => Response | undefined | Promise<Response | undefined>,
  ) {
    return stubApi(async (url, call) => {
      const injected = await extra?.(url, call);
      if (injected) return injected;
      if (url === PAYABLE_EP.payableEntries || url.startsWith(`${PAYABLE_EP.payableEntries}?`)) {
        return apiOk(entries);
      }
      for (const path of Object.values(PAYABLE_EP)) {
        if (url === path || url.startsWith(`${path}?`)) return apiOk([]);
      }
      return apiOk({});
    });
  }

  it("[Deadlock-1] 跨供应商/跨币种可核销应付并存时点「全选」：不得把异币种/异供应商行勾进 checked+disabled 死锁态，也不得在工具条跨币种相加", async () => {
    const entryCny = makePayableEntry({
      id: "entry-cny",
      payableNo: "AP-CNY",
      supplierId: "sup-1",
      supplier_name: "泉州五金",
      currency: "CNY",
      amount: "100.0000",
      outstanding_amount: "100.0000",
    });
    const entryUsd = makePayableEntry({
      id: "entry-usd",
      payableNo: "AP-USD",
      supplierId: "sup-2",
      supplier_name: "绍兴纺织",
      currency: "USD",
      amount: "200.0000",
      outstanding_amount: "200.0000",
    });

    stubPayableEnv([entryCny, entryUsd]);
    render(
      <>
        <PayableWorkspace tab="reconciliations" testId="page-finance-payable" />
        <Toaster />
      </>,
    );
    await screen.findByTestId("page-finance-payable");

    await userEvent.click(screen.getByTestId("payable-select-all"));

    const cnyBox = screen.getByTestId("payable-select-entry-cny") as HTMLInputElement;
    const usdBox = screen.getByTestId("payable-select-entry-usd") as HTMLInputElement;
    expect(cnyBox.checked).toBe(true);
    expect(usdBox.checked && usdBox.disabled).toBe(false);
    expect(usdBox.checked).toBe(false);
    expect(screen.getByTestId("payable-merge-hint")).toHaveTextContent("未核销余额合计 100");
  });

  it("[Race-3] openPaymentSlip 乱序竞态：先点第 1 行付款单（慢），关闭后点第 2 行付款单（快），第 1 行慢响应返回时不得覆盖第 2 行的付款单编辑器", async () => {
    const gateSlip1 = createDeferred();
    const e1 = makePayableEntry({ id: "e1", payableNo: "AP-001", status: "draft", amount: "500.0000" });
    const e2 = makePayableEntry({ id: "e2", payableNo: "AP-002", status: "draft", amount: "300.0000" });

    const makeDraft = (no: string, id: string, amount: string, name: string) => ({
      kind: "payment",
      slip_no: no,
      slip_date: "2026-10-10",
      slip_method: "银行转账",
      counterparty_name: name,
      our_bank_name: "农行",
      our_bank_account: "5706",
      counterparty_bank_name: "",
      counterparty_bank_account: "",
      currency: "CNY",
      exchange_rate: "",
      amount_cny: "",
      attachment_count: 1,
      remark: "",
      maker: "财务",
      source_entry_ids: [id],
      lines: [
        { summary: "货款", general_subject: "应付账款", detail_subject: "", debit: amount, credit: "", remark: "" },
        { summary: "付款", general_subject: "银行存款", detail_subject: "", debit: "", credit: amount, remark: "" },
      ],
    });

    const calls = stubPayableEnv([e1, e2], async (url, call) => {
      if (call.method === "POST" && url.endsWith("/payment-slips/draft")) {
        const body = JSON.parse(String(call.body)) as { payable_entry_ids: string[] };
        if (body.payable_entry_ids[0] === "e1") {
          await gateSlip1.promise;
          return apiOk({ slips: [makeDraft("FK-001", "e1", "500", "旧供应商A")] });
        }
        return apiOk({ slips: [makeDraft("FK-002", "e2", "300", "新供应商B")] });
      }
      return undefined;
    });

    render(
      <>
        <PayableWorkspace tab="reconciliations" testId="page-finance-payable" />
        <Toaster />
      </>,
    );
    await screen.findByTestId("page-finance-payable");

    await userEvent.click(screen.getByTestId("payable-slip-e1"));
    fireEvent.keyDown(document, { key: "Escape" });
    await userEvent.click(screen.getByTestId("payable-slip-e2"));

    const editor = await screen.findByTestId("payment-slip-editor");
    await waitFor(() =>
      expect((within(editor).getByTestId("payment-slip-editor-counterparty") as HTMLInputElement).value).toBe("新供应商B"),
    );

    gateSlip1.resolve();
    await new Promise((r) => setTimeout(r, 30));

    expect(callsTo(calls, "/payment-slips/draft")).toHaveLength(2);
    expect((within(editor).getByTestId("payment-slip-editor-counterparty") as HTMLInputElement).value).toBe("新供应商B");
  });
});
