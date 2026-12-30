"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Paperclip } from "lucide-react";
import {
  formatModuleLabel,
  formatRequester,
  getNextStepText,
  isCommandTypePending,
  type TicketActionName,
  type TicketDetail,
  type TicketPendingCommand,
} from "../../lib/agent-tickets";
import { formatBeijingShort } from "../../lib/audit-time";
import { TicketStatusBadge } from "./ticket-status-badge";
import {
  TicketAttachmentsUploader,
  type TicketUploadItem,
} from "./ticket-attachments-uploader";
import styles from "./agent-ticket-detail.module.css";

function parseSidebarTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const hasZone = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(trimmed);
  const normalized =
    /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(trimmed) && !hasZone
      ? `${trimmed.replace(" ", "T")}Z`
      : trimmed;
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? null : parsed;
}

function readSidebarNoticeText(data: Record<string, unknown> | null): string {
  if (!data) return "";
  return typeof data.text === "string" ? data.text : "";
}

const AUTO_COMPLETE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const NEEDS_INFO_MATCH_WINDOW_MS = 5 * 60 * 1000;
const ORDINARY_NOTICE_RE =
  /已收到.{0,6}(?:补充|回复)|正在排队|已重连|已恢复|已上线|重新上线|开始处理|正在处理|自动完成|已取消|已撤销|执行服务离线|执行服务恢复/;

function findLatestUnansweredQuestion(
  messages: TicketDetail["messages"],
  notices: TicketDetail["notices"],
  snapshotUpdatedAt: string | null | undefined,
): string | null {
  let lastAppendTime: number | null = null;
  let lastAppendOrder = -1;
  const questionMessages: Array<{ text: string; time: number | null; order: number }> = [];

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    const body = msg.body.trim();
    if (!body) continue;
    const t = parseSidebarTime(msg.created_at);
    if (msg.kind === "append") {
      if (
        lastAppendOrder === -1 ||
        (t !== null && (lastAppendTime === null || t >= lastAppendTime)) ||
        (t === null && lastAppendTime === null)
      ) {
        lastAppendTime = t;
        lastAppendOrder = i;
      }
    } else if (msg.kind === "question") {
      questionMessages.push({ text: msg.body, time: t, order: i });
    }
  }

  const unansweredQuestions = questionMessages.filter((q) => {
    if (lastAppendOrder === -1) return true;
    if (q.time !== null && lastAppendTime !== null) return q.time > lastAppendTime;
    return q.order > lastAppendOrder;
  });

  if (unansweredQuestions.length > 0) {
    unansweredQuestions.sort((a, b) => {
      if (a.time !== null && b.time !== null && a.time !== b.time) return a.time - b.time;
      if (a.time === null && b.time !== null) return -1;
      if (a.time !== null && b.time === null) return 1;
      return a.order - b.order;
    });
    return unansweredQuestions[unansweredQuestions.length - 1].text;
  }

  const candidateNotices = notices
    .map((notice, index) => ({
      text: readSidebarNoticeText(notice.data),
      time: parseSidebarTime(notice.at),
      order: index,
      seq: notice.seq,
    }))
    .filter((n) => {
      const trimmed = n.text.trim();
      if (!trimmed) return false;
      if (ORDINARY_NOTICE_RE.test(trimmed)) return false;
      if (lastAppendOrder !== -1) {
        if (n.time === null || lastAppendTime === null) return false;
        if (n.time <= lastAppendTime) return false;
      }
      return true;
    });

  if (candidateNotices.length === 0) return null;

  const updatedAtMs = parseSidebarTime(snapshotUpdatedAt);
  if (updatedAtMs !== null) {
    const matched = candidateNotices
      .filter((n) => n.time !== null && Math.abs(n.time - updatedAtMs) <= NEEDS_INFO_MATCH_WINDOW_MS)
      .sort((a, b) => {
        const diffA = Math.abs((a.time as number) - updatedAtMs);
        const diffB = Math.abs((b.time as number) - updatedAtMs);
        if (diffA !== diffB) return diffA - diffB;
        return b.seq - a.seq;
      });
    return matched.length > 0 ? matched[0].text : null;
  }

  return candidateNotices.length === 1 ? candidateNotices[0].text : null;
}

