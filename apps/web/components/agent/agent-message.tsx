"use client";

import { useTranslate } from "../../features/agent-chat/i18n";
import { memo, useEffect, useState } from "react";
import { AlertTriangle, Check, ChevronLeft, ChevronRight, Copy, Pencil, RotateCcw } from "lucide-react";
import type { MessageVersions } from "../../features/agent-chat/chat/branches";
import type { AgentTurn } from "../../lib/agent-chat";
import { canRetryTurn } from "../../lib/agent-chat";
import { copyText } from "../../lib/clipboard";
import { Button } from "../ui/button";
import type { TicketDraftTicketInfo } from "../../lib/business-query-state";
import { AgentMarkdown } from "./agent-markdown";
import { AgentSources } from "./agent-sources";
import { AgentTicketDraftCard } from "./agent-ticket-draft-card";
import { AgentToolSteps } from "./agent-tool-steps";
import { normalizeToolStatus } from "../../lib/agent-tool-labels";
import styles from "./agent-message.module.css";

/** 用户消息：右侧浅色圆角气泡。 */
export function AgentUserMessage({ text, versions, disabled, onEdit, onSelectVersion }: {
  text: string;
  versions?: MessageVersions;
  disabled?: boolean;
  onEdit?: (question: string) => void;
  onSelectVersion?: (runId: string) => void;
}) {
  const t = useTranslate();
  const [draft, setDraft] = useState<string | null>(null);
  return <div className="agent-msg agent-msg-user" data-testid="agent-message-user">
    {draft === null
      ? <div className={styles.message}>
        <div className="agent-bubble-user" data-testid="agent-question">{text}</div>
        <div className={styles.actions}>
          {versions && versions.ids.length > 1 && <span className={styles.versions}>
            <Button variant="ghost" size="icon" aria-label={t("previousVersion")} disabled={disabled || versions.index <= 0} onClick={() => onSelectVersion?.(versions.ids[versions.index - 1])}><ChevronLeft size={13} /></Button>
            <span>{versions.index + 1}/{versions.ids.length}</span>
            <Button variant="ghost" size="icon" aria-label={t("nextVersion")} disabled={disabled || versions.index >= versions.ids.length - 1} onClick={() => onSelectVersion?.(versions.ids[versions.index + 1])}><ChevronRight size={13} /></Button>
          </span>}
          {onEdit && <Button variant="ghost" size="icon" title={t("edit")} aria-label={t("edit")} disabled={disabled} onClick={() => setDraft(text)}><Pencil size={13} /></Button>}
        </div>
      </div>
      : <div className={styles.editor}>
        <textarea className="ui-textarea" aria-label={t("editQuestion")} autoFocus value={draft} onChange={(event) => setDraft(event.target.value)} />
        <div className={styles.actions}>
          <Button variant="secondary" size="sm" onClick={() => setDraft(null)}>{t("cancel")}</Button>
          <Button size="sm" disabled={disabled || !draft.trim()} onClick={() => { onEdit?.(draft.trim()); setDraft(null); }}>{t("resend")}</Button>
        </div>
      </div>}
  </div>;
}

/**
 * AI 消息：左侧无背景正文（Markdown）+ 执行步骤 + 来源 + 复制/重试。
 *
 * memo 的意义：长对话里历史消息对象在流式期间引用不变，
 * 只有正在生成的那一条会重渲染 —— 否则每来一个 delta，整段历史都要重新解析 Markdown。
 *
 * 扩展位（为将来的结构化结果预留，当前渲染顺序 = 步骤 → 正文 → 来源 → 动作）：
 *   后端目前 completed 事件只给 `answer` 文本（订单/库存明细是模型写进 Markdown 表格的），
 *   所以这里没有「结构化结果卡」组件可挂。等后端在消息里下发结构化 payload 时，
 *   在正文与来源之间插入一个 `AgentStructuredResult` 即可，页面与线程都不用改。
 */
export const AgentAssistantMessage = memo(function AgentAssistantMessage({
  turn,
  onRetry,
  ticketEnabled = false,
  draftSuperseded = false,
  draftHasNewerInBranch = false,
  draftContextRunIds = [],
  draftLiveTicket = null,
  onDraftSubmitted,
}: {
  turn: AgentTurn;
  onRetry?: (question: string) => void;
  ticketEnabled?: boolean;
  draftSuperseded?: boolean;
  draftHasNewerInBranch?: boolean;
  draftContextRunIds?: string[];
  draftLiveTicket?: { ticket_no: string | null; display_status: string } | null;
  onDraftSubmitted?: (runId: string, ticket: TicketDraftTicketInfo) => void;
}) {
  const t = useTranslate();
  const streaming = turn.status === "streaming";
  const retryable = Boolean(onRetry) && canRetryTurn(turn);
  const isAskTurn = turn.toolSteps.some((step) => step.tool === "ticket_intake" && step.operation === "ask" && (step.status === "completed" || step.status === "success"));
  const hasRunningStep = turn.toolSteps.some((step) => normalizeToolStatus(step.status) === "running");
  return <div className="agent-msg agent-msg-assistant" data-testid="agent-message-assistant">
    <div className="agent-answer">
      <AgentToolSteps steps={turn.toolSteps} />

      {streaming && !turn.answer && !hasRunningStep && <p className="agent-answer-note" data-testid="agent-answer-pending">{t("answerPending")}</p>}

      {turn.answer && <div data-testid="business-query-answer">
        <AgentMarkdown text={turn.answer} caret={streaming} askCard={isAskTurn} />
      </div>}

      {turn.status === "error" && <p className="agent-answer-error" data-testid="business-query-error" role="alert">
        <AlertTriangle size={13} aria-hidden="true" />{`${t("answerIncomplete", { message: turn.error?.message ?? t("runIncomplete") })}${turn.error?.code ? t("errorCode", { code: turn.error.code }) : ""}`}
      </p>}

      {turn.status === "cancelled" && <p className="agent-answer-note" data-testid="agent-answer-cancelled">
        {turn.answer ? t("stoppedWithText") : t("stoppedEmpty")}
      </p>}

      <AgentSources sources={turn.sources} />

      {ticketEnabled && turn.ticketDraft && (
        <AgentTicketDraftCard
          runId={turn.runId}
          draft={turn.ticketDraft}
          contextRunIds={draftContextRunIds}
          superseded={draftSuperseded}
          hasNewerDraftInBranch={draftHasNewerInBranch}
          turnStreaming={streaming}
          liveTicket={draftLiveTicket}
          onSubmitted={onDraftSubmitted}
        />
      )}

      <div className={`agent-answer-actions${turn.status === "error" ? " agent-answer-actions-always" : ""}`}>
        {turn.answer && <CopyButton text={turn.answer} />}
        {retryable && <Button variant="ghost" size="sm" onClick={() => onRetry?.(turn.question)} title={t("retryHint")} data-testid="agent-retry"><RotateCcw size={12} />{t("retry")}</Button>}
      </div>
    </div>
  </div>;
});

function CopyButton({ text }: { text: string }) {
  const t = useTranslate();
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  // 2 秒后回到「复制」：状态提示只在点完的一瞬间有意义。
  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(timer);
  }, [state]);
  return <Button variant="ghost" size="sm" title={t("copyHint")} onClick={() => { void copyText(text).then((copied) => setState(copied ? "copied" : "failed")); }} data-testid="agent-copy">
    {state === "copied" ? <Check size={12} /> : <Copy size={12} />}
    {state === "copied" ? t("copied") : state === "failed" ? t("copyFailed") : t("copy")}
  </Button>;
}
