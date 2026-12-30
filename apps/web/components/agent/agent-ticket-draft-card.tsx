"use client";

import Link from "next/link";
import { useContext, useEffect, useRef, useState } from "react";
import { Check, CircleDollarSign, Link2, Paperclip, Plus, Store, X } from "lucide-react";
import { useTranslate } from "../../features/agent-chat/i18n";
import { AgentSettingsContext } from "../../features/agent-chat/settings/settings";
import themeStyles from "../../features/agent-chat/settings/theme.module.css";
import {
  formatTicketNo,
  getTicketErrorMessage,
  MODULE_FILTER_OPTIONS,
} from "../../lib/agent-tickets";
import { ApiClientError, apiPost } from "../../lib/api-client";
import type { TicketDraftTicketInfo, TicketDraftView } from "../../lib/business-query-state";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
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
const MODULE_NONE = "__none__";

const MODULE_LABEL_KEY = {
  sales: "draftModuleSales",
  procurement: "draftModuleProcurement",
  production: "draftModuleProduction",
  warehouse: "draftModuleWarehouse",
  finance: "draftModuleFinance",
  hr: "draftModuleHr",
  qc: "draftModuleQc",
  home: "draftModuleHome",
  reports: "draftModuleReports",
  other: "draftModuleOther",
} as const;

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
  const { theme } = useContext(AgentSettingsContext);
  const [localStatus, setLocalStatus] = useState<"open" | "submitted" | "superseded" | "unknown">(
    draft.status,
  );
  const [localTicket, setLocalTicket] = useState<TicketDraftTicketInfo | null>(draft.ticket);
  const [edit, setEdit] = useState<DraftEditState>(() => loadEditState(runId, draft) ?? initialEditState(draft));
  const [isEditing, setIsEditing] = useState(false);
  const [uploads, setUploads] = useState<TicketUploadItem[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [supersededNotice, setSupersededNotice] = useState("");
  const financeUncheckWarning = draft.finance_related && !edit.financeRelated;
  const submitLockRef = useRef(false);
  const mountedRef = useRef(true);
  const editSnapshotRef = useRef<DraftEditState | null>(null);
  const attachInputRef = useRef<HTMLInputElement | null>(null);
  const cardRef = useRef<HTMLElement | null>(null);
  const pendingFocusRef = useRef<"title" | "goal" | "acceptance" | null>(null);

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

  function focusFieldByName(field: "title" | "goal" | "acceptance") {
    const selector =
      field === "title"
        ? '[data-testid="ticket-draft-title"]'
        : field === "goal"
          ? '[data-testid="ticket-draft-goal"]'
          : '[data-testid="ticket-draft-acceptance-0"]';
    cardRef.current?.querySelector<HTMLElement>(selector)?.focus();
  }

  useEffect(() => {
    if (!isEditing || !pendingFocusRef.current) return;
    const target = pendingFocusRef.current;
    pendingFocusRef.current = null;
    focusFieldByName(target);
  }, [isEditing]);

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
      <section className={styles.submittedRow} data-testid="ticket-draft-submitted">
        <span className={styles.submittedLabel}>{t("draftSubmitted")}</span>
        <p className={styles.submittedTitle} data-testid="ticket-draft-submitted-title">
          {activeTicket.title || edit.title || draft.title}
        </p>
        <span className={styles.ticketNo} data-testid="ticket-draft-ticket-no">
          {formatTicketNo(displayTicketNo)}
        </span>
        <TicketStatusBadge status={displayStatus} />
        <Link
          href={`/agent/tickets/${encodeURIComponent(activeTicket.id)}`}
          className={styles.btnSecondary}
          data-testid="ticket-draft-view-link"
          style={{ textDecoration: "none" }}
        >
          {t("draftViewTicket")}
        </Link>
      </section>
    );
  }

  const isUnknown = effectiveStatus === "unknown";
  const uploading = uploads.some((item) => item.status === "uploading");
  const failedUploadCount = uploads.filter((item) => item.status === "failed").length;
  const uploadedIds = uploads
    .filter((item) => item.status === "uploaded" && item.attachmentId)
    .map((item) => item.attachmentId as string);
  const disabled = submitting || isUnknown || turnStreaming;
  const attachmentDisabled = submitting || isUnknown;
  const tipId = `ticket-draft-attach-tip-${runId}`;

  const moduleLabel =
    edit.module && edit.module in MODULE_LABEL_KEY
      ? t(MODULE_LABEL_KEY[edit.module as keyof typeof MODULE_LABEL_KEY])
      : "";
  const visibleAcceptance = edit.acceptance.map((item) => item.trim()).filter((item) => item.length > 0);
  const visibleOpenQuestions = edit.openQuestions.map((item) => item.trim()).filter((item) => item.length > 0);

  function enterEditMode() {
    editSnapshotRef.current = {
      ...edit,
      acceptance: [...edit.acceptance],
      openQuestions: [...edit.openQuestions],
    };
    setError("");
    setIsEditing(true);
  }

  function focusInvalidField(field: "title" | "goal" | "acceptance") {
    if (isEditing) {
      focusFieldByName(field);
    } else {
      pendingFocusRef.current = field;
      setIsEditing(true);
    }
  }

  function validateDraftEdit(): {
    title: string;
    goal: string;
    acceptance: string[];
    openQuestions: string[];
  } | null {
    const title = edit.title.trim();
    const goal = edit.goal.trim();
    const acceptance = edit.acceptance.map((item) => item.trim()).filter((item) => item.length > 0);
    const openQuestions = edit.openQuestions
      .map((item) => item.trim())
      .filter((item) => item.length > 0);

    if (!title) {
      setError(t("draftTitleRequired"));
      focusInvalidField("title");
      return null;
    }
    if (!goal) {
      setError(t("draftGoalRequired"));
      focusInvalidField("goal");
      return null;
    }
    if (acceptance.length < 1 || acceptance.length > 5) {
      setError(t("draftAcceptanceRequired"));
      focusInvalidField("acceptance");
      return null;
    }
    return { title, goal, acceptance, openQuestions };
  }

  function handleDoneEdit() {
    if (!validateDraftEdit()) return;
    editSnapshotRef.current = null;
    setError("");
    setIsEditing(false);
  }

  function handleCancelEdit() {
    if (editSnapshotRef.current) {
      setEdit(editSnapshotRef.current);
    }
    editSnapshotRef.current = null;
    setError("");
    setIsEditing(false);
  }

  async function handleConfirm() {
    if (submitLockRef.current || submitting || uploading || isUnknown || turnStreaming) return;
    const validated = validateDraftEdit();
    if (!validated) return;
    const { title, goal, acceptance, openQuestions } = validated;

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
    <div className={styles.wrapper}>
      <section ref={cardRef} className={styles.card} data-testid="ticket-draft-card">
        {isEditing ? (
          <div className={styles.formBody}>
            <p className={styles.eyebrow}>{t("draftHeading")}</p>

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
                    className={styles.addAcceptanceBtn}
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
                <Select
                  value={edit.module || MODULE_NONE}
                  disabled={submitting || isUnknown}
                  onValueChange={(value) =>
                    setEdit((prev) => ({ ...prev, module: value === MODULE_NONE ? "" : value }))
                  }
                >
                  <SelectTrigger
                    id={`draft-module-${runId}`}
                    className={styles.selectTrigger}
                    aria-label={t("draftModuleLabel")}
                    data-testid="ticket-draft-module"
                  >
                    <SelectValue placeholder={t("draftModuleUnset")} />
                  </SelectTrigger>
                  <SelectContent
                    className={cn(themeStyles.root, styles.selectContent)}
                    data-agent-theme={theme}
                  >
                    <SelectItem value={MODULE_NONE}>{t("draftModuleUnset")}</SelectItem>
                    {MODULE_FILTER_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {t(MODULE_LABEL_KEY[option.value])}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className={styles.field}>
                <label htmlFor={`draft-page-path-${runId}`} className={styles.label}>
                  {t("draftPagePathLabel")}
                </label>
                <Input
                  id={`draft-page-path-${runId}`}
                  className={styles.pagePathInput}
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

            <div className={styles.attachmentsArea}>
              <TicketAttachmentsUploader
                items={uploads}
                onChange={setUploads}
                disabled={attachmentDisabled}
                inputTestId={`ticket-draft-attachment-${runId}`}
                compact
                hideTrigger
                externalInputRef={attachInputRef}
                labels={{
                  add: t("draftAddAttachment"),
                  uploadAria: t("draftAddAttachment"),
                  tip: t("draftAttachmentTip"),
                  uploading: t("draftUploadingShort"),
                  uploaded: t("draftUploadedShort"),
                  failed: t("draftUploadFailedShort"),
                  retry: t("draftRetry"),
                  remove: t("draftRemove"),
                }}
              />
            </div>

            {draft.original_text && (
              <details className={styles.details} data-testid="ticket-draft-original">
                <summary className={styles.detailsSummary}>{t("draftOriginalLabel")}</summary>
                <p className={styles.originalText}>{draft.original_text}</p>
              </details>
            )}

            {draft.similar.length > 0 && (
              <div className={styles.extraSection} data-testid="ticket-draft-similar">
                <span className={styles.extraLabel}>{t("draftSimilarLabel")}</span>
                <ul className={styles.similarList}>
                  {draft.similar.map((item) => (
                    <li key={item.ticket_id} className={styles.similarItem}>
                      <a
                        href={`/agent/tickets/${encodeURIComponent(item.ticket_id)}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={styles.similarLink}
                      >
                        {formatTicketNo(item.ticket_no)} · {item.title}
                      </a>
                      <TicketStatusBadge status={item.display_status} />
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ) : (
          <div className={styles.body}>
            <p className={styles.eyebrow}>{t("draftHeading")}</p>
            <h3 className={styles.title}>{edit.title || draft.title}</h3>
            <p className={styles.goal}>{edit.goal || draft.goal}</p>

            {isUnknown && (
              <div className={styles.banner} role="status" data-testid="ticket-draft-unknown">
                {t("draftUnknownNotice")}
              </div>
            )}

            {visibleAcceptance.length > 0 && (
              <>
                <p className={styles.sectionLabel}>{t("draftDoneWhenLabel")}</p>
                <ul className={styles.checklist}>
                  {visibleAcceptance.map((item, idx) => (
                    <li key={idx} className={styles.checkItem}>
                      <Check size={16} strokeWidth={2} className={styles.checkIcon} aria-hidden="true" />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}

            <div className={styles.metaRow}>
              {moduleLabel && (
                <span className={styles.metaItem}>
                  <Store size={14} strokeWidth={1.6} className={styles.metaIcon} aria-hidden="true" />
                  <span>{moduleLabel}</span>
                </span>
              )}
              {edit.pagePath.trim() && (
                <span className={styles.metaItem}>
                  <Link2 size={14} strokeWidth={1.6} className={styles.metaIcon} aria-hidden="true" />
                  <span>{edit.pagePath.trim()}</span>
                </span>
              )}
              <span className={styles.metaItem}>
                <CircleDollarSign size={14} strokeWidth={1.6} className={styles.metaIcon} aria-hidden="true" />
                <span>{edit.financeRelated ? t("draftFinanceLabel") : t("draftFinanceNo")}</span>
              </span>
            </div>

            {financeUncheckWarning && (
              <div className={styles.banner} role="status" data-testid="ticket-draft-finance-warning">
                {t("draftFinanceUncheckSummaryWarning")}
              </div>
            )}

            {visibleOpenQuestions.length > 0 && (
              <div className={styles.extraSection} data-testid="ticket-draft-open-questions">
                <span className={styles.extraLabel}>{t("draftOpenQuestionsLabel")}</span>
                <ul className={styles.questionList}>
                  {visibleOpenQuestions.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              </div>
            )}

            {draft.similar.length > 0 && (
              <div className={styles.extraSection} data-testid="ticket-draft-similar">
                <span className={styles.extraLabel}>{t("draftSimilarLabel")}</span>
                <ul className={styles.similarList}>
                  {draft.similar.map((item) => (
                    <li key={item.ticket_id} className={styles.similarItem}>
                      <a
                        href={`/agent/tickets/${encodeURIComponent(item.ticket_id)}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={styles.similarLink}
                      >
                        {formatTicketNo(item.ticket_no)} · {item.title}
                      </a>
                      <TicketStatusBadge status={item.display_status} />
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className={styles.attachmentsArea}>
              <TicketAttachmentsUploader
                items={uploads}
                onChange={setUploads}
                disabled={attachmentDisabled}
                inputTestId={`ticket-draft-attachment-${runId}`}
                compact
                hideTrigger
                externalInputRef={attachInputRef}
                labels={{
                  add: t("draftAddAttachment"),
                  uploadAria: t("draftAddAttachment"),
                  tip: t("draftAttachmentTip"),
                  uploading: t("draftUploadingShort"),
                  uploaded: t("draftUploadedShort"),
                  failed: t("draftUploadFailedShort"),
                  retry: t("draftRetry"),
                  remove: t("draftRemove"),
                }}
              />
            </div>

            {draft.original_text && (
              <details className={styles.details} data-testid="ticket-draft-original">
                <summary className={styles.detailsSummary}>{t("draftOriginalLabel")}</summary>
                <p className={styles.originalText}>{draft.original_text}</p>
              </details>
            )}
          </div>
        )}

        {failedUploadCount > 0 && (
          <p className={styles.errorText} role="status" data-testid="ticket-draft-failed-attachments">
            {t("draftFailedAttachmentsHint", { count: failedUploadCount })}
          </p>
        )}

        {error && (
          <p className={styles.errorText} role="alert" data-testid="ticket-draft-error">
            {error}
          </p>
        )}

        <div className={styles.bar} data-testid="ticket-draft-bar">
          <button
            type="button"
            className={styles.attachTrigger}
            disabled={attachmentDisabled}
            title={t("draftAttachmentTip")}
            aria-describedby={tipId}
            onClick={() => attachInputRef.current?.click()}
          >
            <Paperclip size={15} strokeWidth={1.6} aria-hidden="true" />
            <span>{t("draftAddAttachment")}</span>
          </button>
          <span id={tipId} className="sr-only">
            {t("draftAttachmentTip")}
          </span>
          <span className={styles.spacer} />
          <div className={styles.barActions}>
            {isEditing ? (
              <>
                <button
                  type="button"
                  className={styles.btnSecondary}
                  disabled={submitting}
                  onClick={handleCancelEdit}
                  data-testid="ticket-draft-cancel-edit"
                >
                  {t("draftCancelEdit")}
                </button>
                <button
                  type="button"
                  className={styles.btnSecondary}
                  disabled={submitting}
                  onClick={handleDoneEdit}
                  data-testid="ticket-draft-done-edit"
                >
                  {t("draftDoneEdit")}
                </button>
              </>
            ) : (
              <button
                type="button"
                className={styles.btnSecondary}
                disabled={submitting || isUnknown}
                onClick={enterEditMode}
                data-testid="ticket-draft-edit"
              >
                {t("draftEdit")}
              </button>
            )}
            <button
              type="button"
              className={styles.btnPrimary}
              disabled={disabled || uploading}
              onClick={() => void handleConfirm()}
              data-testid="ticket-draft-submit"
            >
              {submitting
                ? t("draftSubmitting")
                : uploading
                  ? t("draftUploading")
                  : t("draftConfirm")}
            </button>
          </div>
        </div>
      </section>
      <p className={styles.hint}>{t("draftConfirmHint")}</p>
    </div>
  );
}
