"use client";

// 生产单详情页里的领料面板：新建/编辑领料草稿、提交给仓库、撤回提交、重新打开、冲销，并列出该生产单的单据。
// 领料单只绑定生产单（一个生产单可开多张），所以入口放在具体生产单页面最自然。
// 出库改成两步：生产只负责「确认提交」（draft → pending_outbound，不写库存），
// 原料真正出库由仓库「确认出库」（pending_outbound → posted，写库存事实）完成。
// 与仓库页共用同一套接口（/production/material-movements 及其 issue-preview / submit / reopen / reverse）。

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { SearchableSelect } from "../ui/searchable-select";
import { DataTable } from "../data/data-table";
import { auditColumns, auditDetailFields, type AuditRow } from "../data/audit-columns";
import { EmptyState, LoadingState } from "../feedback/states";
import { ActionDialog, type ActionField } from "../ui/action-dialog";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { RecordDetailDialog, type DetailField } from "../finance/record-detail-dialog";
import { ApiClientError, apiGet, apiPatch, apiPost, apiRequest } from "../../lib/api-client";
// 搜索语义全站统一（空格分词的 AND、忽略大小写与空白、空查询不过滤），见 lib/fuzzy-search.ts。
import { fuzzyMatch } from "../../lib/fuzzy-search";
// 时间统一走 lib/audit-time（固定北京时间）：toLocaleString 按运行宿主时区走。
import { formatBeijingDate, formatBeijingShort } from "../../lib/audit-time";
import { isMaterialMovementDocumentType, materialNoticeDateText, movementEditorHref } from "../../lib/material-slip-api";
import { MaterialSlipLinesTable, type SlipDocument } from "./material-slip-lines-table";
import { movementRiskLabels } from "../../lib/material-movement-derived";
// 打印件（2026-11-02）：与领料单列表页同一个纸面组件、同一份 slip-document。
import { MaterialSlipPrintSheet } from "./material-slip-print-sheet";
import type { MaterialSlipPrint } from "../../lib/material-slip-print";
import { notifyError, notifySuccess } from "../ui/toaster";

type MovementLine = { id: string; materialId: string; quantity: string; remark?: string | null; unit?: { name: string } | null; material?: { materialCode?: string; name: string; specificationModel?: string | null } | null };
type Movement = AuditRow & { id: string; movementNo: string; documentType: string; status: string; orderNo?: string | null; productionOrderId?: string | null; noticeDate?: string | null; notice_date?: string | null; businessDate?: string | null; submittedAt?: string | null; createdAt: string; remark?: string | null; reason?: string | null; productionOrder?: { productionOrderNo: string; orderNo: string } | null; lines: MovementLine[] };
type BomItem = { materialId: string; materialName: string; model?: string | null; specificationModel?: string | null; requiredQuantity: string; unit: string; unitId?: string | null };
type Material = { id: string; materialCode?: string; name: string; materialType?: string; isActive?: boolean };
type PreviewLine = { material_id: string; material_name?: string; material_code?: string; model?: string | null; unit?: string | null; bom_reference_quantity: string | null; inventory_quantity?: string; available_before: string; available_after: string; cumulative_issued_after: string; production_outstanding_quantity?: string | null;
  /** 与领料单打印件同名的四个数量（后端统一口径算好，前端只显示）。 */
  material_quantity?: number | null; actual_inbound_quantity?: string | null; issue_reference_quantity?: number | null; issued_quantity?: number | null; current_quantity?: number | null; current_stock_quantity?: number | null; remaining_quantity?: number | null; risks: Array<{ type: string }> };
type Preview = { lines: PreviewLine[] };
type DraftLine = { materialId: string; quantity: string; remark: string };
// documentType 决定过账走 /post 还是 /post-replenishment：这个面板同时列出领料单与补料单。
type Draft = { id?: string; documentType: "issue" | "replenishment"; noticeDate: string; lines: DraftLine[] };