function getStatusHeadline(displayStatus: string, revertedByTicketNo: string | null | undefined): string {
  if (revertedByTicketNo) return "改动已撤销";
  switch (displayStatus) {
    case "awaiting_acceptance":
      return "改动已上线，看看对不对";
    case "needs_info":
      return "需要你补充信息";
    case "failed":
      return "本次执行未成功";
    case "not_live":
      return "改动尚未上线";
    case "building":
      return "正在修改中";
    case "deploying":
      return "正在上线中";
    case "queued":
      return "正在排队等待执行";
    case "completed":
      return "工单已完成";
    case "cancelled":
      return "工单已取消";
    default:
      return "状态暂无法识别";
  }
}

export type TicketDetailSidebarProps = {
  detail: TicketDetail;
  currentUserId?: string;
  actions: TicketActionName[];
  pendingCommands: TicketPendingCommand[];
  feedbackPending: boolean;
  acceptanceText: string | null;
  acceptText: string;
  acceptError: string;
  acceptSubmitting: boolean;
  onAcceptTextChange: (value: string) => void;
  onAcceptance: (verdict: "ok" | "not_ok") => void;
  appendText: string;
  appendUploads: TicketUploadItem[];
  appendError: string;
  appendSubmitting: boolean;
  onAppendTextChange: (value: string) => void;
  onAppendUploadsChange: (updater: (prev: TicketUploadItem[]) => TicketUploadItem[]) => void;
  onAppendSubmit: () => void;
  actionError: string;
  actionMessage: string;
  submittingAction: string | null;
  revertLoading: boolean;
  onSimpleAction: (action: "cancel" | "kill" | "continue" | "retry" | "redeploy") => void;
  onConfirmKind: (kind: "cancel" | "kill") => void;
  onStartRevertPreview: () => void;
};

