import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import PayableWorkspace from "../components/finance/payable-workspace";
import ReceivableWorkspace from "../components/finance/receivable-workspace";
import ReceivableMergeReceiptDialog from "../components/finance/receivable-merge-receipt-dialog";
import { Toaster } from "../components/ui/toaster";
import { apiErr, apiOk, stubApi, type StubbedCall } from "./helpers/api-stub";

let anchorClicks: Array<{ download: string; href: string }> = [];
function captureDownloads() {
  anchorClicks = [];
  Object.assign(URL, {
    createObjectURL: vi.fn(() => `blob:http://localhost/${anchorClicks.length + 1}`),
    revokeObjectURL: vi.fn(),
  });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    anchorClicks.push({
      download: this.getAttribute("download") ?? "",
      href: this.getAttribute("href") ?? "",
    });
  });
}
afterEach(() => {
  Reflect.deleteProperty(URL, "createObjectURL");
  Reflect.deleteProperty(URL, "revokeObjectURL");
});

const EP = {
  payableSources: "/api/v1/payable-sources",
  outsourceSources: "/api/v1/production/outsource-logistics-batches/payable-sources",
  payableEntries: "/api/v1/finance/payable-entries",
  payableReconciliations: "/api/v1/finance/supplier-payable-reconciliations",
  receivableSources: "/api/v1/finance/receivable-sources",
  receivableReconciliations: "/api/v1/finance/reconciliations",
  customerPayments: "/api/v1/finance/customer-payments",
  suppliers: "/api/v1/suppliers",
  customers: "/api/v1/customers",
  orders: "/api/v1/sales-orders",
  banks: "/api/v1/finance/banks",
  currencies: "/api/v1/dictionaries/currency/items",
  subjects: "/api/v1/finance/accounting-subjects",
} as const;

type Handler = (
  url: string,
  call: StubbedCall,
) => Response | undefined | Promise<Response | undefined>;

function stubFinanceEnv(
  data: Partial<Record<keyof typeof EP, unknown>> = {},
  extra?: Handler,
) {
  return stubApi(async (url, call) => {
    const injected = await extra?.(url, call);
    if (injected) return injected;
    for (const [key, path] of Object.entries(EP) as Array<[keyof typeof EP, string]>) {
      if (url === path || url.startsWith(`${path}?`)) return apiOk(data[key] ?? []);
    }
    return apiOk({});
  });
}

const bodyOf = (call: StubbedCall) => JSON.parse(String(call.body)) as Record<string, unknown>;
const setValue = (testId: string, value: string) =>
  fireEvent.change(screen.getByTestId(testId), { target: { value } });

const makeSlipDraft = (kind: "payment" | "receipt", ids: string[], amount: string) => ({
  kind,
  slip_no: kind === "payment" ? "FK-202610-001" : "SK-202610-001",
  slip_date: "2026-10-10",
  slip_method: "银行转账",
  counterparty_name: "测试往来方",
  our_bank_name: "招行",
  our_bank_account: "8888",
  counterparty_bank_name: "",
  counterparty_bank_account: "",
  currency: "CNY",
  exchange_rate: "",
  amount_cny: "",
  attachment_count: 1,
  remark: "",
  maker: "财务员",
  source_entry_ids: ids,
  lines: [
    {
      summary: "款项",
      general_subject: "管理费用",
      detail_subject: "",
      debit: amount,
      credit: "",
      remark: "",
    },
    {
      summary: "银行",
      general_subject: "银行存款",
      detail_subject: "",
      debit: "",
      credit: amount,
      remark: "",
    },
  ],
});

const sampleDraftEntry = (over: Record<string, unknown> = {}) => ({
  id: "entry-1",
  payableNo: "AP-001",
  orderNo: "SO-1",
  supplierId: "sup-1",
  sourceType: "other",
  sourceNoSnapshot: "10月仓库房租",
  quantity: "1.0000",
  unitPrice: "500.0000",
  taxRate: null,
  amount: "500.0000",
  currency: "CNY",
  confirmationDate: "2026-10-10T00:00:00.000Z",
  status: "draft",
  remark: null,
  createdAt: "2026-10-10T00:00:00.000Z",
  supplier_name: "晋江大田",
  paid_amount: "0.0000",
  outstanding_amount: "500.0000",
  reconciliation: null,
  ...over,
});

