import { describe, expect, it } from "vitest";

import {
  awaitingReceipt,
  commonDraftSubjectId,
  commonInvoiceTaxRate,
  commonInvoiceType,
  day as payableDay,
  deleteLockReason,
  INVALID_TAX_RATE_HINT,
  INVOICE_TYPE_UNSET,
  invoiceEditPayloadOf,
  invoicePayloadOf,
  invoiceTypeLabel,
  isCashTransfer,
  materialText,
  mergePayableOf,
  monthOf as payableMonthOf,
  monthRange as payableMonthRange,
  PAYABLE_COLUMN_WIDTH,
  payableMessageOf,
  SUBJECT_CLEAR as PAYABLE_SUBJECT_CLEAR,
  taxRatePercent,
  taxRateText,
  type PayableEntry,
  type SupplierReconciliation,
} from "../lib/finance-payable";
import {
  buildBatchConfirmPayablesDialog,
  buildConfirmPayableEntryDialog,
  buildConfirmReconciliationPayablesDialog,
  buildEditPayableDraftDialog,
  formatBatchDeleteOtherSummary,
  formatReceivePayableMessage,
  subjectEditField,
  subjectValue,
} from "../lib/finance-payable-dialogs";
import {
  BANK_CLEAR,
  mergeReceivableOf,
  monthOf as receivableMonthOf,
  monthRange as receivableMonthRange,
  receiptAllocationTotal,
  receiptAnchorOf,
  receiptLockReasons,
  RECEIVABLE_COLUMN_WIDTH,
  receivableMessageOf,
  settleableSource,
  SUBJECT_CLEAR as RECEIVABLE_SUBJECT_CLEAR,
  type ReceivableSource,
} from "../lib/finance-receivable";
import {
  buildBatchConfirmReceivablesDialog,
  buildConfirmReceivableReconciliationDialog,
  buildConfirmReceivableSourceDialog,
  buildCreateReceivableReconciliationDialog,
} from "../lib/finance-receivable-dialogs";
import { ApiClientError } from "../lib/api-client";

const makePayableEntry = (over: Partial<PayableEntry> = {}): PayableEntry => ({
  id: "pe-1",
  payableNo: "AP-001",
  orderNo: "SO-1",
  supplierId: "sup-1",
  sourceType: "raw_material_inbound",
  sourceNoSnapshot: "IN-001",
  quantity: "10.0000",
  unitPrice: "10.0000",
  taxRate: null,
  amount: "100.0000",
  currency: "CNY",
  confirmationDate: "2026-09-10T00:00:00.000Z",
  status: "draft",
  remark: null,
  createdAt: "2026-09-10T00:00:00.000Z",
  ...over,
});

