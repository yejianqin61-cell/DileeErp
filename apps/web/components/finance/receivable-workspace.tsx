"use client";

// 应收管理二级页（/finance/receivable?tab=...）。
// 成品出库过账自动生成应收来源草稿，按「成品出库条目 → 应收对账 → 确认应收（挂账）/ 合并收款（核销）」流转。
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PageHeader } from "../layout/app-shell";
import { ActionDialog } from "../ui/action-dialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ErrorState, LoadingState } from "../feedback/states";
import { apiGet, apiPatch, apiPost } from "../../lib/api-client";
import { fuzzyMatch } from "../../lib/fuzzy-search";
import { downloadFile } from "../../lib/download";
import {
  ledgerExportQuery,
  paymentBucket,
  paymentCounts,
  withinDateRange,
  type LedgerPaymentFilter,
} from "../../lib/finance-ledger-filter";
import {
  currencyOptions,
  fetchCurrencyOptions,
  type CurrencyOption,
} from "../../lib/currency-catalogue";
import {
  RECEIVABLE_TABS,
  RECEIVABLE_TAB_ALIASES,
  resolveFinanceTab,
  type ReceivableTabParam,
} from "../../lib/finance-sections";
import {
  ACCOUNTING_SUBJECTS_PATH,
  subjectOptionLabel,
  toSubjectOptions,
  type AccountingSubject,
} from "../../lib/accounting-subjects";
import type { AccrualReaccrueResult } from "../../lib/accrual-status";
import { notifyError, notifySuccess } from "../ui/toaster";
import { FinanceTabs } from "./finance-tabs";
import FinanceSlipEditor from "./finance-slip-editor";
import { RecordDetailDialog } from "./record-detail-dialog";
import {
  financeSlipDraftBody,
  financeSlipDraftPath,
  type FinanceSlipDraft,
} from "../../lib/finance-slip";
import {
  mergeReceivableOf,
  receiptAnchorOf,
  receiptLockReasons,
  receivableMessageOf,
  settleableSource,
  type BankRef,
  type ConfirmResult,
  type ReceivableDetailKind,
  type ReceivableDialogState,
  type ReceivableSource,
  type Reconciliation,
  type Reference,
  type SubjectLink,
} from "../../lib/finance-receivable";
import {
  buildBatchConfirmReceivablesDialog,
  buildConfirmReceivableReconciliationDialog,
  buildConfirmReceivableSourceDialog,
  buildCreateReceivableReconciliationDialog,
  buildEditReceivableDraftDialog,
} from "../../lib/finance-receivable-dialogs";
import ReceivableMergeReceiptDialog from "./receivable-merge-receipt-dialog";
import {
  buildReceivableDetailFields,
  buildReceivableDetailSections,
  receivableDetailTitle,
  renderReceivableDetailActions,
} from "./receivable-detail";
import {
  ReceivableLedgerPanel,
  ReceivableOutboundSourcesTable,
  ReceivableReconciliationsPanel,
} from "./receivable-tables";

