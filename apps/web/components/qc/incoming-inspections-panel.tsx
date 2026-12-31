"use client";

// 来料质检（QC 模块）：到货批次的送检登记、判定流转、入库通知与退货。
//
// 这里原来是「采购 → 来料质检」区块。拆成独立模块后：
//   * 采购页只负责到货登记与原料入库，质检入口改为跳转到 /qc/incoming?receipt_id=<到货批次>；
//   * 全部质检动作（登记/编辑/开始/完成/回退/通知入库/入库/退货）都收在本面板里，
//     避免同一业务在两个页面各写一套、状态口径不一致。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import Link from "next/link";
import { ActionDialog, type ActionField } from "../ui/action-dialog";
import { Button } from "../ui/button";
import { Input } from "../../components/ui/input";
import { DataTable } from "../data/data-table";
import { auditColumns, type AuditRow } from "../data/audit-columns";
import { EmptyState, ErrorState, LoadingState } from "../feedback/states";
import { ApiClientError, apiGet, apiPost, apiRequest } from "../../lib/api-client";
// 搜索语义全站统一（空格分词的 AND、忽略大小写与空白、空查询不过滤），见 lib/fuzzy-search.ts。
import { fuzzyMatch } from "../../lib/fuzzy-search";
import { shouldRefreshOnVisibility } from "../../lib/refresh-policy";
import { emitQcDataChanged, subscribeQcDataChanged } from "./qc-refresh";
import { notifyError, notifySuccess } from "../ui/toaster";

type InspectionBatch = { id: string; status: string; qcResult?: "all_inbound" | "rejected" | "partial_inbound" | null; inspectedQuantity: string; acceptedQuantity: string; conditionalQuantity: string; rejectedQuantity: string };
type InboundBatch = { id: string; inboundNo: string; quantity: string; status: string };
type Receipt = { id: string; receiptNo: string; quantity: string; status?: string; batchSequence?: number; inspections?: InspectionBatch[]; returned_quantity?: string | null };
type PurchaseItem = { id: string; quantity: string; material?: { materialCode?: string; name?: string }; unit?: { name?: string }; receipts: Receipt[] };
type PurchaseOrder = { id: string; purchaseOrderNo: string; orderNo: string; status: string; items: PurchaseItem[] };
type InboundNotice = { id: string; noticeNo: string; incomingInspectionId: string; status: string; notifiedQuantity: string };
type Inspection = AuditRow & { id: string; orderNo: string; purchase_order_no?: string; material_name?: string | null; status: string; qcResult?: "all_inbound" | "rejected" | "partial_inbound" | null; batchSequence?: number; inspectedQuantity: string; acceptedQuantity: string; conditionalQuantity: string; rejectedQuantity: string; downstream_exists?: boolean; return_blocked?: boolean; purchaseReceipt?: Receipt };
type Inbound = { id: string; inboundNo: string; quantity: string; status: string; incomingInspectionId?: string | null };
type ReceiptOption = Receipt & { orderNo: string; purchaseOrderNo: string; materialName: string; unitName: string; batchSequence: number; inspectedQuantity: number };
type DialogState = { title: string; fields: ActionField[]; submit: (values: Record<string, string>) => void | Promise<void> };

const messageOf = (cause: unknown, fallback: string) => cause instanceof ApiClientError ? cause.message : fallback;
const QC_RESULT_OPTIONS = [{ value: "all_inbound", label: "全部入库" }, { value: "rejected", label: "拒收" }, { value: "partial_inbound", label: "部分入库" }];
const qcResultLabel = (value: Inspection["qcResult"]) => value === "rejected" ? "拒收" : value === "partial_inbound" ? "部分入库" : value === "all_inbound" ? "全部入库" : "待判定";
const inspectionStatusLabel: Record<string, string> = { pending: "待质检", inspecting: "质检中", completed: "已登记", accepted: "全部入库", conditionally_accepted: "全部入库", partially_accepted: "部分入库", rejected: "拒收", cancelled: "已取消" };
const inboundStatusLabel: Record<string, string> = { draft: "草稿", posted: "已过账", reversed: "已冲销" };
const noticeStatusLabel: Record<string, string> = { pending: "待仓库接收", acknowledged: "已接收", processing: "入库中", completed: "已完成", cancelled: "已取消" };
/** 入库草稿由「仓库接收入库通知」时自动生成，所以只有接收后才有可入库额度。 */
const INBOUND_READY_NOTICE_STATUSES = ["acknowledged", "processing"];
/** 可回退重判的状态：与后端允许回退到 pending 的集合一致。 */
const ROLLBACKABLE_STATUSES = ["accepted", "conditionally_accepted", "partially_accepted", "completed", "rejected"];