describe("财务应付/应收领域与弹窗纯函数对抗测试", () => {
  it("应付接收幂等提示：新建草稿 vs 已接收未对账 vs 已接收已对账精确分流", () => {
    const fresh = makePayableEntry({ id: "pe-new", payableNo: "AP-099" });
    expect(formatReceivePayableMessage([makePayableEntry()], fresh)).toBe(
      "已接收为应付草稿 AP-099；下一步：到「应付对账」按供应商 + 月份创建对账",
    );

    const unreconciled = makePayableEntry({
      id: "pe-1",
      payableNo: "AP-001",
      status: "draft",
      reconciliation: null,
    });
    expect(formatReceivePayableMessage([unreconciled], unreconciled)).toBe(
      "该来源此前已接收（AP-001 / 应付草稿），未重复创建；尚未纳入对账单，在「应付对账 → 待创建对账」里",
    );

    const reconciled = makePayableEntry({
      id: "pe-2",
      payableNo: "AP-002",
      status: "confirmed",
      reconciliation: {
        id: "rec-1",
        reconciliation_no: "APREC-202609-01",
        status: "matched",
        period_start: "2026-09-01",
        period_end: "2026-09-30",
      },
    });
    expect(formatReceivePayableMessage([reconciled], reconciled)).toBe(
      "该来源此前已接收（AP-002 / 应付已确认），未重复创建；已纳入对账单 APREC-202609-01",
    );
  });

  it("发票规则：新建/确认未录不传 vs 草稿编辑未录显式发 null；专票非法税率一律 INVALID_TAX_RATE", () => {
    expect(invoicePayloadOf({})).toEqual({});
    expect(invoicePayloadOf({ invoice_type: INVOICE_TYPE_UNSET, tax_rate: "13" })).toEqual({});
    expect(invoicePayloadOf({ invoice_type: "  ", tax_rate: "13" })).toEqual({});
    expect(invoicePayloadOf({ invoice_type: "general", tax_rate: "13" })).toEqual({
      invoice_type: "general",
    });
    expect(invoicePayloadOf({ invoice_type: "none", tax_rate: "9" })).toEqual({
      invoice_type: "none",
    });
    expect(invoicePayloadOf({ invoice_type: "special", tax_rate: " 13 " })).toEqual({
      invoice_type: "special",
      tax_rate: "13",
    });
    expect(invoicePayloadOf({ invoice_type: "special", tax_rate: "0.09" })).toEqual({
      invoice_type: "special",
      tax_rate: "0.09",
    });

    // 草稿编辑：未录必须显式送 null 清空
    expect(invoiceEditPayloadOf({ invoice_type: INVOICE_TYPE_UNSET, tax_rate: "13" })).toEqual({
      invoice_type: null,
    });
    expect(invoiceEditPayloadOf({ invoice_type: "", tax_rate: "" })).toEqual({
      invoice_type: null,
    });
    expect(invoiceEditPayloadOf({ invoice_type: "general", tax_rate: "13" })).toEqual({
      invoice_type: "general",
    });

    for (const badRate of [
      "",
      "   ",
      "0",
      "0.0000",
      "-13",
      "-0.13",
      "abc",
      "13%",
      "1e2",
      "NaN",
      "Infinity",
    ]) {
      expect(invoicePayloadOf({ invoice_type: "special", tax_rate: badRate })).toEqual({
        error: INVALID_TAX_RATE_HINT,
      });
      expect(invoiceEditPayloadOf({ invoice_type: "special", tax_rate: badRate })).toEqual({
        error: INVALID_TAX_RATE_HINT,
      });
    }

    expect(taxRatePercent("0.1300")).toBe("13");
    expect(taxRatePercent("0.0150")).toBe("1.5");
    expect(taxRatePercent("0.0000")).toBe("");
    expect(taxRatePercent("-0.05")).toBe("");
    expect(taxRatePercent("invalid")).toBe("");
    expect(taxRateText("0.0900")).toBe("9%");
    expect(taxRateText("0.0000")).toBe("—");
    expect(invoiceTypeLabel(null)).toBe("—");
    expect(invoiceTypeLabel("special")).toBe("专票");
    expect(invoiceTypeLabel("custom_type")).toBe("custom_type");
  });

  it("草稿编辑未触碰发票字段时不污染 PATCH（含历史脏数据：专票但无税率 / 来源带税率但未录发票类型）", async () => {
    const calls: Array<{ path: string; body: Record<string, unknown>; method?: string }> = [];
    const runner = async <T = unknown>(
      path: string,
      body: unknown,
      _success: string | ((data: T) => string),
      method?: "post" | "patch" | "delete",
    ) => {
      calls.push({ path, body: body as Record<string, unknown>, method });
      return {} as T;
    };

    // 历史脏数据 1：来源有 tax_rate=0.1300 但 invoice_type=null，仅改金额
    const dirty1 = makePayableEntry({ invoice_type: null, tax_rate: "0.1300", amount: "100.0000" });
    const dialog1 = buildEditPayableDraftDialog(dirty1, [], runner);
    await dialog1.submit({
      amount: "120.0000",
      currency: "CNY",
      confirmation_date: "2026-09-10",
      invoice_type: INVOICE_TYPE_UNSET,
      tax_rate: "",
      remark: "",
    });
    expect(calls).toHaveLength(1);
    expect("invoice_type" in calls[0].body).toBe(false);
    expect("tax_rate" in calls[0].body).toBe(false);

    // 历史脏数据 2：invoice_type="special" 但 tax_rate=null，仅改金额不应被 INVALID_TAX_RATE 误拦
    const dirty2 = makePayableEntry({ invoice_type: "special", tax_rate: null, amount: "100.0000" });
    const dialog2 = buildEditPayableDraftDialog(dirty2, [], runner);
    await dialog2.submit({
      amount: "200.0000",
      currency: "CNY",
      confirmation_date: "2026-09-10",
      invoice_type: "special",
      tax_rate: "",
      remark: "仅改金额",
    });
    expect(calls).toHaveLength(2);
    expect("invoice_type" in calls[1].body).toBe(false);

    // 主动把普票改成「未录」-> PATCH 显式发 invoice_type: null
    const generalDraft = makePayableEntry({ invoice_type: "general", tax_rate: null });
    const dialog3 = buildEditPayableDraftDialog(generalDraft, [], runner);
    await dialog3.submit({
      amount: "100.0000",
      currency: "CNY",
      confirmation_date: "2026-09-10",
      invoice_type: INVOICE_TYPE_UNSET,
      tax_rate: "",
      remark: "",
    });
    expect(calls[2].body.invoice_type).toBeNull();

    // 主动选专票且税率=0 -> 必须 reject 且不调 runner
    await expect(
      dialog3.submit({
        amount: "100.0000",
        currency: "CNY",
        confirmation_date: "2026-09-10",
        invoice_type: "special",
        tax_rate: "0",
        remark: "",
      }),
    ).rejects.toThrow(/INVALID_TAX_RATE/);
    expect(calls).toHaveLength(3);
  });

  it("会计科目哨兵、混批默认值保护与资金搬运提示分流", async () => {
    expect(PAYABLE_SUBJECT_CLEAR).toBe(RECEIVABLE_SUBJECT_CLEAR);
    expect(subjectValue(PAYABLE_SUBJECT_CLEAR)).toBeNull();
    expect(subjectValue("")).toBeUndefined();
    expect(subjectValue(undefined)).toBeUndefined();
    expect(subjectValue("sub-cash")).toBe("sub-cash");

    const editField = subjectEditField(
      "会计科目",
      [{ value: "sub-1", label: "损益类 / 管理费用" }],
      null,
    );
    expect(editField.defaultValue).toBe("");
    expect(editField.options?.[0].value).toBe(PAYABLE_SUBJECT_CLEAR);

    const cashDraft = makePayableEntry({
      id: "d1",
      subjectId: "sub-cash",
      invoice_type: "none",
      tax_rate: null,
    });
    const rentDraft = makePayableEntry({
      id: "d2",
      subjectId: "sub-rent",
      invoice_type: "special",
      tax_rate: "0.0900",
    });
    const unsetDraft = makePayableEntry({
      id: "d3",
      subjectId: null,
      invoice_type: null,
      tax_rate: null,
    });

    expect(commonDraftSubjectId([cashDraft, rentDraft])).toBeUndefined();
    expect(commonDraftSubjectId([cashDraft, unsetDraft])).toBeUndefined();
    expect(commonDraftSubjectId([unsetDraft])).toBeUndefined();
    expect(commonDraftSubjectId([])).toBeUndefined();
    expect(
      commonDraftSubjectId([cashDraft, makePayableEntry({ id: "d4", subjectId: "sub-cash" })]),
    ).toBe("sub-cash");

    expect(commonInvoiceType([cashDraft, rentDraft])).toBeNull();
    expect(commonInvoiceType([rentDraft, makePayableEntry({ invoice_type: "special" })])).toBe(
      "special",
    );
    expect(commonInvoiceTaxRate([cashDraft, rentDraft])).toBeNull();
    expect(commonInvoiceTaxRate([rentDraft, makePayableEntry({ tax_rate: "0.0900" })])).toBe(
      "0.0900",
    );

    expect(isCashTransfer({ accrual_voucher_id: null })).toBe(true);
    expect(isCashTransfer({ accrual_voucher_id: "v-1" })).toBe(false);

    let capturedDescribe!: (data: Record<string, unknown>) => { success: string; warning: string };
    const confirmRunner = async (
      _path: string,
      _body: Record<string, unknown>,
      describeFn: (data: Record<string, unknown>) => { success: string; warning: string },
    ) => {
      capturedDescribe = describeFn;
    };

    const singleDialog = buildConfirmPayableEntryDialog(
      makePayableEntry({ subject_name: "资产类 / 库存现金（备用金）" }),
      [],
      confirmRunner,
    );
    await singleDialog.submit({ subject_id: "", invoice_type: INVOICE_TYPE_UNSET, tax_rate: "" });
    expect(capturedDescribe({ accrual_voucher_id: null }).success).toMatch(
      /资金搬运.*库存现金（备用金）/,
    );
    expect(capturedDescribe({ accrual_voucher_id: "v-1" }).success).toMatch(/已生成挂账凭证/);

    const batchDialog = buildBatchConfirmPayablesDialog(
      [cashDraft, rentDraft],
      ["d1", "d2"],
      [],
      confirmRunner,
    );
    await batchDialog.submit({ subject_id: "", invoice_type: INVOICE_TYPE_UNSET, tax_rate: "" });
    expect(
      capturedDescribe({
        confirmed_count: 2,
        amounts: [{ currency: "CNY", amount: "200.0000" }],
        accrual_voucher_ids: ["v-rent"],
      }).success,
    ).toMatch(/其中 1 条是资金搬运/);

    const reconDialog = buildConfirmReconciliationPayablesDialog(
      {
        id: "r1",
        reconciliationNo: "APREC-01",
        currency: "CNY",
        flow: { draft_count: 2, draft_amount: "200.0000" },
      } as unknown as SupplierReconciliation,
      [],
      confirmRunner,
    );
    await reconDialog.submit({
      subject_id: PAYABLE_SUBJECT_CLEAR,
      invoice_type: INVOICE_TYPE_UNSET,
      tax_rate: "",
    });
    expect(
      capturedDescribe({
        confirmed_count: 2,
        confirmed_amount: "200.0000",
        accrual_voucher_ids: ["v-1"],
      }).success,
    ).toMatch(/其中 1 条是资金搬运/);
  });

  it("其他应付删除三条边界优先级与批量删除超过12条/6条摘要截断", () => {
    expect(
      deleteLockReason(
        makePayableEntry({
          sourceType: "raw_material_inbound",
          status: "paid",
          reconciliation: {
            id: "r1",
            reconciliation_no: "APREC-1",
            status: "matched",
            period_start: "",
            period_end: "",
          },
        }),
      ),
    ).toMatch(/不是「其他应付」/);

    expect(
      deleteLockReason(
        makePayableEntry({
          sourceType: "other",
          status: "paid",
          reconciliation: {
            id: "r1",
            reconciliation_no: "APREC-9",
            status: "matched",
            period_start: "",
            period_end: "",
          },
        }),
      ),
    ).toMatch(/已纳入对账单 APREC-9/);

    for (const status of ["partially_paid", "paid", "reversed"]) {
      expect(deleteLockReason(makePayableEntry({ sourceType: "other", status }))).toBe(
        "已付款核销（要先冲销那些付款）",
      );
    }
    for (const status of ["draft", "confirmed"]) {
      expect(deleteLockReason(makePayableEntry({ sourceType: "other", status }))).toBe("");
    }

    const targets = Array.from({ length: 14 }, (_, idx) =>
      makePayableEntry({
        id: `t-${idx}`,
        payableNo: `AP-T${idx + 1}`,
        sourceType: "other",
        sourceNoSnapshot: `费用${idx + 1}`,
        status: idx === 0 ? "confirmed" : "draft",
      }),
    );
    const blocked = Array.from({ length: 8 }, (_, idx) =>
      makePayableEntry({
        id: `b-${idx}`,
        payableNo: `AP-B${idx + 1}`,
        sourceType: "other",
        status: "paid",
      }),
    );
    const summary = formatBatchDeleteOtherSummary(targets, blocked);
    expect(summary).toMatch(/等 14 条/);
    expect(summary).toMatch(/已确认的那些会先校验挂账凭证/);
    expect(summary).toMatch(/另外 8 条\*\*本次不会删\*\*.*等。/);
  });

  it("辅助映射与错误提取：awaitingReceipt / materialText / mergePayableOf / mergeReceivableOf / messageOf", () => {
    expect(awaitingReceipt({ status: "pending_finance", payable_entry: null })).toBe(true);
    expect(
      awaitingReceipt({
        status: "pending_finance",
        payable_entry: { id: "e1", payableNo: "AP-1", status: "draft" },
      }),
    ).toBe(false);
    expect(awaitingReceipt({ status: "received", payable_entry: null })).toBe(false);

    expect(materialText({})).toBe("-");
    expect(materialText({ material_code: "M-01" })).toBe("M-01");
    expect(
      materialText({
        material_name: "伞布",
        material_specification: "190T",
        material_color: "藏青",
      }),
    ).toBe("伞布（190T / 藏青）");

    expect(payableDay(null)).toBe("-");
    expect(payableDay("2026-10-15T12:30:00.000Z")).toBe("2026-10-15");

    expect(
      mergePayableOf(
        makePayableEntry({
          supplier_name: null,
          supplier: { id: "sup-1", name: "泉州五金", supplierCode: "S1" },
          outstanding_amount: undefined,
        }),
      ),
    ).toMatchObject({ supplierName: "泉州五金", outstanding: "100.0000" });

    expect(
      mergeReceivableOf({
        id: "ar-1",
        sourceNo: "AR-001",
        orderNo: "SO-1",
        customerId: "c-1",
        customer_name: null,
        customer_code: "CUST-01",
        currency: "USD",
        amount: "100.0000",
        outstanding_amount: "80.0000",
      } as ReceivableSource),
    ).toMatchObject({ customerName: "CUST-01", outstanding: "80.0000" });

    expect(payableMessageOf(new ApiClientError("ERR", "后端详细原因"), "兜底")).toBe(
      "后端详细原因",
    );
    expect(payableMessageOf(new Error("网络异常"), "兜底")).toBe("兜底");
    expect(receivableMessageOf(new ApiClientError("ERR", "应收详细原因"), "兜底")).toBe(
      "应收详细原因",
    );
  });

  it("应收合并收款 BigInt 分求和、可核销判定、锚点锁、BANK_CLEAR 与 payment_nature", async () => {
    expect(
      receiptAllocationTotal([
        {
          id: "1",
          sourceNo: "AR-1",
          orderNo: "SO-1",
          customerId: "c1",
          customerName: "客A",
          currency: "USD",
          amount: "0.1000",
          outstanding: "0.1000",
        },
        {
          id: "2",
          sourceNo: "AR-2",
          orderNo: "SO-1",
          customerId: "c1",
          customerName: "客A",
          currency: "USD",
          amount: "0.2000",
          outstanding: "0.2000",
        },
      ]),
    ).toBe("0.3");

    expect(
      receiptAllocationTotal([
        {
          id: "1",
          sourceNo: "AR-1",
          orderNo: "SO-1",
          customerId: "c1",
          customerName: "客A",
          currency: "USD",
          amount: "9999999999.9999",
          outstanding: "9999999999.9999",
        },
        {
          id: "2",
          sourceNo: "AR-2",
          orderNo: "SO-2",
          customerId: "c1",
          customerName: "客A",
          currency: "USD",
          amount: "0.0001",
          outstanding: "0.0001",
        },
      ]),
    ).toBe("10000000000");

    expect(settleableSource({ status: "confirmed", outstanding_amount: "0.0001" })).toBe(true);
    expect(settleableSource({ status: "partially_paid", outstanding_amount: "80.0000" })).toBe(
      true,
    );
    expect(settleableSource({ status: "confirmed", outstanding_amount: "0.0000" })).toBe(false);
    expect(settleableSource({ status: "confirmed", outstanding_amount: "-10.0000" })).toBe(false);
    expect(settleableSource({ status: "confirmed", outstanding_amount: "1.23456" })).toBe(false);
    expect(settleableSource({ status: "draft", outstanding_amount: "80.0000" })).toBe(false);
    expect(settleableSource({ status: "paid", outstanding_amount: "0.0000" })).toBe(false);

    const anchor = receiptAnchorOf([
      {
        id: "1",
        sourceNo: "AR-1",
        orderNo: "SO-1",
        customerId: "c1",
        customerName: "香港迪礼",
        currency: "USD",
        amount: "100",
        outstanding: "100",
      },
    ])!;
    expect(receiptLockReasons(anchor, { customerId: "c2", currency: "CNY" })).toEqual([
      "不能与已选的 USD 应收合并在一次收款里（金额不跨币种合计）",
      "不能与「香港迪礼」的应收合并在一次收款里（一张收款单只对一个客户）",
    ]);

    let postedBody: Record<string, unknown> | undefined;
    const recDialog = buildCreateReceivableReconciliationDialog(
      { customerId: "c1", month: "2024-02" },
      [{ value: "c1", label: "C1 / 香港迪礼" }],
      [],
      [{ value: "b1", label: "招行" }],
      [],
      [],
      "USD",
      async (_path, body) => {
        postedBody = body as Record<string, unknown>;
      },
    );
    expect(recDialog.fields.find((f) => f.name === "period_start")?.defaultValue).toBe(
      "2024-02-01",
    );
    expect(recDialog.fields.find((f) => f.name === "period_end")?.defaultValue).toBe("2024-02-29");

    recDialog.submit({
      customer_id: "c1",
      order_no: "",
      period_start: "2024-02-01",
      period_end: "2024-02-29",
      external_balance: "100",
      currency: "USD",
      bank_id: BANK_CLEAR,
      subject_id: "",
      remark: "",
    });
    expect(postedBody?.bank_id).toBeNull();
    expect(postedBody?.subject_id).toBeUndefined();

    let confirmBody: Record<string, unknown> | undefined;
    const confirmDialog = buildConfirmReceivableSourceDialog(
      { id: "ar-1", sourceNo: "AR-1", amount: "100.0000", currency: "USD" } as ReceivableSource,
      [],
      async (_path, body) => {
        confirmBody = body;
      },
    );
    expect(confirmDialog.fields.find((f) => f.name === "payment_nature")?.defaultValue).toBe(
      "balance",
    );
    await confirmDialog.submit({ subject_id: RECEIVABLE_SUBJECT_CLEAR, payment_nature: "" });
    expect(confirmBody).toEqual({ subject_id: null, payment_nature: null });

    // 批量确认与对账确认应收
    let batchBody: Record<string, unknown> | undefined;
    const batchRec = buildBatchConfirmReceivablesDialog(
      [
        { id: "ar-1", status: "draft", amount: "50.0000", currency: "USD" } as ReceivableSource,
        { id: "ar-2", status: "confirmed", amount: "80.0000", currency: "USD" } as ReceivableSource,
      ],
      ["ar-1", "ar-2"],
      [],
      async (_path, body) => {
        batchBody = body;
      },
    );
    await batchRec.submit({ subject_id: "sub-income", payment_nature: "deposit" });
    expect(batchBody).toEqual({
      ids: ["ar-1"],
      subject_id: "sub-income",
      payment_nature: "deposit",
    });

    let reconConfirmBody: Record<string, unknown> | undefined;
    const reconConfirm = buildConfirmReceivableReconciliationDialog(
      {
        id: "r-1",
        reconciliationNo: "REC-01",
        currency: "USD",
        subjectId: "sub-default",
        flow: { draft_count: 1, draft_amount: "50.0000" },
      } as never,
      [],
      async (_path, body) => {
        reconConfirmBody = body;
      },
    );
    await reconConfirm.submit({ subject_id: "sub-default", payment_nature: "balance" });
    expect(reconConfirmBody).toEqual({ subject_id: "sub-default", payment_nature: "balance" });
  });

  it("列宽配平守卫：弹窗子表与导入错误表各自严格 100%，应付3张主表与应收4张主表业务列严格 84%", () => {
    const pct = (v: string) => Number(v.replace("%", ""));

    expect(
      pct(PAYABLE_COLUMN_WIDTH.inboundNo) +
        pct(PAYABLE_COLUMN_WIDTH.inboundOrderNo) +
        pct(PAYABLE_COLUMN_WIDTH.inboundPurchaseOrder) +
        pct(PAYABLE_COLUMN_WIDTH.inboundBatch) +
        pct(PAYABLE_COLUMN_WIDTH.inboundSupplier) +
        pct(PAYABLE_COLUMN_WIDTH.inboundMaterial) +
        pct(PAYABLE_COLUMN_WIDTH.inboundQuantity) +
        pct(PAYABLE_COLUMN_WIDTH.inboundUnitPrice) +
        pct(PAYABLE_COLUMN_WIDTH.inboundAmount) +
        pct(PAYABLE_COLUMN_WIDTH.inboundStatus) +
        pct(PAYABLE_COLUMN_WIDTH.inboundActions),
    ).toBe(84);

    expect(
      pct(PAYABLE_COLUMN_WIDTH.outsourceBatch) +
        pct(PAYABLE_COLUMN_WIDTH.outsourceReceipt) +
        pct(PAYABLE_COLUMN_WIDTH.outsourceOrderNo) +
        pct(PAYABLE_COLUMN_WIDTH.outsourcePurchaseOrder) +
        pct(PAYABLE_COLUMN_WIDTH.outsourceSupplier) +
        pct(PAYABLE_COLUMN_WIDTH.outsourceMaterial) +
        pct(PAYABLE_COLUMN_WIDTH.outsourceQuantity) +
        pct(PAYABLE_COLUMN_WIDTH.outsourceUnitPrice) +
        pct(PAYABLE_COLUMN_WIDTH.outsourceAmount) +
        pct(PAYABLE_COLUMN_WIDTH.outsourceStatus) +
        pct(PAYABLE_COLUMN_WIDTH.outsourceActions),
    ).toBe(84);

    expect(
      pct(PAYABLE_COLUMN_WIDTH.pendingSupplier) +
        pct(PAYABLE_COLUMN_WIDTH.pendingPayableNo) +
        pct(PAYABLE_COLUMN_WIDTH.pendingMonth) +
        pct(PAYABLE_COLUMN_WIDTH.pendingSourceNo) +
        pct(PAYABLE_COLUMN_WIDTH.pendingOrderNo) +
        pct(PAYABLE_COLUMN_WIDTH.pendingPurchaseOrder) +
        pct(PAYABLE_COLUMN_WIDTH.pendingMaterial) +
        pct(PAYABLE_COLUMN_WIDTH.pendingSpecification) +
        pct(PAYABLE_COLUMN_WIDTH.pendingAmount) +
        pct(PAYABLE_COLUMN_WIDTH.pendingConfirmationDate) +
        pct(PAYABLE_COLUMN_WIDTH.pendingActions),
    ).toBe(84);

    expect(
      pct(PAYABLE_COLUMN_WIDTH.allocationPaymentNo) +
        pct(PAYABLE_COLUMN_WIDTH.allocationDate) +
        pct(PAYABLE_COLUMN_WIDTH.allocationStatus) +
        pct(PAYABLE_COLUMN_WIDTH.allocationAmount),
    ).toBe(100);
    expect(
      pct(PAYABLE_COLUMN_WIDTH.detailPayableNo) +
        pct(PAYABLE_COLUMN_WIDTH.detailMaterial) +
        pct(PAYABLE_COLUMN_WIDTH.detailSpecification) +
        pct(PAYABLE_COLUMN_WIDTH.detailPurchaseOrder) +
        pct(PAYABLE_COLUMN_WIDTH.detailSourceNo) +
        pct(PAYABLE_COLUMN_WIDTH.detailOrderNo) +
        pct(PAYABLE_COLUMN_WIDTH.detailAmount) +
        pct(PAYABLE_COLUMN_WIDTH.detailStatus),
    ).toBe(100);
    expect(
      pct(PAYABLE_COLUMN_WIDTH.detailPendingSourceNo) +
        pct(PAYABLE_COLUMN_WIDTH.detailPendingOrderNo) +
        pct(PAYABLE_COLUMN_WIDTH.detailPendingQuantity) +
        pct(PAYABLE_COLUMN_WIDTH.detailPendingAmount),
    ).toBe(100);
    expect(
      pct(PAYABLE_COLUMN_WIDTH.importErrorRow) +
        pct(PAYABLE_COLUMN_WIDTH.importErrorField) +
        pct(PAYABLE_COLUMN_WIDTH.importErrorReason),
    ).toBe(100);

    expect(
      pct(RECEIVABLE_COLUMN_WIDTH.sourceNo) +
        pct(RECEIVABLE_COLUMN_WIDTH.orderNo) +
        pct(RECEIVABLE_COLUMN_WIDTH.customer) +
        pct(RECEIVABLE_COLUMN_WIDTH.outbound) +
        pct(RECEIVABLE_COLUMN_WIDTH.product) +
        pct(RECEIVABLE_COLUMN_WIDTH.quantity) +
        pct(RECEIVABLE_COLUMN_WIDTH.amount) +
        pct(RECEIVABLE_COLUMN_WIDTH.outstanding) +
        pct(RECEIVABLE_COLUMN_WIDTH.status) +
        pct(RECEIVABLE_COLUMN_WIDTH.sourceActions),
    ).toBe(84);
    expect(
      pct(RECEIVABLE_COLUMN_WIDTH.selection) +
        pct(RECEIVABLE_COLUMN_WIDTH.ledgerSourceNo) +
        pct(RECEIVABLE_COLUMN_WIDTH.ledgerOrderNo) +
        pct(RECEIVABLE_COLUMN_WIDTH.ledgerCustomer) +
        pct(RECEIVABLE_COLUMN_WIDTH.ledgerAmount) +
        pct(RECEIVABLE_COLUMN_WIDTH.ledgerDue) +
        pct(RECEIVABLE_COLUMN_WIDTH.ledgerStatus) +
        pct(RECEIVABLE_COLUMN_WIDTH.ledgerActions),
    ).toBe(84);
    expect(
      pct(RECEIVABLE_COLUMN_WIDTH.reconciliationNo) +
        pct(RECEIVABLE_COLUMN_WIDTH.reconciliationCustomer) +
        pct(RECEIVABLE_COLUMN_WIDTH.reconciliationOrder) +
        pct(RECEIVABLE_COLUMN_WIDTH.reconciliationProduct) +
        pct(RECEIVABLE_COLUMN_WIDTH.reconciliationSpecification) +
        pct(RECEIVABLE_COLUMN_WIDTH.period) +
        pct(RECEIVABLE_COLUMN_WIDTH.entries) +
        pct(RECEIVABLE_COLUMN_WIDTH.receivable) +
        pct(RECEIVABLE_COLUMN_WIDTH.paid) +
        pct(RECEIVABLE_COLUMN_WIDTH.system) +
        pct(RECEIVABLE_COLUMN_WIDTH.external) +
        pct(RECEIVABLE_COLUMN_WIDTH.difference) +
        pct(RECEIVABLE_COLUMN_WIDTH.bank) +
        pct(RECEIVABLE_COLUMN_WIDTH.subject) +
        pct(RECEIVABLE_COLUMN_WIDTH.reconciliationStatus) +
        pct(RECEIVABLE_COLUMN_WIDTH.reconciliationActions),
    ).toBe(84);
    expect(
      pct(RECEIVABLE_COLUMN_WIDTH.pendingCustomer) +
        pct(RECEIVABLE_COLUMN_WIDTH.pendingSourceNo) +
        pct(RECEIVABLE_COLUMN_WIDTH.pendingMonth) +
        pct(RECEIVABLE_COLUMN_WIDTH.pendingOrderNo) +
        pct(RECEIVABLE_COLUMN_WIDTH.pendingOutbound) +
        pct(RECEIVABLE_COLUMN_WIDTH.pendingProduct) +
        pct(RECEIVABLE_COLUMN_WIDTH.pendingSpecification) +
        pct(RECEIVABLE_COLUMN_WIDTH.pendingAmount) +
        pct(RECEIVABLE_COLUMN_WIDTH.pendingCreated) +
        pct(RECEIVABLE_COLUMN_WIDTH.pendingActions),
    ).toBe(84);
  });

  it("monthRange 对 monthOf(null/空串) 返回的 '-' 或非法月份应安全返回而非抛 RangeError", () => {
    expect(payableMonthOf(null)).toBe("-");
    expect(receivableMonthOf("")).toBe("-");
    expect(() => payableMonthRange(payableMonthOf(null))).not.toThrow();
    expect(() => receivableMonthRange(receivableMonthOf(""))).not.toThrow();
  });
});
