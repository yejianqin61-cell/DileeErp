"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import { useTranslate } from "../../features/agent-chat/i18n";
import {
  formatTicketNo,
  getTicketErrorMessage,
  MODULE_FILTER_OPTIONS,
} from "../../lib/agent-tickets";
import { ApiClientError, apiPost } from "../../lib/api-client";
import type { TicketDraftTicketInfo, TicketDraftView } from "../../lib/business-query-state";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { TicketAttachmentsUploader, type TicketUploadItem } from "./ticket-attachments-uploader";
import { TicketStatusBadge } from "./ticket-status-badge";
import styles from "./agent-ticket-draft-card.module.css";

type DraftEditState = {
  title: string;
  goal: string;
  acceptance: string[];
  openQuestions: string[];
  module: string;
  pagePath: string;
  financeRelated: boolean;
};

type SubmitFromDraftResponse = {
  id: string;
  ticket_no: string | null;
  display_status: string;
  already_submitted?: boolean;
};

type StoredDraftState = {
  base: DraftEditState;
  edit: DraftEditState;
};

const STORAGE_PREFIX = "dilee:ticket-draft:";

function storageKey(runId: string): string {
  return `${STORAGE_PREFIX}${runId}`;
}

function initialEditState(draft: TicketDraftView): DraftEditState {
  return {
    title: draft.title,
    goal: draft.goal,
    acceptance: draft.acceptance.length > 0 ? draft.acceptance.slice(0, 5) : [""],
    openQuestions: draft.open_questions.slice(0, 5),
    module: draft.module ?? "",
    pagePath: draft.page_path ?? "",
    financeRelated: draft.finance_related,
  };
}

function isSameDraftState(a: Partial<DraftEditState> | undefined, b: DraftEditState): boolean {
  if (!a) return false;
  if (
    a.title !== b.title ||
    a.goal !== b.goal ||
    (a.module ?? "") !== b.module ||
    (a.pagePath ?? "") !== b.pagePath ||
    Boolean(a.financeRelated) !== b.financeRelated
  ) {
    return false;
  }
  const aAcc = Array.isArray(a.acceptance) ? a.acceptance : [];
  if (aAcc.length !== b.acceptance.length || aAcc.some((item, i) => item !== b.acceptance[i])) {
    return false;
  }
  const aQ = Array.isArray(a.openQuestions) ? a.openQuestions : [];
  if (aQ.length !== b.openQuestions.length || aQ.some((item, i) => item !== b.openQuestions[i])) {
    return false;
  }
  return true;
}

function loadEditState(runId: string, draft: TicketDraftView): DraftEditState | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(storageKey(runId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredDraftState>;
    const expectedBase = initialEditState(draft);
    if (!parsed.base || !isSameDraftState(parsed.base, expectedBase)) {
      window.sessionStorage.removeItem(storageKey(runId));
      return null;
    }
    const edit = parsed.edit;
    if (
      !edit ||
      typeof edit.title !== "string" ||
      typeof edit.goal !== "string" ||
      !Array.isArray(edit.acceptance)
    ) {
      return null;
    }
    return {
      title: edit.title,
      goal: edit.goal,
      acceptance: edit.acceptance.filter((item): item is string => typeof item === "string"),
      openQuestions: Array.isArray(edit.openQuestions)
        ? edit.openQuestions.filter((item): item is string => typeof item === "string")
        : [],
      module: typeof edit.module === "string" ? edit.module : "",
      pagePath: typeof edit.pagePath === "string" ? edit.pagePath : "",
      financeRelated: Boolean(edit.financeRelated),
    };
  } catch {
    return null;
  }
}

function saveEditState(runId: string, draft: TicketDraftView, edit: DraftEditState): void {
  if (typeof window === "undefined") return;
  try {
    const payload: StoredDraftState = { base: initialEditState(draft), edit };
    window.sessionStorage.setItem(storageKey(runId), JSON.stringify(payload));
  } catch {
    return;
  }
}

function clearEditState(runId: string): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(storageKey(runId));
  } catch {
    return;
  }
}

