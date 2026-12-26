"use client";

// 仓库 → 跨仓调拨（/warehouse/transfers）。
// 页面只做三件事，与后端口径一一对应（见 warehouse-transfer.service.ts）：
//   1. 新建：选调入仓 → 加原料明细 → 提交；调出仓固定同安仓，数量按物料默认单位；
//   2. 看两边库存：三仓原料库存汇总（按物料 + 颜色分行），调拨完成后同安减、目标加；
//   3. 看记录：不可变调拨单列表（单号 / 日期 / 通知日期 / 源 / 目标 / 用途 / 明细 / 操作人），可查看、打印与导出。
//
// 「现存原料数量」按调出仓 + 物料 + 颜色实时取值，数量超过调出仓现存数量时前端拦截、后端最终校验。
// 数量按字符串原样提交，前端不做 Number 累加（与全站数量口径一致）；跨单位不合计。
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { PageHeader } from "../../../components/layout/app-shell";
import { Button } from "../../../components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "../../../components/ui/dialog";
import { Input } from "../../../components/ui/input";
import { SearchableSelect } from "../../../components/ui/searchable-select";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../components/ui/select";
import { DataTable } from "../../../components/data/data-table";
import { auditColumns, type AuditRow } from "../../../components/data/audit-columns";
import { EmptyState, ErrorState, LoadingState } from "../../../components/feedback/states";
import { ApiClientError, apiGet, apiPost } from "../../../lib/api-client";
import { formatBeijingDate, formatBeijingShort } from "../../../lib/audit-time";
import { downloadFile } from "../../../lib/download";
import { fuzzyMatch } from "../../../lib/fuzzy-search";
import { notifyError, notifySuccess } from "../../../components/ui/toaster";
import {
  WAREHOUSE_TRANSFER_MAX_LINES,
  WAREHOUSE_TRANSFER_NOTICE_DATE_LABEL,
  WAREHOUSE_TRANSFER_PURPOSE,
  WAREHOUSE_TRANSFER_PURPOSE_LABEL,
  WAREHOUSE_TRANSFER_SOURCE,
  WAREHOUSE_TRANSFER_SOURCE_LABEL,
  WAREHOUSE_TRANSFER_TARGET_OPTIONS,
  isPositiveTransferQuantity,
  isTransferQuantityWithinAvailable,
  isWarehouseTransferNoticeDate,
  transferLineSummary,
  warehouseTransferExportFileName,
  warehouseTransferExportPath,
  warehouseTransferNoticeDateText,
  warehouseTransferQuantityOf,
  warehouseTransferTargetLabel,
} from "../../../lib/warehouse-transfer";

type Material = { id: string; materialCode: string; name: string; defaultUnitId: string; specificationModel?: string | null; color?: string | null; defaultUnit?: { name?: string } | null };
type TransferLine = {
  material_id: string;
  material_code: string;
  material_name: string;
  specification_model?: string | null;
  color?: string | null;
  unit_id: string;
  unit_name: string;
  source_available_quantity?: string | null;
  target_available_quantity?: string | null;
  quantity: string;
  order_no?: string | null;
  remark?: string | null;
};
type Transfer = AuditRow & {
  id: string;
  transfer_no: string;
  source_warehouse: string;
  source_warehouse_name: string;
  target_warehouse: string;
  target_warehouse_name: string;
  purpose: string;
  purpose_label: string;
  status: string;
  notice_date?: string | null;
  noticeDate?: string | null;
  order_no?: string | null;
  remark: string | null;
  lines: TransferLine[];
  line_count: number;
  createdAt?: string;
  created_at?: string;
};
type WarehouseBalance = {
  material_id: string;
  material_code: string;
  material_name: string;
  specification_model: string | null;
  color?: string | null;
  unit_id: string;
  unit_name: string;
  tongan: string;
  daitan: string;
  jinjiang: string;
};
type DraftLine = { material: Material; quantity: string; orderNo: string };