const sampleReceivableSource = (over: Record<string, unknown> = {}) => ({
  id: "rec-1",
  sourceNo: "AR-001",
  orderNo: "SO-1",
  customerId: "cust-1",
  outboundId: "ob-1",
  quantity: "10.0000",
  unit: "把",
  unitPrice: "12.0000",
  taxRate: null,
  amount: "120.0000",
  currency: "USD",
  amountReason: null,
  status: "draft",
  dueDate: null,
  invoiceNo: null,
  invoiceDate: null,
  signedAtSnapshot: null,
  remark: null,
  createdAt: "2026-10-05T03:00:00.000Z",
  customer_name: "香港迪礼",
  customer_code: "C001",
  outbound_no: "OUT-001",
  product_name: "折叠伞",
  product_specification: "黑胶",
  allocated_amount: "0.0000",
  outstanding_amount: "120.0000",
  allocations: [],
  ...over,
});

describe("重构不变式验证（Section A：应付/应收组件契约）", () => {
  it("应付双击详情：来源直接用 row 不发 :id 请求；对账详情 500 后点重试（detailNonce）重新拉取并渲染子表", async () => {
    const inboundPending = {
      id: "src-1",
      orderNo: "SO-1",
      quantity: "100",
      unitPrice: "5",
      taxRate: null,
      amount: "500.0000",
      currency: "CNY",
      status: "pending_finance",
      createdAt: "2026-10-01T00:00:00.000Z",
      qcResult: "accepted",
      actualInboundQuantity: "100",
      acceptedQuantity: "100",
      conditionalQuantity: null,
      rejectedQuantity: "0",
      settlementUnitPrice: null,
      settlementTotalAmount: null,
      settlementAmountReason: null,
      rawMaterialInbound: { inboundNo: "IN-001", status: "posted" },
      supplier: { id: "sup-1", name: "晋江大田", supplierCode: "S1" },
      payable_entry: null,
    };
    const inboundReceived = {
      ...inboundPending,
      id: "src-2",
      status: "received",
      rawMaterialInbound: { inboundNo: "IN-002", status: "posted" },
      payable_entry: { id: "entry-1", payableNo: "AP-001", status: "draft" },
    };

    let reconDetailAttempts = 0;
    const reconRow = {
      id: "recon-1",
      reconciliationNo: "APREC-001",
      orderNo: null,
      supplierId: "sup-1",
      periodStart: "2026-10-01T00:00:00.000Z",
      periodEnd: "2026-10-31T00:00:00.000Z",
      payableAmountSnapshot: "500.0000",
      paymentAmountSnapshot: "0.0000",
      adjustmentAmountSnapshot: "0.0000",
      systemBalance: "500.0000",
      externalBalance: "500.0000",
      difference: "0.0000",
      currency: "CNY",
      status: "matched",
      resolutionRemark: null,
      remark: null,
      createdAt: "2026-10-31T00:00:00.000Z",
      supplier: { id: "sup-1", name: "晋江大田", supplierCode: "S1" },
      flow: {
        entry_count: 1,
        draft_count: 1,
        draft_amount: "500.0000",
        can_confirm_payables: true,
        order_nos: ["SO-1"],
        purchase_order_nos: ["PO-1"],
        material_names: ["涤纶布"],
        material_specifications: ["150D"],
      },
    };

    const calls = stubFinanceEnv(
      {
        payableSources: [inboundPending, inboundReceived],
        payableReconciliations: [reconRow],
      },
      (url) => {
        if (url === `${EP.payableReconciliations}/recon-1`) {
          reconDetailAttempts += 1;
          if (reconDetailAttempts === 1) {
            return apiErr(500, "INTERNAL_ERROR", "数据库瞬断");
          }
          return apiOk({
            ...reconRow,
            details: {
              entry_count: 1,
              draft_count: 1,
              draft_amount: "500.0000",
              can_confirm_payables: true,
              draft_entries: [
                {
                  id: "entry-1",
                  payableNo: "AP-001",
                  amount: "500.0000",
                  currency: "CNY",
                  status: "draft",
                },
              ],
              payable_entries: [
                {
                  id: "entry-1",
                  payableNo: "AP-001",
                  sourceType: "raw_material_inbound",
                  sourceNoSnapshot: "IN-001",
                  orderNo: "SO-1",
                  quantity: "100",
                  amount: "500.0000",
                  currency: "CNY",
                  status: "draft",
                  confirmationDate: "2026-10-10",
                  material_name: "涤纶布",
                  material_specification: "150D",
                  purchase_order_no: "PO-1",
                },
              ],
              pending_sources: [
                {
                  id: "src-1",
                  orderNo: "SO-1",
                  quantity: "100",
                  amount: "500.0000",
                  currency: "CNY",
                  source_type: "raw_material_inbound",
                  source_no: "IN-001",
                },
              ],
            },
          });
        }
        return undefined;
      },
    );

    const { unmount } = render(
      <>
        <PayableWorkspace tab="raw-inbound-entries" testId="page-finance-payable" />
        <Toaster />
      </>,
    );
    await screen.findByTestId("page-finance-payable");
    expect(screen.getByText("待接收 1 条 · 已接收 1 条")).toBeVisible();

    fireEvent.doubleClick(screen.getByTestId("data-table-row"));
    const detailDialog = await screen.findByTestId("finance-record-detail");
    expect(within(detailDialog).getByText("应付来源详情")).toBeVisible();
    expect(calls.filter((c) => c.url.includes("/payable-sources/src-1"))).toHaveLength(0);
    unmount();

    render(
      <>
        <PayableWorkspace tab="reconciliations" testId="page-finance-payable" />
        <Toaster />
      </>,
    );
    await screen.findByTestId("page-finance-payable");
    const reconContainer = screen.getByTestId("payable-reconciliations");
    fireEvent.doubleClick(within(reconContainer).getByTestId("data-table-row"));

    const reconModal = await screen.findByTestId("finance-record-detail");
    await waitFor(() => expect(within(reconModal).getByText("数据库瞬断")).toBeVisible());
    await userEvent.click(within(reconModal).getByTestId("error-state-retry"));

    await waitFor(() =>
      expect(within(reconModal).getByText("纳入对账的应付条目（1 条）")).toBeVisible(),
    );
    expect(within(reconModal).getByText("仍待接收的来源（1 条）")).toBeVisible();
    expect(reconDetailAttempts).toBe(2);
  });

  it("付款单队列与收款单队列：从行内单条打开草稿单据并点「确认这 1 条」，只透传该单 pendingIds，绝不误用全局勾选 selected", async () => {
    const entry1 = sampleDraftEntry({ id: "entry-1", payableNo: "AP-001" });
    const entry2 = sampleDraftEntry({ id: "entry-2", payableNo: "AP-002", amount: "300.0000" });

    const calls = stubFinanceEnv({ payableEntries: [entry1, entry2] }, (url, call) => {
      if (call.method === "POST" && url.endsWith("/payment-slips/draft")) {
        return apiOk({ slips: [makeSlipDraft("payment", ["entry-2"], "300.0000")] });
      }
      if (call.method === "POST" && url.endsWith("/payable-entries/batch-confirm")) {
        return apiOk({
          confirmed_count: 1,
          skipped_count: 0,
          amounts: [{ currency: "CNY", amount: "300.0000" }],
        });
      }
      return undefined;
    });

    const { unmount } = render(
      <>
        <PayableWorkspace tab="reconciliations" testId="page-finance-payable" />
        <Toaster />
      </>,
    );
    await screen.findByTestId("page-finance-payable");

    await userEvent.click(screen.getByTestId("payable-select-entry-1"));
    expect(screen.getByTestId("payable-selected-count")).toHaveTextContent("已选 1 条");

    await userEvent.click(screen.getByTestId("payable-slip-entry-2"));
    const confirmPendingBtn = await screen.findByTestId("payment-slip-editor-confirm-pending");
    await userEvent.click(confirmPendingBtn);

    const dialog = await screen.findByTestId("action-dialog");
    expect(within(dialog).getByText(/确认 1 条草稿应付（合计 300\.0000 CNY）/)).toBeVisible();
    fireEvent.click(screen.getByTestId("action-dialog-submit"));

    await waitFor(() =>
      expect(
        calls.filter(
          (c) => c.method === "POST" && c.url.endsWith("/payable-entries/batch-confirm"),
        ),
      ).toHaveLength(1),
    );
    const confirmCall = calls.find(
      (c) => c.method === "POST" && c.url.endsWith("/payable-entries/batch-confirm"),
    )!;
    expect(bodyOf(confirmCall).ids).toEqual(["entry-2"]);
    unmount();

    // 对称校验应收侧收款单队列
    const rec1 = sampleReceivableSource({ id: "rec-1", sourceNo: "AR-001", amount: "120.0000" });
    const rec2 = sampleReceivableSource({ id: "rec-2", sourceNo: "AR-002", amount: "260.0000" });
    const recCalls = stubFinanceEnv({ receivableSources: [rec1, rec2] }, (url, call) => {
      if (call.method === "POST" && url.endsWith("/receipt-slips/draft")) {
        return apiOk({ slips: [makeSlipDraft("receipt", ["rec-2"], "260.0000")] });
      }
      if (call.method === "POST" && url.endsWith("/receivable-sources/batch-confirm")) {
        return apiOk({
          confirmed_count: 1,
          skipped_count: 0,
          amounts: [{ currency: "USD", amount: "260.0000" }],
        });
      }
      return undefined;
    });

    render(
      <>
        <ReceivableWorkspace tab="reconciliations" testId="page-finance-receivable" />
        <Toaster />
      </>,
    );
    await screen.findByTestId("page-finance-receivable");
    await userEvent.click(screen.getByTestId("receivable-select-rec-1"));
    await userEvent.click(screen.getByTestId("receivable-slip-rec-2"));

    const recConfirmPending = await screen.findByTestId("receipt-slip-editor-confirm-pending");
    await userEvent.click(recConfirmPending);

    const recDialog = await screen.findByTestId("action-dialog");
    expect(within(recDialog).getByText(/确认 1 条草稿应收（合计 260\.0000 USD）/)).toBeVisible();
    fireEvent.click(screen.getByTestId("action-dialog-submit"));

    await waitFor(() =>
      expect(
        recCalls.filter(
          (c) => c.method === "POST" && c.url.endsWith("/receivable-sources/batch-confirm"),
        ),
      ).toHaveLength(1),
    );
    const recConfirmCall = recCalls.find(
      (c) => c.method === "POST" && c.url.endsWith("/receivable-sources/batch-confirm"),
    )!;
    expect(bodyOf(recConfirmCall).ids).toEqual(["rec-2"]);
  });

  it("应付批量删除其他应付：后端整体 422 拒绝时留在弹窗展示错误；部分行失败时逐条点名并清空勾选", async () => {
    const entry1 = sampleDraftEntry({ id: "entry-1", payableNo: "AP-001", status: "confirmed" });
    const entry2 = sampleDraftEntry({ id: "entry-2", payableNo: "AP-002", status: "draft" });

    let attempt = 0;
    stubFinanceEnv({ payableEntries: [entry1, entry2] }, (url, call) => {
      if (call.method === "POST" && url.endsWith("/payable-entries/batch-delete")) {
        attempt += 1;
        if (attempt === 1) {
          return apiErr(422, "DELETION_REASON_TOO_SHORT", "删除原因必须说明具体业务误录情况");
        }
        return apiOk({
          deleted: [
            { id: "entry-2", payable_no: "AP-002", amount: "500.0000", currency: "CNY", was_confirmed: false },
          ],
          failed: [
            {
              id: "entry-1",
              payable_no: "AP-001",
              code: "ACCRUAL_VOUCHER_POSTED",
              message: "挂账凭证 V-202610-01 已过账，请先红冲",
            },
          ],
          deleted_count: 1,
          failed_count: 1,
        });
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

    await userEvent.click(screen.getByTestId("payable-select-all"));
    await userEvent.click(screen.getByTestId("payable-batch-delete"));

    setValue("action-field-reason", "测试");
    fireEvent.click(screen.getByTestId("action-dialog-submit"));

    // 第一次整体 422 -> 留在弹窗内显示错误
    const errEl = await screen.findByTestId("action-dialog-error");
    expect(errEl).toHaveTextContent("删除原因必须说明具体业务误录情况");

    // 第二次提交返回部分失败 -> 点名 AP-001 并清空勾选
    setValue("action-field-reason", "10月房租重复录入");
    fireEvent.click(screen.getByTestId("action-dialog-submit"));

    await waitFor(() =>
      expect(
        screen
          .getAllByTestId("toast-item")
          .some((el) => el.textContent?.includes("1 条没删掉：AP-001——挂账凭证 V-202610-01 已过账，请先红冲")),
      ).toBe(true),
    );
    expect(screen.getByTestId("payable-selected-count")).toHaveTextContent("已选 0 条");
  });

  it("ReceivableMergeReceiptDialog：跨订单省略 order_no、6列 100% 配平、建单成功但过账失败保留 draftNotice 并固定 idempotency_key 重试", async () => {
    let postAttempts = 0;
    const calls = stubFinanceEnv({}, (url, call) => {
      if (call.method === "POST" && url === EP.customerPayments) {
        return apiOk({ id: "pay-draft-1", paymentNo: "RCV-202610-009" });
      }
      if (call.method === "POST" && url === `${EP.customerPayments}/pay-draft-1/post`) {
        postAttempts += 1;
        if (postAttempts === 1) {
          return apiErr(422, "BANK_PERIOD_CLOSED", "当期结账锁定");
        }
        return apiOk({ id: "pay-draft-1", status: "posted" });
      }
      return undefined;
    });

    const settled = vi.fn();
    const onOpenChange = vi.fn();
    render(
      <>
        <ReceivableMergeReceiptDialog
          open={true}
          rows={[
            {
              id: "r-1",
              sourceNo: "AR-001",
              orderNo: "SO-101",
              customerId: "c-1",
              customerName: "香港迪礼",
              currency: "USD",
              amount: "0.1000",
              outstanding: "0.1000",
            },
            {
              id: "r-2",
              sourceNo: "AR-002",
              orderNo: "SO-102",
              customerId: "c-1",
              customerName: "香港迪礼",
              currency: "USD",
              amount: "0.2000",
              outstanding: "0.2000",
            },
          ]}
          banks={[{ value: "bank-1", label: "招商银行 / 8888（基本户）" }]}
          subjects={[]}
          onOpenChange={onOpenChange}
          onSettled={settled}
        />
        <Toaster />
      </>,
    );

    const dialog = await screen.findByTestId("receivable-merge-dialog");
    expect(within(dialog).getByTestId("receivable-merge-scope")).toHaveTextContent(
      "本次收款 0.3 USD，一次核销 2 条已确认应收；涉及订单 SO-101、SO-102（跨订单：收款单不写订单号，逐条按应收自己的订单号核销）",
    );

    const headers = within(dialog).getAllByRole("columnheader");
    expect(headers).toHaveLength(6);
    const widthSum = headers.reduce(
      (sum, th) => sum + Number((th as HTMLElement).style.width.replace("%", "")),
      0,
    );
    expect(widthSum).toBe(100);

    await userEvent.click(screen.getByTestId("receivable-merge-submit"));
    const notice = await screen.findByTestId("receivable-merge-draft-notice");
    expect(notice).toHaveTextContent("RCV-202610-009");
    expect(notice).toHaveTextContent("当期结账锁定");
    expect(onOpenChange).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId("receivable-merge-submit"));
    await waitFor(() =>
      expect(settled).toHaveBeenCalledWith({ count: 2, amount: "0.3", currency: "USD" }),
    );

    const createCalls = calls.filter((c) => c.method === "POST" && c.url === EP.customerPayments);
    expect(createCalls).toHaveLength(2);
    const firstCreate = bodyOf(createCalls[0]);
    const secondCreate = bodyOf(createCalls[1]);
    expect(firstCreate.order_no).toBeUndefined();
    expect(firstCreate.amount).toBe("0.3");
    expect(firstCreate.idempotency_key).toBeTruthy();
    expect(secondCreate.idempotency_key).toBe(firstCreate.idempotency_key);
  });
});

describe("对抗攻击探针（Section B：捕获的真实缺陷复现）", () => {
  it("[BUG-1A/1B 应付快捷建供应商] 新建其他应付已填金额/说明/日期/备注 → 点「新增类目」建供应商成功后，必须恢复原弹窗、预选新供应商且保留全部已填字段", async () => {
    stubFinanceEnv(
      { suppliers: [{ id: "sup-old", name: "老供应商", supplierCode: "SUP-0001" }] },
      (url, call) => {
        if (call.method === "POST" && url === EP.suppliers) {
          return apiOk({ id: "sup-new", name: "新房东物业", supplierCode: "SUP-0088" });
        }
        return undefined;
      },
    );

    render(
      <>
        <PayableWorkspace tab="reconciliations" testId="page-finance-payable" />
        <Toaster />
      </>,
    );
    await screen.findByTestId("page-finance-payable");

    await userEvent.click(screen.getByRole("button", { name: "新建其他应付" }));
    await screen.findByText("新建其他应付（非订单支出）");

    setValue("action-field-amount", "3500");
    setValue("action-field-description", "10月仓库房租");
    setValue("action-field-confirmation_date", "2026-10-15");
    setValue("action-field-remark", "押一付三");

    await userEvent.click(screen.getByRole("button", { name: "新增类目" }));
    await screen.findByText("新建供应商");

    setValue("action-field-name", "新房东物业");
    fireEvent.click(screen.getByTestId("action-dialog-submit"));

    await waitFor(() => expect(screen.getByText("新建其他应付（非订单支出）")).toBeVisible());
    expect(screen.getByTestId("action-field-supplier_id")).toHaveTextContent("SUP-0088 / 新房东物业");
    expect(screen.getByTestId("action-field-amount")).toHaveValue(3500);
    expect(screen.getByTestId("action-field-description")).toHaveValue("10月仓库房租");
    expect(screen.getByTestId("action-field-confirmation_date")).toHaveValue("2026-10-15");
    expect(screen.getByTestId("action-field-remark")).toHaveValue("押一付三");
  });

  it("[BUG-1A/1B 应收快捷建客户] 创建应收对账已填期间/外部余额/备注 → 点「新增类目」建客户成功后，必须恢复原弹窗、预选新客户且保留全部已填字段", async () => {
    stubFinanceEnv(
      { customers: [{ id: "cust-old", name: "老客户", customerCode: "C-001" }] },
      (url, call) => {
        if (call.method === "POST" && url === EP.customers) {
          return apiOk({ id: "cust-new", name: "新海外买家", customerCode: "C-088" });
        }
        return undefined;
      },
    );

    render(
      <>
        <ReceivableWorkspace tab="reconciliations" testId="page-finance-receivable" />
        <Toaster />
      </>,
    );
    await screen.findByTestId("page-finance-receivable");

    await userEvent.click(screen.getByRole("button", { name: "创建对账" }));
    await screen.findByText("创建应收对账");

    setValue("action-field-period_start", "2026-10-01");
    setValue("action-field-period_end", "2026-10-31");
    setValue("action-field-external_balance", "12800.5");
    setValue("action-field-remark", "10月外贸对账");

    await userEvent.click(screen.getByRole("button", { name: "新增类目" }));
    await screen.findByText("新建客户");

    setValue("action-field-customer_code", "C-088");
    setValue("action-field-name", "新海外买家");
    fireEvent.click(screen.getByTestId("action-dialog-submit"));

    await waitFor(() => expect(screen.getByText("创建应收对账")).toBeVisible());
    expect(screen.getByTestId("action-field-customer_id")).toHaveTextContent("C-088 / 新海外买家");
    expect(screen.getByTestId("action-field-period_start")).toHaveValue("2026-10-01");
    expect(screen.getByTestId("action-field-period_end")).toHaveValue("2026-10-31");
    expect(screen.getByTestId("action-field-external_balance")).toHaveValue(12800.5);
    expect(screen.getByTestId("action-field-remark")).toHaveValue("10月外贸对账");
  });

  it("[BUG-1C 二级类目弹窗点取消] 在「新建供应商」弹窗点取消，应恢复原「新建其他应付」弹窗及已填草稿而非把两层弹窗全关掉", async () => {
    stubFinanceEnv({ suppliers: [] });
    render(
      <>
        <PayableWorkspace tab="reconciliations" testId="page-finance-payable" />
        <Toaster />
      </>,
    );
    await screen.findByTestId("page-finance-payable");

    await userEvent.click(screen.getByRole("button", { name: "新建其他应付" }));
    setValue("action-field-amount", "980");
    setValue("action-field-description", "水电物业费");

    await userEvent.click(screen.getByRole("button", { name: "新增类目" }));
    await screen.findByText("新建供应商");

    await userEvent.click(screen.getByTestId("action-dialog-cancel"));

    await waitFor(() => expect(screen.getByText("新建其他应付（非订单支出）")).toBeVisible());
    expect(screen.getByTestId("action-field-amount")).toHaveValue(980);
    expect(screen.getByTestId("action-field-description")).toHaveValue("水电物业费");
  });

  it("[BUG-2 应收 ActionDialog 吞错静默关窗] 编辑应收草稿 / 新建客户遭遇后端 422/409 时，弹窗必须保持打开并展示错误原因（与应付 submitAction 对齐）", async () => {
    stubFinanceEnv({ receivableSources: [sampleReceivableSource()] }, (url, call) => {
      if (call.method === "PATCH" && url === `${EP.receivableSources}/rec-1`) {
        return apiErr(422, "AMOUNT_REASON_REQUIRED", "修改应收金额必须填写金额原因");
      }
      return undefined;
    });

    render(
      <>
        <ReceivableWorkspace tab="outbound-entries" testId="page-finance-receivable" />
        <Toaster />
      </>,
    );
    await screen.findByTestId("page-finance-receivable");

    await userEvent.click(screen.getByRole("button", { name: "编辑" }));
    await screen.findByText("编辑应收草稿：AR-001");
    setValue("action-field-amount", "200.0000");
    fireEvent.click(screen.getByTestId("action-dialog-submit"));

    const dialogError = await screen.findByTestId("action-dialog-error");
    expect(dialogError).toHaveTextContent("修改应收金额必须填写金额原因");
    expect(screen.getByText("编辑应收草稿：AR-001")).toBeVisible();
  });

  it("[BUG-3 应付台账面板搜索与导出脱节] 在确认应付面板搜索框（payable-ledger-search）输入关键字筛出 1 条后点导出 Excel，导出 URL 必须带上关键字而非导出全量", async () => {
    captureDownloads();
    const calls = stubFinanceEnv({
      payableEntries: [
        sampleDraftEntry({ id: "entry-1", payableNo: "AP-001", supplier_name: "晋江大田" }),
        sampleDraftEntry({ id: "entry-2", payableNo: "AP-002", supplier_name: "泉州五金" }),
      ],
    });

    render(
      <>
        <PayableWorkspace tab="reconciliations" testId="page-finance-payable" />
        <Toaster />
      </>,
    );
    await screen.findByTestId("page-finance-payable");

    setValue("payable-ledger-search", "泉州五金");
    await waitFor(() => expect(screen.getByText("共 1 条（未付 1 / 已付 0）")).toBeVisible());

    fireEvent.click(screen.getByTestId("payable-export"));
    await waitFor(() =>
      expect(calls.filter((c) => c.url.includes("payable-entries.xlsx"))).toHaveLength(1),
    );
    const exportUrl = calls.find((c) => c.url.includes("payable-entries.xlsx"))!.url;
    expect(decodeURIComponent(exportUrl)).toContain("q=泉州五金");
  });

  it("[BUG-4 待创建对账日期缺失崩溃] 待创建对账行的日期为空串时，点行内「创建对账」不应因 monthRange('-') 抛 RangeError 崩溃", async () => {
    stubFinanceEnv({
      payableEntries: [sampleDraftEntry({ confirmationDate: "", createdAt: "" })],
    });

    render(
      <>
        <PayableWorkspace tab="reconciliations" testId="page-finance-payable" />
        <Toaster />
      </>,
    );
    await screen.findByTestId("page-finance-payable");

    const pendingContainer = screen.getByTestId("payable-pending-entries");
    await userEvent.click(within(pendingContainer).getByRole("button", { name: "创建对账" }));
    await waitFor(() => expect(screen.getByText("创建应付对账")).toBeVisible());
  });
});
