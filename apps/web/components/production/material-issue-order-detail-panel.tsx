"use client";

// 领料单 / 补料单页面的「按订单号查询明细」面板（T-0043）。
//
// 与页面上方「条件筛选 + 单据列表」分工不同：这里选一个订单号，看的是**该订单的领料/补料明细**，
// 一行是该订单某物料某颜色在某一天上的领料+补料合计，并把采购数量、入库量、未入库量、
// 同物料同颜色的累计领用与查询时点库存带在行上。数据由后端一次聚合，导出走同一份取数。

import { useMemo, useState } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { Search } from "lucide-react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { DataTable } from "../data/data-table";
import { EmptyState, ErrorState, LoadingState } from "../feedback/states";
import { ApiClientError, apiGet } from "../../lib/api-client";
import { downloadFile } from "../../lib/download";
import { notifyError, notifySuccess } from "../ui/toaster";
import {
  MATERIAL_ISSUE_ORDER_DETAIL_COLUMNS,
  MATERIAL_ISSUE_ORDER_DETAIL_NOTES,
  displayMaterialIssueText,
  formatMaterialIssueQuantity,
  isNegativeMaterialIssueQuantity,
  materialIssueOrderDetailDataUrl,
  materialIssueOrderDetailExportUrl,
  type MaterialIssueOrderDetailMeta,
  type MaterialIssueOrderDetailRow,
} from "../../lib/material-issue-order-detail";

const messageOf = (cause: unknown, fallback: string) => cause instanceof ApiClientError ? cause.message : fallback;

const COLUMNS: ColumnDef<MaterialIssueOrderDetailRow>[] = MATERIAL_ISSUE_ORDER_DETAIL_COLUMNS.map((column) => ({
  accessorKey: column.key,
  header: column.label,
  meta: { width: column.width },
  cell: ({ row }) => {
    const value = row.original[column.key];
    if (column.numeric) {
      const alert = Boolean(column.negativeIsAlert) && isNegativeMaterialIssueQuantity(value);
      return <span className={alert ? "material-issue-order-num status-error" : "material-issue-order-num"}>{formatMaterialIssueQuantity(value)}</span>;
    }
    return displayMaterialIssueText(value);
  },
}));

export function MaterialIssueOrderDetailPanel({ orderOptions }: { orderOptions: readonly string[] }) {
  const [orderNo, setOrderNo] = useState("");
  const [queriedOrderNo, setQueriedOrderNo] = useState("");
  const [rows, setRows] = useState<MaterialIssueOrderDetailRow[]>([]);
  const [meta, setMeta] = useState<MaterialIssueOrderDetailMeta | null>(null);
  const [queried, setQueried] = useState(false);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState("");

  const options = useMemo(() => [...new Set(orderOptions.map((value) => value.trim()).filter(Boolean))].sort(), [orderOptions]);
  const target = orderNo.trim();
  const rowCount = typeof meta?.row_count === "number" ? meta.row_count : rows.length;

  function changeOrderNo(next: string) {
    setOrderNo(next);
    // 输入改了，屏幕上原来的结果就不再是「这个订单」的明细：清掉，避免导出时拿错单号。
    setQueriedOrderNo("");
    setRows([]);
    setMeta(null);
    setQueried(false);
    setError("");
  }

  async function runQuery() {
    const value = orderNo.trim();
    if (!value) return;
    setLoading(true);
    setError("");
    try {
      const result = await apiGet<MaterialIssueOrderDetailRow[]>(materialIssueOrderDetailDataUrl(value));
      setRows(result.data);
      setMeta((result.meta ?? null) as MaterialIssueOrderDetailMeta | null);
      setQueriedOrderNo(value);
      setQueried(true);
    } catch (cause) {
      setRows([]);
      setMeta(null);
      setQueriedOrderNo("");
      setQueried(true);
      setError(messageOf(cause, "领料 / 补料明细加载失败"));
    } finally {
      setLoading(false);
    }
  }

  async function exportCurrent() {
    if (!queriedOrderNo) return;
    setExporting(true);
    try {
      await downloadFile(materialIssueOrderDetailExportUrl(queriedOrderNo), `领料补料明细-${queriedOrderNo}.xlsx`);
      notifySuccess(`已导出 ${rowCount} 行`);
    } catch (cause) {
      notifyError(cause instanceof Error ? cause.message : "导出失败");
    } finally {
      setExporting(false);
    }
  }

  return <>
    <section className="panel" data-testid="material-issue-order-detail-panel">
      <div className="panel-heading">
        <h2>按订单号查询领料 / 补料明细</h2>
        <span className="panel-note">选择或输入订单号后查询；同一物料多个颜色按颜色分行。</span>
      </div>
      <div className="panel-body">
        <div className="filter-bar">
          <label>订单号
            <Input
              data-testid="material-issue-order-detail-order-no"
              list="material-issue-order-detail-options"
              value={orderNo}
              onChange={(event) => changeOrderNo(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Enter") void runQuery(); }}
              placeholder="输入或选择订单号"
            />
            <datalist id="material-issue-order-detail-options">
              {options.map((option) => <option key={option} value={option} />)}
            </datalist>
          </label>
          <Button data-testid="material-issue-order-detail-query" disabled={!target || loading} onClick={() => void runQuery()}>
            <Search size={15} /> 查询
          </Button>
          <Button data-testid="material-issue-order-detail-export" variant="secondary" disabled={!queriedOrderNo || exporting} onClick={() => void exportCurrent()}>
            {exporting ? "导出中..." : "导出当前结果"}
          </Button>
          {queried && !error ? <span className="panel-note" data-testid="material-issue-order-detail-count">订单 {queriedOrderNo}：共 {rowCount} 行</span> : null}
        </div>
      </div>
    </section>

    {error ? <section className="panel"><ErrorState message={error} onRetry={() => void runQuery()} /></section> : null}

    <section className="panel" data-testid="material-issue-order-detail-result">
      <div className="panel-heading"><h2>领料 / 补料明细</h2><span className="panel-note">采购数量、入库量、未入库量与库存量按订单 × 物料 × 单位回填；领用合计按同物料同颜色全部日期累计。</span></div>
      <div className="panel-body">
        {/* 查询失败时只显示上面的错误态：再渲染「暂无明细」会让人以为这个订单确实没有数据。 */}
        {error
          ? null
          : loading
            ? <LoadingState label="正在查询领料 / 补料明细" />
            : !queried
              ? <EmptyState title="请输入或选择订单号" description="查询后显示该订单对应的领料、补料明细；没有已过账单据时显示空表。" />
              : rows.length
                ? <DataTable columns={COLUMNS} data={rows} pageSize={50} />
                : <EmptyState title="该订单暂无领料、补料明细" description="当前订单没有已过账的领料单或补料单；换一个订单号再查。" />}
      </div>
    </section>

    <section className="panel" data-testid="material-issue-order-detail-notes">
      <div className="panel-heading"><h2>口径说明</h2></div>
      <div className="panel-body"><ul className="procurement-warehouse-rule-list">{MATERIAL_ISSUE_ORDER_DETAIL_NOTES.map((note) => <li key={note}>{note}</li>)}</ul></div>
    </section>
  </>;
}