const messageOf = (cause: unknown, fallback: string) => cause instanceof ApiClientError ? cause.message : fallback;
const idempotencyKey = () => `web-transfer-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
const materialLabel = (material: Material) => `${material.materialCode} / ${material.name}${material.specificationModel ? `（${material.specificationModel}）` : ""}${material.color ? ` / 颜色：${material.color}` : ""}`;
const balanceKey = (row: WarehouseBalance) => `${row.material_id}|${row.unit_id}`;

const COLUMN_WIDTH = {
  transferNo: "10%",
  date: "7%",
  noticeDate: "7%",
  source: "7%",
  target: "7%",
  purpose: "10%",
  lines: "14%",
  status: "5%",
  remark: "8%",
  actions: "12%",
  balanceMaterial: "24%",
  balanceSpec: "18%",
  balanceColor: "10%",
  balanceUnit: "7%",
  balanceQuantity: "14%",
  draftOrderNo: "9%",
  draftMaterial: "15%",
  draftColor: "7%",
  draftUnit: "6%",
  draftSource: "7%",
  draftTarget: "7%",
  draftSourceAvailable: "10%",
  draftTargetAvailable: "10%",
  draftQuantity: "9%",
  draftRemark: "10%",
  draftActions: "8%",
  detailOrderNo: "8%",
  detailMaterial: "16%",
  detailColor: "7%",
  detailUnit: "6%",
  detailSource: "8%",
  detailTarget: "8%",
  detailSourceAvailable: "11%",
  detailTargetAvailable: "11%",
  detailQuantity: "10%",
  detailRemark: "10%",
} as const;

export default function WarehouseTransfersPage() {
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [balances, setBalances] = useState<WarehouseBalance[]>([]);
  const [materials, setMaterials] = useState<Material[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [formError, setFormError] = useState("");
  const [busy, setBusy] = useState(false);
  const [target, setTarget] = useState<string>("daitan");
  const [noticeDate, setNoticeDate] = useState(() => formatBeijingDate(new Date()));
  const [materialId, setMaterialId] = useState("");
  const [quantity, setQuantity] = useState("");
  const [orderNo, setOrderNo] = useState("");
  const [remark, setRemark] = useState("");
  const [draftLines, setDraftLines] = useState<DraftLine[]>([]);
  const [keyword, setKeyword] = useState("");
  const [viewing, setViewing] = useState<Transfer | null>(null);
  const [exportingId, setExportingId] = useState("");
  const skippedBalanceRefresh = useRef(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [transferResult, balanceResult, materialResult] = await Promise.all([
        apiGet<Transfer[]>("/warehouse-transfers"),
        apiGet<WarehouseBalance[]>("/warehouse-transfers/balances"),
        apiGet<Material[]>("/materials"),
      ]);
      setTransfers(transferResult.data ?? []);
      setBalances(balanceResult.data ?? []);
      setMaterials((materialResult.data ?? []).filter((material) => material.materialCode));
    } catch (cause) {
      setError(messageOf(cause, "读取调拨数据失败"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const refreshBalances = useCallback(async (materialIdFilter?: string) => {
    try {
      const path = materialIdFilter
        ? `/warehouse-transfers/balances?material_id=${encodeURIComponent(materialIdFilter)}`
        : "/warehouse-transfers/balances";
      const result = await apiGet<WarehouseBalance[]>(path);
      const next = result.data ?? [];
      setBalances((current) => {
        if (!materialIdFilter) {
          return [...next].sort((a, b) => a.material_code.localeCompare(b.material_code) || (a.color ?? "").localeCompare(b.color ?? "") || a.unit_name.localeCompare(b.unit_name));
        }
        const merged = new Map(current.map((row) => [balanceKey(row), row]));
        if (next.length) {
          for (const key of [...merged.keys()]) {
            if (key.startsWith(`${materialIdFilter}|`)) merged.delete(key);
          }
          for (const row of next) merged.set(balanceKey(row), row);
        } else {
          for (const key of [...merged.keys()]) {
            if (key.startsWith(`${materialIdFilter}|`)) merged.delete(key);
          }
        }
        return [...merged.values()].sort((a, b) => a.material_code.localeCompare(b.material_code) || (a.color ?? "").localeCompare(b.color ?? "") || a.unit_name.localeCompare(b.unit_name));
      });
    } catch {
      // 自动刷新失败保留上次余额；真正提交时后端仍会按实时库存强制校验。
    }
  }, []);

  // 物料/颜色或调出/调入仓库变化后刷新余额；首次加载已经取过，不重复请求。
  useEffect(() => {
    if (!skippedBalanceRefresh.current) {
      skippedBalanceRefresh.current = true;
      return;
    }
    void refreshBalances(materialId || undefined);
  }, [materialId, target, refreshBalances]);

  const materialOptions = useMemo(
    () => materials.map((material) => ({ value: material.id, label: materialLabel(material) })),
    [materials],
  );
  const selectedMaterial = useMemo(() => materials.find((material) => material.id === materialId) ?? null, [materials, materialId]);
  const balanceByMaterial = useMemo(() => new Map(balances.map((row) => [row.material_id, row])), [balances]);
  const availableOf = useCallback((targetMaterialId: string, warehouseCode: string): string => {
    const row = balanceByMaterial.get(targetMaterialId);
    if (!row) return "0";
    return warehouseTransferQuantityOf(row as unknown as Record<string, unknown>, warehouseCode);
  }, [balanceByMaterial]);
  const selectedUnitName = selectedMaterial?.defaultUnit?.name ?? "";
  const selectedSourceAvailable = selectedMaterial ? availableOf(selectedMaterial.id, WAREHOUSE_TRANSFER_SOURCE) : null;
  const selectedTargetAvailable = selectedMaterial ? availableOf(selectedMaterial.id, target) : null;
  const visibleTransfers = useMemo(() => {
    const text = keyword.trim();
    if (!text) return transfers;
    return transfers.filter((transfer) => fuzzyMatch(text, [
      transfer.transfer_no,
      transfer.order_no,
      transfer.source_warehouse_name,
      transfer.target_warehouse_name,
      transfer.purpose_label,
      warehouseTransferNoticeDateText(transfer),
      transfer.remark,
      transfer.created_by_name,
      transferLineSummary(transfer.lines),
    ]));
  }, [keyword, transfers]);

  const balanceRows = useMemo(() => balances.filter((row) => row.tongan !== "0" || row.daitan !== "0" || row.jinjiang !== "0"), [balances]);

  function addLine() {
    setFormError("");
    if (!selectedMaterial) { setFormError("请先选择要调拨的物料"); return; }
    if (!isPositiveTransferQuantity(quantity)) { setFormError("本次调拨数量必须是大于零、最多 4 位小数的十进制数"); return; }
    if (draftLines.some((line) => line.material.id === selectedMaterial.id)) { setFormError("同一物料（含颜色）在一张调拨单里只能出现一行"); return; }
    if (draftLines.length >= WAREHOUSE_TRANSFER_MAX_LINES) { setFormError(`一张调拨单最多 ${WAREHOUSE_TRANSFER_MAX_LINES} 行`); return; }
    const normalized = quantity.trim();
    const sourceAvailable = availableOf(selectedMaterial.id, WAREHOUSE_TRANSFER_SOURCE);
    if (!isTransferQuantityWithinAvailable(normalized, sourceAvailable)) {
      const color = selectedMaterial.color ? `（${selectedMaterial.color}）` : "";
      const unit = selectedMaterial.defaultUnit?.name ?? "";
      setFormError(`「${selectedMaterial.name}${color}」在${WAREHOUSE_TRANSFER_SOURCE_LABEL}的现存原料数量为 ${sourceAvailable}${unit}，本次调拨数量 ${normalized}${unit} 不能大于现存原料数量`);
      return;
    }
    setDraftLines((current) => [...current, { material: selectedMaterial, quantity: normalized, orderNo: orderNo.trim() }]);
    setMaterialId("");
    setQuantity("");
    setOrderNo("");
  }

  function removeLine(index: number) {
    setDraftLines((current) => current.filter((_, position) => position !== index));
  }

  async function submit() {
    setFormError("");
    if (!isWarehouseTransferNoticeDate(noticeDate)) { setFormError("请填写有效的通知日期（YYYY-MM-DD）"); return; }
    if (!draftLines.length) { setFormError("请先添加至少一条调拨明细"); return; }
    const invalid = draftLines.find((line) => !isPositiveTransferQuantity(line.quantity));
    if (invalid) { setFormError(`「${invalid.material.name}」的数量不合法`); return; }
    for (const line of draftLines) {
      const sourceAvailable = availableOf(line.material.id, WAREHOUSE_TRANSFER_SOURCE);
      if (!isTransferQuantityWithinAvailable(line.quantity, sourceAvailable)) {
        const color = line.material.color ? `（${line.material.color}）` : "";
        const unit = line.material.defaultUnit?.name ?? "";
        setFormError(`「${line.material.name}${color}」在${WAREHOUSE_TRANSFER_SOURCE_LABEL}的现存原料数量为 ${sourceAvailable}${unit}，本次调拨数量 ${line.quantity}${unit} 不能大于现存原料数量`);
        return;
      }
    }
    setBusy(true);
    try {
      const trimmedRemark = remark.trim();
      await apiPost("/warehouse-transfers", {
        source_warehouse: WAREHOUSE_TRANSFER_SOURCE,
        target_warehouse: target,
        purpose: WAREHOUSE_TRANSFER_PURPOSE,
        notice_date: noticeDate,
        order_no: draftLines.find((line) => line.orderNo)?.orderNo || undefined,
        remark: trimmedRemark || undefined,
        idempotency_key: idempotencyKey(),
        lines: draftLines.map((line) => ({
          material_id: line.material.id,
          quantity: line.quantity.trim(),
          order_no: line.orderNo || undefined,
          remark: trimmedRemark || undefined,
        })),
      });
      notifySuccess(`已调拨到${warehouseTransferTargetLabel(target)}：同安仓减少、目标仓增加，明细已记入调拨记录`);
      setDraftLines([]);
      setRemark("");
      setOrderNo("");
      setNoticeDate(formatBeijingDate(new Date()));
      await load();
    } catch (cause) {
      const message = messageOf(cause, "调拨失败");
      setFormError(message);
      notifyError(message);
    } finally {
      setBusy(false);
    }
  }

  async function exportTransfer(transfer: Transfer) {
    setExportingId(transfer.id);
    try {
      await downloadFile(warehouseTransferExportPath(transfer.id), warehouseTransferExportFileName(transfer.transfer_no));
    } catch (cause) {
      notifyError(cause instanceof Error ? cause.message : "导出失败");
    } finally {
      setExportingId("");
    }
  }

  const draftColumns: ColumnDef<DraftLine>[] = [
    { id: "orderNo", header: "订单号（可选）", meta: { width: COLUMN_WIDTH.draftOrderNo }, cell: ({ row }) => row.original.orderNo || "-" },
    { id: "material", header: "物料名称", meta: { width: COLUMN_WIDTH.draftMaterial }, cell: ({ row }) => `${row.original.material.name}${row.original.material.specificationModel ? `（${row.original.material.specificationModel}）` : ""}` },
    { id: "color", header: "颜色", meta: { width: COLUMN_WIDTH.draftColor }, cell: ({ row }) => row.original.material.color || "-" },
    { id: "unit", header: "单位", meta: { width: COLUMN_WIDTH.draftUnit }, cell: ({ row }) => row.original.material.defaultUnit?.name ?? "-" },
    { id: "source", header: "调出仓库", meta: { width: COLUMN_WIDTH.draftSource }, cell: () => WAREHOUSE_TRANSFER_SOURCE_LABEL },
    { id: "target", header: "调入仓库", meta: { width: COLUMN_WIDTH.draftTarget }, cell: () => warehouseTransferTargetLabel(target) },
    { id: "sourceAvailable", header: "现存原料数量", meta: { width: COLUMN_WIDTH.draftSourceAvailable }, cell: ({ row }) => `${availableOf(row.original.material.id, WAREHOUSE_TRANSFER_SOURCE)} ${row.original.material.defaultUnit?.name ?? ""}`.trim() },
    { id: "targetAvailable", header: "调入仓库现存数量", meta: { width: COLUMN_WIDTH.draftTargetAvailable }, cell: ({ row }) => `${availableOf(row.original.material.id, target)} ${row.original.material.defaultUnit?.name ?? ""}`.trim() },
    { id: "quantity", header: "本次调拨数量", meta: { width: COLUMN_WIDTH.draftQuantity }, cell: ({ row }) => `${row.original.quantity} ${row.original.material.defaultUnit?.name ?? ""}`.trim() },
    { id: "remark", header: "备注", meta: { width: COLUMN_WIDTH.draftRemark }, cell: () => remark.trim() || "-" },
    { id: "actions", header: "操作", meta: { width: COLUMN_WIDTH.draftActions }, cell: ({ row }) => <Button size="sm" variant="secondary" onClick={() => removeLine(row.index)}>移除</Button> },
  ];

  const balanceColumns: ColumnDef<WarehouseBalance>[] = [
    { id: "material", header: "物料", meta: { width: COLUMN_WIDTH.balanceMaterial }, cell: ({ row }) => `${row.original.material_code} / ${row.original.material_name}` },
    { id: "specification", header: "规格型号", meta: { width: COLUMN_WIDTH.balanceSpec }, cell: ({ row }) => row.original.specification_model || "-" },
    { id: "color", header: "颜色", meta: { width: COLUMN_WIDTH.balanceColor }, cell: ({ row }) => row.original.color || "-" },
    { id: "unit", header: "单位", meta: { width: COLUMN_WIDTH.balanceUnit }, cell: ({ row }) => row.original.unit_name },
    { id: "tongan", header: "同安仓", meta: { width: COLUMN_WIDTH.balanceQuantity }, cell: ({ row }) => row.original.tongan },
    { id: "daitan", header: "大田仓", meta: { width: COLUMN_WIDTH.balanceQuantity }, cell: ({ row }) => row.original.daitan },
    { id: "jinjiang", header: "晋江仓", meta: { width: COLUMN_WIDTH.balanceQuantity }, cell: ({ row }) => row.original.jinjiang },
  ];

  const transferColumns: ColumnDef<Transfer>[] = [
    { accessorKey: "transfer_no", header: "调拨单号", meta: { width: COLUMN_WIDTH.transferNo } },
    { id: "date", header: "调拨时间", meta: { width: COLUMN_WIDTH.date }, cell: ({ row }) => formatBeijingShort(row.original.createdAt ?? row.original.created_at) || "-" },
    { id: "noticeDate", header: WAREHOUSE_TRANSFER_NOTICE_DATE_LABEL, meta: { width: COLUMN_WIDTH.noticeDate }, cell: ({ row }) => warehouseTransferNoticeDateText(row.original) },
    { id: "source", header: "调出仓库", meta: { width: COLUMN_WIDTH.source }, cell: ({ row }) => row.original.source_warehouse_name || WAREHOUSE_TRANSFER_SOURCE_LABEL },
    { id: "target", header: "调入仓库", meta: { width: COLUMN_WIDTH.target }, cell: ({ row }) => row.original.target_warehouse_name || warehouseTransferTargetLabel(row.original.target_warehouse) },
    { id: "purpose", header: "调拨目的", meta: { width: COLUMN_WIDTH.purpose }, cell: ({ row }) => row.original.purpose_label || WAREHOUSE_TRANSFER_PURPOSE_LABEL },
    { id: "lines", header: "物料明细", meta: { width: COLUMN_WIDTH.lines }, cell: ({ row }) => transferLineSummary(row.original.lines) },
    { id: "status", header: "状态", meta: { width: COLUMN_WIDTH.status }, cell: ({ row }) => row.original.status === "posted" ? "已完成" : row.original.status },
    { id: "remark", header: "备注", meta: { width: COLUMN_WIDTH.remark }, cell: ({ row }) => row.original.remark || "-" },
    {
      id: "actions",
      header: "操作",
      meta: { width: COLUMN_WIDTH.actions },
      cell: ({ row }) => (
        <div className="action-row">
          <Button size="sm" variant="secondary" data-testid={`transfer-view-${row.original.transfer_no}`} onClick={() => setViewing(row.original)}>查看</Button>
          <Button size="sm" variant="secondary" disabled={exportingId === row.original.id} data-testid={`transfer-export-${row.original.transfer_no}`} onClick={() => void exportTransfer(row.original)}>{exportingId === row.original.id ? "导出中…" : "导出"}</Button>
        </div>
      ),
    },
    ...auditColumns<Transfer>(),
  ];

  const viewingLineColumns: ColumnDef<TransferLine>[] = [
    { id: "orderNo", header: "订单号（可选）", meta: { width: COLUMN_WIDTH.detailOrderNo }, cell: ({ row }) => row.original.order_no || viewing?.order_no || "-" },
    { id: "material", header: "物料名称", meta: { width: COLUMN_WIDTH.detailMaterial }, cell: ({ row }) => `${row.original.material_code} / ${row.original.material_name}${row.original.specification_model ? `（${row.original.specification_model}）` : ""}` },
    { id: "color", header: "颜色", meta: { width: COLUMN_WIDTH.detailColor }, cell: ({ row }) => row.original.color || "-" },
    { id: "unit", header: "单位", meta: { width: COLUMN_WIDTH.detailUnit }, cell: ({ row }) => row.original.unit_name || "-" },
    { id: "source", header: "调出仓库", meta: { width: COLUMN_WIDTH.detailSource }, cell: ({ row }) => viewing?.source_warehouse_name || WAREHOUSE_TRANSFER_SOURCE_LABEL },
    { id: "target", header: "调入仓库", meta: { width: COLUMN_WIDTH.detailTarget }, cell: ({ row }) => viewing?.target_warehouse_name || warehouseTransferTargetLabel(viewing?.target_warehouse) || "-" },
    { id: "sourceAvailable", header: "现存原料数量", meta: { width: COLUMN_WIDTH.detailSourceAvailable }, cell: ({ row }) => row.original.source_available_quantity ?? "-" },
    { id: "targetAvailable", header: "调入仓库现存数量", meta: { width: COLUMN_WIDTH.detailTargetAvailable }, cell: ({ row }) => row.original.target_available_quantity ?? "-" },
    { id: "quantity", header: "本次调拨数量", meta: { width: COLUMN_WIDTH.detailQuantity }, cell: ({ row }) => row.original.quantity },
    { id: "remark", header: "备注", meta: { width: COLUMN_WIDTH.detailRemark }, cell: ({ row }) => row.original.remark || viewing?.remark || "-" },
  ];

  if (loading) return <><PageHeader title="跨仓调拨" /><LoadingState /></>;

  return (
    <div className="page-root" data-testid="page-warehouse-transfers">
      <PageHeader title="跨仓调拨">
        <div className="page-actions">
          <Button asChild variant="secondary"><Link href="/warehouse">返回仓库首页</Link></Button>
        </div>
      </PageHeader>

      {error && <section className="panel"><ErrorState message={error} onRetry={() => void load()} /></section>}

      <section className="panel">
        <div className="panel-heading">
          <h2>新建调拨单</h2>
          <span className="panel-note">调出仓库固定 {WAREHOUSE_TRANSFER_SOURCE_LABEL}，调拨目的固定「{WAREHOUSE_TRANSFER_PURPOSE_LABEL}」；本次调拨数量不得超过调出仓现存原料数量</span>
        </div>
        <div className="panel-body">
          <div className="filter-bar">
            <label>调入仓库
              <Select value={target} onValueChange={setTarget} disabled={busy}>
                <SelectTrigger data-testid="transfer-target"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {WAREHOUSE_TRANSFER_TARGET_OPTIONS.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                </SelectContent>
              </Select>
            </label>
            <label>{WAREHOUSE_TRANSFER_NOTICE_DATE_LABEL}
              <Input type="date" data-testid="transfer-notice-date" value={noticeDate} onChange={(event) => setNoticeDate(event.target.value)} disabled={busy} />
            </label>
            <label>物料名称
              <SearchableSelect
                value={materialId}
                options={materialOptions}
                placeholder="选择物料及颜色"
                label="物料名称"
                searchPlaceholder="搜索物料编码、名称、颜色"
                noResultsText="没有匹配的原料"
                disabled={busy}
                onChange={setMaterialId}
              />
            </label>
            <label>颜色
              <Input data-testid="transfer-color" value={selectedMaterial?.color ?? ""} readOnly placeholder="随物料带出" />
            </label>
            <label>本次调拨数量{selectedUnitName ? `（${selectedUnitName}）` : ""}
              <Input data-testid="transfer-quantity" value={quantity} onChange={(event) => setQuantity(event.target.value)} placeholder="例如 12.5000" inputMode="decimal" />
            </label>
            <label>订单号（可选）
              <Input data-testid="transfer-order-no" value={orderNo} onChange={(event) => setOrderNo(event.target.value)} placeholder="选填：关联订单号" />
            </label>
            <label>备注
              <Input data-testid="transfer-remark" value={remark} onChange={(event) => setRemark(event.target.value)} placeholder="选填：调拨原因、交接人" />
            </label>
            <Button type="button" variant="secondary" disabled={busy} onClick={addLine} data-testid="transfer-add-line">添加明细</Button>
            <Button type="button" disabled={busy || !draftLines.length} onClick={() => void submit()} data-testid="transfer-submit">{busy ? "提交中…" : "提交调拨"}</Button>
          </div>
          <div className="filter-bar" data-testid="transfer-available-bar">
            <span data-testid="transfer-source-available">现存原料数量（{WAREHOUSE_TRANSFER_SOURCE_LABEL}）：{selectedMaterial ? `${selectedSourceAvailable ?? "0"} ${selectedUnitName}`.trim() : "选择物料及颜色后自动带出"}</span>
            <span data-testid="transfer-target-available">调入仓库现存数量（{warehouseTransferTargetLabel(target)}）：{selectedMaterial ? `${selectedTargetAvailable ?? "0"} ${selectedUnitName}`.trim() : "选择物料及颜色后自动带出"}</span>
          </div>
          {formError && <p className="status-error" role="alert" data-testid="transfer-form-error">{formError}</p>}
          <DataTable
            columns={draftColumns}
            data={draftLines}
            empty={<EmptyState title="还没有调拨明细" description="选择物料、颜色与本次调拨数量后点「添加明细」；同一物料一张单只能一行。" />}
          />
        </div>
      </section>

      <section className="panel">
        <div className="panel-heading">
          <h2>三仓原料库存</h2>
          <span className="panel-note">按物料 + 颜色分行显示；调拨完成后自动更新：同安仓减少、目标仓增加；总量不变</span>
        </div>
        <div className="panel-body">
          <DataTable
            columns={balanceColumns}
            data={balanceRows}
            empty={<EmptyState title="暂无原料库存" description="原料入库过账或调拨完成后，这里按同安 / 大田 / 晋江三仓显示余额。" />}
          />
        </div>
      </section>

      <section className="panel">
        <div className="panel-heading">
          <h2>调拨记录 <span className="status-warning">{transfers.length}</span></h2>
        </div>
        <div className="panel-body">
          <div className="filter-bar">
            <label>搜索调拨单号、通知日期、订单号、仓库、用途、物料或操作人
              <Input data-testid="transfer-search" value={keyword} onChange={(event) => setKeyword(event.target.value)} placeholder="输入关键词，空格分隔多个词" />
            </label>
            {keyword.trim() ? <Button variant="secondary" onClick={() => setKeyword("")}>清除搜索</Button> : null}
          </div>
          <DataTable
            columns={transferColumns}
            data={visibleTransfers}
            empty={keyword.trim()
              ? <EmptyState title={`没有匹配“${keyword.trim()}”的调拨记录`} description={`共 ${transfers.length} 条，换个关键词或清空搜索框。`} />
              : <EmptyState title="暂无调拨记录" description="在上方新建调拨单；提交后这里保留单号、源/目标仓、用途、物料明细与操作人，可追溯。" />}
          />
        </div>
      </section>

      <Dialog open={Boolean(viewing)} onOpenChange={(open) => { if (!open) setViewing(null); }}>
        <DialogContent className="warehouse-transfer-dialog" data-testid="transfer-detail-dialog">
          <DialogHeader>
            <DialogTitle>调拨单详情 {viewing?.transfer_no ? `- ${viewing.transfer_no}` : ""}</DialogTitle>
          </DialogHeader>
          <DialogBody>
            {viewing ? (
              <div className="warehouse-transfer-sheet" data-testid="transfer-detail-sheet">
                <div className="filter-bar">
                  <span>调拨单号：{viewing.transfer_no || "-"}</span>
                  <span>调出仓库：{viewing.source_warehouse_name || WAREHOUSE_TRANSFER_SOURCE_LABEL}</span>
                  <span>调入仓库：{viewing.target_warehouse_name || warehouseTransferTargetLabel(viewing.target_warehouse)}</span>
                  <span data-testid="transfer-detail-notice-date">{WAREHOUSE_TRANSFER_NOTICE_DATE_LABEL}：{warehouseTransferNoticeDateText(viewing)}</span>
                  <span>订单号：{viewing.order_no || "-"}</span>
                  <span>调拨目的：{viewing.purpose_label || WAREHOUSE_TRANSFER_PURPOSE_LABEL}</span>
                  <span>备注：{viewing.remark || "-"}</span>
                </div>
                <DataTable columns={viewingLineColumns} data={viewing.lines ?? []} pageSize={100} empty={<EmptyState title="暂无明细" />} />
              </div>
            ) : null}
          </DialogBody>
          <DialogFooter>
            {viewing ? <Button type="button" variant="secondary" disabled={exportingId === viewing.id} onClick={() => void exportTransfer(viewing)}>{exportingId === viewing.id ? "导出中…" : "导出 Excel"}</Button> : null}
            <Button type="button" variant="secondary" onClick={() => { if (typeof window !== "undefined") window.print(); }}>打印 / 另存 PDF</Button>
            <Button type="button" onClick={() => setViewing(null)}>关闭</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