/**
 * 来料质检列表的列宽（百分比）。
 *
 * 为什么必须显式给宽度：`DataTable` 现在**一律**给 `<table>` 加 `data-table-fixed`
 * （components/data/data-table.tsx），没写 `meta.width` 的列由浏览器**均分**容器。
 * 16 列均分的结果是「物料 / 入库情况 / 入库通知」三串长文本各拿 1/16（1366 屏约 65px，
 * 扣掉 14px×2 的内边距只剩 37px）——一上来就被裁得看不见；而「送检 / 合格」这种三位数的
 * 数字列反而白拿同样宽度。逐表配平就是把这笔账从「均分」改成「按内容性质分配」。
 *
 * 数字的来历（按 1366 屏、内容区约 1034px 估算；表况盘点见
 * docs/design/table-column-width-audit-2026-10-09/C-生产与质检.md 的 T20）：
 *   - 订单号 / 采购单号 各 7%：单号是识别一行的第一眼信息，按本次治理的口径不压到 7% 以下；
 *   - 物料 8%、入库情况 9%、入库通知 7%：三串**长文本**（物料名；`已建单 X · 剩余可入 Y`
 *     后面还可能挂「有草稿待过账」「待仓库接收通知…」两段；`通知单号（状态）`）。
 *     固定布局下它们只会被省略号截断，宽度必须优先给它们；被截掉的部分靠原生 `title` 悬停看全文
 *     —— 这两格渲染的是元素不是字符串，`DataTable` 的自动 title 取不到，所以在容器上自写了 title。
 *   - 送检 / 合格 / 不合格 各 5%：纯数字列（“100”量级）。5% 在 1366 屏是 52px，
 *     减掉 28px 内边距还剩 24px，正好是三位数**看得见**的下限，再压就只能看到一位数。
 *   - 条件接收 4%：这一格的内容绝大多数是 0，且表头只有 4 个字，让出 1% 给操作列。
 *   - 质检批次 / 本批总数量 / 最终结果 / 状态 各 4%：「第 N 批」这类定长短文本与中文状态词，
 *     表头在 1366 屏会被省成两三个字 —— 表头也带 title（`DataTable` 给每个文本表头都挂了），悬停能看全。
 *   - 操作 12%：这一列按状态**最多同时出现 5 个按钮**（编辑 / 回退重判 / 部分入库 / 按剩余量入库 / 退货）。
 *     5 个约 44px 的小按钮加 4px 间距需要 236px（约 23%），16 列表里给不出这么多 ——
 *     12%（1366 屏 124px）能放 2 个一行，其余由 `.action-row` 的 `flex-wrap: wrap` 折行，
 *     这是「宁可按钮折行、也不把数据列压到看不见」的取舍；压到 7% 以下就会变成一行一个按钮。
 *
 * 总和是 85%：本表用了 `auditColumns()`，工厂产出的「创建人 / 最后修改人」两列**不给宽度**
 * （`lib/audit-columns-coverage.test.mjs` 盯着这用法，不要改成逐列加 meta），剩下的 15% 由它们均分。
 * 改数字前先看总和：不等于 85% 时缺口会被浏览器摊到那两列以外，长文本列又会重新被挤窄。
 */
const COLUMN_WIDTH = {
  orderNo: "7%",
  purchaseOrderNo: "7%",
  material: "8%",
  batch: "4%",
  batchTotal: "4%",
  qcResult: "4%",
  status: "4%",
  inspected: "5%",
  accepted: "5%",
  conditional: "4%",
  rejected: "5%",
  inbound: "9%",
  notice: "7%",
  actions: "12%",
} as const;