export function AgentTicketDraftCard({
  runId,
  draft,
  contextRunIds,
  superseded,
  hasNewerDraftInBranch = false,
  turnStreaming,
  liveTicket,
  onSubmitted,
}: {
  runId: string;
  draft: TicketDraftView;
  contextRunIds: string[];
  superseded: boolean;
  hasNewerDraftInBranch?: boolean;
  turnStreaming: boolean;
  liveTicket?: { ticket_no: string | null; display_status: string } | null;
  onSubmitted?: (runId: string, ticket: TicketDraftTicketInfo) => void;
}) {
  const t = useTranslate();
  const [localStatus, setLocalStatus] = useState<"open" | "submitted" | "superseded" | "unknown">(
    draft.status,
  );
  const [localTicket, setLocalTicket] = useState<TicketDraftTicketInfo | null>(draft.ticket);
  const [edit, setEdit] = useState<DraftEditState>(() => loadEditState(runId, draft) ?? initialEditState(draft));
  const [uploads, setUploads] = useState<TicketUploadItem[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [supersededNotice, setSupersededNotice] = useState("");
  const [financeUncheckWarning, setFinanceUncheckWarning] = useState(false);
  const submitLockRef = useRef(false);
  const mountedRef = useRef(true);

  const effectiveStatus =
    localStatus === "submitted"
      ? "submitted"
      : superseded || draft.status === "superseded" || localStatus === "superseded"
        ? "superseded"
        : draft.status === "unknown"
          ? "unknown"
          : localStatus;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (draft.status === "submitted" && draft.ticket) {
      setLocalStatus("submitted");
      setLocalTicket(draft.ticket);
      clearEditState(runId);
    } else if (draft.status === "superseded" || superseded) {
      clearEditState(runId);
    }
  }, [draft.status, draft.ticket, runId, superseded]);

  useEffect(() => {
    if (effectiveStatus !== "open") return;
    saveEditState(runId, draft, edit);
  }, [draft, edit, effectiveStatus, runId]);

  const activeTicket = localTicket ?? draft.ticket;
  const displayTicketNo = liveTicket ? liveTicket.ticket_no : activeTicket?.ticket_no ?? null;
  const displayStatus = liveTicket
    ? liveTicket.display_status
    : activeTicket?.display_status ?? "unknown";

  if (effectiveStatus === "superseded") {
    return (
      <div className={styles.superseded} data-testid="ticket-draft-superseded">
        {supersededNotice || t("draftSupersededLine")}
      </div>
    );
  }

  if (effectiveStatus === "submitted" && activeTicket) {
    return (
      <section className={styles.card} data-testid="ticket-draft-submitted">
        <div className={styles.header}>
          <h3 className={styles.heading}>{t("draftSubmitted")}</h3>
          <div className={styles.submittedMeta}>
            <span className={styles.ticketNo} data-testid="ticket-draft-ticket-no">
              {formatTicketNo(displayTicketNo)}
            </span>
            <TicketStatusBadge status={displayStatus} />
          </div>
        </div>
        <div className={styles.field}>
          <p className={styles.readonlyValue} data-testid="ticket-draft-submitted-title">
            {activeTicket.title || edit.title || draft.title}
          </p>
        </div>
        <div className={styles.footer}>
          <Button asChild size="sm" variant="secondary" data-testid="ticket-draft-view-link">
            <Link href={`/agent/tickets/${encodeURIComponent(activeTicket.id)}`} style={{ textDecoration: "none" }}>
              {t("draftViewTicket")}
            </Link>
          </Button>
        </div>
      </section>
    );
  }

  const isUnknown = effectiveStatus === "unknown";
  const uploading = uploads.some((item) => item.status === "uploading");
  const uploadedIds = uploads
    .filter((item) => item.status === "uploaded" && item.attachmentId)
    .map((item) => item.attachmentId as string);
  const disabled = submitting || isUnknown || turnStreaming;

  async function handleConfirm() {
    if (submitLockRef.current || submitting || uploading || isUnknown || turnStreaming) return;
    const title = edit.title.trim();
    const goal = edit.goal.trim();
    const acceptance = edit.acceptance.map((item) => item.trim()).filter((item) => item.length > 0);
    const openQuestions = edit.openQuestions
      .map((item) => item.trim())
      .filter((item) => item.length > 0);

    if (!title) {
      setError(t("draftTitleRequired"));
      return;
    }
    if (!goal) {
      setError(t("draftGoalRequired"));
      return;
    }
    if (acceptance.length < 1 || acceptance.length > 5) {
      setError(t("draftAcceptanceRequired"));
      return;
    }

    submitLockRef.current = true;
    setSubmitting(true);
    setError("");
    try {
      const response = await apiPost<SubmitFromDraftResponse>("/business-query/tickets/from-draft", {
        run_id: runId,
        title,
        goal,
        acceptance,
        open_questions: openQuestions,
        ...(edit.module ? { module: edit.module } : {}),
        ...(edit.pagePath.trim() ? { page_path: edit.pagePath.trim() } : {}),
        finance_related: edit.financeRelated,
        ...(uploadedIds.length > 0 ? { attachment_ids: uploadedIds } : {}),
        context_run_ids: contextRunIds.filter((id) => id !== "pending"),
      });
      if (!mountedRef.current) return;
      const ticket: TicketDraftTicketInfo = {
        id: response.data.id,
        ticket_no: response.data.ticket_no ?? null,
        title,
        display_status: response.data.display_status ?? "queued",
      };
      clearEditState(runId);
      setLocalTicket(ticket);
      setLocalStatus("submitted");
      onSubmitted?.(runId, ticket);
    } catch (cause) {
      if (!mountedRef.current) return;
      if (cause instanceof ApiClientError && cause.code === "DRAFT_SUPERSEDED") {
        clearEditState(runId);
        const notice = hasNewerDraftInBranch ? t("draftSupersededError") : t("draftSupersededRefresh");
        setSupersededNotice(notice);
        setLocalStatus("superseded");
        setError(notice);
      } else if (cause instanceof ApiClientError) {
        setError(getTicketErrorMessage(cause, cause.message || t("draftSubmitFailed")));
      } else {
        setError(t("draftSubmitFailed"));
      }
    } finally {
      submitLockRef.current = false;
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  }

  return (
    <section className={styles.card} data-testid="ticket-draft-card">
      <div className={styles.header}>
        <h3 className={styles.heading}>{t("draftHeading")}</h3>
      </div>

      {isUnknown && (
        <div className={styles.banner} role="status" data-testid="ticket-draft-unknown">
          {t("draftUnknownNotice")}
        </div>
      )}

      <div className={styles.field}>
        <label htmlFor={`draft-title-${runId}`} className={styles.label}>
          {t("draftTitleLabel")}
        </label>
        <Input
          id={`draft-title-${runId}`}
          maxLength={60}
          value={edit.title}
          disabled={submitting || isUnknown}
          onChange={(event) => setEdit((prev) => ({ ...prev, title: event.target.value }))}
          data-testid="ticket-draft-title"
        />
      </div>

      <div className={styles.field}>
        <label htmlFor={`draft-goal-${runId}`} className={styles.label}>
          {t("draftGoalLabel")}
        </label>
        <Textarea
          id={`draft-goal-${runId}`}
          rows={3}
          maxLength={3000}
          value={edit.goal}
          disabled={submitting || isUnknown}
          onChange={(event) => setEdit((prev) => ({ ...prev, goal: event.target.value }))}
          data-testid="ticket-draft-goal"
        />
      </div>

      <div className={styles.field}>
        <span className={styles.label}>{t("draftAcceptanceLabel")}</span>
        <div className={styles.acceptanceList}>
          {edit.acceptance.map((item, idx) => (
            <div key={idx} className={styles.acceptanceRow}>
              <Input
                maxLength={200}
                value={item}
                aria-label={`${t("draftAcceptanceItem")} ${idx + 1}`}
                disabled={submitting || isUnknown}
                onChange={(event) =>
                  setEdit((prev) => ({
                    ...prev,
                    acceptance: prev.acceptance.map((entry, i) =>
                      i === idx ? event.target.value : entry,
                    ),
                  }))
                }
                data-testid={`ticket-draft-acceptance-${idx}`}
              />
              {edit.acceptance.length > 1 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  disabled={submitting || isUnknown}
                  aria-label={`${t("draftRemoveAcceptance")} ${idx + 1}`}
                  onClick={() =>
                    setEdit((prev) => ({
                      ...prev,
                      acceptance: prev.acceptance.filter((_, i) => i !== idx),
                    }))
                  }
                  data-testid={`ticket-draft-remove-acceptance-${idx}`}
                >
                  <X size={14} aria-hidden="true" />
                </Button>
              )}
            </div>
          ))}
          {edit.acceptance.length < 5 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={submitting || isUnknown}
              onClick={() =>
                setEdit((prev) => ({
                  ...prev,
                  acceptance: [...prev.acceptance, ""],
                }))
              }
              data-testid="ticket-draft-add-acceptance"
            >
              <Plus size={13} aria-hidden="true" />
              <span>{t("draftAddAcceptance")}</span>
            </Button>
          )}
        </div>
      </div>

      {edit.openQuestions.length > 0 && (
        <div className={styles.field}>
          <span className={styles.label}>{t("draftOpenQuestionsLabel")}</span>
          <div className={styles.acceptanceList}>
            {edit.openQuestions.map((item, idx) => (
              <Input
                key={idx}
                maxLength={200}
                value={item}
                aria-label={`${t("draftOpenQuestionsLabel")} ${idx + 1}`}
                disabled={submitting || isUnknown}
                onChange={(event) =>
                  setEdit((prev) => ({
                    ...prev,
                    openQuestions: prev.openQuestions.map((entry, i) =>
                      i === idx ? event.target.value : entry,
                    ),
                  }))
                }
              />
            ))}
          </div>
        </div>
      )}

      <div className={styles.fieldGrid}>
        <div className={styles.field}>
          <label htmlFor={`draft-module-${runId}`} className={styles.label}>
            {t("draftModuleLabel")}
          </label>
          <select
            id={`draft-module-${runId}`}
            className={styles.select}
            value={edit.module}
            disabled={submitting || isUnknown}
            onChange={(event) => setEdit((prev) => ({ ...prev, module: event.target.value }))}
            data-testid="ticket-draft-module"
          >
            <option value="">{t("draftModuleUnset")}</option>
            {MODULE_FILTER_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <div className={styles.field}>
          <label htmlFor={`draft-page-path-${runId}`} className={styles.label}>
            {t("draftPagePathLabel")}
          </label>
          <Input
            id={`draft-page-path-${runId}`}
            maxLength={300}
            value={edit.pagePath}
            disabled={submitting || isUnknown}
            onChange={(event) => setEdit((prev) => ({ ...prev, pagePath: event.target.value }))}
            data-testid="ticket-draft-page-path"
          />
        </div>
      </div>

      <label className={styles.checkboxRow}>
        <input
          type="checkbox"
          checked={edit.financeRelated}
          disabled={submitting || isUnknown}
          onChange={(event) => {
            const checked = event.target.checked;
            setFinanceUncheckWarning(draft.finance_related && !checked);
            setEdit((prev) => ({ ...prev, financeRelated: checked }));
          }}
          data-testid="ticket-draft-finance"
        />
        <span>{t("draftFinanceLabel")}</span>
      </label>

      {financeUncheckWarning && (
        <div className={styles.banner} role="status" data-testid="ticket-draft-finance-warning">
          {t("draftFinanceUncheckWarning")}
        </div>
      )}

      <div className={styles.field}>
        <span className={styles.label}>{t("draftAttachmentsLabel")}</span>
        <TicketAttachmentsUploader
          items={uploads}
          onChange={setUploads}
          disabled={submitting || isUnknown}
          inputTestId={`ticket-draft-attachment-${runId}`}
        />
      </div>

      {draft.original_text && (
        <details className={styles.details} data-testid="ticket-draft-original">
          <summary className={styles.detailsSummary}>{t("draftOriginalLabel")}</summary>
          <p className={styles.originalText}>{draft.original_text}</p>
        </details>
      )}

      {draft.similar.length > 0 && (
        <div className={styles.field} data-testid="ticket-draft-similar">
          <span className={styles.label}>{t("draftSimilarLabel")}</span>
          <ul className={styles.similarList}>
            {draft.similar.map((item) => (
              <li key={item.ticket_id}>
                <a
                  href={`/agent/tickets/${encodeURIComponent(item.ticket_id)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={styles.similarLink}
                >
                  {formatTicketNo(item.ticket_no)} · {item.title}
                </a>{" "}
                <TicketStatusBadge status={item.display_status} />
              </li>
            ))}
          </ul>
        </div>
      )}

      {error && (
        <p className={styles.errorText} role="alert" data-testid="ticket-draft-error">
          {error}
        </p>
      )}

      <div className={styles.footer}>
        <Button
          type="button"
          size="sm"
          disabled={disabled || uploading}
          onClick={() => void handleConfirm()}
          data-testid="ticket-draft-submit"
        >
          {submitting
            ? t("draftSubmitting")
            : uploading
              ? t("draftUploading")
              : t("draftConfirm")}
        </Button>
        <p className={styles.hint}>{t("draftConfirmHint")}</p>
      </div>
    </section>
  );
}
