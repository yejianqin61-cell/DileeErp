"use client";

import Link from "next/link";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { AlertTriangle, ArrowLeft, LoaderCircle, Paperclip, WifiOff } from "lucide-react";
import {
  createClientRequestId,
  formatAcceptanceText,
  formatModuleLabel,
  formatPendingCommandLabel,
  formatRequester,
  formatTicketNo,
  getNextStepText,
  getRejectMessage,
  getTicketErrorMessage,
  hasPendingFeedbackCommand,
  isCommandTypePending,
  isPreviewExpired,
  MESSAGE_KIND_LABELS,
  PREVIEW_TIMEOUT_MS,
  type TicketCommandResult,
  type TicketDetail,
  type TicketRevertPreviewData,
} from "../../lib/agent-tickets";
import { followTicketsStream } from "../../lib/agent-tickets-stream";
import { apiGet, apiPost } from "../../lib/api-client";
import { formatBeijingShort } from "../../lib/audit-time";
import { SessionContext } from "../../lib/session-context";
import { ErrorState, LoadingState } from "../feedback/states";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { TicketStatusBadge } from "./ticket-status-badge";
import styles from "./agent-tickets.module.css";

type ConfirmKind = "cancel" | "kill" | null;

type PreviewState = {
  commandId: string;
  data: TicketRevertPreviewData | null;
  settledAt: string | null;
};

const POLL_INTERVAL_MS = 1000;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

function readNoticeText(data: Record<string, unknown> | null): string {
  if (!data) return "";
  if (typeof data.text === "string") return data.text;
  return "";
}

