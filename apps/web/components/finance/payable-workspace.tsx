"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PageHeader } from "../layout/app-shell";
import { ActionDialog } from "../ui/action-dialog";
import { Button } from "../ui/button";
import { ErrorState, LoadingState } from "../feedback/states";
import { apiDelete, apiGet, apiPatch, apiPost } from "../../lib/api-client";
import { downloadFile } from "../../lib/download";
import {
  ledgerExportQuery,
  type LedgerPaymentFilter,
} from "../../lib/finance-ledger-filter";
import {
  currencyOptions,
  fetchCurrencyOptions,
  type CurrencyOption,
} from "../../lib/currency-catalogue";
import {
  PAYABLE_TABS,
  PAYABLE_TAB_ALIASES,
  resolveFinanceTab,
  type PayableTabParam,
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
import PayableMergePaymentDialog from "./payable-merge-payment-dialog";
import {
  isDraft,
  payableMessageOf,
  type BankRef,
  type BatchDeleteResult,
  type ConfirmResult,
  type OtherPayableImportResult,
  type OutsourcePayableSource,
  type PayableDetailKind,
  type PayableDialogState,
  type PayableEntry,
  type PayableSource,
  type Reference,
  type SubjectLink,
  type SupplierReconciliation,
} from "../../lib/finance-payable";
import {
  buildBatchConfirmPayablesDialog,
  buildConfirmPayableEntryDialog,
  buildConfirmReconciliationPayablesDialog,
  buildCreateOtherPayableDialog,
  buildCreatePayableReconciliationDialog,
  buildDeleteOtherPayableDialog,
  buildDeleteReconciliationDialog,
  buildEditPayableDraftDialog,
  buildReceiveSourceDialog,
  downloadOtherPayableTemplate,
  formatBatchDeleteOtherSummary,
  uploadOtherPayableImportFile,
} from "../../lib/finance-payable-dialogs";
import {
  NEW_SUPPLIER_DIALOG_FIELDS,
  computePayableWorkspaceView,
  isSettleable,
  settleLockReasons,
} from "../../lib/finance-payable-view";
import {
  buildPayableDetailFields,
  buildPayableDetailSections,
  payableDetailTitle,
  renderPayableDetailActions,
} from "./payable-detail";
import { OtherPayableImportDialog } from "./payable-import-dialog";
import { PayableLedgerPanel } from "./payable-ledger-panel";
import {
  PayableFlowOverview,
  PayableInboundPanel,
  PayableOutsourcePanel,
  PayableReconciliationsPanel,
} from "./payable-tables";

export default function PayableWorkspace({
  tab,
  testId,
}: {
  tab: PayableTabParam;
  testId: string;
}) {
  const [inboundSources, setInboundSources] = useState<PayableSource[]>([]);
  const [outsourceSources, setOutsourceSources] = useState<OutsourcePayableSource[]>([]);
  const [entries, setEntries] = useState<PayableEntry[]>([]);
  const [reconciliations, setReconciliations] = useState<SupplierReconciliation[]>([]);
  const [suppliers, setSuppliers] = useState<Reference[]>([]);
  const [orders, setOrders] = useState<Reference[]>([]);
  const [banks, setBanks] = useState<BankRef[]>([]);
  const [subjects, setSubjects] = useState<AccountingSubject[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [dialog, setDialog] = useState<PayableDialogState | null>(null);
  const [reaccruing, setReaccruing] = useState("");
  const [detail, setDetail] = useState<{
    kind: PayableDetailKind;
    id: string;
    row?: unknown;
  } | null>(null);
  const [detailData, setDetailData] = useState<unknown>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [detailNonce, setDetailNonce] = useState(0);
  const [categoryDialog, setCategoryDialog] = useState<PayableDialogState | null>(null);
  const pendingDialogRef = useRef<PayableDialogState | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<OtherPayableImportResult | null>(null);
  const [currencyCatalogue, setCurrencyCatalogue] = useState<CurrencyOption[]>([]);
  const [filter, setFilter] = useState("");
  const [ledgerFilter, setLedgerFilter] = useState("");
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
  const loadSeqRef = useRef(0);
  const slipSeqRef = useRef(0);
  const entriesRef = useRef<PayableEntry[]>(entries);
  entriesRef.current = entries;

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError("");
    try {
      const [inbound, outsource, e, r, s, o, b, i] = await Promise.all([
        apiGet<PayableSource[]>("/payable-sources"),
        apiGet<OutsourcePayableSource[]>("/production/outsource-logistics-batches/payable-sources"),
        apiGet<PayableEntry[]>("/finance/payable-entries"),
        apiGet<SupplierReconciliation[]>("/finance/supplier-payable-reconciliations"),
        apiGet<Reference[]>("/suppliers").catch(() => ({ data: [] as Reference[], meta: {} })),
        apiGet<Reference[]>("/sales-orders").catch(() => ({ data: [] as Reference[], meta: {} })),
        apiGet<BankRef[]>("/finance/banks").catch(() => ({ data: [] as BankRef[], meta: {} })),
        apiGet<AccountingSubject[]>(`${ACCOUNTING_SUBJECTS_PATH}?include_inactive=true`).catch(
          () => ({ data: [] as AccountingSubject[], meta: {} }),
        ),
      ]);
      if (seq !== loadSeqRef.current) return;
      setInboundSources(inbound.data);
      setOutsourceSources(outsource.data);
      setEntries(e.data);
      setReconciliations(r.data);
      setSuppliers(s.data);
      setOrders(o.data);
      setBanks(b.data);
      setSubjects(i.data);
      setSelected((ids) =>
        ids.filter((id) =>
          e.data.some((entry) => entry.id === id && (isDraft(entry) || isSettleable(entry))),
        ),
      );
    } catch (cause) {
      if (seq !== loadSeqRef.current) return;
      setError(payableMessageOf(cause, "应付数据加载失败"));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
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

  async function submitAction<T = unknown>(
    path: string,
    body: unknown,
    success: string | ((data: T) => string),
    method: "post" | "patch" | "delete" = "post",
  ): Promise<T> {
    try {
      const result = await (method === "patch"
        ? apiPatch<T>(path, body ?? {})
        : method === "delete"
          ? apiDelete<T>(path, body)
          : apiPost<T>(path, body));
      notifySuccess(typeof success === "function" ? success(result.data) : success);
      setDialog(null);
      setDetail(null);
      await load();
      return result.data;
    } catch (cause) {
      const message = payableMessageOf(cause, "操作失败");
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
      const message = payableMessageOf(cause, failure);
      notifyError(message);
      throw new Error(message);
    }
  }

  function reaccruePayable(entry: PayableEntry) {
    setDialog({
      title: `按来源重算挂账：${entry.payableNo}`,
      fields: [
        {
          name: "info",
          label:
            "挂账凭证已红冲：将按这张应付单现在的金额 / 科目 / 发票信息重建一张已过账的挂账凭证（借 成本/费用、贷 应付账款）；钱未支付。",
          type: "info" as const,
        },
        { name: "reason", label: "重算原因（可选，记入审计）", type: "textarea" },
      ],
      submit: async (values) => {
        setReaccruing(entry.id);
        try {
          const reason = values.reason?.trim();
          const result = await apiPost<AccrualReaccrueResult>(
            `/finance/payables/${entry.id}/reaccrue`,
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
          const message = payableMessageOf(cause, "按来源重算失败");
          notifyError(message);
          throw new Error(message);
        } finally {
          setReaccruing("");
        }
      },
    });
  }

  const detailKind = detail?.kind;
  const detailId = detail?.id;
  const detailRow = detail?.row;
  useEffect(() => {
    if (!detailKind) {
      setDetailData(null);
      return;
    }
    if (detailKind === "source") {
      setDetailData(detailRow ?? null);
      setDetailLoading(false);
      setDetailError("");
      return;
    }
    if (!detailId) {
      setDetailData(null);
      return;
    }
    let cancelled = false;
    const path =
      detailKind === "entry"
        ? `/finance/payable-entries/${detailId}`
        : `/finance/supplier-payable-reconciliations/${detailId}`;
    setDetailData(null);
    setDetailLoading(true);
    setDetailError("");
    apiGet<unknown>(path)
      .then((result) => {
        if (!cancelled) setDetailData(result.data);
      })
      .catch((cause) => {
        if (!cancelled) setDetailError(payableMessageOf(cause, "详情加载失败"));
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [detailKind, detailId, detailRow, detailNonce]);

  function createSupplier(values: Record<string, string>) {
    const mode = values.code_mode || "auto";
    if (mode === "manual" && !values.supplier_code?.trim()) {
      const message = "手动编码模式必须填写供应商编码";
      notifyError(message);
      return Promise.reject(new Error(message));
    }
    return apiPost<Reference>("/suppliers", {
      code_mode: mode,
      supplier_code: values.supplier_code?.trim() || undefined,
      name: values.name,
      contact_name: values.contact_name || undefined,
      phone: values.phone || undefined,
      remark: values.remark || undefined,
    })
      .then((result) => {
        const created = result.data;
        setSuppliers((items) => [...items, created]);
        const pending = pendingDialogRef.current;
        pendingDialogRef.current = null;
        setCategoryDialog(null);
        if (pending) {
          setDialog({
            ...pending,
            fields: pending.fields.map((field) =>
              field.name === "supplier_id"
                ? {
                    ...field,
                    defaultValue: created.id,
                    options: [
                      ...(field.options ?? []),
                      {
                        value: created.id,
                        label: `${created.supplierCode ?? ""} / ${created.name}`,
                      },
                    ],
                  }
                : field,
            ),
          });
        }
        notifySuccess(
          mode === "manual"
            ? "供应商已创建"
            : `供应商已创建（编码 ${created.supplierCode ?? "自动生成"}）`,
        );
      })
      .catch((cause) => {
        const message = payableMessageOf(cause, "供应商创建失败");
        notifyError(message);
        throw new Error(message);
      });
  }

  const supplierOptions = suppliers.map((item) => ({
    value: item.id,
    label: `${item.supplierCode ?? ""} / ${item.name}`,
  }));
  const orderOptions = orders.map((item) => ({
    value: item.orderNo ?? item.id,
    label: item.orderNo ?? item.name,
  }));
  const bankOptions = useMemo(
    () =>
      banks
        .filter((b) => b.isActive)
        .map((b) => ({
          value: b.id,
          label: `${b.bankName} / ${b.accountNumber}（${b.accountName}）`,
        })),
    [banks],
  );
  const currencyDefault = (preferred: string) => {
    const options = currencyOptions(currencyCatalogue);
    return options.some((option) => option.value === preferred)
      ? preferred
      : (options[0]?.value ?? preferred);
  };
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

  const view = useMemo(
    () =>
      computePayableWorkspaceView({
        inboundSources,
        outsourceSources,
        entries,
        reconciliations,
        filter,
        ledgerFilter,
        payment,
        dateFrom,
        dateTo,
        selected,
      }),
    [
      inboundSources,
      outsourceSources,
      entries,
      reconciliations,
      filter,
      ledgerFilter,
      payment,
      dateFrom,
      dateTo,
      selected,
    ],
  );

  const receiveSource = (
    kind: "raw_material_inbound" | "outsource_receipt",
    source: { id: string; amount: string; currency: string },
  ) => setDialog(buildReceiveSourceDialog(kind, source, entries, submitAction));

  const editEntry = (item: PayableEntry) =>
    setDialog(buildEditPayableDraftDialog(item, currencyCatalogue, submitAction));

  const reopenEntry = (item: PayableEntry) =>
    setDialog({
      title: `应付回退草稿：${item.payableNo}`,
      fields: [{ name: "reason", label: "回退原因", type: "textarea", required: true }],
      submit: (v) =>
        submitAction(`/finance/payable-entries/${item.id}/reopen`, { reason: v.reason }, "应付已回退草稿").then(
          () => undefined,
        ),
    });

  const reverseEntry = (item: PayableEntry) =>
    setDialog({
      title: `冲销应付：${item.payableNo}`,
      fields: [{ name: "reason", label: "冲销原因", type: "textarea", required: true }],
      submit: (v) =>
        submitAction(`/finance/payable-entries/${item.id}/reverse`, { reason: v.reason }, "应付已冲销").then(
          () => undefined,
        ),
    });

  const deleteOtherPayable = (item: PayableEntry) =>
    setDialog(buildDeleteOtherPayableDialog(item, submitAction));

  const deleteReconciliation = (item: SupplierReconciliation) =>
    setDialog(buildDeleteReconciliationDialog(item, submitAction));

  function batchDeleteOtherPayables() {
    const targets = view.deletableOtherEntries;
    const summary = formatBatchDeleteOtherSummary(targets, view.blockedOtherEntries);
    setDialog({
      title: `批量删除其他应付（${targets.length} 条）`,
      fields: [
        { name: "info", label: summary, type: "info" as const },
        { name: "reason", label: "删除原因（录错了请写清错在哪）", type: "textarea", required: true },
      ],
      submit: async (v) => {
        try {
          const result = await apiPost<BatchDeleteResult>("/finance/payable-entries/batch-delete", {
            ids: targets.map((entry) => entry.id),
            reason: v.reason,
          });
          const data = result.data;
          const reversed = data.deleted.filter((row) => row.was_confirmed).length;
          notifySuccess(
            `已删除 ${data.deleted_count} 条其他应付${reversed ? `（其中 ${reversed} 条已确认；确认不涉及收支流水）` : ""}`,
          );
          if (data.failed.length) {
            notifyError(
              `${data.failed.length} 条没删掉：${data.failed.slice(0, 6).map((row) => `${row.payable_no ?? "（单号未知）"}——${row.message}`).join("；")}${data.failed.length > 6 ? " 等" : ""}`,
            );
          }
          setDialog(null);
          setSelected([]);
          await load();
        } catch (cause) {
          const message = payableMessageOf(cause, "批量删除失败");
          notifyError(message);
          throw new Error(message);
        }
      },
    });
  }

  async function openPaymentSlip(ids: string[]) {
    const seq = ++slipSeqRef.current;
    setSlip({ open: true, loading: true, error: "", drafts: null, pendingIds: [] });
    try {
      const result = await apiPost<{ slips: FinanceSlipDraft[] }>(
        financeSlipDraftPath("payment"),
        financeSlipDraftBody("payment", ids),
      );
      if (seq !== slipSeqRef.current) return;
      setSlip({
        open: true,
        loading: false,
        error: "",
        drafts: result.data.slips,
        pendingIds: ids.filter((id) => entriesRef.current.some((entry) => entry.id === id && isDraft(entry))),
      });
    } catch (cause) {
      if (seq !== slipSeqRef.current) return;
      setSlip({
        open: true,
        loading: false,
        error: payableMessageOf(cause, "付款单预填失败"),
        drafts: null,
        pendingIds: [],
      });
    }
  }

  const confirmEntry = (item: PayableEntry) =>
    setDialog(buildConfirmPayableEntryDialog(item, subjectOptions, submitConfirm));

  const batchConfirm = (ids: string[] = view.selectedDrafts.map((draft) => draft.id)) =>
    setDialog(buildBatchConfirmPayablesDialog(entries, ids, subjectOptions, submitConfirm));

  async function exportLedger() {
    setExporting(true);
    try {
      const combinedQuery = [filter.trim(), ledgerFilter.trim()].filter(Boolean).join(" ");
      const query = ledgerExportQuery({
        payment,
        from: dateFrom || undefined,
        to: dateTo || undefined,
        q: combinedQuery,
      });
      await downloadFile(`/api/v1/finance/payable-entries.xlsx?${query}`, "迪礼ERP-应付台账.xlsx");
      notifySuccess(`已导出 ${view.ledgerEntries.length} 条应付`);
    } catch (cause) {
      notifyError(cause instanceof Error ? cause.message : "导出失败");
    } finally {
      setExporting(false);
    }
  }

  async function downloadOtherImportTemplate() {
    try {
      await downloadOtherPayableTemplate();
    } catch (cause) {
      notifyError(cause instanceof Error ? cause.message : "模板下载失败");
    }
  }

  async function importOtherPayables(file: File | undefined) {
    if (!file) return;
    setImporting(true);
    setImportResult(null);
    try {
      const result = await uploadOtherPayableImportFile(file);
      setImportResult(result);
      if (result.imported > 0) {
        notifySuccess(
          `已导入 ${result.imported} 条其他应付草稿${result.errorCount ? `，${result.errorCount} 行未导入` : ""}`,
        );
        await load();
      }
    } catch (cause) {
      notifyError(payableMessageOf(cause, "其他应付导入失败"));
    } finally {
      setImporting(false);
    }
  }

  const createOtherPayable = () =>
    setDialog(
      buildCreateOtherPayableDialog(
        supplierOptions,
        subjectOptions,
        currencyCatalogue,
        currencyDefault("CNY"),
        submitAction,
      ),
    );

  const createReconciliation = (preset?: { supplierId: string; month: string }) =>
    setDialog(
      buildCreatePayableReconciliationDialog(
        preset,
        supplierOptions,
        orderOptions,
        subjectOptions,
        currencyCatalogue,
        currencyDefault("CNY"),
        submitAction,
      ),
    );

  const resolveReconciliation = (item: SupplierReconciliation) =>
    setDialog({
      title: `处理应付对账差异：${item.reconciliationNo}`,
      fields: [
        { name: "remark", label: "处理说明", type: "textarea", required: true, defaultValue: "已核对" },
      ],
      submit: (v) =>
        submitAction(
          `/finance/supplier-payable-reconciliations/${item.id}/resolve`,
          { resolution_remark: v.remark },
          "应付对账差异已处理",
        ).then(() => undefined),
    });

  const confirmReconciliationPayables = (item: SupplierReconciliation) =>
    setDialog(buildConfirmReconciliationPayablesDialog(item, subjectOptions, submitConfirm));

  const settleLock = (entry: PayableEntry) =>
    view.settleAnchor
      ? settleLockReasons(view.settleAnchor, {
          supplierId: entry.supplierId,
          currency: entry.currency,
        })
      : [];
  const toggleOne = (id: string) =>
    setSelected((ids) =>
      ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id],
    );
  const toggleAll = () =>
    setSelected((ids) =>
      view.allSelected
        ? ids.filter((id) => !view.selectableIds.includes(id))
        : [...new Set([...ids, ...view.selectableIds])],
    );

  const activeTab =
    PAYABLE_TABS.find(
      (item) => item.key === resolveFinanceTab(PAYABLE_TABS, PAYABLE_TAB_ALIASES, tab),
    ) ?? PAYABLE_TABS[0];

  if (loading) {
    return (
      <>
        <PageHeader title="应付管理" />
        <LoadingState />
      </>
    );
  }

  return (
    <div className="page-root finance-page" data-testid={testId}>
      <PageHeader title="应付管理">
        <Button asChild variant="secondary">
          <Link href="/finance">返回财务</Link>
        </Button>
      </PageHeader>
      <FinanceTabs basePath="/finance/payable" tabs={PAYABLE_TABS} active={activeTab.key} />

      <ActionDialog
        open={Boolean(dialog)}
        onOpenChange={(open) => {
          if (!open) setDialog(null);
        }}
        title={dialog?.title ?? "操作"}
        fields={dialog?.fields ?? []}
        onAddCategory={(field, values) => {
          if (field.name !== "supplier_id" || !dialog) return;
          pendingDialogRef.current = {
            ...dialog,
            fields: dialog.fields.map((item) => ({
              ...item,
              defaultValue: values[item.name] ?? item.defaultValue,
            })),
          };
          setDialog(null);
          setCategoryDialog({
            title: "新建供应商",
            fields: NEW_SUPPLIER_DIALOG_FIELDS,
            submit: createSupplier,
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
        title={categoryDialog?.title ?? "新建供应商"}
        fields={categoryDialog?.fields ?? []}
        onSubmit={(values) => categoryDialog?.submit(values)}
      />

      <FinanceSlipEditor
        kind="payment"
        open={slip.open}
        onOpenChange={(open) => {
          if (!open) slipSeqRef.current += 1;
          setSlip((current) =>
            open ? current : { ...current, open: false, drafts: null, error: "", pendingIds: [] },
          );
        }}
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

      <PayableMergePaymentDialog
        open={mergeOpen}
        rows={view.mergeRows}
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
        title={payableDetailTitle(detail?.kind, detailData)}
        fields={buildPayableDetailFields(detail?.kind, detailData, subjectLabel)}
        sections={buildPayableDetailSections(detail?.kind, detailData)}
        actions={renderPayableDetailActions(detail?.kind, detailData, {
          onReceiveSource: receiveSource,
          onConfirmEntry: confirmEntry,
          onEditEntry: editEntry,
          onDeleteOtherPayable: deleteOtherPayable,
          onReopenEntry: reopenEntry,
          onReverseEntry: reverseEntry,
          onResolveReconciliation: resolveReconciliation,
          onConfirmReconciliationPayables: confirmReconciliationPayables,
          onDeleteReconciliation: deleteReconciliation,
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
        <PayableFlowOverview
          pendingSourceCount={view.pendingSourceCount}
          draftCount={view.draftEntries.length}
          draftTotal={view.draftTotal}
          readyToConfirm={view.readyToConfirm}
          confirmedCount={view.confirmedCount}
          filter={filter}
          onFilterChange={setFilter}
        />
      )}

      {!error && activeTab.key === "raw-inbound-entries" && (
        <PayableInboundPanel
          pendingCount={view.pendingInbound.length}
          receivedCount={view.receivedInboundCount}
          rows={view.filteredInbound}
          onReceive={(source) => receiveSource("raw_material_inbound", source)}
          onInspect={(row) => setDetail({ kind: "source", id: row.id, row })}
        />
      )}

      {!error && activeTab.key === "outsource-entries" && (
        <PayableOutsourcePanel
          pendingCount={view.pendingOutsource.length}
          receivedCount={view.receivedOutsourceCount}
          rows={view.filteredOutsource}
          onReceive={(source) => receiveSource("outsource_receipt", source)}
          onInspect={(row) => setDetail({ kind: "source", id: row.id, row })}
        />
      )}

      {!error && activeTab.key === "reconciliations" && (
        <>
          <PayableReconciliationsPanel
            filter={filter}
            pendingEntries={view.pendingEntries}
            pendingTotal={view.pendingTotal}
            coveredDrafts={view.coveredDrafts}
            reconciliations={view.filteredReconciliations}
            subjectLabel={subjectLabel}
            onCreateReconciliation={createReconciliation}
            onDeleteOtherPayable={deleteOtherPayable}
            onResolveReconciliation={resolveReconciliation}
            onConfirmReconciliationPayables={confirmReconciliationPayables}
            onDeleteReconciliation={deleteReconciliation}
            onInspectDetail={(kind, id) => setDetail({ kind, id })}
          />
          <PayableLedgerPanel
            ledgerEntries={view.ledgerEntries}
            paymentTally={view.paymentTally}
            ledgerFilter={ledgerFilter}
            onLedgerFilterChange={setLedgerFilter}
            payment={payment}
            onPaymentChange={setPayment}
            dateFrom={dateFrom}
            onDateFromChange={setDateFrom}
            dateTo={dateTo}
            onDateToChange={setDateTo}
            exporting={exporting}
            onExport={() => void exportLedger()}
            selected={selected}
            selectableIds={view.selectableIds}
            allSelected={view.allSelected}
            onToggleOne={toggleOne}
            onToggleAll={toggleAll}
            settleLock={settleLock}
            selectedDrafts={view.selectedDrafts}
            mergeRows={view.mergeRows}
            deletableOtherEntries={view.deletableOtherEntries}
            blockedOtherEntries={view.blockedOtherEntries}
            reaccruing={reaccruing}
            subjectLabel={subjectLabel}
            onCreateOtherPayable={createOtherPayable}
            onOpenImport={() => {
              setImportResult(null);
              setImportOpen(true);
            }}
            onOpenPaymentSlip={(ids) => void openPaymentSlip(ids)}
            onBatchConfirm={() => batchConfirm()}
            onBatchDeleteOtherPayables={batchDeleteOtherPayables}
            onOpenMergePay={() => setMergeOpen(true)}
            onReaccruePayable={reaccruePayable}
            onConfirmEntry={confirmEntry}
            onEditEntry={editEntry}
            onReopenEntry={reopenEntry}
            onDeleteOtherPayable={deleteOtherPayable}
            onInspectEntry={(id) => setDetail({ kind: "entry", id })}
          />
        </>
      )}

      <OtherPayableImportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        importing={importing}
        importResult={importResult}
        onDownloadTemplate={() => void downloadOtherImportTemplate()}
        onSelectFile={(file) => void importOtherPayables(file)}
      />
    </div>
  );
}
