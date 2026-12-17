"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { PageHeader } from "../layout/app-shell";
import { ActionDialog, type ActionField } from "../ui/action-dialog";
import { Button } from "../ui/button";
import { ErrorState, LoadingState } from "../feedback/states";
import { notifyError, notifySuccess } from "../ui/toaster";
import { apiGet, apiPatch, apiPost } from "../../lib/api-client";
import { fetchCurrencyOptions, type CurrencyOption } from "../../lib/currency-catalogue";
import { itemNoKey } from "../../lib/item-no";
import { auditDetailFields, type AuditRow } from "../data/audit-columns";
import {
  detailLabelsWithDefaults,
  emptyMaterialExtraRow,
  emptySpecDetailRow,
  MATERIAL_EXTRA_LIMIT,
  materialOptionLabel,
  materialSpecText,
  SPEC_DETAIL_COLUMNS,
  SPEC_DETAIL_LABEL_MAX_LENGTH,
  SPEC_MATERIAL_KEYS,
  specQuantityNotice,
  validateMaterialExtras,
  validateSpecDetailLabels,
  validateSpecDetails,
  type MaterialExtraRow,
  type MaterialOption,
  type MaterialRefState,
  type RowImages,
  type SlotImages,
  type SpecDetailRow,
} from "../../lib/sales-order-spec";
import { uploadMaterialImage } from "../../lib/material-image";
import type { ItemNoSuggestion } from "./item-no-input";
import type { SalesOrderImportResult } from "../../lib/sales-order-import";
import {
  buildCopiedOrderState,
  buildDetailOrderState,
  buildEmptyOrderState,
  buildSalesOrderSavePayload,
  orderNoImpactText,
  salesOrderErrorOf,
  savedOrderMessage,
  validateSalesOrderBase,
  type CopySnapshot,
  type Customer,
  type DetailResponse,
  type OrderNoImpact,
  type ReorderPreview,
  type SavedOrder,
  type Unit,
} from "../../lib/sales-order-editor-model";
import { CopyBanner, ImportBanner, ReorderBanner } from "./sales-order-banners";
import { SalesOrderMaterialsSection } from "./sales-order-materials-section";
import {
  SalesOrderBaseSection,
  SalesOrderHeaderSection,
  SalesOrderProcessAndFabricSections,
  SalesOrderSpecDetailsSection,
} from "./sales-order-spec-sections";

export { orderNoImpactText, savedOrderMessage };

