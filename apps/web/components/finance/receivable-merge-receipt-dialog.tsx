"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { SearchableSelect } from "../ui/searchable-select";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { notifyError, notifySuccess } from "../ui/toaster";
import { apiPost } from "../../lib/api-client";
import { formatBeijingDate } from "../../lib/audit-time";
import { parseSlipAmount } from "../../lib/finance-slip";
import { paymentNatureOptions } from "../../lib/payment-natures";
import { money } from "./record-detail-dialog";
import {
  CUSTOMER_PAYMENTS_PATH,
  newReceiptIdempotencyKey,
  receiptAllocationTotal,
  receivableMessageOf,
  type MergeReceivable,
} from "../../lib/finance-receivable";

export default function ReceivableMergeReceiptDialog({
  open,
  rows,
  banks,
  subjects,
  onOpenChange,
  onSettled,
}: {
  open: boolean;
  rows: MergeReceivable[];
  banks: Array<{ value: string; label: string }>;
  subjects: Array<{ value: string; label: string }>;
  onOpenChange: (open: boolean) => void;
  onSettled: (summary: {
    count: number;
    amount: string;
    currency: string;
  }) => void | Promise<void>;
}) {
  const [receiptDate, setReceiptDate] = useState("");
  const [method, setMethod] = useState("银行转账");
  const [bankId, setBankId] = useState("");
  const [subjectId, setSubjectId] = useState("");
  const [nature, setNature] = useState("balance");
  const [remark, setRemark] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [draftNotice, setDraftNotice] = useState("");
  const idempotencyKey = useRef("");

  const customer = rows[0]?.customerName ?? "";
  const currency = rows[0]?.currency ?? "";
  const total = receiptAllocationTotal(rows);
  const orderNos = useMemo(
    () => [
      ...new Set(
        rows
          .map((row) => row.orderNo)
          .filter((value): value is string => Boolean(value)),
      ),
    ],
    [rows],
  );
  const sharedOrderNo = orderNos.length === 1 ? orderNos[0] : null;

  useEffect(() => {
    if (!open) return;
    setReceiptDate(formatBeijingDate(new Date()));
    setMethod("银行转账");
    setBankId(banks[0]?.value ?? "");
    setSubjectId("");
    setNature("balance");
    setRemark("");
    setError("");
    setDraftNotice("");
    setBusy(false);
    idempotencyKey.current = newReceiptIdempotencyKey();
  }, [open, rows, banks]);

  const blockers = useMemo(() => {
    const problems: string[] = [];
    if (!rows.length) problems.push("没有已选的可收款应收");
    if (new Set(rows.map((row) => row.currency)).size > 1) {
      problems.push("勾选的应收跨币种：一笔收款只能一个币种，请分开收");
    }
    if (new Set(rows.map((row) => row.customerId)).size > 1) {
      problems.push("勾选的应收跨客户：一笔收款只能一个客户，请分开收");
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(receiptDate)) problems.push("请选择收款日期");
    if (!method.trim()) problems.push("请填写收款方式");
    if (!bankId) {
      problems.push("请选择到账银行账户（没有账户的收款不会体现在任何银行余额里）");
    }
    const totalUnits = parseSlipAmount(total);
    const allRowsParsed = rows.every((row) => parseSlipAmount(row.outstanding) !== null);
    if (!allRowsParsed || totalUnits === null) {
      problems.push("核销合计必须等于收款金额（PAYMENT_AMOUNT_MUST_EQUAL_ALLOCATION）");
    }
    return problems;
  }, [rows, receiptDate, method, bankId, total]);

  async function submit() {
    if (blockers.length || busy) return;
    setBusy(true);
    setError("");
    setDraftNotice("");
    let allocatedUnits = 0n;
    for (const row of rows) {
      const units = parseSlipAmount(row.outstanding);
      if (units === null) allocatedUnits = -1n;
      else if (allocatedUnits >= 0n) allocatedUnits += units;
    }
    const totalUnits = parseSlipAmount(total);
    if (totalUnits === null || allocatedUnits < 0n || allocatedUnits !== totalUnits) {
      const message = "核销合计必须等于收款金额（PAYMENT_AMOUNT_MUST_EQUAL_ALLOCATION）";
      setError(message);
      notifyError(message);
      setBusy(false);
      return;
    }
    const createBody: Record<string, unknown> = {
      customer_id: rows[0].customerId,
      payment_date: receiptDate,
      amount: total,
      currency,
      payment_method: method.trim(),
      bank_id: bankId,
      idempotency_key: idempotencyKey.current,
    };
    if (sharedOrderNo) createBody.order_no = sharedOrderNo;
    if (subjectId) createBody.subject_id = subjectId;
    if (remark.trim()) createBody.remark = remark.trim();

    let created: { id: string; paymentNo: string };
    try {
      created = (
        await apiPost<{ id: string; paymentNo: string }>(CUSTOMER_PAYMENTS_PATH, createBody)
      ).data;
    } catch (cause) {
      const message = receivableMessageOf(cause, "收款单创建失败");
      setError(message);
      notifyError(message);
      setBusy(false);
      return;
    }
    try {
      await apiPost(`${CUSTOMER_PAYMENTS_PATH}/${created.id}/post`, {
        allocations: rows.map((row) => ({
          receivable_source_id: row.id,
          amount: row.outstanding,
        })),
        payment_nature: nature,
      });
    } catch (cause) {
      const message = `已创建草稿收款单 ${created.paymentNo}（合计 ${total} ${currency}），但核销未完成：${receivableMessageOf(cause, "核销失败")}。草稿不动任何金额与状态；在本弹窗再次提交会复用这张草稿继续核销（不会重复建单）。若台账上这些应收已经显示核销完成，说明上一次提交其实成功了，刷新即可。`;
      setDraftNotice(message);
      notifyError(message);
      setBusy(false);
      return;
    }
    notifySuccess(`已收款并核销 ${rows.length} 条应收（${total} ${currency}）`);
    onOpenChange(false);
    await onSettled({ count: rows.length, amount: total, currency });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <DialogContent data-testid="receivable-merge-dialog">
        <DialogHeader>
          <DialogTitle>
            合并收款：{customer} / {currency}，{rows.length} 条应收
          </DialogTitle>
        </DialogHeader>
        <DialogBody>
          <p className="panel-note" data-testid="receivable-merge-scope">
            本次收款 {total} {currency}，一次核销 {rows.length} 条已确认应收；涉及订单{" "}
            {orderNos.length ? orderNos.join("、") : "无"}
            {sharedOrderNo
              ? ""
              : "（跨订单：收款单不写订单号，逐条按应收自己的订单号核销）"}
          </p>
          <p className="panel-note">
            整单结清：核销金额 = 每条应收的未收余额（只读，不可改成部分核销），收款金额 = 核销合计（只读派生）；只对同一客户 + 同一币种开放。
          </p>
          <div className="filter-bar">
            <label>
              收款日期
              <Input
                type="date"
                data-testid="receivable-merge-date"
                value={receiptDate}
                disabled={busy}
                onChange={(event) => setReceiptDate(event.target.value)}
              />
            </label>
            <label>
              收款方式
              <Input
                data-testid="receivable-merge-method"
                value={method}
                disabled={busy}
                placeholder="银行转账"
                onChange={(event) => setMethod(event.target.value)}
              />
            </label>
            <label>
              到账银行账户
              <SearchableSelect
                id="receivable-merge-bank"
                testId="receivable-merge-bank"
                value={bankId}
                options={banks.map((bank) => ({ value: bank.value, label: bank.label }))}
                placeholder={
                  banks.length
                    ? "请选择到账银行账户"
                    : "先在【财务 → 银行账户】建一个账户"
                }
                label="到账银行账户"
                searchPlaceholder="搜索开户行或账号"
                noResultsText="没有匹配的银行账户"
                disabled={busy}
                onChange={setBankId}
              />
            </label>
            <label>
              款项性质
              <Select value={nature} onValueChange={setNature} disabled={busy}>
                <SelectTrigger data-testid="receivable-merge-nature">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {paymentNatureOptions().map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label>
              会计科目（可选）
              <SearchableSelect
                testId="receivable-merge-subject"
                value={subjectId}
                options={[{ value: "", label: "（不指定：按来源自动归类）" }, ...subjects]}
                label="会计科目"
                disabled={busy}
                onChange={setSubjectId}
              />
            </label>
          </div>
          <label className="ui-form-item">
            备注
            <Textarea
              data-testid="receivable-merge-remark"
              value={remark}
              disabled={busy}
              onChange={(event) => setRemark(event.target.value)}
            />
          </label>
          <div data-testid="receivable-merge-rows">
            <div className="table-wrap">
              <table className="data-table table-bounded">
                <thead>
                  <tr>
                    <th className="cell-ellipsis" style={{ width: "16%" }} title="应收单号">
                      应收单号
                    </th>
                    <th className="cell-ellipsis" style={{ width: "18%" }} title="订单号">
                      订单号
                    </th>
                    <th className="cell-ellipsis" style={{ width: "20%" }} title="客户">
                      客户
                    </th>
                    <th className="cell-ellipsis" style={{ width: "15%" }} title="应收金额">
                      应收金额
                    </th>
                    <th className="cell-ellipsis" style={{ width: "15%" }} title="未收余额">
                      未收余额
                    </th>
                    <th className="cell-ellipsis" style={{ width: "16%" }} title="本次核销金额">
                      本次核销金额
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.id} data-testid={`receivable-merge-row-${row.id}`}>
                      <td className="cell-ellipsis" title={row.sourceNo}>
                        {row.sourceNo}
                      </td>
                      <td className="cell-ellipsis" title={row.orderNo ?? "无"}>
                        {row.orderNo ?? "无"}
                      </td>
                      <td className="cell-ellipsis" title={row.customerName}>
                        {row.customerName}
                      </td>
                      <td className="cell-ellipsis" title={money(row.amount, row.currency)}>
                        {money(row.amount, row.currency)}
                      </td>
                      <td className="cell-ellipsis" title={money(row.outstanding, row.currency)}>
                        {money(row.outstanding, row.currency)}
                      </td>
                      <td data-testid={`receivable-merge-amount-${row.id}`}>
                        {money(row.outstanding, row.currency)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
          <div className="action-row">
            <span className="panel-note" data-testid="receivable-merge-total">
              核销合计 {total} {currency}（= 各条未收余额之和，只读）
            </span>
            <span className="panel-note" data-testid="receivable-merge-receipt-amount">
              收款金额 {total} {currency}（只读派生 = 核销合计）
            </span>
          </div>
          {blockers.length ? (
            <ul className="panel-note status-error" data-testid="receivable-merge-blockers">
              {blockers.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          ) : null}
          {error ? (
            <p className="status-error" data-testid="receivable-merge-error">
              {error}
            </p>
          ) : null}
          {draftNotice ? (
            <p className="status-error" data-testid="receivable-merge-draft-notice">
              {draftNotice}
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button
            variant="secondary"
            data-testid="receivable-merge-cancel"
            disabled={busy}
            onClick={() => onOpenChange(false)}
          >
            取消
          </Button>
          <Button
            data-testid="receivable-merge-submit"
            disabled={busy || blockers.length > 0}
            onClick={() => void submit()}
          >
            {busy ? "提交中…" : "收款并核销"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
