"use client";

import Link from "next/link";
import {
  importIssueSplit,
  importOutcome,
  importSummaryText,
  type SalesOrderImportResult,
} from "../../lib/sales-order-import";

export function ReorderBanner({
  sourceOrderNo,
  sourceOrderId,
  itemNo,
  itemNoChanged,
}: {
  sourceOrderNo: string;
  sourceOrderId?: string;
  itemNo?: string | null;
  itemNoChanged?: boolean;
}) {
  if (!sourceOrderNo) return null;
  return (
    <section className="panel panel-body reorder-banner" data-testid="reorder-source-banner">
      <div className="reorder-banner-head">
        <span>
          由 <strong>{sourceOrderNo}</strong> 返单
          {itemNo ? (
            <>
              （同货号 <strong>{itemNo}</strong>）
            </>
          ) : null}
        </span>
        {sourceOrderId ? (
          <Link href={`/sales/orders/${sourceOrderId}/edit`} data-testid="reorder-source-link">
            查看来源单
          </Link>
        ) : null}
      </div>
      <p className="panel-note">
        数量、下单日期与交货日期必须按这一批重新填写；单价沿用上次，请复核。
      </p>
      {itemNoChanged ? (
        <p className="status-warning" data-testid="reorder-item-no-changed">
          货号已改动：这张单在【返单与总结】里会归到新的货号下，不再与 {sourceOrderNo} 同组。
        </p>
      ) : null}
    </section>
  );
}

export function CopyBanner({
  sourceOrderNo,
  sourceOrderId,
  dropped,
}: {
  sourceOrderNo: string;
  sourceOrderId?: string;
  dropped?: string[];
}) {
  if (!sourceOrderNo) return null;
  return (
    <section className="panel panel-body copy-banner" data-testid="copy-source-banner">
      <div className="copy-banner-head">
        <span>
          由 <strong>{sourceOrderNo}</strong> 复制
        </span>
        {sourceOrderId ? (
          <Link href={`/sales/orders/${sourceOrderId}/edit`} data-testid="copy-source-link">
            查看来源单
          </Link>
        ) : null}
      </div>
      <p className="panel-note">
        订单号、数量、下单日期与交货日期要按这一张单重填；单价沿用上次，请复核。新单不记来源，不会出现在【返单与总结】的返单分组里。
      </p>
      {dropped?.length ? (
        <p className="status-warning" data-testid="copy-dropped-materials">
          来源单引用的物料已不存在，复制时已剔掉：{dropped.join("、")}
        </p>
      ) : null}
    </section>
  );
}

export function ImportBanner({ result }: { result: SalesOrderImportResult }) {
  const { errors, warnings } = importIssueSplit(result.issues);
  const ready = importOutcome(result) === "ready";
  return (
    <section className="panel panel-body import-banner" data-testid="sales-order-import-banner">
      <div className="import-banner-head">
        <span>
          Excel 补录核对：<strong>{result.file_name || "（未命名文件）"}</strong>
        </span>
        <span className="panel-note">工作表：{result.sheet_name}</span>
      </div>
      <p
        className={ready ? "status-success" : "status-warning"}
        data-testid="sales-order-import-summary"
      >
        {importSummaryText(result)}
      </p>
      <p className="panel-note">
        下面的表单已经按这张表填好（客户、订单号、数量、日期、材料明细、工艺要求、细分明细都在）。请逐项核对、按需修改，
        改完点右上角「确认建立销售单」才会真正建单 —— 现在还没有写进系统。
      </p>
      {result.customer ? (
        <p className="panel-note" data-testid="sales-order-import-customer">
          客户按{result.customer.matched_by}对上：<strong>{result.customer.name}</strong>
          {result.customer_raw && result.customer_raw !== result.customer.name
            ? `（表里写的是「${result.customer_raw}」）`
            : ""}
        </p>
      ) : null}
      {errors.length ? (
        <div className="status-error" data-testid="sales-order-import-errors">
          <p>必须改掉才能建单：</p>
          {errors.map((issue) => (
            <p key={issue.message}>· {issue.message}</p>
          ))}
        </div>
      ) : null}
      {warnings.length ? (
        <div className="status-warning" data-testid="sales-order-import-warnings">
          <p>请留意：</p>
          {warnings.map((issue) => (
            <p key={issue.message}>· {issue.message}</p>
          ))}
        </div>
      ) : null}
      {result.warnings.length ? (
        <div className="panel-note" data-testid="sales-order-import-notes">
          {result.warnings.map((message) => (
            <p key={message}>· {message}</p>
          ))}
        </div>
      ) : null}
      <details data-testid="sales-order-import-recognized">
        <summary>读出来的字段（{result.recognized.length} 处，展开逐条核对）</summary>
        <ul className="import-fact-list">
          {result.recognized.map((fact, index) => (
            <li key={`${fact.field}-${index}`}>
              <code>{fact.from || "—"}</code> {fact.label}：{fact.value}
            </li>
          ))}
        </ul>
      </details>
      {result.unrecognized.length ? (
        <details data-testid="sales-order-import-unrecognized">
          <summary>没认出的格子（{result.unrecognized.length} 处，需要的话请手工补进表单）</summary>
          <ul className="import-fact-list">
            {result.unrecognized.map((item, index) => (
              <li key={`${item.where}-${index}`}>
                <code>{item.where}</code> {item.text}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