export function IncomingInspectionsPanel({ receiptId }: { receiptId?: string }) {
  const [orders, setOrders] = useState<PurchaseOrder[]>([]);
  const [inspections, setInspections] = useState<Inspection[]>([]);
  const [inbounds, setInbounds] = useState<Inbound[]>([]);
  const [notices, setNotices] = useState<InboundNotice[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  // 提示与错误分开：提示（深链批次不存在/已撤销/已送检完毕）不该被静默刷新或一次操作清掉，
  // 错误则要能被重试/刷新复位。
  const [hint, setHint] = useState("");
  const [message, setMessage] = useState("");
  const [dialog, setDialog] = useState<DialogState | null>(null);
  // 深链（/qc?receipt_id=…）每个到货批次只自动打开一次：用户关掉后不再被刷新重弹，
  // 但同一个页面里 receipt_id 换成另一个批次（history 前进/后退）时应当为新批次再打开一次，
  // 所以记的是「已处理过的 receipt_id」而不是一个布尔。
  const deepLinkHandled = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const hasLoadedOnceRef = useRef(false);
  const activeLoadRef = useRef<{ promise: Promise<void>; hasManualCaller: boolean } | null>(null);
  const pendingReloadRef = useRef<{ silent: boolean; afterMutation: boolean } | null>(null);
  const busyIdsRef = useRef<Set<string>>(new Set());
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  function load(options: { silent?: boolean; afterMutation?: boolean } = {}): Promise<void> {
    const isSilent = Boolean(options.silent);
    const afterMutation = Boolean(options.afterMutation);

    if (activeLoadRef.current !== null) {
      // 用户主动点「刷新 / 重试」撞上在途静默请求时：立即清错误并在尚未加载过首屏时切回 loading，
      // 直接复用该在途最新请求，避免在它刚渲染出表格后又多发一轮把表格闪回 LoadingState；
      // 仅当在途请求发出后发生了写操作（afterMutation）时，才登记一次尾随补拉。
      if (!isSilent) {
        activeLoadRef.current.hasManualCaller = true;
        if (pendingReloadRef.current !== null) {
          pendingReloadRef.current.silent = false;
        }
        if (mountedRef.current) {
          setError("");
          if (!hasLoadedOnceRef.current) setLoading(true);
        }
      }
      if (afterMutation) {
        const prev = pendingReloadRef.current;
        pendingReloadRef.current = {
          silent: prev ? prev.silent && isSilent : isSilent && !activeLoadRef.current.hasManualCaller,
          afterMutation: true,
        };
      }
      return activeLoadRef.current.promise;
    }

    // 单一 async 循环内联唯一 await Promise.all 挂起点：
    // 只要 activeLoadRef.current 非空，协程必然正挂起在网络请求上；请求恢复后本轮 catch/finally、
    // 读取 pendingReloadRef 与清空 activeLoadRef 在同一同步帧内原子完成，消除微任务交错死区。
    const entry = { promise: Promise.resolve(), hasManualCaller: !isSilent };
    const runner = (async () => {
      let current: { silent: boolean; afterMutation: boolean } | null = {
        silent: isSilent,
        afterMutation,
      };
      try {
        while (current !== null && mountedRef.current) {
          const roundSilent = current.silent;
          const roundAfterMutation = current.afterMutation;
          entry.hasManualCaller = !roundSilent;
          if (!roundSilent && mountedRef.current) {
            setError("");
            if (!hasLoadedOnceRef.current) setLoading(true);
          }
          try {
            const [po, qc, ib, notices] = await Promise.all([
              apiGet<PurchaseOrder[]>("/purchase-orders?view=qc"),
              apiGet<Inspection[]>("/incoming-inspections?view=qc"),
              apiGet<Inbound[]>("/raw-material-inbounds?view=qc"),
              apiGet<InboundNotice[]>("/raw-material-inbound-notices?view=qc"),
            ]);
            if (!mountedRef.current) return;
            hasLoadedOnceRef.current = true;
            setOrders(po.data);
            setInspections(qc.data);
            setInbounds(ib.data);
            setNotices(notices.data);
            setError("");
          } catch (cause) {
            if (!mountedRef.current) return;
            const msg = messageOf(cause, "来料质检数据加载失败");
            if (!roundSilent || entry.hasManualCaller || !hasLoadedOnceRef.current) {
              setError(msg);
            } else if (roundAfterMutation) {
              notifyError(`操作已保存，但列表刷新失败（${msg}），可点「刷新」同步`);
            }
          } finally {
            if (mountedRef.current) {
              setLoading(false);
            }
          }
          current = pendingReloadRef.current;
          pendingReloadRef.current = null;
        }
      } finally {
        if (activeLoadRef.current === entry) {
          activeLoadRef.current = null;
        }
        if (!mountedRef.current) {
          pendingReloadRef.current = null;
        }
      }
    })();

    entry.promise = runner;
    activeLoadRef.current = entry;
    return runner;
  }

  useEffect(() => { void load(); }, []);
  // 同页其它面板（成品质检 / 质检合格待入库）写入后，这里的判定与入库状态也要跟着刷新。
  useEffect(() => subscribeQcDataChanged("incoming-inspections", () => void load({ silent: true })), []);
  // 仓库在**另一个页面**接收入库通知，本面板不刷新就看不到「已接收」，也就不会出现建草稿入口。
  useEffect(() => {
    const refresh = () => { if (shouldRefreshOnVisibility(document.visibilityState)) void load({ silent: true }); };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => { window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, []);

  /** 某个到货批次已累计送检的数量。
   *  注意：`GET /purchase-orders`（列表）的 receipts **不含** inspections，只有详情才带；
   *  所以这里以 `/incoming-inspections` 列表为准（它带 purchaseReceipt.id），否则深链默认值会
   *  恒等于整批到货量，已部分送检的批次一提交就 422。 */
  const inspectedQuantityOf = useCallback((receipt: Receipt) => {
    const fromApi = inspections.filter((row) => row.purchaseReceipt?.id === receipt.id).reduce((sum, row) => sum + Number(row.inspectedQuantity), 0);
    if (fromApi > 0) return fromApi;
    const fromDetail = (receipt.inspections ?? []).reduce((sum, row) => sum + Number(row.inspectedQuantity), 0);
    return fromDetail;
  }, [inspections]);

  /** 全部到货批次（含已撤销、已送检完毕）：深链要靠它区分「批次不存在」「已撤销」「已送检完毕」。 */
  const allReceiptOptions = useMemo<ReceiptOption[]>(() => orders.flatMap((order) => order.items.flatMap((item) => item.receipts.map((receipt, index) => ({
    ...receipt,
    orderNo: order.orderNo,
    purchaseOrderNo: order.purchaseOrderNo,
    materialName: item.material?.name ?? "物料",
    unitName: item.unit?.name ?? "",
    batchSequence: receipt.batchSequence ?? index + 1,
    inspectedQuantity: inspectedQuantityOf(receipt),
  })))), [orders, inspectedQuantityOf]);
  // 送检下拉只列还能送的：已撤销的批次后端不接受；已送检完毕（累计送检 = 到货）的批次
  // 没有可送的量了，不该让用户白填一次。供应商超送不在这里拦：实收多于到货时，
  // 后端会把到货批次数量抬到实收量（见 incoming-inspections.service.raiseReceiptToActual）。
  const receiptOptions = useMemo(
    () =>
      allReceiptOptions.filter(
        (receipt) =>
          receipt.status !== "cancelled" &&
          receipt.inspectedQuantity < Number(receipt.quantity) &&
          !busyIds.has(`receipt:${receipt.id}`)
      ),
    [allReceiptOptions, busyIds]
  );

  /** 该质检条目对应的**到货批次总数量**（用户 2026-09-16：「每个条目都要带上该批物料的总数量」）。
   *
   *  为什么不是直接取 `inspection.inspectedQuantity`：那一列是「已送检」，一个到货 100 的批次
   *  只送了 40 时，列表上看不出整批到底有多少，也就判断不出还剩多少没送检。
   *  数量与单位优先从 `/purchase-orders` 里那个批次取（它带单位名），
   *  拿不到（批次没进采购单列表、或列表还没回来）就退回质检记录里的 `purchaseReceipt.quantity`。 */
  const batchTotalOf = (item: Inspection) => {
    const receiptId = item.purchaseReceipt?.id;
    const fromOrders = receiptId ? allReceiptOptions.find((option) => option.id === receiptId) : undefined;
    const returned = item.purchaseReceipt?.returned_quantity;
    const quantity = returned ?? fromOrders?.quantity ?? item.purchaseReceipt?.quantity;
    if (quantity === undefined || quantity === null || quantity === "") return "-";
    const unit = fromOrders?.unitName;
    const text = unit ? `${quantity} ${unit}` : String(quantity);
    return returned ? `${text}（已退货）` : text;
  };

  function setRowBusy(rowId: string | undefined, busy: boolean) {
    if (!rowId) return;
    if (busy) busyIdsRef.current.add(rowId);
    else busyIdsRef.current.delete(rowId);
    if (mountedRef.current) setBusyIds(new Set(busyIdsRef.current));
  }

  async function run(
    action: () => Promise<unknown>,
    success: string,
    options: { rowId?: string; inDialog?: boolean } = {}
  ): Promise<void> {
    const { rowId, inDialog = false } = options;
    if (rowId && busyIdsRef.current.has(rowId)) {
      if (inDialog) throw new Error("该批次正在提交同步中，请稍候");
      return;
    }
    setRowBusy(rowId, true);
    if (!hasLoadedOnceRef.current) setError("");
    try {
      await action();
    } catch (cause) {
      setRowBusy(rowId, false);
      const text = messageOf(cause, "操作失败");
      if (inDialog) {
        throw new Error(text);
      }
      if (!hasLoadedOnceRef.current) setError(text);
      notifyError(text);
      return;
    }

    if (mountedRef.current) {
      notifySuccess(success);
      setMessage(success);
      setDialog(null);
    }
    // 保持 rowId 锁定直到列表刷新落入 state，防止旧快照上的行按钮提前恢复可点引发二次提交
    void load({ silent: true, afterMutation: true }).finally(() => {
      setRowBusy(rowId, false);
      emitQcDataChanged("incoming-inspections");
    });
  }

  const inboundUsedByInspection = useCallback((inspectionId: string) => inbounds.filter((row) => row.incomingInspectionId === inspectionId && ["draft", "posted"].includes(row.status)).reduce((sum, row) => sum + Number(row.quantity), 0), [inbounds]);  const inboundRemainingFor = (item: Inspection) => Math.max(0, Number(item.acceptedQuantity) + Number(item.conditionalQuantity) - inboundUsedByInspection(item.id));
  const draftInboundFor = (inspectionId: string) => inbounds.find((row) => row.incomingInspectionId === inspectionId && row.status === "draft");
  const inspectionInboundCapable = (item: Inspection) => ["accepted", "conditionally_accepted", "partially_accepted", "completed"].includes(item.status);
  /** 入库单冲销后允许整批退货；老数据没有 return_blocked 时按「有过入库就不给」处理。 */
  const canReturn = (item: Inspection) => (inspectionInboundCapable(item) || item.status === "rejected") && !(item.return_blocked ?? item.downstream_exists);
  const noticeFor = (inspectionId: string) => notices.find((row) => row.incomingInspectionId === inspectionId);
  const canRollback = (item: Inspection) => ROLLBACKABLE_STATUSES.includes(item.status) && !item.downstream_exists;
  /** 能否自己建入库草稿：后端要求该质检单的入库通知已被仓库接收（否则 422 INBOUND_NOTICE_NOT_ACKNOWLEDGED），
   *  而仓库接收时会自动建出全额草稿 —— 所以真正可建的情形只有「已接收且草稿被删/用尽」。
   *  通知不区分状态（保留已取消的）：当前系统没有取消原料入库通知的路径，
   *  而且一张质检单在库里最多只能有一张未删除的通知单，界面按同一口径判断避免出现「看起来能重发、实际 409」。 */
  const inboundReady = (item: Inspection) => { const notice = noticeFor(item.id); return Boolean(notice) && INBOUND_READY_NOTICE_STATUSES.includes(notice!.status) && inboundRemainingFor(item) > 0; };

  /**
   * 送检登记的请求体。
   * 后端要求「合格 + 条件接收 + 不合格 = 送检数量」，并且 qc_result 必须与这份拆分推导出的状态一致
   * （incoming-inspections.service.ts:36 与 :50）。拒收的正确拆分是 合格 0 / 条件 0 / 不合格 = 送检量；
   * 若把送检量同时写进合格与不合格，拆分合计变成 2 倍送检量，后端直接 422 INSPECTION_QUANTITY_MISMATCH。
   */
  const inspectionBody = (v: Record<string, string>) => v.qc_result === "rejected"
    ? { inspected_quantity: v.quantity, qc_result: "rejected", accepted_quantity: "0", conditional_quantity: "0", rejected_quantity: v.quantity }
    : { inspected_quantity: v.quantity, qc_result: v.qc_result, accepted_quantity: v.accepted_quantity, conditional_quantity: v.conditional_quantity, rejected_quantity: v.rejected_quantity };

  /**
   * 与后端同一套配平校验，提前在弹窗里拦下。
   * 抛错而不是 setError：ActionDialog 会把异常显示在弹窗内并**保留用户已填的值**，
   * 而 setError 只能显示在弹窗背后的页面上、且弹窗已经被关闭。
   */
  const assertBalanced = (v: Record<string, string>) => {
    if (v.qc_result === "rejected") return;
    const round = (value: number) => Math.round(value * 10000) / 10000;
    const count = (value: string | undefined) => value?.trim() ? Number(value) : 0;
    const inspected = Number(v.quantity);
    const accepted = count(v.accepted_quantity); const conditional = count(v.conditional_quantity); const rejected = count(v.rejected_quantity);
    if (!Number.isFinite(inspected) || inspected <= 0) throw new Error("「送检数量」必须是大于 0 的数字");
    if ([accepted, conditional, rejected].some((value) => !Number.isFinite(value) || value < 0)) throw new Error("合格 / 条件接收 / 不合格数量必须是不小于 0 的数字");
    const split = round(accepted + conditional + rejected);
    if (round(inspected) !== split) throw new Error(`数量不配平：送检 ${round(inspected)} ≠ 合格 ${round(accepted)} + 条件接收 ${round(conditional)} + 不合格 ${round(rejected)}（合计 ${split}）`);
  };

  const assertEditBalanced = (v: Record<string, string>) => {
    const round = (value: number) => Math.round(value * 10000) / 10000;
    const count = (value: string | undefined) => (value?.trim() ? Number(value) : 0);
    const inspected = Number(v.inspected_quantity);
    const accepted = count(v.accepted_quantity);
    const conditional = count(v.conditional_quantity);
    const rejected = count(v.rejected_quantity);
    if (!Number.isFinite(inspected) || inspected < 0) throw new Error("「送检数量」必须是不小于 0 的数字");
    if ([accepted, conditional, rejected].some((value) => !Number.isFinite(value) || value < 0)) {
      throw new Error("合格 / 条件接收 / 不合格数量必须是不小于 0 的数字");
    }
    const split = round(accepted + conditional + rejected);
    if (round(inspected) !== split) {
      throw new Error(`数量不配平：送检 ${round(inspected)} ≠ 合格 ${round(accepted)} + 条件接收 ${round(conditional)} + 不合格 ${round(rejected)}（合计 ${split}）`);
    }
  };

  function inspectReceipt(receipt: ReceiptOption) {
    const remaining = Math.max(0, Number(receipt.quantity) - receipt.inspectedQuantity);
    setDialog({ title: `登记来料质检：${receipt.purchaseOrderNo} / 第 ${receipt.batchSequence} 批`, fields: [
      { name: "quantity", label: `本次送检数量（已送检 ${receipt.inspectedQuantity} / 到货 ${receipt.quantity}）`, type: "number", required: true, defaultValue: remaining > 0 ? String(remaining) : "1" },
      // 供应商超送是常态（用户 2026-11-04：「供应商会多送原料」）：实收多于到货时按实收登记，
      // 后端会把到货批次数量抬到实收量，入库与应付随之按实数走。
      { name: "over_receipt_note", label: `供应商多送时直接按实收数量登记：超过到货 ${receipt.quantity} 的部分会自动把本批到货数量改成实收数量，不拦单。`, type: "info" },
      { name: "qc_result", label: "最终 QC 结果", type: "select", required: true, defaultValue: "all_inbound", options: QC_RESULT_OPTIONS },
      { name: "accepted_quantity", label: "本次合格数量", type: "number", required: true, defaultValue: remaining > 0 ? String(remaining) : "0" },
      { name: "conditional_quantity", label: "本次条件接收", type: "number", required: true, defaultValue: "0" },
      { name: "rejected_quantity", label: "本次不合格数量", type: "number", required: true, defaultValue: "0" },
    ], submit: (v) => { assertBalanced(v); return run(() => apiPost("/incoming-inspections", { purchase_receipt_id: receipt.id, ...inspectionBody(v) }), `第 ${receipt.batchSequence} 批质检已记录`, { rowId: `receipt:${receipt.id}`, inDialog: true }); } });
  }

  function inspect() {
    if (!receiptOptions.length) {
      // 区分「还没登记到货」与「都已送检完」：后者给去采购登记到货的提示会让人白跑一趟。
      setHint(allReceiptOptions.some((item) => item.status !== "cancelled" && (item.inspectedQuantity >= Number(item.quantity) || busyIds.has(`receipt:${item.id}`)))
        ? "所有到货批次都已送检完毕：如需更正请在下方质检记录里用「编辑」或「回退重判」"
        : "暂无可送检的到货批次：请先在采购模块登记到货");
      return;
    }
    setHint("");
    setDialog({ title: "登记来料质检", fields: [
      { name: "receipt_id", label: "到货记录", type: "select", required: true, options: receiptOptions.map((item) => ({ value: item.id, label: `${item.purchaseOrderNo} / 订单号 ${item.orderNo} / 第 ${item.batchSequence} 批 / 到货 ${item.quantity}${item.unitName ? ` ${item.unitName}` : ""}（已送检 ${item.inspectedQuantity}）` })) },
      { name: "quantity", label: "送检数量（可大于到货数量：多送按实收填）", type: "number", required: true, defaultValue: "1" },
      { name: "qc_result", label: "最终 QC 结果", type: "select", required: true, defaultValue: "all_inbound", options: QC_RESULT_OPTIONS },
      { name: "accepted_quantity", label: "合格数量", type: "number", required: true, defaultValue: "1" },
      { name: "conditional_quantity", label: "条件接收", type: "number", required: true, defaultValue: "0" },
      { name: "rejected_quantity", label: "不合格数量", type: "number", required: true, defaultValue: "0" },
    ], submit: (v) => { assertBalanced(v); return run(() => apiPost("/incoming-inspections", { purchase_receipt_id: v.receipt_id, ...inspectionBody(v) }), "来料质检已记录", { rowId: `receipt:${v.receipt_id}`, inDialog: true }); } });
  }

  // 深链：采购页「登记质检」按到货批次跳到这里时，直接打开该批次的送检登记。
  // 用「最近处理过的 receipt_id」挡住重复弹出（手动关掉后不再重弹）；切换到另一个批次会为新批次再开一次；
  // 批次不存在 / 已撤销 / 已送检完毕都给出明确文案，不再静默什么都不做。
  useEffect(() => {
    if (!receiptId || !allReceiptOptions.length || deepLinkHandled.current === receiptId) return;
    const receipt = allReceiptOptions.find((item) => item.id === receiptId);
    deepLinkHandled.current = receiptId;
    if (!receipt) { setHint("未找到该到货批次（可能已被撤销）：请在下方列表里重新选择要送检的批次"); return; }
    if (receipt.status === "cancelled") { setHint("该到货批次已撤销，不能送检"); return; }
    if (receipt.inspectedQuantity >= Number(receipt.quantity)) {
      // 整批退货会把质检记录置为 cancelled，那条记录既不能编辑也不能回退，文案不能说「去编辑/回退」。
      const returned = inspections.some((row) => row.purchaseReceipt?.id === receipt.id && row.status === "cancelled");
      setHint(returned
        ? `该到货批次已整批退货：如需重新进货请在采购模块登记新的到货批次`
        : `该到货批次已送检完毕（到货 ${receipt.quantity} / 已送检 ${receipt.inspectedQuantity}）：如需更正请在下方质检记录里用「编辑」或「回退重判」`);
      return;
    }
    inspectReceipt(receipt);
    // inspectReceipt 是每次渲染重建的普通函数，这里只依赖到货批次与深链参数。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [receiptId, allReceiptOptions]);

  function editInspection(item: Inspection) {
    setDialog({ title: `编辑来料质检：${item.purchase_order_no ?? item.orderNo}`, fields: [
      // 改数量时要能看到整批总量，否则没法判断「送检数量」上限该是多少。
      { name: "batch_total", label: `本批到货总量：${batchTotalOf(item)}`, type: "info" },
      { name: "over_receipt_note", label: "实收多于到货时按实收填写：保存后会把本批到货数量改成实收数量（超收），入库与应付按实数走。", type: "info" },
      { name: "inspected_quantity", label: "送检数量", type: "number", required: true, defaultValue: item.inspectedQuantity },
      { name: "accepted_quantity", label: "合格数量", type: "number", required: true, defaultValue: item.acceptedQuantity },
      { name: "conditional_quantity", label: "条件接收", type: "number", required: true, defaultValue: item.conditionalQuantity },
      { name: "rejected_quantity", label: "不合格数量", type: "number", required: true, defaultValue: item.rejectedQuantity },
      { name: "remark", label: "备注", type: "textarea" },
      { name: "reason", label: "更正原因", type: "textarea", required: true },
    ], submit: (v) => { assertEditBalanced(v); return run(() => apiRequest(`/incoming-inspections/${item.id}`, { method: "PATCH", body: JSON.stringify({ inspected_quantity: v.inspected_quantity, accepted_quantity: v.accepted_quantity, conditional_quantity: v.conditional_quantity, rejected_quantity: v.rejected_quantity, remark: v.remark || undefined, reason: v.reason }) }), "来料质检已更新", { rowId: item.id, inDialog: true }); } });
  }

  function transitionInspection(item: Inspection, target: string) {
    if (target === "pending" || target === "cancelled") {
      setDialog({ title: "回退来料质检", fields: [{ name: "reason", label: "回退原因", required: true, type: "textarea" }], submit: (v) => run(() => apiRequest(`/incoming-inspections/${item.id}/status`, { method: "PATCH", body: JSON.stringify({ target, reason: v.reason }) }), "来料质检状态已更新", { rowId: item.id, inDialog: true }) });
      return;
    }
    void run(() => apiRequest(`/incoming-inspections/${item.id}/status`, { method: "PATCH", body: JSON.stringify({ target }) }), "来料质检状态已更新", { rowId: item.id });
  }

  function notifyInbound(item: Inspection) { void run(() => apiPost("/raw-material-inbound-notices", { inspection_id: item.id }), "入库通知已发送", { rowId: item.id }); }

  function inboundAll(item: Inspection) {
    const remaining = inboundRemainingFor(item);
    if (remaining <= 0) {
      const msg = "该质检批次没有可入库的剩余数量（合格 + 条件接收 − 已建入库单）";
      if (!hasLoadedOnceRef.current) setError(msg);
      notifyError(msg);
      return;
    }
    void run(() => apiPost("/raw-material-inbounds", { incoming_inspection_id: item.id, quantity: String(remaining), inventory_category: "raw_material" }), `已按剩余量 ${remaining} 创建原料入库草稿`, { rowId: item.id });
  }

  function inboundPartial(item: Inspection) {
    const remaining = inboundRemainingFor(item);
    setDialog({ title: `部分入库：${item.purchase_order_no ?? item.orderNo} / 第 ${item.batchSequence ?? "-"} 批`, fields: [
      { name: "quantity", label: `本次入库数量（剩余可入 ${remaining}）`, type: "number", required: true, defaultValue: remaining > 0 ? String(remaining) : "1" },
      { name: "settlement_unit_price", label: "结算单价", type: "number", required: true },
      { name: "settlement_total_amount", label: "结算总价", type: "number", required: true },
      { name: "settlement_amount_reason", label: "金额差异原因", type: "textarea", required: true },
      { name: "remark", label: "备注", type: "textarea" },
    ], submit: (v) => {
      const quantity = Number(v.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0) throw new Error("入库数量必须是大于零的数字");
      if (quantity > remaining) throw new Error(`入库数量不能超过剩余可入数量 ${remaining}`);
      return run(() => apiPost("/raw-material-inbounds", { incoming_inspection_id: item.id, quantity: v.quantity, settlement_unit_price: v.settlement_unit_price, settlement_total_amount: v.settlement_total_amount, settlement_amount_reason: v.settlement_amount_reason, inventory_category: "raw_material", remark: v.remark || undefined }), "原料入库草稿已创建", { rowId: item.id, inDialog: true });
    } });
  }

  function returnInspection(item: Inspection) {
    setDialog({ title: `整批退货：${item.purchase_order_no ?? item.orderNo} / 第 ${item.batchSequence ?? "-"} 批`, fields: [{ name: "reason", label: "退货原因", required: true, type: "textarea" }], submit: (v) => run(() => apiPost(`/incoming-inspections/${item.id}/return`, { reason: v.reason }), "质检批次已退货", { rowId: item.id, inDialog: true }) });
  }

  /**
   * 关键字搜索（2026-11-13，用户：「所有表单是否都有搜索功能搜索框……因为现在单子多了，查找比较麻烦」）。
   * 来料质检记录只会累积，16 列里用户记得住的通常是一两个特征（订单号、物料名、批次号、结果）。
   * 只按**屏幕上看得见**的列匹配；「入库情况」那一格的已建单/剩余量也参与（仓库常按数字找单）。
   */
  const [keyword, setKeyword] = useState("");
  const visibleInspections = useMemo(() => (keyword.trim() ? inspections.filter((row) => fuzzyMatch(keyword, [
    row.orderNo, row.purchase_order_no, row.material_name,
    `第 ${row.batchSequence ?? row.purchaseReceipt?.batchSequence ?? "-"} 批`,
    batchTotalOf(row), qcResultLabel(row.qcResult), inspectionStatusLabel[row.status] ?? row.status,
    row.inspectedQuantity, row.acceptedQuantity, row.conditionalQuantity, row.rejectedQuantity,
    `已建单 ${inboundUsedByInspection(row.id)}`, `剩余可入 ${inboundRemainingFor(row)}`,
  ])) : inspections), [inspections, keyword, inbounds, notices]);

  const columns: ColumnDef<Inspection>[] = [
    { accessorKey: "orderNo", header: "订单号", meta: { width: COLUMN_WIDTH.orderNo } },
    { accessorKey: "purchase_order_no", header: "采购单号", meta: { width: COLUMN_WIDTH.purchaseOrderNo }, cell: ({ row }) => row.original.purchase_order_no ?? "-" },
    { accessorKey: "material_name", header: "物料", meta: { width: COLUMN_WIDTH.material }, cell: ({ row }) => row.original.material_name ?? "-" },
    { id: "batch", header: "质检批次", meta: { width: COLUMN_WIDTH.batch }, cell: ({ row }) => `第 ${row.original.batchSequence ?? row.original.purchaseReceipt?.batchSequence ?? "-"} 批` },
    // 本批总数量放在「送检」前面：先看到整批多少，再看送检/合格/不合格各多少。
    { id: "batchTotal", header: "本批总数量", meta: { width: COLUMN_WIDTH.batchTotal }, cell: ({ row }) => batchTotalOf(row.original) },
    { id: "qcResult", header: "最终结果", meta: { width: COLUMN_WIDTH.qcResult }, cell: ({ row }) => qcResultLabel(row.original.qcResult) },
    { id: "status", header: "状态", meta: { width: COLUMN_WIDTH.status }, cell: ({ row }) => inspectionStatusLabel[row.original.status] ?? row.original.status },
    { accessorKey: "inspectedQuantity", header: "送检", meta: { width: COLUMN_WIDTH.inspected } },
    { accessorKey: "acceptedQuantity", header: "合格", meta: { width: COLUMN_WIDTH.accepted } },
    { accessorKey: "conditionalQuantity", header: "条件接收", meta: { width: COLUMN_WIDTH.conditional } },
    { accessorKey: "rejectedQuantity", header: "不合格", meta: { width: COLUMN_WIDTH.rejected } },
    { id: "inbound", header: "入库情况", meta: { width: COLUMN_WIDTH.inbound }, cell: ({ row }) => { const used = inboundUsedByInspection(row.original.id); const remaining = inboundRemainingFor(row.original); const draft = draftInboundFor(row.original.id); const notice = noticeFor(row.original.id); return <span title={`已建单 ${used} · 剩余可入 ${remaining}${draft ? " · 有草稿待过账" : ""}${notice?.status === "pending" ? " · 待仓库接收通知" : ""}`}>{`已建单 ${used} · 剩余可入 ${remaining}`}{draft ? <span className="status-warning"> · 有草稿待过账</span> : null}{notice?.status === "pending" ? <span className="panel-note"> · 待仓库接收通知（接收时自动生成入库草稿）</span> : null}</span>; } },
    { id: "notice", header: "入库通知", meta: { width: COLUMN_WIDTH.notice }, cell: ({ row }) => { const notice = noticeFor(row.original.id); return notice ? <span className="status-success" title={`${notice.noticeNo}（${noticeStatusLabel[notice.status] ?? notice.status}）`}>{notice.noticeNo}（{noticeStatusLabel[notice.status] ?? notice.status}）</span> : <span className="batch-empty">未通知</span>; } },
    ...auditColumns<Inspection>(),
    { id: "actions", header: "操作", meta: { width: COLUMN_WIDTH.actions }, cell: ({ row }) => { const rowBusy = busyIds.has(row.original.id); return <div className="action-row">
      {!row.original.downstream_exists && row.original.status !== "cancelled" && <Button size="sm" variant="secondary" disabled={rowBusy} onClick={() => editInspection(row.original)}>编辑</Button>}
      {row.original.status === "pending" && <Button size="sm" variant="secondary" disabled={rowBusy} onClick={() => transitionInspection(row.original, "inspecting")}>开始质检</Button>}
      {row.original.status === "inspecting" && <Button size="sm" variant="secondary" disabled={rowBusy} onClick={() => transitionInspection(row.original, "completed")}>完成质检</Button>}
      {canRollback(row.original) && <Button size="sm" variant="ghost" disabled={rowBusy} onClick={() => transitionInspection(row.original, "pending")}>回退重判</Button>}
      {inspectionInboundCapable(row.original) && <>
        {noticeFor(row.original.id) ? null : <Button size="sm" variant="secondary" disabled={rowBusy} onClick={() => notifyInbound(row.original)}>通知入库</Button>}
        {/* 只有「仓库已接收入库通知且仍有可入额度」时才给建草稿入口：
            未接收时后端 422 INBOUND_NOTICE_NOT_ACKNOWLEDGED，接收时仓库已自动建出全额草稿。 */}
        {inboundReady(row.original) && <>
          <Button size="sm" variant="ghost" disabled={rowBusy} onClick={() => inboundPartial(row.original)}>部分入库</Button>
          <Button size="sm" variant="ghost" disabled={rowBusy} onClick={() => inboundAll(row.original)}>按剩余量入库</Button>
        </>}
      </>}
      {canReturn(row.original) && <Button size="sm" variant="ghost" disabled={rowBusy} onClick={() => returnInspection(row.original)}>退货</Button>}
    </div>; } },
  ];

  return <section className="panel" style={{ gridColumn: "1 / -1" }}>
    <ActionDialog open={Boolean(dialog)} onOpenChange={(open) => { if (!open) setDialog(null); }} title={dialog?.title ?? "操作"} fields={dialog?.fields ?? []} onSubmit={(values) => dialog?.submit(values)} />
    <div className="panel-heading">
      <h2>来料质检</h2>
      <div className="page-actions">
        <Button variant="secondary" onClick={inspect}>登记来料质检</Button>
        <Button variant="ghost" onClick={() => void load()}>刷新</Button>
      </div>
    </div>
    <div className="panel-body">
      <p className="panel-note">到货批次在这里送检 → 判定（全部入库 / 部分入库 / 拒收）→ 通知仓库入库。判错可以「回退重判」；入库草稿由仓库接收入库通知时自动生成，过账与冲销在【仓库 → 原料仓储情况】完成。</p>
      <div className="action-row">
        <Button size="sm" variant="secondary" asChild><Link href="/procurement">去采购登记到货</Link></Button>
        <Button size="sm" variant="secondary" asChild><Link href="/warehouse">去仓库接收/过账入库</Link></Button>
        <Button size="sm" variant="secondary" asChild><Link href="/warehouse/raw-material-storage">去原料仓储情况过账入库</Link></Button>
      </div>
    </div>
    {message && <p className="status-success panel-body" role="status">{message}</p>}
    {hint && <p className="panel-note panel-body" role="status" data-testid="qc-hint">{hint}</p>}
    {error && <div className="panel-body" role="alert"><ErrorState message={error} onRetry={() => void load()} /></div>}
    <div className="panel-body">
      {/*
        关键字搜索（2026-11-13）：只过滤这张表，不影响上面的动作按钮与取数。
      */}
      <div className="filter-bar">
        <label>搜索订单号、采购单号、物料、批次、质检结果或状态
          <Input data-testid="incoming-inspection-search" value={keyword} onChange={(event) => setKeyword(event.target.value)} placeholder="输入关键词，空格分隔多个词" />
        </label>
        {keyword.trim() ? <span className="panel-note" data-testid="incoming-inspection-search-count">筛选后 {visibleInspections.length} / {inspections.length} 条</span> : null}
        {keyword.trim() ? <Button variant="secondary" onClick={() => setKeyword("")}>清除搜索</Button> : null}
      </div>
      {loading ? <LoadingState /> : <DataTable columns={columns} data={visibleInspections} empty={keyword.trim() ? <EmptyState title={`没有匹配“${keyword.trim()}”的来料质检记录`} description={`共 ${inspections.length} 条，换个关键词或清空搜索框。`} /> : <EmptyState title="暂无来料质检记录" description="采购登记到货后，在这里点「登记来料质检」送检。" />} />}
    </div>
  </section>;
}