export default function ReceivableWorkspace({
  tab,
  testId,
}: {
  tab: ReceivableTabParam;
  testId: string;
}) {
  const [sources, setSources] = useState<ReceivableSource[]>([]);
  const [reconciliations, setReconciliations] = useState<Reconciliation[]>([]);
  const [customers, setCustomers] = useState<Reference[]>([]);
  const [orders, setOrders] = useState<Reference[]>([]);
  const [banks, setBanks] = useState<BankRef[]>([]);
  const [subjects, setSubjects] = useState<AccountingSubject[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [dialog, setDialog] = useState<ReceivableDialogState | null>(null);
  const [reaccruing, setReaccruing] = useState("");
  const [detail, setDetail] = useState<{ kind: ReceivableDetailKind; id: string } | null>(null);
  const [detailData, setDetailData] = useState<unknown>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [detailNonce, setDetailNonce] = useState(0);
  const [categoryDialog, setCategoryDialog] = useState<ReceivableDialogState | null>(null);
  const pendingDialogRef = useRef<ReceivableDialogState | null>(null);
  const [currencyCatalogue, setCurrencyCatalogue] = useState<CurrencyOption[]>([]);
  const [sourceFilter, setSourceFilter] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [payment, setPayment] = useState<LedgerPaymentFilter>("unpaid");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [exporting, setExporting] = useState(false);
  const [slip, setSlip] = useState<{
    open: boolean;
    loading: boolean;
    error: string;
    drafts: FinanceSlipDraft[] | null;
    pendingIds: string[];
  }>({ open: false, loading: false, error: "", drafts: null, pendingIds: [] });
  const [mergeOpen, setMergeOpen] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [s, r, c, o, b, i] = await Promise.all([
        apiGet<ReceivableSource[]>("/finance/receivable-sources"),
        apiGet<Reconciliation[]>("/finance/reconciliations"),
        apiGet<Reference[]>("/customers").catch(() => ({ data: [] as Reference[], meta: {} })),
        apiGet<Reference[]>("/sales-orders").catch(() => ({ data: [] as Reference[], meta: {} })),
        apiGet<BankRef[]>("/finance/banks").catch(() => ({ data: [] as BankRef[], meta: {} })),
        apiGet<AccountingSubject[]>(`${ACCOUNTING_SUBJECTS_PATH}?include_inactive=true`).catch(
          () => ({ data: [] as AccountingSubject[], meta: {} }),
        ),
      ]);
      setSources(s.data);
      setReconciliations(r.data);
      setCustomers(c.data);
      setOrders(o.data);
      setBanks(b.data);
      setSubjects(i.data);
      setSelected((ids) =>
        ids.filter((id) =>
          s.data.some(
            (source) =>
              source.id === id && (source.status === "draft" || settleableSource(source)),
          ),
        ),
      );
    } catch (cause) {
      setError(receivableMessageOf(cause, "应收数据加载失败"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let cancelled = false;
    void fetchCurrencyOptions().then((options) => {
      if (!cancelled) setCurrencyCatalogue(options);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  async function action(
    path: string,
    body: unknown,
    success: string,
    method: "post" | "patch" = "post",
  ) {
    try {
      await (method === "patch" ? apiPatch(path, body ?? {}) : apiPost(path, body));
      notifySuccess(success);
      setDialog(null);
      setDetail(null);
      await load();
    } catch (cause) {
      const message = receivableMessageOf(cause, "操作失败");
      notifyError(message);
      throw new Error(message);
    }
  }

  async function submitConfirm(
    path: string,
    body: Record<string, unknown>,
    describe: (data: ConfirmResult) => { success: string; warning: string },
    failure: string,
  ) {
    try {
      const result = await apiPost<ConfirmResult>(path, body);
      const text = describe(result.data);
      if (result.data.bank_missing) notifyError(text.warning, "确认完成，请核对资金归属");
      else notifySuccess(text.success);
      setDialog(null);
      setDetail(null);
      await load();
    } catch (cause) {
      const message = receivableMessageOf(cause, failure);
      notifyError(message);
      throw new Error(message);
    }
  }

  const detailKind = detail?.kind;
  const detailId = detail?.id;
  useEffect(() => {
    if (!detailKind || !detailId) {
      setDetailData(null);
      return;
    }
    let cancelled = false;
    const path =
      detailKind === "source"
        ? `/finance/receivable-sources/${detailId}`
        : `/finance/reconciliations/${detailId}`;
    setDetailLoading(true);
    setDetailError("");
    apiGet<unknown>(path)
      .then((result) => {
        if (!cancelled) setDetailData(result.data);
      })
      .catch((cause) => {
        if (!cancelled) setDetailError(receivableMessageOf(cause, "详情加载失败"));
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [detailKind, detailId, detailNonce]);

  function createCustomer(values: Record<string, string>) {
    return apiPost<Reference>("/customers", {
      customer_code: values.customer_code,
      name: values.name,
      country_region: values.country_region || undefined,
      address: values.address || undefined,
      payment_terms: values.payment_terms || undefined,
      currency: values.currency || undefined,
      remark: values.remark || undefined,
    })
      .then((result) => {
        const created = result.data;
        setCustomers((items) => [...items, created]);
        const pending = pendingDialogRef.current;
        pendingDialogRef.current = null;
        setCategoryDialog(null);
        if (pending) {
          setDialog({
            ...pending,
            fields: pending.fields.map((field) =>
              field.name === "customer_id"
                ? {
                    ...field,
                    defaultValue: created.id,
                    options: [
                      ...(field.options ?? []),
                      {
                        value: created.id,
                        label: `${created.customerCode ?? ""} / ${created.name}`,
                      },
                    ],
                  }
                : field,
            ),
          });
        }
        notifySuccess("客户已创建");
      })
      .catch((cause) => {
        const message = receivableMessageOf(cause, "客户创建失败");
        notifyError(message);
        throw new Error(message);
      });
  }

  const customerOptions = customers.map((item) => ({
    value: item.id,
    label: `${item.customerCode ?? ""} / ${item.name}`,
  }));
  const orderOptions = orders.map((item) => ({
    value: item.orderNo ?? item.id,
    label: item.orderNo ?? item.name,
  }));
  const currencyDefault = (preferred: string) => {
    const options = currencyOptions(currencyCatalogue);
    return options.some((option) => option.value === preferred)
      ? preferred
      : (options[0]?.value ?? preferred);
  };
  const bankOptions = useMemo(
    () =>
      banks
        .filter((bank) => bank.isActive)
        .map((bank) => ({
          value: bank.id,
          label: `${bank.bankName} / ${bank.accountNumber}（${bank.accountName}）`,
        })),
    [banks],
  );
  const subjectOptions = toSubjectOptions(subjects.filter((item) => item.isActive)).map(
    (option) => ({ value: option.id, label: option.label }),
  );
  const subjectLabel = useCallback(
    (subject: SubjectLink | null | undefined, id?: string | null) => {
      if (subject) return subjectOptionLabel(subject);
      const found = subjects.find((item) => item.id === id);
      return found ? subjectOptionLabel(found) : "-";
    },
    [subjects],
  );

  const editSource = (item: ReceivableSource) =>
    setDialog(buildEditReceivableDraftDialog(item, currencyCatalogue, action));

  const cancelSource = (item: ReceivableSource) =>
    setDialog({
      title: `取消应收：${item.sourceNo}`,
      fields: [{ name: "reason", label: "取消原因", type: "textarea", required: true }],
      submit: (v) =>
        action(`/finance/receivable-sources/${item.id}/cancel`, { reason: v.reason }, "应收已取消"),
    });

  const reopenSource = (item: ReceivableSource) =>
    setDialog({
      title: `应收回退草稿：${item.sourceNo}`,
      fields: [{ name: "reason", label: "回退原因", type: "textarea", required: true }],
      submit: (v) =>
        action(
          `/finance/receivable-sources/${item.id}/reopen`,
          { reason: v.reason },
          "应收已回退草稿",
        ),
    });

  const confirmSource = (item: ReceivableSource) =>
    setDialog(buildConfirmReceivableSourceDialog(item, subjectOptions, submitConfirm));

  const batchConfirm = (ids: string[] = selectedDrafts.map((draft) => draft.id)) =>
    setDialog(buildBatchConfirmReceivablesDialog(sources, ids, subjectOptions, submitConfirm));

  async function exportLedger() {
    setExporting(true);
    try {
      const query = ledgerExportQuery({
        payment,
        from: dateFrom || undefined,
        to: dateTo || undefined,
        q: sourceFilter,
      });
      await downloadFile(`/api/v1/finance/receivable-sources.xlsx?${query}`, "迪礼ERP-应收台账.xlsx");
      notifySuccess(`已导出 ${ledgerSources.length} 条应收`);
    } catch (cause) {
      notifyError(cause instanceof Error ? cause.message : "导出失败");
    } finally {
      setExporting(false);
    }
  }

  async function openReceiptSlip(ids: string[]) {
    setSlip({ open: true, loading: true, error: "", drafts: null, pendingIds: [] });
    try {
      const result = await apiPost<{ slips: FinanceSlipDraft[] }>(
        financeSlipDraftPath("receipt"),
        financeSlipDraftBody("receipt", ids),
      );
      setSlip({
        open: true,
        loading: false,
        error: "",
        drafts: result.data.slips,
        pendingIds: ids.filter((id) =>
          sources.some((source) => source.id === id && source.status === "draft"),
        ),
      });
    } catch (cause) {
      setSlip({
        open: true,
        loading: false,
        error: receivableMessageOf(cause, "收款单预填失败"),
        drafts: null,
        pendingIds: [],
      });
    }
  }

  const createReconciliation = (preset?: { customerId: string; month: string }) =>
    setDialog(
      buildCreateReceivableReconciliationDialog(
        preset,
        customerOptions,
        orderOptions,
        bankOptions,
        subjectOptions,
        currencyCatalogue,
        currencyDefault("CNY"),
        action,
      ),
    );

  const resolveReconciliation = (item: Reconciliation) =>
    setDialog({
      title: `处理对账差异：${item.reconciliationNo}`,
      fields: [
        { name: "remark", label: "处理说明", type: "textarea", required: true, defaultValue: "已核对" },
      ],
      submit: (v) =>
        action(
          `/finance/reconciliations/${item.id}/resolve`,
          { resolution_remark: v.remark },
          "对账差异已处理",
        ),
    });

  const confirmReconciliation = (item: Reconciliation) =>
    setDialog(buildConfirmReceivableReconciliationDialog(item, subjectOptions, submitConfirm));

  function reaccrueReceivable(source: ReceivableSource) {
    setDialog({
      title: `按来源重算挂账：${source.sourceNo}`,
      fields: [
        {
          name: "info",
          label:
            "挂账凭证已红冲：将按这条应收现在的金额 / 科目重建一张已过账的挂账凭证（借 应收账款、贷 收入）；钱未到账。",
          type: "info" as const,
        },
        { name: "reason", label: "重算原因（可选，记入审计）", type: "textarea" },
      ],
      submit: async (values) => {
        setReaccruing(source.id);
        try {
          const reason = values.reason?.trim();
          const result = await apiPost<AccrualReaccrueResult>(
            `/finance/receivables/${source.id}/reaccrue`,
            reason ? { reason } : {},
          );
          const data = result.data;
          notifySuccess(
            data.replayed
              ? `已有有效挂账凭证 ${data.voucherNo}，未重复生成`
              : `已按来源重算挂账：${data.voucherNo}`,
          );
          setDialog(null);
          setDetail(null);
          await load();
        } catch (cause) {
          const message = receivableMessageOf(cause, "按来源重算失败");
          notifyError(message);
          throw new Error(message);
        } finally {
          setReaccruing("");
        }
      },
    });
  }

  const pendingSources = useMemo(
    () => sources.filter((item) => item.status === "draft"),
    [sources],
  );
  const pendingAmount = pendingSources.reduce(
    (sum, item) => sum + Number(item.amount ?? 0),
    0,
  );
  const matchedSources = useMemo(() => {
    const text = sourceFilter.trim().toLowerCase();
    if (!text) return sources;
    return sources.filter((item) =>
      fuzzyMatch(text, [
        item.sourceNo,
        item.orderNo,
        item.customer_name,
        item.outbound_no,
        item.product_name,
        item.product_specification,
      ]),
    );
  }, [sourceFilter, sources]);
  const pendingReconcile = useMemo(
    () => matchedSources.filter((source) => source.status === "draft" && !source.reconciliation),
    [matchedSources],
  );
  const pendingReconcileTotal = pendingReconcile.reduce(
    (sum, source) => sum + Number(source.amount),
    0,
  );
  const coveredDrafts = useMemo(
    () => sources.filter((source) => source.status === "draft" && source.reconciliation),
    [sources],
  );
  const filteredReconciliations = useMemo(() => {
    const text = sourceFilter.trim().toLowerCase();
    if (!text) return reconciliations;
    return reconciliations.filter((item) =>
      fuzzyMatch(text, [
        item.reconciliationNo,
        item.customer?.name,
        item.orderNo,
        item.flow?.order_nos.join("、"),
        item.flow?.product_names?.join("、"),
        item.flow?.product_specifications?.join("、"),
      ]),
    );
  }, [reconciliations, sourceFilter]);
  const scopedSources = useMemo(
    () => matchedSources.filter((item) => withinDateRange(item.createdAt, dateFrom, dateTo)),
    [matchedSources, dateFrom, dateTo],
  );
  const paymentTally = useMemo(() => paymentCounts(scopedSources), [scopedSources]);
  const ledgerSources = useMemo(
    () =>
      payment === "all"
        ? scopedSources
        : scopedSources.filter((item) => paymentBucket(item.status) === payment),
    [scopedSources, payment],
  );

  const selectableIds = useMemo(
    () =>
      ledgerSources
        .filter((item) => item.status === "draft" || settleableSource(item))
        .map((item) => item.id),
    [ledgerSources],
  );
  const selectedDrafts = useMemo(
    () => ledgerSources.filter((item) => item.status === "draft" && selected.includes(item.id)),
    [ledgerSources, selected],
  );
  const selectedSettleable = useMemo(
    () => ledgerSources.filter((item) => settleableSource(item) && selected.includes(item.id)),
    [ledgerSources, selected],
  );
  const mergeRows = useMemo(
    () => selectedSettleable.map(mergeReceivableOf),
    [selectedSettleable],
  );
  const receiptAnchor = useMemo(() => receiptAnchorOf(mergeRows), [mergeRows]);
  const receiptLock = (source: ReceivableSource) =>
    receiptAnchor
      ? receiptLockReasons(receiptAnchor, {
          customerId: source.customerId,
          currency: source.currency,
        })
      : [];
  const allSelected =
    selectableIds.length > 0 && selectableIds.every((id) => selected.includes(id));
  const toggleOne = (id: string) =>
    setSelected((ids) =>
      ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id],
    );
  const toggleAll = () =>
    setSelected((ids) =>
      allSelected
        ? ids.filter((id) => !selectableIds.includes(id))
        : [...new Set([...ids, ...selectableIds])],
    );

  const activeTab =
    RECEIVABLE_TABS.find(
      (item) => item.key === resolveFinanceTab(RECEIVABLE_TABS, RECEIVABLE_TAB_ALIASES, tab),
    ) ?? RECEIVABLE_TABS[0];

  if (loading) {
    return (
      <>
        <PageHeader title="应收管理" />
        <LoadingState />
      </>
    );
  }

  return (
    <div className="page-root finance-page" data-testid={testId}>
      <PageHeader title="应收管理">
        <Button asChild variant="secondary">
          <Link href="/finance">返回财务</Link>
        </Button>
        <Button variant="secondary" onClick={() => createReconciliation()}>
          创建对账
        </Button>
      </PageHeader>
      <FinanceTabs basePath="/finance/receivable" tabs={RECEIVABLE_TABS} active={activeTab.key} />

      <ActionDialog
        open={Boolean(dialog)}
        onOpenChange={(open) => {
          if (!open) setDialog(null);
        }}
        title={dialog?.title ?? "操作"}
        fields={dialog?.fields ?? []}
        onAddCategory={(field, values) => {
          if (field.name !== "customer_id" || !dialog) return;
          pendingDialogRef.current = {
            ...dialog,
            fields: dialog.fields.map((item) => ({
              ...item,
              defaultValue: values[item.name] ?? item.defaultValue,
            })),
          };
          setDialog(null);
          setCategoryDialog({
            title: "新建客户",
            fields: [
              { name: "customer_code", label: "客户编码", required: true },
              { name: "name", label: "客户名称", required: true },
              { name: "country_region", label: "国家/地区" },
              { name: "address", label: "地址", type: "textarea" },
              { name: "payment_terms", label: "付款条件" },
              {
                name: "currency",
                label: "币种",
                type: "select",
                options: currencyOptions(currencyCatalogue),
                defaultValue: currencyDefault("CNY"),
              },
              { name: "remark", label: "备注", type: "textarea" },
            ],
            submit: createCustomer,
          });
        }}
        onSubmit={(values) => dialog?.submit(values)}
      />

      <ActionDialog
        open={Boolean(categoryDialog)}
        onOpenChange={(open) => {
          if (!open) {
            setCategoryDialog(null);
            const pending = pendingDialogRef.current;
            pendingDialogRef.current = null;
            if (pending) setDialog(pending);
          }
        }}
        title={categoryDialog?.title ?? "新建客户"}
        fields={categoryDialog?.fields ?? []}
        onSubmit={(values) => categoryDialog?.submit(values)}
      />

      <FinanceSlipEditor
        kind="receipt"
        open={slip.open}
        onOpenChange={(open) =>
          setSlip((current) =>
            open ? current : { ...current, open: false, drafts: null, error: "", pendingIds: [] },
          )
        }
        drafts={slip.drafts}
        loading={slip.loading}
        error={slip.error}
        pendingCount={slip.pendingIds.length}
        onConfirmPending={() => {
          const ids = slip.pendingIds;
          setSlip((current) => ({ ...current, open: false }));
          batchConfirm(ids);
        }}
      />

      <ReceivableMergeReceiptDialog
        open={mergeOpen}
        rows={mergeRows}
        banks={bankOptions}
        subjects={subjectOptions}
        onOpenChange={setMergeOpen}
        onSettled={async () => {
          await load();
        }}
      />

      <RecordDetailDialog
        open={Boolean(detail)}
        onOpenChange={(open) => {
          if (!open) setDetail(null);
        }}
        title={receivableDetailTitle(detail?.kind, detailData)}
        fields={buildReceivableDetailFields(detail?.kind, detailData, subjectLabel)}
        sections={buildReceivableDetailSections(detail?.kind, detailData)}
        actions={renderReceivableDetailActions(detail?.kind, detailData, {
          onConfirmSource: confirmSource,
          onEditSource: editSource,
          onCancelSource: cancelSource,
          onReopenSource: reopenSource,
          onResolveReconciliation: resolveReconciliation,
          onConfirmReconciliation: confirmReconciliation,
        })}
        loading={detailLoading}
        error={detailError}
        onRetry={() => setDetailNonce((value) => value + 1)}
      />

      {error && (
        <section className="panel">
          <ErrorState message={error} onRetry={() => void load()} />
        </section>
      )}

      {!error && (
        <section className="panel panel-body">
          <div className="filter-bar">
            <label>
              搜索
              <Input
                data-testid="receivable-search"
                value={sourceFilter}
                onChange={(event) => setSourceFilter(event.target.value)}
                placeholder="来源编号 / 订单号 / 客户 / 出库单 / 产品 / 规格"
              />
            </label>
          </div>
        </section>
      )}

      {!error && activeTab.key === "outbound-entries" && (
        <>
          <section className="panel panel-body">
            <p className="panel-note">
              待确认应收 {pendingSources.length} 笔 / 合计 {pendingAmount.toFixed(2)}
            </p>
          </section>
          <section className="panel">
            <div className="panel-heading">
              <h2>成品出库条目</h2>
              <span className="panel-note">共 {matchedSources.length} 条</span>
            </div>
            <div className="panel-body">
              <ReceivableOutboundSourcesTable
                rows={matchedSources}
                reaccruing={reaccruing}
                onReaccrue={reaccrueReceivable}
                onConfirm={confirmSource}
                onEdit={editSource}
                onCancel={cancelSource}
                onReopen={reopenSource}
                onOpenReceiptSlip={(ids) => void openReceiptSlip(ids)}
                onInspectSource={(id) => setDetail({ kind: "source", id })}
              />
            </div>
          </section>
        </>
      )}

      {!error && activeTab.key === "reconciliations" && (
        <>
          <ReceivableReconciliationsPanel
            sourceFilter={sourceFilter}
            pendingReconcile={pendingReconcile}
            pendingReconcileTotal={pendingReconcileTotal}
            coveredDrafts={coveredDrafts}
            reconciliations={filteredReconciliations}
            subjectLabel={subjectLabel}
            onCreateReconciliation={createReconciliation}
            onResolveReconciliation={resolveReconciliation}
            onConfirmReconciliation={confirmReconciliation}
            onInspectDetail={(kind, id) => setDetail({ kind, id })}
          />
          <ReceivableLedgerPanel
            ledgerSources={ledgerSources}
            paymentTally={paymentTally}
            payment={payment}
            onPaymentChange={setPayment}
            dateFrom={dateFrom}
            onDateFromChange={setDateFrom}
            dateTo={dateTo}
            onDateToChange={setDateTo}
            exporting={exporting}
            onExport={() => void exportLedger()}
            selected={selected}
            selectableIds={selectableIds}
            allSelected={allSelected}
            onToggleOne={toggleOne}
            onToggleAll={toggleAll}
            receiptLock={receiptLock}
            selectedDrafts={selectedDrafts}
            mergeRows={mergeRows}
            reaccruing={reaccruing}
            onOpenReceiptSlip={(ids) => void openReceiptSlip(ids)}
            onBatchConfirm={() => batchConfirm()}
            onOpenMergeReceipt={() => setMergeOpen(true)}
            onReaccrue={reaccrueReceivable}
            onConfirm={confirmSource}
            onEdit={editSource}
            onCancel={cancelSource}
            onReopen={reopenSource}
            onInspectSource={(id) => setDetail({ kind: "source", id })}
          />
        </>
      )}
    </div>
  );
}