export function AgentTicketDetail({ ticketId }: { ticketId: string }) {
  const session = useContext(SessionContext);
  const [detail, setDetail] = useState<TicketDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reconnecting, setReconnecting] = useState(false);

  const [appendText, setAppendText] = useState("");
  const [appendError, setAppendError] = useState("");
  const [appendSubmitting, setAppendSubmitting] = useState(false);
  const appendRequestIdRef = useRef<string | null>(null);

  const [acceptText, setAcceptText] = useState("");
  const [acceptError, setAcceptError] = useState("");
  const [acceptSubmitting, setAcceptSubmitting] = useState(false);
  const acceptRequestIdRef = useRef<string | null>(null);
  const lastAcceptVerdictRef = useRef<"ok" | "not_ok" | null>(null);

  const [actionError, setActionError] = useState("");
  const [actionMessage, setActionMessage] = useState("");
  const [submittingAction, setSubmittingAction] = useState<string | null>(null);
  const actionRequestIdsRef = useRef<Record<string, string>>({});

  const [confirmKind, setConfirmKind] = useState<ConfirmKind>(null);
  const [revertPreview, setRevertPreview] = useState<PreviewState | null>(null);
  const [revertDialogOpen, setRevertDialogOpen] = useState(false);
  const [revertLoading, setRevertLoading] = useState(false);
  const [revertError, setRevertError] = useState("");

  const mountedRef = useRef(true);
  const pollAbortRef = useRef<AbortController | null>(null);

  const loadDetail = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) {
      setLoading(true);
      setError("");
    }
    try {
      const response = await apiGet<TicketDetail>(`/business-query/tickets/${encodeURIComponent(ticketId)}`);
      if (!mountedRef.current) return;
      setDetail(response.data);
      setError("");
    } catch (err) {
      if (!mountedRef.current) return;
      if (!opts?.silent) {
        setError(getTicketErrorMessage(err, "工单详情加载失败"));
      }
    } finally {
      if (mountedRef.current && !opts?.silent) {
        setLoading(false);
      }
    }
  }, [ticketId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pollAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail]);

  useEffect(() => {
    const controller = new AbortController();
    void followTicketsStream({
      signal: controller.signal,
      onOpen: () => {
        if (mountedRef.current) setReconnecting(false);
      },
      onRetry: () => {
        if (mountedRef.current) setReconnecting(true);
      },
      onEvent: (event) => {
        if (!mountedRef.current) return;
        if (event.ticket_id === ticketId) {
          void loadDetail({ silent: true });
        }
      },
    });
    return () => {
      controller.abort();
    };
  }, [ticketId, loadDetail]);

  function getOrCreateActionRequestId(key: string): string {
    if (!actionRequestIdsRef.current[key]) {
      actionRequestIdsRef.current[key] = createClientRequestId();
    }
    return actionRequestIdsRef.current[key];
  }

  function clearActionRequestId(key: string) {
    delete actionRequestIdsRef.current[key];
  }

  async function handleAppendSubmit() {
    const body = appendText.trim();
    if (!body) {
      setAppendError("请填写补充说明");
      return;
    }
    setAppendSubmitting(true);
    setAppendError("");
    if (!appendRequestIdRef.current) {
      appendRequestIdRef.current = createClientRequestId();
    }
    try {
      await apiPost(`/business-query/tickets/${encodeURIComponent(ticketId)}/messages`, {
        client_request_id: appendRequestIdRef.current,
        body,
      });
      if (!mountedRef.current) return;
      appendRequestIdRef.current = null;
      setAppendText("");
      setActionMessage("补充说明已提交，正在处理中");
      await loadDetail({ silent: true });
    } catch (err) {
      if (!mountedRef.current) return;
      setAppendError(getTicketErrorMessage(err, "补充说明提交失败，请重试"));
    } finally {
      if (mountedRef.current) setAppendSubmitting(false);
    }
  }

  async function handleAcceptance(verdict: "ok" | "not_ok") {
    const body = acceptText.trim();
    if (verdict === "not_ok" && !body) {
      setAcceptError("请填写需要调整的地方");
      return;
    }
    setAcceptSubmitting(true);
    setAcceptError("");
    if (!acceptRequestIdRef.current || lastAcceptVerdictRef.current !== verdict) {
      acceptRequestIdRef.current = createClientRequestId();
      lastAcceptVerdictRef.current = verdict;
    }
    try {
      await apiPost(`/business-query/tickets/${encodeURIComponent(ticketId)}/acceptance`, {
        client_request_id: acceptRequestIdRef.current,
        verdict,
        ...(body ? { body } : {}),
      });
      if (!mountedRef.current) return;
      acceptRequestIdRef.current = null;
      lastAcceptVerdictRef.current = null;
      setAcceptText("");
      await loadDetail({ silent: true });
    } catch (err) {
      if (!mountedRef.current) return;
      setAcceptError(getTicketErrorMessage(err, "验收提交失败，请重试"));
    } finally {
      if (mountedRef.current) setAcceptSubmitting(false);
    }
  }

  async function handleSimpleAction(action: "cancel" | "kill" | "continue" | "retry" | "redeploy") {
    setSubmittingAction(action);
    setActionError("");
    setActionMessage("");
    const requestId = getOrCreateActionRequestId(action);
    try {
      await apiPost(`/business-query/tickets/${encodeURIComponent(ticketId)}/actions`, {
        client_request_id: requestId,
        action,
      });
      if (!mountedRef.current) return;
      clearActionRequestId(action);
      setConfirmKind(null);
      setActionMessage("操作已提交，正在处理中");
      await loadDetail({ silent: true });
    } catch (err) {
      if (!mountedRef.current) return;
      setActionError(getTicketErrorMessage(err, "操作提交失败，请重试"));
      setConfirmKind(null);
    } finally {
      if (mountedRef.current) setSubmittingAction(null);
    }
  }

  async function handleStartRevertPreview() {
    pollAbortRef.current?.abort();
    const controller = new AbortController();
    pollAbortRef.current = controller;

    setRevertLoading(true);
    setRevertError("");
    setActionError("");
    setRevertPreview(null);
    setSubmittingAction("revert_preview");
    const requestId = getOrCreateActionRequestId("revert_preview");

    try {
      const response = await apiPost<{ command_id: string }>(
        `/business-query/tickets/${encodeURIComponent(ticketId)}/actions`,
        {
          client_request_id: requestId,
          action: "revert_preview",
        },
      );
      clearActionRequestId("revert_preview");
      const commandId = response.data.command_id;
      const startedAt = Date.now();

      while (!controller.signal.aborted) {
        const cmdResp = await apiGet<TicketCommandResult>(
          `/business-query/tickets/${encodeURIComponent(ticketId)}/commands/${encodeURIComponent(commandId)}`,
        );
        if (!mountedRef.current || controller.signal.aborted) return;
        const cmd = cmdResp.data;
        if (cmd.status === "accepted") {
          setRevertPreview({
            commandId,
            data: cmd.data,
            settledAt: cmd.settled_at ?? cmd.created_at,
          });
          setRevertDialogOpen(true);
          return;
        }
        if (cmd.status === "rejected") {
          setActionError(getRejectMessage(cmd.code, cmd.message));
          return;
        }
        if (Date.now() - startedAt >= PREVIEW_TIMEOUT_MS) {
          setActionError("执行服务暂未响应");
          return;
        }
        await sleep(POLL_INTERVAL_MS, controller.signal);
      }
    } catch (err) {
      if (!mountedRef.current || controller.signal.aborted) return;
      setActionError(getTicketErrorMessage(err, "获取撤销预览失败，请重试"));
    } finally {
      if (mountedRef.current) {
        setRevertLoading(false);
        setSubmittingAction(null);
      }
    }
  }

  async function handleConfirmRevert() {
    if (!revertPreview) return;
    if (isPreviewExpired(revertPreview.settledAt)) {
      setRevertError("撤销预览已过期，请重新预览");
      return;
    }
    setSubmittingAction("revert_confirm");
    setRevertError("");
    const key = `revert_confirm:${revertPreview.commandId}`;
    const requestId = getOrCreateActionRequestId(key);
    try {
      await apiPost(`/business-query/tickets/${encodeURIComponent(ticketId)}/actions`, {
        client_request_id: requestId,
        action: "revert_confirm",
        preview_command_id: revertPreview.commandId,
      });
      if (!mountedRef.current) return;
      clearActionRequestId(key);
      setRevertDialogOpen(false);
      setRevertPreview(null);
      setActionMessage("撤销单已创建，正在处理中");
      await loadDetail({ silent: true });
    } catch (err) {
      if (!mountedRef.current) return;
      setRevertError(getTicketErrorMessage(err, "确认撤销失败，请重试"));
    } finally {
      if (mountedRef.current) setSubmittingAction(null);
    }
  }

  if (loading) {
    return (
      <main className={styles.page}>
        <LoadingState label="正在加载工单详情" />
      </main>
    );
  }

  if (error || !detail) {
    return (
      <main className={styles.page}>
        <Link href="/agent/tickets" className={styles.backLink}>
          <ArrowLeft size={14} aria-hidden="true" />
          <span>返回工单列表</span>
        </Link>
        <ErrorState message={error || "工单不存在"} onRetry={() => void loadDetail()} />
      </main>
    );
  }

  const pendingCommands = detail.pending_commands ?? [];
  const feedbackPending = hasPendingFeedbackCommand(pendingCommands);
  const actions = detail.actions ?? [];
  const acceptanceText = formatAcceptanceText({
    acceptance_kind: detail.acceptance_kind,
    accepted_by: detail.accepted_by,
  });
  const snapshot = detail.exec_snapshot;
  const previewExpired = revertPreview ? isPreviewExpired(revertPreview.settledAt) : false;

  return (
    <main className={styles.page}>
      <header className={styles.header}>
        <div className={styles.headerMain}>
          <Link href="/agent/tickets" className={styles.backLink}>
            <ArrowLeft size={14} aria-hidden="true" />
            <span>返回工单列表</span>
          </Link>
          <span className={styles.ticketNo}>{formatTicketNo(detail.ticket_no)}</span>
          <h1 className={styles.title}>{detail.title}</h1>
          {detail.reverted_by_ticket_no && (
            <span className={styles.revertedTag}>已撤销</span>
          )}
        </div>
      </header>

      {reconnecting && (
        <div className={`${styles.banner} ${styles.bannerInfo}`} role="status" data-testid="ticket-sse-reconnecting">
          <WifiOff size={15} aria-hidden="true" />
          <span>实时连接已断开，正在重连，当前保留已有内容</span>
        </div>
      )}

      <section className={styles.card} aria-label="状态与下一步">
        <div className={styles.statusSummary}>
          <TicketStatusBadge status={detail.display_status} testId="ticket-status-badge" />
          {acceptanceText && <span className={styles.mutedText}>{acceptanceText}</span>}
          {pendingCommands.length > 0 && (
            <div className={styles.pendingList} data-testid="ticket-pending-commands">
              {pendingCommands.map((cmd) => (
                <span key={cmd.command_id} className={styles.pendingPill}>
                  <LoaderCircle size={12} className="spin" aria-hidden="true" />
                  <span>{formatPendingCommandLabel(cmd.type)}处理中</span>
                </span>
              ))}
            </div>
          )}
        </div>
        <p className={styles.nextStep}>{getNextStepText(detail.display_status, detail.reverted_by_ticket_no)}</p>
        <div className={styles.metaRow}>
          <span>模块：{formatModuleLabel(detail.module)}</span>
          <span>提单人：{formatRequester(detail.source, detail.requester_id, session?.id)}</span>
          <span>创建：{formatBeijingShort(detail.created_at)}</span>
          <span>更新：{formatBeijingShort(detail.updated_at)}</span>
        </div>
      </section>

      {detail.redacted ? (
        <section className={styles.card} data-testid="ticket-redacted-notice">
          <p className={styles.nextStep}>正文仅提单人、老板和财务可见</p>
        </section>
      ) : (
        <>
          <section className={styles.card}>
            <h2 className={styles.cardTitle}>需求原话</h2>
            <p className={styles.preText}>{detail.original_text ?? ""}</p>
            {detail.attachments.length > 0 && (
              <ul className={styles.attachmentList}>
                {detail.attachments.map((att) => (
                  <li key={att.id}>
                    <a
                      href={`/api/v1/business-query/tickets/${encodeURIComponent(detail.id)}/attachments/${encodeURIComponent(att.id)}`}
                      className={styles.attachmentLink}
                    >
                      <Paperclip size={13} aria-hidden="true" />
                      <span>{att.file_name}</span>
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className={styles.card}>
            <h2 className={styles.cardTitle}>消息时间线</h2>
            {detail.messages.length === 0 && detail.notices.length === 0 ? (
              <p className={styles.mutedText}>暂无消息记录</p>
            ) : (
              <ul className={styles.timeline}>
                {detail.messages.map((msg) => (
                  <li key={msg.id} className={styles.timelineItem}>
                    <div className={styles.timelineMeta}>
                      <span>{MESSAGE_KIND_LABELS[msg.kind] ?? "消息"}</span>
                      <span>{msg.author_id ? formatRequester(detail.source, msg.author_id, session?.id) : "系统"}</span>
                      <span>{formatBeijingShort(msg.created_at)}</span>
                    </div>
                    <p className={styles.preText}>{msg.body}</p>
                    {msg.attachments.length > 0 && (
                      <ul className={styles.attachmentList}>
                        {msg.attachments.map((att) => (
                          <li key={att.id}>
                            <a
                              href={`/api/v1/business-query/tickets/${encodeURIComponent(detail.id)}/attachments/${encodeURIComponent(att.id)}`}
                              className={styles.attachmentLink}
                            >
                              <Paperclip size={13} aria-hidden="true" />
                              <span>{att.file_name}</span>
                            </a>
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
                {detail.notices.map((notice) => (
                  <li key={`notice-${notice.seq}`} className={styles.timelineItem}>
                    <div className={styles.timelineMeta}>
                      <span>系统提示</span>
                      <span>{formatBeijingShort(notice.at)}</span>
                    </div>
                    <p className={styles.preText}>{readNoticeText(notice.data)}</p>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className={styles.card}>
            <h2 className={styles.cardTitle}>执行结果</h2>
            {snapshot?.result?.summary ? (
              <p className={styles.preText}>{snapshot.result.summary}</p>
            ) : (
              <p className={styles.mutedText}>暂无执行结果摘要</p>
            )}
            {snapshot?.watch?.detail && snapshot.watch.decided == null && (
              <div className={`${styles.banner} ${styles.bannerWarning}`}>
                <AlertTriangle size={15} aria-hidden="true" />
                <span>{snapshot.watch.detail}</span>
              </div>
            )}
            {snapshot?.deploy?.failure && (
              <div className={`${styles.banner} ${styles.bannerDanger}`}>
                <AlertTriangle size={15} aria-hidden="true" />
                <span>上线未成功：{snapshot.deploy.failure}</span>
              </div>
            )}
            {snapshot?.deploy?.warning && (
              <div className={`${styles.banner} ${styles.bannerWarning}`}>
                <AlertTriangle size={15} aria-hidden="true" />
                <span>{snapshot.deploy.warning}</span>
              </div>
            )}
          </section>
        </>
      )}

      <section className={styles.card} data-testid="ticket-actions" aria-label="工单操作">
        <h2 className={styles.cardTitle}>操作</h2>
        {actionMessage && (
          <div className={`${styles.banner} ${styles.bannerInfo}`} role="status">
            <span>{actionMessage}</span>
          </div>
        )}
        {actionError && (
          <p className={styles.errorText} role="alert" data-testid="ticket-action-error">
            {actionError}
          </p>
        )}
        {actions.length === 0 ? (
          <p className={styles.mutedText}>当前没有可执行的操作</p>
        ) : (
          <>
            {actions.includes("accept") && (
              <div className={styles.actionBlock}>
                <label htmlFor="ticket-accept-input" className="ui-label">
                  验收意见
                </label>
                <Textarea
                  id="ticket-accept-input"
                  placeholder="如果还有问题，请填写需要调整的地方"
                  value={acceptText}
                  onChange={(event) => setAcceptText(event.target.value)}
                  disabled={acceptSubmitting || feedbackPending}
                />
                {acceptError && (
                  <p className={styles.errorText} role="alert" data-testid="ticket-acceptance-error">
                    {acceptError}
                  </p>
                )}
                <div className={styles.buttonRow}>
                  <Button
                    type="button"
                    disabled={acceptSubmitting || feedbackPending}
                    onClick={() => void handleAcceptance("ok")}
                  >
                    可以了
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={acceptSubmitting || feedbackPending}
                    onClick={() => void handleAcceptance("not_ok")}
                  >
                    还不对
                  </Button>
                </div>
              </div>
            )}

            {actions.includes("append") && (
              <div className={styles.actionBlock}>
                <label htmlFor="ticket-append-input" className="ui-label">
                  补充说明
                </label>
                <Textarea
                  id="ticket-append-input"
                  placeholder="补充更多背景、期望效果或调整意见"
                  value={appendText}
                  onChange={(event) => setAppendText(event.target.value)}
                  disabled={appendSubmitting}
                />
                {appendError && (
                  <p className={styles.errorText} role="alert" data-testid="ticket-append-error">
                    {appendError}
                  </p>
                )}
                <div className={styles.buttonRow}>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={appendSubmitting}
                    onClick={() => void handleAppendSubmit()}
                  >
                    {appendSubmitting ? "提交中..." : "发送补充"}
                  </Button>
                </div>
              </div>
            )}

            <div className={styles.buttonRow}>
              {actions.includes("continue") && (
                <Button
                  type="button"
                  variant="secondary"
                  disabled={submittingAction !== null || isCommandTypePending(pendingCommands, "continue")}
                  onClick={() => void handleSimpleAction("continue")}
                >
                  {isCommandTypePending(pendingCommands, "continue") ? "继续执行（处理中）" : "继续执行"}
                </Button>
              )}
              {actions.includes("retry") && (
                <Button
                  type="button"
                  variant="secondary"
                  disabled={submittingAction !== null || isCommandTypePending(pendingCommands, "retry")}
                  onClick={() => void handleSimpleAction("retry")}
                >
                  {isCommandTypePending(pendingCommands, "retry") ? "重试（处理中）" : "重试"}
                </Button>
              )}
              {actions.includes("redeploy") && (
                <Button
                  type="button"
                  variant="secondary"
                  disabled={submittingAction !== null || isCommandTypePending(pendingCommands, "redeploy")}
                  onClick={() => void handleSimpleAction("redeploy")}
                >
                  {isCommandTypePending(pendingCommands, "redeploy") ? "重新上线（处理中）" : "重新上线"}
                </Button>
              )}
              {actions.includes("revert_preview") && (
                <Button
                  type="button"
                  variant="secondary"
                  disabled={
                    submittingAction !== null ||
                    revertLoading ||
                    isCommandTypePending(pendingCommands, "revert_preview")
                  }
                  onClick={() => void handleStartRevertPreview()}
                >
                  {revertLoading
                    ? "生成预览中..."
                    : isCommandTypePending(pendingCommands, "revert_preview")
                      ? "撤销（处理中）"
                      : "撤销"}
                </Button>
              )}
              {actions.includes("kill") && (
                <Button
                  type="button"
                  variant="destructive"
                  disabled={submittingAction !== null || isCommandTypePending(pendingCommands, "kill")}
                  onClick={() => setConfirmKind("kill")}
                >
                  {isCommandTypePending(pendingCommands, "kill") ? "终止执行（处理中）" : "终止执行"}
                </Button>
              )}
              {actions.includes("cancel") && (
                <Button
                  type="button"
                  variant="destructive"
                  disabled={submittingAction !== null || isCommandTypePending(pendingCommands, "cancel")}
                  onClick={() => setConfirmKind("cancel")}
                >
                  {isCommandTypePending(pendingCommands, "cancel") ? "取消工单（处理中）" : "取消工单"}
                </Button>
              )}
            </div>
          </>
        )}
      </section>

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
          <span className={styles.techKey}>页面路径</span>
          <p className={styles.techVal}>{detail.page_path ?? "—"}</p>
        </div>
      </details>

      <Dialog
        open={confirmKind !== null}
        onOpenChange={(open) => {
          if (!open && submittingAction === null) setConfirmKind(null);
        }}
      >
        <DialogContent role="alertdialog">
          <DialogHeader>
            <DialogTitle>
              {confirmKind === "kill" ? "确认终止执行" : "确认取消工单"}
            </DialogTitle>
            <DialogDescription>
              {confirmKind === "kill"
                ? "终止后当前修改将停止，未完成的部分不会上线。"
                : "取消后这张工单将不再继续处理。"}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              disabled={submittingAction !== null}
              onClick={() => setConfirmKind(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={submittingAction !== null}
              onClick={() => {
                if (confirmKind) void handleSimpleAction(confirmKind);
              }}
            >
              {confirmKind === "kill" ? "确认终止" : "确认取消"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={revertDialogOpen}
        onOpenChange={(open) => {
          if (!open && submittingAction === null) setRevertDialogOpen(false);
        }}
      >
        <DialogContent role="alertdialog" data-testid="ticket-revert-dialog">
          <DialogHeader>
            <DialogTitle>确认撤销影响范围</DialogTitle>
            <DialogDescription>
              请核对以下影响范围，确认后将新建一张撤销单进行处理。
            </DialogDescription>
          </DialogHeader>
          {revertPreview?.data && (
            <div className={styles.previewGrid}>
              {revertPreview.data.already_reverted_by && (
                <div className={`${styles.banner} ${styles.bannerWarning}`}>
                  <span>该工单已被 {revertPreview.data.already_reverted_by} 撤销。</span>
                </div>
              )}
              {revertPreview.data.touches_database && (
                <div className={`${styles.banner} ${styles.bannerWarning}`}>
                  <span>涉及数据库结构变动，请谨慎确认。</span>
                </div>
              )}
              {revertPreview.data.files && revertPreview.data.files.length > 0 && (
                <div>
                  <strong>涉及文件（{revertPreview.data.files.length}）</strong>
                  <ul className={styles.previewList}>
                    {revertPreview.data.files.map((file) => (
                      <li key={file}>{file}</li>
                    ))}
                  </ul>
                </div>
              )}
              {revertPreview.data.later_overlaps && revertPreview.data.later_overlaps.length > 0 && (
                <div>
                  <strong>后续重叠改动（{revertPreview.data.later_overlaps.length}）</strong>
                  <ul className={styles.previewList}>
                    {revertPreview.data.later_overlaps.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
          {previewExpired && (
            <p className={styles.errorText} role="alert">
              撤销预览已过期，请重新预览
            </p>
          )}
          {revertError && (
            <p className={styles.errorText} role="alert">
              {revertError}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              disabled={submittingAction !== null}
              onClick={() => setRevertDialogOpen(false)}
            >
              取消
            </Button>
            {actions.includes("revert_confirm") && !previewExpired && (
              <Button
                type="button"
                variant="destructive"
                disabled={submittingAction !== null}
                onClick={() => void handleConfirmRevert()}
              >
                {submittingAction === "revert_confirm" ? "提交中..." : "确认撤销"}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </main>
  );
}
