"use client";

import { useTranslate } from "../../features/agent-chat/i18n";
import { useEffect, type RefObject } from "react";
import { ArrowUp, Loader2, MessageSquarePlus, Square } from "lucide-react";

export function AgentComposer({
  value,
  onChange,
  onSubmit,
  onStop,
  busy,
  canStop,
  disabled,
  sendDisabled,
  placeholder,
  phaseLabel,
  ariaLivePhaseLabel,
  notice,
  onRetryNotice,
  onDismissNotice,
  inputRef,
  showTicketIntent = false,
  onTicketIntent,
  ticketIntentActive = false,
  showFootnote = true,
}: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onStop: () => void;
  busy: boolean;
  canStop: boolean;
  disabled?: boolean;
  sendDisabled?: boolean;
  placeholder?: string;
  phaseLabel: string;
  ariaLivePhaseLabel?: string;
  notice: string | null;
  onRetryNotice?: () => void;
  onDismissNotice?: () => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  showTicketIntent?: boolean;
  onTicketIntent?: () => void;
  ticketIntentActive?: boolean;
  showFootnote?: boolean;
}) {
  const t = useTranslate();
  function resize(element: HTMLTextAreaElement) {
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, 168)}px`;
  }

  useEffect(() => {
    if (inputRef.current) resize(inputRef.current);
  }, [value, inputRef]);

  function handleKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter" || event.shiftKey) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (busy || disabled || sendDisabled || !value.trim()) return;
    onSubmit();
  }

  const liveText = ariaLivePhaseLabel ?? phaseLabel;

  return <div className="agent-composer-wrap">
    <div className="agent-composer">
      {notice && <div className="agent-notice" role="alert" data-testid="agent-notice">
        <span className="agent-notice-text">{notice}</span>
        {onRetryNotice && <button type="button" className="agent-notice-action" onClick={onRetryNotice} data-testid="agent-notice-retry">{t("retry")}</button>}
        {onDismissNotice && <button type="button" className="agent-notice-action" onClick={onDismissNotice} aria-label={t("dismissNotice")} data-testid="agent-notice-dismiss">{t("close")}</button>}
      </div>}

      <div className="agent-input-box" data-busy={busy ? "true" : "false"} data-testid="agent-composer-box">
        <textarea
          ref={inputRef}
          className="agent-input"
          value={value}
          rows={1}
          aria-label={t("inputLabel")}
          placeholder={placeholder ?? (showTicketIntent ? t("inputPlaceholder") : t("inputPlaceholderNoTicket"))}
          disabled={disabled}
          onChange={(event) => { onChange(event.target.value); resize(event.target); }}
          onKeyDown={handleKeyDown}
          data-testid="agent-input"
        />
        <div className="agent-input-row">
          <div className="agent-input-left">
            {showTicketIntent && onTicketIntent && (
              <button
                type="button"
                className={`agent-intent-btn${ticketIntentActive ? " agent-intent-btn-active" : ""}`}
                onClick={onTicketIntent}
                disabled={busy}
                aria-pressed={ticketIntentActive}
                title={busy ? t("busyHint") : t("ticketIntentButton")}
                data-testid="agent-tickets-new-link"
              >
                <MessageSquarePlus size={16} strokeWidth={1.6} aria-hidden="true" />
                <span>{t("ticketIntentButton")}</span>
              </button>
            )}
            <span className="agent-input-status" data-testid="agent-input-status">
              {phaseLabel ? (
                <span data-testid="business-query-phase" aria-live="polite">{phaseLabel}</span>
              ) : (
                <span className="sr-only" aria-live="polite">{liveText}</span>
              )}
              {busy && phaseLabel && <Loader2 size={12} className="spin" aria-hidden="true" />}
            </span>
          </div>
          <div className="agent-input-actions">
            {busy
              ? <button type="button" className="agent-stop" onClick={onStop} disabled={!canStop} title={canStop ? t("stop") : t("stopPending")} aria-label={t("stop")} data-testid="business-query-cancel"><Square size={12} fill="currentColor" /></button>
              : <button type="button" className="agent-send" onClick={onSubmit} disabled={disabled || sendDisabled || !value.trim()} title={t("send")} aria-label={t("send")} data-testid="business-query-submit"><ArrowUp size={18} strokeWidth={2} /></button>}
          </div>
        </div>
      </div>

      {showFootnote && <p className="agent-footnote">{t("footnote")}</p>}
    </div>
  </div>;
}