export function SalesOrderEditor({
  orderId,
  imported,
  onReimport,
}: {
  orderId?: string;
  imported?: SalesOrderImportResult;
  onReimport?: () => void;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const editing = Boolean(orderId);
  const reorderFromOrderNo = (searchParams.get("reorder_from_order_no") ?? "").trim();
  const reorderMode = !editing && reorderFromOrderNo !== "";
  const copyFromId = (searchParams.get("copy_from_id") ?? "").trim();
  const copyMode = !editing && !reorderMode && copyFromId !== "";
  const importMode = !editing && !reorderMode && !copyMode && Boolean(imported);

  const [base, setBase] = useState<Record<string, string>>({
    order_date: new Date().toISOString().slice(0, 10),
    quantity: "1",
  });
  const [spec, setSpec] = useState<Record<string, string>>({});
  const [details, setDetails] = useState<SpecDetailRow[]>([emptySpecDetailRow()]);
  const [detailLabelOverrides, setDetailLabelOverrides] = useState<Record<string, string>>({});
  const [labelDialog, setLabelDialog] = useState<{
    title: string;
    fields: ActionField[];
    submit: (values: Record<string, string>) => void | Promise<void>;
  } | null>(null);
  const [refs, setRefs] = useState<MaterialRefState>(() =>
    Object.fromEntries(SPEC_MATERIAL_KEYS.map((key) => [key, null])),
  );
  const [slotImages, setSlotImages] = useState<SlotImages>(() =>
    Object.fromEntries(SPEC_MATERIAL_KEYS.map((key) => [key, []])),
  );
  const [extras, setExtras] = useState<MaterialExtraRow[]>([]);
  const [materialImageSync, setMaterialImageSync] = useState<{
    file: File;
    material: MaterialOption;
  } | null>(null);
  const [materials, setMaterials] = useState<MaterialOption[]>([]);
  const [itemNoSuggestions, setItemNoSuggestions] = useState<ItemNoSuggestion[]>([]);
  const [reorderSource, setReorderSource] = useState<{
    order_no: string;
    order_id: string;
    item_no: string;
  } | null>(null);
  const [copySource, setCopySource] = useState<{
    order_no: string;
    order_id: string;
    dropped: string[];
  } | null>(null);
  const [copiedExtensionData, setCopiedExtensionData] = useState<
    Record<string, unknown> | undefined
  >(undefined);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [units, setUnits] = useState<Unit[]>([]);
  const [currencies, setCurrencies] = useState<CurrencyOption[]>([]);
  const [audit, setAudit] = useState<AuditRow | null>(null);
  const [status, setStatus] = useState("draft");
  const [reason, setReason] = useState("");
  const [savedOrderNo, setSavedOrderNo] = useState("");
  const [renameDialog, setRenameDialog] = useState<{
    impact: OrderNoImpact;
    nextOrderNo: string;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const applyCopiedPayload = useCallback(
    (
      payload: {
        customer_id?: string | null;
        contact_id?: string | null;
        item_no?: string | null;
        copy?: Record<string, unknown>;
      },
      options: { fillOrderFields?: boolean } = {},
    ) => {
      const next = buildCopiedOrderState(payload, options);
      setBase(next.base);
      setSpec(next.spec);
      setDetails(next.details);
      setRefs(next.refs);
      setSlotImages(next.slotImages);
      setExtras(next.extras);
      setDetailLabelOverrides(next.detailLabelOverrides);
      setCopiedExtensionData(next.copiedExtensionData);
    },
    [],
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    setReorderSource(null);
    setCopySource(null);
    setCopiedExtensionData(undefined);
    try {
      const [customerList, unitList, currencyList, materialList] = await Promise.all([
        apiGet<Customer[]>("/customers?page_size=1000"),
        apiGet<Unit[]>("/units"),
        fetchCurrencyOptions().catch(() => [] as CurrencyOption[]),
        apiGet<MaterialOption[]>("/materials").catch(() => ({
          data: [] as MaterialOption[],
          meta: {},
        })),
      ]);
      void apiGet<ItemNoSuggestion[]>("/sales-orders/item-nos")
        .then((result) => setItemNoSuggestions(Array.isArray(result.data) ? result.data : []))
        .catch(() => setItemNoSuggestions([]));
      setCustomers(customerList.data.filter((item) => item.isActive !== false));
      setUnits(unitList.data);
      setCurrencies(currencyList);
      setMaterials(
        (Array.isArray(materialList.data) ? materialList.data : []).filter(
          (item) => (item as { isActive?: boolean }).isActive !== false,
        ),
      );
      if (orderId) {
        const order = (await apiGet<DetailResponse>(`/sales-orders/${orderId}`)).data;
        const next = buildDetailOrderState(order);
        setBase(next.base);
        setSpec(next.spec);
        setRefs(next.refs);
        setSlotImages(next.slotImages);
        setExtras(next.extras);
        setDetailLabelOverrides(next.detailLabelOverrides);
        setDetails(next.details);
        setAudit(order);
        setStatus(next.status);
        setSavedOrderNo(next.savedOrderNo);
        setReason("");
      } else {
        setAudit(null);
        setStatus("draft");
        setSavedOrderNo("");
        setReason("");
        if (reorderMode) {
          const preview = (
            await apiGet<ReorderPreview>(
              `/sales-orders/reorder-preview?order_no=${encodeURIComponent(reorderFromOrderNo)}`,
            )
          ).data;
          applyCopiedPayload(preview);
          setReorderSource({
            order_no: preview.source_order_no,
            order_id: preview.source_order_id,
            item_no: String(preview.item_no ?? ""),
          });
        } else if (copyMode) {
          const snapshot = (
            await apiGet<CopySnapshot>(`/sales-orders/${copyFromId}/copy-snapshot`)
          ).data;
          applyCopiedPayload(snapshot);
          setCopySource({
            order_no: snapshot.source_order_no,
            order_id: snapshot.source_order_id,
            dropped: [
              ...(snapshot.dropped?.material_refs ?? []),
              ...(snapshot.dropped?.material_extras ?? []),
            ],
          });
        } else if (importMode && imported) {
          applyCopiedPayload(
            {
              customer_id: imported.customer_id ?? "",
              item_no: String(imported.copy.item_no ?? ""),
              copy: imported.copy,
            },
            { fillOrderFields: true },
          );
          const matched = imported.customer;
          if (matched) {
            setCustomers((current) =>
              current.some((item) => item.id === matched.id)
                ? current
                : [
                    {
                      id: matched.id,
                      name: matched.name,
                      customerCode: matched.customer_code,
                      currency: matched.currency,
                    },
                    ...current,
                  ],
            );
          }
        } else {
          const empty = buildEmptyOrderState();
          setBase(empty.base);
          setSpec(empty.spec);
          setDetails(empty.details);
          setRefs(empty.refs);
          setSlotImages(empty.slotImages);
          setExtras(empty.extras);
          setDetailLabelOverrides(empty.detailLabelOverrides);
        }
      }
    } catch (cause) {
      setError(
        salesOrderErrorOf(
          cause,
          reorderMode
            ? "返单来源加载失败：请回到【返单与总结】重试，或新建普通销售单"
            : copyMode
              ? "复制来源加载失败：请回到销售单列表重试，或新建普通销售单"
              : importMode
                ? "补录数据加载失败：请回到补录页重新上传一次文件"
                : "销售单数据加载失败",
        ),
      );
    } finally {
      setLoading(false);
    }
  }, [
    orderId,
    reorderFromOrderNo,
    reorderMode,
    copyFromId,
    copyMode,
    importMode,
    imported,
    applyCopiedPayload,
  ]);

  useEffect(() => {
    void load();
  }, [load]);

  const quantityNotice = useMemo(
    () => specQuantityNotice(base.quantity ?? "", base.unit ?? "", details),
    [base.quantity, base.unit, details],
  );
  const detailErrors = useMemo(() => validateSpecDetails(details), [details]);
  const extraErrors = useMemo(() => validateMaterialExtras(extras), [extras]);
  const detailLabels = useMemo(
    () => detailLabelsWithDefaults(detailLabelOverrides),
    [detailLabelOverrides],
  );
  const materialOptions = useMemo(
    () =>
      materials.map((material) => ({
        value: material.id,
        label: materialOptionLabel(material),
      })),
    [materials],
  );
  const selectedCustomer = customers.find((item) => item.id === base.customer_id);
  const contacts = selectedCustomer?.contacts ?? [];
  const imageOwnerOrderId = orderId ?? reorderSource?.order_id ?? copySource?.order_id ?? null;
  const canUploadRowImages = Boolean(orderId);

  const setBaseField = (key: string, value: string) =>
    setBase((current) => ({ ...current, [key]: value }));
  const setSpecField = (key: string, value: string) =>
    setSpec((current) => ({ ...current, [key]: value }));
  const setDetailField = (index: number, key: string, value: string) =>
    setDetails((current) =>
      current.map((row, at) => (at === index ? { ...row, [key]: value } : row)),
    );
  const setExtraField = (index: number, key: "label" | "content", value: string) =>
    setExtras((current) =>
      current.map((row, at) => (at === index ? { ...row, [key]: value } : row)),
    );
  const addExtraForCategory = (specKey: string) =>
    setExtras((current) =>
      current.length >= MATERIAL_EXTRA_LIMIT
        ? current
        : [...current, emptyMaterialExtraRow(specKey)],
    );
  const removeExtra = (index: number) =>
    setExtras((current) => current.filter((_row, at) => at !== index));

  function openDetailLabels() {
    setLabelDialog({
      title: "细分明细的列名",
      fields: SPEC_DETAIL_COLUMNS.map(([key, defaultLabel], index) => ({
        name: key,
        label: `第 ${index + 1} 列（默认「${defaultLabel}」）`,
        defaultValue: detailLabelOverrides[key] ?? "",
        placeholder: `留空则用默认名：${defaultLabel}（最多 ${SPEC_DETAIL_LABEL_MAX_LENGTH} 字）`,
      })),
      submit: (values) => {
        const next: Record<string, string> = {};
        for (const [key] of SPEC_DETAIL_COLUMNS) {
          const text = (values[key] ?? "").trim();
          if (text) next[key] = text;
        }
        setDetailLabelOverrides(next);
        setLabelDialog(null);
        notifySuccess("明细列名已更新（保存后跟着这张单导出）");
      },
    });
  }

  function pickMaterial(key: string, materialId: string) {
    const material = materials.find((item) => item.id === materialId) ?? null;
    setRefs((current) => ({ ...current, [key]: material }));
    if (material) setSpec((current) => ({ ...current, [key]: materialSpecText(material) }));
  }

  function clearMaterialRef(key: string) {
    setRefs((current) => ({ ...current, [key]: null }));
  }

  function pickExtraMaterial(index: number, materialId: string) {
    const material = materials.find((item) => item.id === materialId) ?? null;
    setExtras((current) =>
      current.map((row, at) =>
        at === index
          ? {
              ...row,
              material,
              content:
                row.content.trim() || !material ? row.content : materialSpecText(material),
            }
          : row,
      ),
    );
  }

  function clearExtraRef(index: number) {
    setExtras((current) =>
      current.map((row, at) => (at === index ? { ...row, material: null } : row)),
    );
  }

  function askWriteMaterialImage(
    file: File,
    material: MaterialOption | null,
    first: boolean,
  ) {
    if (!first || !material || material.image) return;
    setMaterialImageSync({ file, material });
  }

  function updateSlotImages(key: string, update: (images: RowImages) => RowImages) {
    setSlotImages((current) => ({ ...current, [key]: update(current[key] ?? []) }));
  }

  function updateExtraImages(index: number, update: (images: RowImages) => RowImages) {
    setExtras((current) =>
      current.map((row, at) =>
        at === index ? { ...row, images: update(row.images ?? []) } : row,
      ),
    );
  }

  function updateDetailImages(index: number, update: (images: RowImages) => RowImages) {
    setDetails((current) =>
      current.map((row, at) =>
        at === index ? { ...row, images: update(row.images ?? []) } : row,
      ),
    );
  }

  function removeRowImage(apply: () => void) {
    apply();
    notifySuccess(
      "已移除这一行自己的图片（保存后生效；若仍显示图片，那是引用的物料清单图）",
    );
  }

  function refreshMaterialImage(
    materialId: string,
    image: { sha256: string; updatedAt: string },
  ) {
    setMaterials((current) =>
      current.map((item) => (item.id === materialId ? { ...item, image } : item)),
    );
    setRefs((current) => {
      const next: MaterialRefState = { ...current };
      for (const key of SPEC_MATERIAL_KEYS) {
        const ref = next[key];
        if (ref?.id === materialId) next[key] = { ...ref, image };
      }
      return next;
    });
    setExtras((current) =>
      current.map((row) =>
        row.material?.id === materialId
          ? { ...row, material: { ...row.material, image } }
          : row,
      ),
    );
  }

  async function writeMaterialImageSync() {
    const pending = materialImageSync;
    if (!pending) return;
    try {
      const summary = await uploadMaterialImage(pending.material.id, pending.file);
      refreshMaterialImage(pending.material.id, {
        sha256: summary.sha256,
        updatedAt: summary.updatedAt,
      });
      notifySuccess(`这张图已同时写入物料清单：${materialOptionLabel(pending.material)}`);
    } catch (cause) {
      notifyError(
        `图片已用在本单这一行；写入物料清单失败：${cause instanceof Error ? cause.message : "未知原因"}`,
      );
    } finally {
      setMaterialImageSync(null);
    }
  }

  async function openRenameDialog(nextOrderNo: string) {
    setError("");
    try {
      const impact = (
        await apiGet<OrderNoImpact>(
          `/sales-orders/${orderId}/order-no-impact?order_no=${encodeURIComponent(nextOrderNo)}`,
        )
      ).data;
      setRenameDialog({ impact, nextOrderNo });
    } catch (cause) {
      setError(salesOrderErrorOf(cause, "改号影响面加载失败"));
    }
  }

  async function persist(
    orderNo?: string,
    submitReason?: string,
    options: { rethrow?: boolean } = {},
  ) {
    setSaving(true);
    setError("");
    const payload = buildSalesOrderSavePayload({
      base,
      spec,
      details,
      refs,
      detailLabelOverrides,
      extras,
      slotImages,
      editing,
      savedOrderNo,
      orderNo,
      reason,
      submitReason,
      reorderSource,
      copySource,
      copiedExtensionData,
    });
    try {
      const saved = editing
        ? (await apiPatch<SavedOrder>(`/sales-orders/${orderId}`, payload)).data
        : (await apiPost<SavedOrder>("/sales-orders", payload)).data;
      notifySuccess(savedOrderMessage(saved, editing));
      router.push("/sales/orders");
    } catch (cause) {
      const message = salesOrderErrorOf(cause, "保存失败");
      setError(message);
      notifyError(message);
      if (options.rethrow) throw new Error(message);
    } finally {
      setSaving(false);
    }
  }

  async function save() {
    const baseProblem = validateSalesOrderBase(base);
    if (baseProblem) {
      setError(baseProblem);
      return;
    }
    if (detailErrors.length) {
      setError(`明细第 ${detailErrors[0].row} 行：${detailErrors[0].reason}`);
      return;
    }
    if (extraErrors.length) {
      setError(`材料明细第 ${extraErrors[0].row} 行：${extraErrors[0].reason}`);
      return;
    }
    const labelProblem = validateSpecDetailLabels(detailLabelOverrides);
    if (labelProblem) {
      setError(labelProblem);
      return;
    }
    const nextOrderNo = (base.order_no ?? "").trim();
    if (editing && nextOrderNo !== savedOrderNo) {
      await openRenameDialog(nextOrderNo);
      return;
    }
    if (editing && status === "confirmed" && !reason.trim()) {
      setError("已确认销售单修改必须填写原因");
      return;
    }
    await persist();
  }

  const renameFields = useMemo<ActionField[]>(
    () =>
      renameDialog
        ? [
            { name: "impact", label: orderNoImpactText(renameDialog.impact), type: "info" },
            {
              name: "reason",
              label: "改号原因",
              type: "textarea",
              required: true,
              placeholder: "为什么改（写进审计，事后按旧号也能查到这次改动）",
            },
          ]
        : [],
    [renameDialog],
  );

  const materialImageSyncFields = useMemo<ActionField[]>(
    () =>
      materialImageSync
        ? [
            {
              name: "note",
              type: "info",
              label: `这一行引用了物料「${materialOptionLabel(materialImageSync.material)}」，但它在物料清单里还没有图片。是否把刚上传的这张图同时写入物料清单（下次引用它就直接带图）？点「取消」= 只用于本单这一行，物料清单不动。`,
            },
          ]
        : [],
    [materialImageSync],
  );

  if (loading) {
    return (
      <div className="page-root" data-testid="sales-order-editor">
        <PageHeader
          title={editing ? "编辑销售单" : "新建销售单"}
          breadcrumb={["客户与销售", "销售单"]}
        />
        <LoadingState />
      </div>
    );
  }

  if (reorderMode && !reorderSource) {
    return (
      <div className="page-root" data-testid="sales-order-editor">
        <PageHeader title="新建销售单（返单）" breadcrumb={["客户与销售", "销售单"]} />
        <section className="panel">
          <ErrorState message={error || "返单来源加载失败"} onRetry={() => void load()} />
        </section>
        <section className="panel panel-body">
          <Button variant="secondary" onClick={() => router.push("/sales/orders")}>
            返回销售单列表
          </Button>
        </section>
      </div>
    );
  }

  if (copyMode && !copySource) {
    return (
      <div className="page-root" data-testid="sales-order-editor">
        <PageHeader title="新建销售单（复制）" breadcrumb={["客户与销售", "销售单"]} />
        <section className="panel">
          <ErrorState message={error || "复制来源加载失败"} onRetry={() => void load()} />
        </section>
        <section className="panel panel-body">
          <Button variant="secondary" onClick={() => router.push("/sales/orders")}>
            返回销售单列表
          </Button>
        </section>
      </div>
    );
  }

  return (
    <div className="page-root" data-testid="sales-order-editor">
      <PageHeader
        title={
          editing
            ? `编辑销售单 ${base.order_no ?? ""}`
            : copyMode
              ? "新建销售单（复制）"
              : importMode
                ? "新建销售单（Excel 补录核对）"
                : "新建销售单"
        }
        breadcrumb={["客户与销售", "销售单"]}
      >
        {importMode && onReimport ? (
          <Button
            variant="secondary"
            onClick={onReimport}
            disabled={saving}
            data-testid="sales-order-import-reupload"
          >
            换一个文件重新读取
          </Button>
        ) : null}
        <Button
          variant="secondary"
          onClick={() => router.push("/sales/orders")}
          disabled={saving}
        >
          取消
        </Button>
        <Button
          onClick={() => void save()}
          disabled={saving}
          data-testid="sales-order-save"
        >
          {saving ? "保存中…" : importMode ? "确认建立销售单" : "保存"}
        </Button>
      </PageHeader>

      {error && (
        <section className="panel">
          <ErrorState message={error} onRetry={() => void load()} />
        </section>
      )}

      <ActionDialog
        open={Boolean(labelDialog)}
        onOpenChange={(open) => {
          if (!open) setLabelDialog(null);
        }}
        title={labelDialog?.title ?? "细分明细的列名"}
        fields={labelDialog?.fields ?? []}
        onSubmit={(values) => {
          void labelDialog?.submit(values);
        }}
      />

      <ActionDialog
        open={Boolean(renameDialog)}
        onOpenChange={(open) => {
          if (!open) setRenameDialog(null);
        }}
        title="确认修改订单号"
        submitLabel="确认改号"
        fields={renameFields}
        onSubmit={async (values) => {
          const nextOrderNo = renameDialog?.nextOrderNo;
          if (!nextOrderNo) return;
          setReason(values.reason ?? "");
          await persist(nextOrderNo, values.reason, { rethrow: true });
        }}
      />

      <ActionDialog
        open={Boolean(materialImageSync)}
        onOpenChange={(open) => {
          if (!open) setMaterialImageSync(null);
        }}
        title="这张图也要写进物料清单吗？"
        submitLabel="同时写入物料清单"
        fields={materialImageSyncFields}
        onSubmit={async () => {
          await writeMaterialImageSync();
        }}
      />

      {importMode && imported ? <ImportBanner result={imported} /> : null}

      <ReorderBanner
        sourceOrderNo={
          reorderSource?.order_no ??
          String((audit as Record<string, unknown> | null)?.reorderFromOrderNo ?? "")
        }
        sourceOrderId={reorderSource?.order_id}
        itemNo={
          reorderSource?.item_no ??
          ((audit as Record<string, unknown> | null)?.itemNo as string | undefined)
        }
        itemNoChanged={
          reorderMode &&
          reorderSource !== null &&
          itemNoKey(base.item_no ?? "") !== itemNoKey(reorderSource.item_no)
        }
      />

      <CopyBanner
        sourceOrderNo={copySource?.order_no ?? ""}
        sourceOrderId={copySource?.order_id}
        dropped={copySource?.dropped}
      />

      <SalesOrderBaseSection
        base={base}
        onSetBaseField={setBaseField}
        customers={customers}
        contacts={contacts}
        units={units}
        currencies={currencies}
        itemNoSuggestions={itemNoSuggestions}
        saving={saving}
        reorderMode={reorderMode}
        copyMode={copyMode}
        importMode={importMode}
      />

      <SalesOrderHeaderSection spec={spec} onSpecFieldChange={setSpecField} />

      <SalesOrderMaterialsSection
        spec={spec}
        onSpecFieldChange={setSpecField}
        refs={refs}
        slotImages={slotImages}
        extras={extras}
        extraErrors={extraErrors}
        materialOptions={materialOptions}
        imageOwnerOrderId={imageOwnerOrderId}
        canUploadRowImages={canUploadRowImages}
        onPickMaterial={pickMaterial}
        onClearMaterialRef={clearMaterialRef}
        onAddExtraForCategory={addExtraForCategory}
        onAddFreeExtra={(row) =>
          setExtras((current) =>
            current.length >= MATERIAL_EXTRA_LIMIT ? current : [...current, row],
          )
        }
        onSetExtraField={setExtraField}
        onPickExtraMaterial={pickExtraMaterial}
        onClearExtraRef={clearExtraRef}
        onRemoveExtra={removeExtra}
        onUpdateSlotImages={updateSlotImages}
        onUpdateExtraImages={updateExtraImages}
        onAskWriteMaterialImage={askWriteMaterialImage}
        onNotifyRemovedRowImage={removeRowImage}
      />

      <SalesOrderProcessAndFabricSections spec={spec} onSpecFieldChange={setSpecField} />

      <SalesOrderSpecDetailsSection
        details={details}
        detailLabels={detailLabels}
        quantityNotice={quantityNotice}
        detailErrors={detailErrors}
        imageOwnerOrderId={imageOwnerOrderId}
        canUploadRowImages={canUploadRowImages}
        onOpenDetailLabels={openDetailLabels}
        onAddDetailRow={() => setDetails((current) => [...current, emptySpecDetailRow()])}
        onSetDetailField={setDetailField}
        onRemoveDetailRow={(index) =>
          setDetails((current) =>
            current.length === 1
              ? [emptySpecDetailRow()]
              : current.filter((_, at) => at !== index),
          )
        }
        onUpdateDetailImages={updateDetailImages}
        onNotifyRemovedRowImage={removeRowImage}
      />

      {editing && (
        <section className="panel">
          <div className="panel-heading">
            <h2>提交</h2>
            <span className="panel-note">已确认的单子改核心字段要填原因（与全站口径一致）</span>
          </div>
          <div className="panel-body">
            {audit && (
              <p className="panel-note" data-testid="sales-order-audit">
                {auditDetailFields(audit)
                  .map((field) => `${field.label} ${field.value}`)
                  .join("；")}
              </p>
            )}
            {status === "confirmed" && (
              <label>
                修改原因（必填）
                <textarea
                  className="ui-input"
                  rows={2}
                  data-testid="sales-change-reason"
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                />
              </label>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