export function TicketDetailSidebar({
  detail,
  currentUserId,
  actions,
  pendingCommands,
  feedbackPending,
  acceptanceText,
  acceptText,
  acceptError,
  acceptSubmitting,
  onAcceptTextChange,
  onAcceptance,
  appendText,
  appendUploads,
  appendError,
  appendSubmitting,
  onAppendTextChange,
  onAppendUploadsChange,
  onAppendSubmit,
  actionError,
  actionMessage,
  submittingAction,
  revertLoading,
  onSimpleAction,
  onConfirmKind,
  onStartRevertPreview,
}: TicketDetailSidebarProps) {
  const sideScrollRef = useRef<HTMLDivElement | null>(null);
  const [hasMoreBelow, setHasMoreBelow] = useState(false);

  const updateScrollHint = useCallback(() => {
    const el = sideScrollRef.current;
    if (!el) {
      setHasMoreBelow(false);
      return;
    }
    setHasMoreBelow(el.scrollHeight - el.scrollTop - el.clientHeight > 6);
  }, []);

  useEffect(() => {
    updateScrollHint();
    window.addEventListener("resize", updateScrollHint);
    return () => {
      window.removeEventListener("resize", updateScrollHint);
    };
  }, [updateScrollHint, detail, actions, appendUploads.length, appendError, acceptError, actionError]);

  const snapshot = detail.exec_snapshot;
  const primaryKind: "accept" | "append" | "redeploy" | "info" = actions.includes("accept")
    ? "accept"
    : detail.display_status === "needs_info" && actions.includes("append")
      ? "append"
      : (detail.display_status === "failed" || detail.display_status === "not_live") &&
          actions.includes("redeploy")
        ? "redeploy"
        : "info";

  const showAppendInMore = primaryKind !== "append" && actions.includes("append");
  const showRedeployInMore = primaryKind !== "redeploy" && actions.includes("redeploy");
  const hasSecondaryActions =
    showAppendInMore ||
    showRedeployInMore ||
    actions.includes("continue") ||
    actions.includes("retry") ||
    actions.includes("revert_preview") ||
    actions.includes("kill") ||
    actions.includes("cancel");
  const liveAtMs = parseSidebarTime(detail.live_at);
  const showAutoCompleteHint =
    detail.display_status === "awaiting_acceptance" &&
    !detail.reverted_by_ticket_no &&
    actions.includes("accept") &&
    !feedbackPending &&
    liveAtMs !== null;
  const autoCompleteHintText =
    liveAtMs !== null && Date.now() - liveAtMs >= AUTO_COMPLETE_AFTER_MS
      ? "超过 7 天没有回复，即将自动完成。"
      : "7 天内没有回复，会自动完成。";
  const unansweredQuestion =
    detail.display_status === "needs_info" && !detail.redacted
      ? findLatestUnansweredQuestion(detail.messages, detail.notices, snapshot?.updated_at)
      : null;
  const showRetryRedeployHints =
    actions.includes("retry") && actions.includes("redeploy");
  const nextStepText = getNextStepText(detail.display_status, detail.reverted_by_ticket_no, {
    canAccept: actions.includes("accept"),
    canAppend: actions.includes("append"),
    canRedeploy: actions.includes("redeploy"),
    canRetry: actions.includes("retry"),
    canRevert: actions.includes("revert_preview"),
  });

  const appendForm = (
    <>
      <label htmlFor="ticket-append-input" className={styles.srOnly}>
        补充说明
      </label>
      <textarea
        id="ticket-append-input"
        className={styles.actionTextarea}
        placeholder="补充更多背景、期望效果或调整意见"
        value={appendText}
        onChange={(event) => onAppendTextChange(event.target.value)}
        disabled={appendSubmitting}
      />
      <div className={styles.uploaderWrap}>
        <TicketAttachmentsUploader
          items={appendUploads}
          onChange={onAppendUploadsChange}
          disabled={appendSubmitting}
          inputTestId="ticket-append-attachment-input"
          compact
        />
      </div>
      {appendError && (
        <p className={styles.errorText} role="alert" data-testid="ticket-append-error">
          {appendError}
        </p>
      )}
      <div className={styles.actionButtons}>
        <button
          type="button"
          className={primaryKind === "append" ? styles.primaryBtn : styles.secondaryBtn}
          disabled={appendSubmitting || appendUploads.some((item) => item.status === "uploading")}
          onClick={onAppendSubmit}
        >
          {appendSubmitting ? "提交中..." : "发送补充"}
        </button>
      </div>
    </>
  );

  return (
    <aside className={styles.sideCol} aria-label="状态与操作">
      <div
        ref={sideScrollRef}
        className={styles.sideColScroll}
        onScroll={updateScrollHint}
      >
      <div data-testid="ticket-actions" aria-label="工单操作">
        <div className={styles.actionBox} data-testid="ticket-primary-action">
          <div>
            <TicketStatusBadge status={detail.display_status} testId="ticket-status-badge" />
          </div>
          <h2 className={styles.actionBoxTitle}>
            {getStatusHeadline(detail.display_status, detail.reverted_by_ticket_no)}
          </h2>
          {unansweredQuestion && (
            <div className={styles.questionBox} data-testid="ticket-primary-question">
              {unansweredQuestion}
            </div>
          )}
          {showAutoCompleteHint && (
            <p className={styles.actionBoxDesc}>{autoCompleteHintText}</p>
          )}
          {primaryKind !== "accept" && !unansweredQuestion && (
            <p className={styles.actionBoxDesc}>{nextStepText}</p>
          )}
          {acceptanceText && <p className={styles.actionBoxDesc}>{acceptanceText}</p>}

          {actionMessage && (
            <div className={`${styles.banner} ${styles.bannerInfo}`} role="status" style={{ marginTop: 8 }}>
              <span>{actionMessage}</span>
            </div>
          )}
          {actionError && (
            <p className={styles.errorText} role="alert" data-testid="ticket-action-error">
              {actionError}
            </p>
          )}

          {primaryKind === "accept" && (
            <>
              <label htmlFor="ticket-accept-input" className={styles.srOnly}>
                验收意见
              </label>
              <textarea
                id="ticket-accept-input"
                className={styles.actionTextarea}
                placeholder="如果不对，写下哪里不对"
                value={acceptText}
                onChange={(event) => onAcceptTextChange(event.target.value)}
                disabled={acceptSubmitting || feedbackPending}
              />
              {acceptError && (
                <p className={styles.errorText} role="alert" data-testid="ticket-acceptance-error">
                  {acceptError}
                </p>
              )}
              <div className={styles.actionButtons}>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  disabled={acceptSubmitting || feedbackPending}
                  onClick={() => onAcceptance("ok")}
                >
                  可以了
                </button>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  disabled={acceptSubmitting || feedbackPending}
                  onClick={() => onAcceptance("not_ok")}
                >
                  还不对
                </button>
              </div>
            </>
          )}

          {primaryKind === "append" && appendForm}

          {primaryKind === "redeploy" && (
            <div className={styles.actionButtons}>
              <button
                type="button"
                className={styles.primaryBtn}
                disabled={submittingAction !== null || isCommandTypePending(pendingCommands, "redeploy")}
                onClick={() => onSimpleAction("redeploy")}
              >
                {isCommandTypePending(pendingCommands, "redeploy") ? "重新上线（处理中）" : "重新上线"}
              </button>
              {showRetryRedeployHints && (
                <p className={styles.actionHint} style={{ margin: 0 }}>
                  仅重新部署已改动内容
                </p>
              )}
            </div>
          )}
        </div>

        <dl className={styles.kv}>
          <div className={styles.kvRow}>
            <span className={styles.srOnly}>模块：{formatModuleLabel(detail.module)}</span>
            <dt className={styles.kvKey} aria-hidden="true">模块</dt>
            <dd className={styles.kvVal} aria-hidden="true">{formatModuleLabel(detail.module)}</dd>
          </div>
          <div className={styles.kvRow}>
            <dt className={styles.kvKey}>提单人</dt>
            <dd className={styles.kvVal}>
              {formatRequester(detail.source, detail.requester_id, currentUserId, detail.requester_name)}
            </dd>
          </div>
          {!detail.redacted && detail.page_path && (
            <div className={styles.kvRow}>
              <dt className={styles.kvKey}>相关页面</dt>
              <dd className={styles.kvVal}>
                <p style={{ margin: 0 }}>{detail.page_path}</p>
              </dd>
            </div>
          )}
          {!detail.redacted && detail.attachments.length > 0 && (
            <div className={styles.kvRow}>
              <dt className={styles.kvKey}>附件</dt>
              <dd className={`${styles.kvVal} ${styles.kvAttachments}`}>
                {detail.attachments.map((att) => (
                  <a
                    key={att.id}
                    href={`/api/v1/business-query/tickets/${encodeURIComponent(detail.id)}/attachments/${encodeURIComponent(att.id)}`}
                    className={styles.attachmentLink}
                  >
                    <Paperclip size={13} aria-hidden="true" />
                    <span>{att.file_name}</span>
                  </a>
                ))}
              </dd>
            </div>
          )}
          <div className={styles.kvRow}>
            <dt className={styles.kvKey}>创建</dt>
            <dd className={styles.kvVal}>{formatBeijingShort(detail.created_at)}</dd>
          </div>
          <div className={styles.kvRow}>
            <dt className={styles.kvKey}>更新</dt>
            <dd className={styles.kvVal}>{formatBeijingShort(detail.updated_at)}</dd>
          </div>
        </dl>

        {hasSecondaryActions && (
          <div className={styles.moreWrap}>
            <div className={styles.moreRow}>
              {showAppendInMore && (
                <details className={styles.appendDetails}>
                  <summary className={styles.appendSummary}>补充说明</summary>
                  <div className={styles.appendInlineBox}>{appendForm}</div>
                </details>
              )}
              {actions.includes("continue") && (
                <button
                  type="button"
                  className={styles.textBtn}
                  disabled={submittingAction !== null || isCommandTypePending(pendingCommands, "continue")}
                  onClick={() => onSimpleAction("continue")}
                >
                  {isCommandTypePending(pendingCommands, "continue") ? "继续执行（处理中）" : "继续执行"}
                </button>
              )}
              {actions.includes("retry") && (
                <div className={showRetryRedeployHints ? styles.actionHintGroup : undefined}>
                  <button
                    type="button"
                    className={styles.textBtn}
                    disabled={submittingAction !== null || isCommandTypePending(pendingCommands, "retry")}
                    onClick={() => onSimpleAction("retry")}
                  >
                    {isCommandTypePending(pendingCommands, "retry") ? "重试（处理中）" : "重试"}
                  </button>
                  {showRetryRedeployHints && (
                    <span className={styles.actionHint}>重新执行修改</span>
                  )}
                </div>
              )}
              {showRedeployInMore && (
                <div className={showRetryRedeployHints ? styles.actionHintGroup : undefined}>
                  <button
                    type="button"
                    className={styles.textBtn}
                    disabled={submittingAction !== null || isCommandTypePending(pendingCommands, "redeploy")}
                    onClick={() => onSimpleAction("redeploy")}
                  >
                    {isCommandTypePending(pendingCommands, "redeploy") ? "重新上线（处理中）" : "重新上线"}
                  </button>
                  {showRetryRedeployHints && (
                    <span className={styles.actionHint}>仅重新部署已改动内容</span>
                  )}
                </div>
              )}
              {actions.includes("revert_preview") && (
                <button
                  type="button"
                  className={`${styles.textBtn} ${styles.dangerTextBtn}`}
                  disabled={
                    submittingAction !== null ||
                    revertLoading ||
                    isCommandTypePending(pendingCommands, "revert_preview")
                  }
                  onClick={onStartRevertPreview}
                >
                  {revertLoading
                    ? "生成预览中..."
                    : isCommandTypePending(pendingCommands, "revert_preview")
                      ? "撤销（处理中）"
                      : "撤销"}
                </button>
              )}
              {actions.includes("kill") && (
                <button
                  type="button"
                  className={`${styles.textBtn} ${styles.dangerTextBtn}`}
                  disabled={submittingAction !== null || isCommandTypePending(pendingCommands, "kill")}
                  onClick={() => onConfirmKind("kill")}
                >
                  {isCommandTypePending(pendingCommands, "kill") ? "终止执行（处理中）" : "终止执行"}
                </button>
              )}
              {actions.includes("cancel") && (
                <button
                  type="button"
                  className={`${styles.textBtn} ${styles.dangerTextBtn}`}
                  disabled={submittingAction !== null || isCommandTypePending(pendingCommands, "cancel")}
                  onClick={() => onConfirmKind("cancel")}
                >
                  {isCommandTypePending(pendingCommands, "cancel") ? "取消工单（处理中）" : "取消工单"}
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      <details className={styles.techDetails} data-testid="ticket-tech-info">
        <summary className={styles.techSummary}>技术信息</summary>
        <div className={styles.techGrid}>
          <span className={styles.techKey}>执行状态</span>
          <p className={styles.techVal}>{detail.exec_state ?? "—"}</p>
          <span className={styles.techKey}>上线版本</span>
          <p className={styles.techVal}>{detail.live_release ?? snapshot?.deploy?.release ?? "—"}</p>
          <span className={styles.techKey}>分支</span>
          <p className={styles.techVal}>{snapshot?.branch ?? "—"}</p>
          <span className={styles.techKey}>基准提交</span>
          <p className={styles.techVal}>{snapshot?.base_sha ?? "—"}</p>
        </div>
      </details>
      </div>
      {hasMoreBelow && <div className={styles.sideColFade} aria-hidden="true" />}
    </aside>
  );
}