const errorText = (cause: unknown, fallback: string) => cause instanceof ApiClientError ? cause.message : fallback;
const statusLabels: Record<string, string> = { draft: "草稿", pending_outbound: "待仓库出库", posted: "已过账", reversed: "已冲销" };
const typeLabels: Record<string, string> = { issue: "领料单", replenishment: "补料单", return: "退料单", scrap: "报废单", reversal: "冲销单" };
const riskLabels = movementRiskLabels;
const idempotencyKey = () => `web-issue-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

/**
 * 本面板**列表表**（T1）的列宽。
 *
 * 估算基准（与仓库其它页同一套）：1366 屏内容宽 1034px（1% = 10.34px），
 * 数据格 Arial 13px + 左右内边距 24px，表头 12px 加粗 + 24px。
 *
 * ⚠️ 面板里那段**手写可编辑草稿网格**（`<table className="ui-table">`，见下面的 draft 分支）
 * 不归 DataTable 管、也不是 `table-layout: fixed`，所以**一列宽度都不给它**。
 * 详情弹窗的「领用物料」表已挪到 components/production/material-slip-lines-table（与打印件同源），
 * 列宽也跟过去了，本文件只留列表的宽度。
 */
const COLUMN_WIDTH = {
  // —— T1「生产领料单」列表（6 个业务列 + 2 个审计列 → 业务列合计恰好 84%）——
  // 审计两列由 `auditColumns()` 追加，不给宽度，占剩下 16%
  // （改工厂用法会让 `lib/audit-columns-coverage.test.mjs` 的守卫失守）。
  // 单据号：长文本列（"LL-20261009-001" 这类单号），给最宽的一档。
  movementNo: "22%",
  // 类型：只有领料单 / 补料单 / 退料单 / 报废单 / 冲销单（3 个汉字 = 36px + 24px ≈ 5.8%）。
  documentType: "10%",
  // 通知日期：定长 10 字符（2026-10-09）≈ 66.5px + 24px ≈ 8.8%，给 10% 不截断。
  noticeDate: "10%",
  // 明细：一格塞「N 项 / 合计 X」（约 12 字符），是本表除单号外最长的文本列。
  lines: "18%",
  // 状态：草稿 / 待仓库出库 / 已过账 / 已冲销（2~5 个汉字），给 10%（6 列摊 84% 后的下限余量）。
  status: "10%",
  // 操作：同一行最多同时 3 个按钮（草稿行的「编辑 / 确认提交 / 删除」）
  // = 3 × 44px + 2 × 4px 间距 = 140px ≈ 13.5%，向上取 14%（待出库行只有 1 个按钮 + 一句提示，更窄）。
  actions: "14%",
} as const;

export function MaterialIssuesPanel({ productionOrderId, bomId, issuable, onChanged }: { productionOrderId: string; bomId?: string | null; issuable: boolean; onChanged?: () => void }) {
  const [movements, setMovements] = useState<Movement[]>([]);
  const [bomItems, setBomItems] = useState<BomItem[]>([]);
  const [materials, setMaterials] = useState<Material[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [dialog, setDialog] = useState<{ title: string; fields: ActionField[]; submit: (values: Record<string, string>) => void | Promise<void> } | null>(null);
  // 双击条目弹出的详情：列表行给不出全部字段（物料主数据只有明细接口才有），打开时按 id 单独拉一次；
  // 明细数量另取「与打印件同源」的 slip-document（导出服务的组装结果）。
  const [detailId, setDetailId] = useState("");
  const [detail, setDetail] = useState<Movement | null>(null);
  const [slipDocument, setSlipDocument] = useState<SlipDocument | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [detailNonce, setDetailNonce] = useState(0);
  /** 打印视图（2026-11-02）：完整单据来自 `slip-document`（与导出同一份组装结果）。 */
  const [printSlip, setPrintSlip] = useState<MaterialSlipPrint | null>(null);
  const [printLoading, setPrintLoading] = useState(false);
  /**
   * 单据列表的关键字搜索（2026-11-13，用户：「通览整个项目，统计所有下拉列表，所有表单是否都有搜索
   * 功能搜索框，如果没有，都需要加上搜索功能。因为现在单子多了，查找比较麻烦」）。
   *
   * ⚠️ 这一格只过滤**下面那张单据列表**（DataTable），**不过滤上面那张草稿网格**：草稿网格是
   * **可编辑表单**，`updateLine(index)` 与 `preview.lines[index]` 都按**原始下标**对齐 —— 过滤后重新算
   * 下标，会让「改第 3 行的数量」写到另一行、预估数字也跟着串行（静默改错，保存之后才发现）。
   * 一个生产单的 BOM 物料通常只有几行，录入时本来也不需要搜索。
   */
  const [keyword, setKeyword] = useState("");
  /**
   * 过滤后的单据行。只匹配列表里**看得见**的列：单据号 / 类型 / 通知日期 / 状态。
   *
   * 不匹配物料名称与编码：「明细」这一列只显示「N 项 / 合计 X」，按物料命中的行看不出为什么命中，
   * 用户会以为搜索坏了。要找「这张单领了哪些料」，双击行打开详情 —— 那张明细表自己带搜索框
   * （见 material-slip-lines-table 的 material-slip-lines-search）。
   */
  const visibleMovements = useMemo(() => movements.filter((movement) => fuzzyMatch(keyword, [
    movement.movementNo, typeLabels[movement.documentType] ?? movement.documentType,
    materialNoticeDateText(movement),
    statusLabels[movement.status] ?? movement.status,
  ])), [movements, keyword]);

  const materialOptions = useMemo(() => {
    if (bomItems.length) return bomItems.map((item) => ({ value: item.materialId, label: `${item.materialName}${item.specificationModel || item.model ? ` / ${item.specificationModel ?? item.model}` : ""}（BOM ${item.requiredQuantity} ${item.unit}）` }));
    return materials.filter((item) => item.isActive !== false && (!item.materialType || item.materialType === "raw_material")).map((item) => ({ value: item.id, label: `${item.name}${item.materialCode ? ` / ${item.materialCode}` : ""}` }));
  }, [bomItems, materials]);
  const firstMaterialId = materialOptions[0]?.value ?? "";

  async function load() {
    setError("");
    try {
      const [movementResult, materialResult] = await Promise.all([
        apiGet<Movement[]>(`/production/material-movements?production_order_id=${encodeURIComponent(productionOrderId)}`),
        bomId ? apiGet<{ items: BomItem[] }>(`/boms/${bomId}`).catch(() => ({ data: { items: [] as BomItem[] }, meta: {} })) : apiGet<Material[]>("/materials").catch(() => ({ data: [] as Material[], meta: {} })),
      ]);
      setMovements(movementResult.data ?? []);
      if (bomId) setBomItems((materialResult.data as { items: BomItem[] }).items ?? []);
      else { setBomItems([]); setMaterials(materialResult.data as Material[]); }
    } catch (cause) { setError(errorText(cause, "领料单加载失败")); }
  }
  useEffect(() => { void load(); }, [productionOrderId, bomId]);
  useEffect(() => {
    if (!detailId) { setDetail(null); setSlipDocument(null); return; }
    let cancelled = false;
    setDetailLoading(true); setDetailError("");
    // 单据头取 :id，明细四个数量取 slip-document（导出服务组装，与打印件同一口径）。
    Promise.all([
      apiGet<Movement>(`/production/material-movements/${detailId}`),
      apiGet<SlipDocument>(`/production/material-movements/${detailId}/slip-document`),
    ])
      .then(([movement, slip]) => { if (!cancelled) { setDetail(movement.data); setSlipDocument(slip.data); } })
      .catch((cause) => { if (!cancelled) setDetailError(errorText(cause, "领料单详情加载失败")); })
      .finally(() => { if (!cancelled) setDetailLoading(false); });
    return () => { cancelled = true; };
  }, [detailId, detailNonce]);

  async function refreshPreview(next: Draft) {
    if (!next.lines.length) { setPreview(null); return; }
    try { setPreview((await apiPost<Preview>("/production/material-movements/issue-preview", { production_order_id: productionOrderId, lines: next.lines.map((line) => ({ material_id: line.materialId, quantity: line.quantity, remark: line.remark || undefined })) })).data); }
    catch { setPreview(null); }
  }
  /** 新增行默认选还没有用过的物料；都用过了就返回空，让用户显式选择（同一物料只能一行）。 */
  function firstUnusedMaterial(current: DraftLine[]) {
    const used = new Set(current.map((line) => line.materialId));
    return materialOptions.find((option) => !used.has(option.value))?.value ?? "";
  }
  /** 当前草稿是否已经把可选物料都登记完了。 */
  const allMaterialsUsed = Boolean(draft) && materialOptions.length > 0 && materialOptions.every((option) => draft?.lines.some((line) => line.materialId === option.value));
  function openCreate() {
    const next: Draft = { documentType: "issue", noticeDate: formatBeijingDate(new Date()), lines: [{ materialId: firstMaterialId, quantity: "1", remark: "" }] };
    setDraft(next); setError(""); void refreshPreview(next);
  }
  function openEdit(movement: Movement) {
    const next: Draft = {
      id: movement.id,
      documentType: isMaterialMovementDocumentType(movement.documentType) ? movement.documentType : "issue",
      noticeDate: materialNoticeDateText(movement) || formatBeijingDate(new Date()),
      // 每行备注必须带出来：PATCH 会整批替换明细，留空等于把用户之前填的备注清掉。
      lines: movement.lines.map((line) => ({ materialId: line.materialId, quantity: line.quantity, remark: line.remark ?? "" })),
    };
    setDraft(next); setError(""); void refreshPreview(next);
  }
  function updateLine(index: number, patch: Partial<DraftLine>) {
    setDraft((current) => {
      if (!current) return current;
      const next = { ...current, lines: current.lines.map((line, lineIndex) => lineIndex === index ? { ...line, ...patch } : line) };
      void refreshPreview(next);
      return next;
    });
  }
  function addLine() { setDraft((current) => { if (!current) return current; const next = { ...current, lines: [...current.lines, { materialId: firstUnusedMaterial(current.lines), quantity: "1", remark: "" }] }; void refreshPreview(next); return next; }); }
  function removeLine(index: number) { setDraft((current) => { if (!current) return current; const next = { ...current, lines: current.lines.filter((_, lineIndex) => lineIndex !== index) }; void refreshPreview(next); return next; }); }

  function payload(current: Draft) { return { production_order_id: productionOrderId, notice_date: current.noticeDate, lines: current.lines.map((line) => ({ material_id: line.materialId, quantity: line.quantity, remark: line.remark || undefined })) }; }
  /** 面板同时列出领料单与补料单，提示语按当前草稿类型走，避免把补料单说成领料单。 */
  const draftLabel = (current: Draft | null) => typeLabels[current?.documentType ?? "issue"] ?? "领料单";
  async function saveDraft(): Promise<string | null> {
    if (!draft?.noticeDate) { setError("请填写通知日期"); return null; }
    if (!draft?.lines.length) { setError(`${draftLabel(draft)}至少需要一条物料明细`); return null; }
    // 服务端会拒绝重复物料（422），这里先拦，省得用户填完才失败。
    const materialIds = draft.lines.map((line) => line.materialId);
    if (new Set(materialIds).size !== materialIds.length) { setError("同一物料只能有一行：请合并数量后再保存"); return null; }
    if (draft.lines.some((line) => !line.materialId || !line.quantity || Number(line.quantity) <= 0)) { setError("每一行都必须选择物料并填写大于 0 的数量"); return null; }
    try {
      if (draft.id) { await apiPatch(`/production/material-movements/${draft.id}`, payload(draft)); notifySuccess(`${draftLabel(draft)}草稿已保存`); return draft.id; }
      // 只有领料单在这里新建；补料单请走「新建补料单」入口（必须填补料原因）。
      const created = await apiPost<{ id: string }>("/production/material-movements", payload(draft));
      notifySuccess("领料单已生成（草稿）");
      return created.data?.id ?? null;
    } catch (cause) { setError(errorText(cause, "领料单保存失败")); return null; }
  }
  async function save(): Promise<void> {
    setBusy("save");
    const id = await saveDraft();
    setBusy("");
    if (id) { setDraft(null); setPreview(null); await load(); onChanged?.(); }
  }
  async function saveAndSubmit(): Promise<void> {
    if (busy) return;
    setBusy("submit");
    const documentType = draft?.documentType ?? "issue";
    const id = await saveDraft();
    if (id) {
      // 保存后只提交给仓库（draft → pending_outbound），不写库存事实：真正的原料出库由仓库「确认出库」完成。
      try { await apiPost(`/production/material-movements/${id}/submit`, {}); notifySuccess("已提交仓库，等待确认出库"); setDraft(null); setPreview(null); await load(); onChanged?.(); }
      catch (cause) { setError(errorText(cause, "已保存，但提交失败（可稍后在列表中提交）")); setDraft({ ...(draft ?? { documentType, noticeDate: formatBeijingDate(new Date()), lines: [] }), id }); await load(); }
    }
    setBusy("");
  }
  /**
   * 确认提交：draft → pending_outbound。只改状态、不动库存，因此没有幂等键 ——
   * 有没有键都不影响结果（重复提交会被服务端按「不是草稿」拒绝），
   * 库存事实由仓库的「确认出库」写，那一端才需要幂等键防重复扣减。
   */
  async function submit(movement: Movement) {
    setBusy(movement.id);
    try { await apiPost(`/production/material-movements/${movement.id}/submit`, {}); notifySuccess("已提交仓库，等待确认出库"); await load(); onChanged?.(); }
    catch (cause) { notifyError(errorText(cause, "提交失败")); }
    setBusy("");
  }
  async function remove(movement: Movement) {
    setBusy(movement.id);
    try { await apiRequest(`/production/material-movements/${movement.id}`, { method: "DELETE" }); notifySuccess("领料草稿已删除"); await load(); onChanged?.(); }
    catch (cause) { notifyError(errorText(cause, "删除失败")); }
    setBusy("");
  }
  function reopen(movement: Movement) { setDialog({ title: `重新打开领料单：${movement.movementNo}`, fields: [{ name: "reason", label: "重新打开原因", type: "textarea", required: true }], submit: (values) => void action(`/production/material-movements/${movement.id}/reopen`, { reason: values.reason }, "领料单已重新打开为草稿") }); }
  /**
   * 打开打印视图（2026-11-02）：取 `slip-document` 这份完整单据，屏幕上就是那张纸。
   * 明细四个数量与导出 xlsx 同源，页面不自己再算一遍。
   */
  async function openPrint(movement: Movement) {
    setPrintLoading(true);
    setPrintSlip(null);
    try {
      const result = await apiGet<MaterialSlipPrint>(`/production/material-movements/${movement.id}/slip-document`);
      setPrintSlip(result.data);
    } catch (cause) {
      notifyError(errorText(cause, "打印数据加载失败"));
    } finally {
      setPrintLoading(false);
    }
  }
  /** 撤回提交：单据还停在 pending_outbound（尚无库存事实），reopen 只是把状态退回草稿，不产生冲销。 */
  function withdraw(movement: Movement) { setDialog({ title: `撤回提交：${movement.movementNo}`, fields: [{ name: "reason", label: "撤回原因", type: "textarea", required: true }], submit: (values) => void action(`/production/material-movements/${movement.id}/reopen`, { reason: values.reason }, "已撤回提交，单据回到草稿") }); }
  function reverse(movement: Movement) { setDialog({ title: `冲销领料单：${movement.movementNo}`, fields: [{ name: "reason", label: "冲销原因", type: "textarea", required: true }], submit: (values) => void action(`/production/material-movements/${movement.id}/reverse`, { reason: values.reason, idempotency_key: idempotencyKey() }, "领料单已冲销") }); }
  async function action(path: string, body: unknown, success: string) {
    setBusy("action");
    try { await apiPost(path, body); notifySuccess(success); setDialog(null); await load(); onChanged?.(); }
    catch (cause) { notifyError(errorText(cause, "操作失败")); }
    setBusy("");
  }

  const columns = [
    { accessorKey: "movementNo", header: "单据号", meta: { width: COLUMN_WIDTH.movementNo } },
    { id: "documentType", header: "类型", meta: { width: COLUMN_WIDTH.documentType }, cell: ({ row }: { row: { original: Movement } }) => typeLabels[row.original.documentType] ?? row.original.documentType },
    { id: "noticeDate", header: "通知日期", meta: { width: COLUMN_WIDTH.noticeDate }, cell: ({ row }: { row: { original: Movement } }) => materialNoticeDateText(row.original) },
    { id: "lines", header: "明细", meta: { width: COLUMN_WIDTH.lines }, cell: ({ row }: { row: { original: Movement } }) => `${row.original.lines.length} 项 / 合计 ${row.original.lines.reduce((sum, line) => sum + Number(line.quantity), 0)}` },
    { id: "status", header: "状态", meta: { width: COLUMN_WIDTH.status }, cell: ({ row }: { row: { original: Movement } }) => statusLabels[row.original.status] ?? row.original.status },
    ...auditColumns<Movement>(),
    { id: "actions", header: "操作", meta: { width: COLUMN_WIDTH.actions }, cell: ({ row }: { row: { original: Movement } }) => {
      const movement = row.original;
      if (movement.status === "draft") return <div className="page-actions"><Button size="sm" variant="secondary" disabled={printLoading} data-testid={`material-slip-panel-print-${movement.movementNo}`} onClick={() => void openPrint(movement)}>打印</Button><Button size="sm" variant="secondary" disabled={busy === movement.id} onClick={() => openEdit(movement)}>编辑</Button><Button size="sm" disabled={busy === movement.id} onClick={() => void submit(movement)}>确认提交</Button><Button size="sm" variant="ghost" disabled={busy === movement.id} onClick={() => void remove(movement)}>删除</Button></div>;
      // 待出库阶段不做任何库存动作：这里只提示「已交给仓库」并允许生产自己撤回。
      if (movement.status === "pending_outbound") return <div className="page-actions"><span className="status-warning">等待仓库出库</span><Button size="sm" variant="secondary" disabled={printLoading} onClick={() => void openPrint(movement)}>打印</Button><Button size="sm" variant="secondary" disabled={busy === "action"} onClick={() => withdraw(movement)}>撤回提交</Button></div>;
      if (movement.status === "posted") return <div className="page-actions"><Button size="sm" variant="secondary" disabled={printLoading} onClick={() => void openPrint(movement)}>打印</Button><Button size="sm" variant="secondary" disabled={busy === "action"} onClick={() => reopen(movement)}>重新打开</Button><Button size="sm" variant="ghost" disabled={busy === "action"} onClick={() => reverse(movement)}>冲销</Button></div>;
      return null;
    } },
  ];

  const detailFields: DetailField[] = detail ? [
    { label: "单据号", value: detail.movementNo },
    { label: "类型", value: typeLabels[detail.documentType] ?? detail.documentType },
    { label: "状态", value: statusLabels[detail.status] ?? detail.status },
    { label: "通知日期", value: materialNoticeDateText(detail) },
    { label: "生产单号", value: detail.productionOrder?.productionOrderNo ?? "-" },
    { label: "订单号", value: detail.orderNo ?? detail.productionOrder?.orderNo ?? "-" },
    { label: "提交时间", value: formatBeijingShort(detail.submittedAt) || "-" },
    { label: "备注", value: detail.remark, wide: true },
    { label: "补料原因", value: detail.reason, wide: true },
    ...auditDetailFields(detail),
  ] : [];

  return <section className="panel">
    {/* 张数一直显示（列表为空时是「共 0 张」）；有关键字时换成「筛选后 N / M 张」，否则用户分不清
        是「这个生产单就这么多」还是「被自己刚打的字筛掉了」。 */}
    <div className="panel-heading"><h2>生产领料单</h2><span className="panel-note" data-testid="material-issues-panel-count">{keyword.trim() ? `筛选后 ${visibleMovements.length} / ${movements.length} 张` : `共 ${movements.length} 张`}</span><div className="page-actions">
      <Button variant="secondary" onClick={() => void load()}>刷新</Button>
      <Button onClick={openCreate} disabled={!issuable || Boolean(draft) || !materialOptions.length}>{draft ? "正在编辑草稿" : "新建领料单"}</Button>
      {/* 补料单必须填原因，走全屏编辑页；同一生产单可开多张。 */}
      <Button asChild variant="secondary"><Link href={movementEditorHref("replenishment", { productionOrderId })}>新建补料单</Link></Button>
    </div></div>
    <div className="panel-body">
      {!issuable && <p className="status-error">只有「生产中」的厂内生产单可以领料；请先启动生产（外加工生产单不在本厂领料）。</p>}
      {issuable && !materialOptions.length && <p className="status-error">该生产单没有可选物料：请先维护 BOM 明细或原料主数据。</p>}
      {error && <div className="panel-body status-error">{error}</div>}
      <ActionDialog open={Boolean(dialog)} onOpenChange={(open) => { if (!open) setDialog(null); }} title={dialog?.title ?? "操作"} fields={dialog?.fields ?? []} onSubmit={(values) => { void dialog?.submit(values); }} />
      {draft && <div className="detail-list">
        <div className="filter-bar">
          <label>通知日期
            <Input type="date" data-testid="material-issues-panel-notice-date" value={draft.noticeDate} onChange={(event) => setDraft((current) => current ? { ...current, noticeDate: event.target.value } : current)} />
          </label>
        </div>
        <div className="table-wrap"><table className="ui-table"><thead><tr><th className="ui-table-head">物料</th><th className="ui-table-head">配料数量</th><th className="ui-table-head">实际入库数量</th><th className="ui-table-head">已领数量</th><th className="ui-table-head">本次领料量</th><th className="ui-table-head">余下数量</th><th className="ui-table-head">当前库存</th><th className="ui-table-head">风险</th><th className="ui-table-head">操作</th></tr></thead>
          <tbody>{draft.lines.map((line, index) => { const info = preview?.lines[index]; const remaining = info?.remaining_quantity; const currentStock = info?.current_stock_quantity ?? info?.remaining_quantity;
            // 这四列与领料单打印件同名同值（后端 material-slip-quantity 统一口径）：
            // 已领数量**不含**本次、余下数量**已减**本次，车间拿纸核对系统才能对上。
            return <tr key={`${line.materialId}-${index}`}>
            {/* 原料清单来自该订单 BOM + 原料主数据，会随物料池变长（用户 2026-11-13：
                「所有下拉列表……都要有搜索功能」）：带搜索的下拉，按编码/名称/规格/颜色都能搜。 */}
            <td><SearchableSelect value={line.materialId} options={materialOptions} placeholder="选择原料" label="原料" searchPlaceholder="搜索物料编码、名称、规格或颜色" noResultsText="没有匹配的原料" onChange={(value) => updateLine(index, { materialId: value })} /></td>
            <td>{info?.material_quantity ?? info?.bom_reference_quantity ?? "-"}</td>
            <td title="该订单该物料已过账的实际入库数量合计">{info?.actual_inbound_quantity ?? "-"}</td>
            <td>{info?.issued_quantity ?? "-"}</td>
            <td><Input type="number" min="0" step="0.0001" value={line.quantity} onChange={(event) => updateLine(index, { quantity: event.target.value })} /></td>
            <td className={typeof remaining === "number" && remaining < 0 ? "status-danger" : undefined} title="余下数量 = 实际入库数量 − 已领数量 − 本次领料量">{remaining === null || remaining === undefined ? "-" : remaining}</td>
            <td title="当前库存 = 实际入库数量 − 已领数量 − 本次领料量">{currentStock === null || currentStock === undefined ? "-" : currentStock}</td>
            <td>{info?.risks?.length ? info.risks.map((risk) => riskLabels[risk.type] ?? risk.type).join("、") : "-"}</td>
            <td><Button size="sm" variant="ghost" onClick={() => removeLine(index)}>删除</Button></td>
          </tr>; })}</tbody></table></div>
        <div className="page-actions">
          <Button variant="secondary" size="sm" disabled={allMaterialsUsed} title={allMaterialsUsed ? "该生产单的物料都已登记，同一物料只能有一行" : undefined} onClick={addLine}>添加行</Button>
          <Button variant="secondary" size="sm" disabled={busy === "save"} onClick={() => void save()}>{busy === "save" ? "保存中..." : "保存草稿"}</Button>
          <Button size="sm" disabled={busy === "submit"} onClick={() => void saveAndSubmit()}>{busy === "submit" ? "提交中..." : "保存并提交"}</Button>
          <Button variant="ghost" size="sm" onClick={() => { setDraft(null); setPreview(null); setError(""); }}>取消</Button>
        </div>
      </div>}
      {/* 单据列表的关键字搜索（2026-11-13）：与仓库的「领料单 / 补料单」列表页同一套语义
          （lib/fuzzy-search 的空格分词 AND），两张页面看同一张单据时，搜同一个词的结果必须一致。 */}
      <div className="filter-bar">
        <label>搜索单据号、类型、通知日期或状态
          <Input data-testid="material-issues-panel-search" value={keyword} onChange={(event) => setKeyword(event.target.value)} placeholder="输入关键词，空格分隔多个词" />
        </label>
        {keyword.trim() ? <Button variant="secondary" size="sm" onClick={() => setKeyword("")}>清除搜索</Button> : null}
      </div>
      <DataTable columns={columns} data={visibleMovements} empty={keyword.trim()
        // 「搜不到」与「本来就没有」必须分开说：前者是关键词打偏了（给总数 + 清空提示），
        // 后者要告诉用户下一步怎么做（新建领料单）。
        ? <EmptyState title={`没有匹配“${keyword.trim()}”的单据`} description={`该生产单共 ${movements.length} 张单据，换个关键词或清空搜索框。`} />
        : <EmptyState title="该生产单暂无领料单" description="点击右上角「新建领料单」按 BOM 领料。" />} onRowDoubleClick={(movement) => setDetailId(movement.id)} rowTitle="双击查看领用物料" />
      {/* 双击弹出的详情：把这一条领料单的**全部**领用物料列出来，避免用户只能看到列表里的「N 项」。 */}
      <RecordDetailDialog
        open={Boolean(detailId)}
        onOpenChange={(open) => { if (!open) setDetailId(""); }}
        title={`${typeLabels[detail?.documentType ?? "issue"] ?? "领料单"}详情：${detail?.movementNo ?? ""}`}
        description="双击单据行打开的详情：展示本条单据的全部领用物料与提交信息。"
        fields={detailFields}
        sections={detail && slipDocument ? [{ title: `领用物料（${slipDocument.document.lines.length} 项）`, content: <MaterialSlipLinesTable slip={slipDocument} /> }] : []}
        loading={detailLoading}
        error={detailError}
        onRetry={() => setDetailNonce((value) => value + 1)}
        testId="material-slip-detail"
      />
      {/* 打印视图（2026-11-02）：屏幕上是这张纸，打印时只留它（globals.css 的 @media print）。 */}
      <Dialog open={printLoading || Boolean(printSlip)} onOpenChange={(open) => { if (!open) { setPrintSlip(null); setPrintLoading(false); } }}>
        <DialogContent className="material-slip-dialog" data-testid="material-slip-panel-print-dialog">
          <DialogHeader><DialogTitle>领料单 / 补料单打印</DialogTitle></DialogHeader>
          <DialogBody>{printLoading ? <LoadingState label="正在生成单据" /> : printSlip ? <MaterialSlipPrintSheet slip={printSlip} /> : null}</DialogBody>
          <DialogFooter>
            <div className="action-row">
              <Button variant="secondary" onClick={() => setPrintSlip(null)}>关闭</Button>
              <Button data-testid="material-slip-panel-print-confirm" disabled={!printSlip} onClick={() => window.print()}>打印 / 另存 PDF</Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  </section>;
}
