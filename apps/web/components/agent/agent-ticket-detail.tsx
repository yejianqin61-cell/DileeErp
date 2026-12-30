"use client";

import Link from "next/link";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { ArrowLeft, LoaderCircle, WifiOff } from "lucide-react";
import {
  formatAcceptanceText,
  formatPendingCommandLabel,
  formatTicketNo,
  getRejectMessage,
  getTicketErrorMessage,
  hasPendingFeedbackCommand,
  isIdempotencyConflict,
  isPreviewExpired,
  normalizeTicketDetail,
  PREVIEW_TIMEOUT_MS,
  RequestIdTracker,
  type TicketCommandResult,
  type TicketDetail,
  type TicketRevertPreviewData,
} from "../../lib/agent-tickets";
import { followTicketsStream } from "../../lib/agent-tickets-stream";
import { ApiClientError, apiPost, apiRequest } from "../../lib/api-client";
import { SessionContext } from "../../lib/session-context";
import { canVisitPath } from "../../lib/surface-permission";
import { useTicketSummary } from "../../lib/ticket-summary-context";
import { ErrorState, LoadingState } from "../feedback/states";
import { type TicketUploadItem } from "./ticket-attachments-uploader";
import {
  TicketConfirmDialog,
  TicketEditDialog,
  TicketRevertDialog,
} from "./ticket-detail-dialogs";
import { TicketDetailSidebar } from "./ticket-detail-sidebar";
import { TicketDetailTimeline } from "./ticket-detail-timeline";
import styles from "./agent-ticket-detail.module.css";

type ConfirmKind = "cancel" | "kill" | null;

type PreviewState = {
  commandId: string;
  data: TicketRevertPreviewData | null;
  settledAt: string | null;
};

type EditInitialState = {
  title: string;
  module: string | null;
  brief: string | null;
  originalText: string;
  redacted: boolean;
  canEditBrief: boolean;
};

type EditLatestSnapshot = {
  title: string;
  module: string | null;
  brief: string | null;
};

type EditDirtyState = {
  title: boolean;
  module: boolean;
  brief: boolean;
};

const EMPTY_EDIT_DIRTY: EditDirtyState = {
  title: false,
  module: false,
  brief: false,
};

const POLL_INTERVAL_MS = 1000;
const SSE_COALESCE_MS = 500;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function AgentTicketDetail({ ticketId }: { ticketId: string }) {
  const session = useContext(SessionContext);
  const ticketSummaryCtx = useTicketSummary();
  const canVisitAgent = session ? canVisitPath(session.surface_sections, "/agent") : false;
  const [detail, setDetail] = useState<TicketDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reconnecting, setReconnecting] = useState(false);

  const [appendText, setAppendText] = useState("");
  const [appendUploads, setAppendUploads] = useState<TicketUploadItem[]>([]);
  const [appendError, setAppendError] = useState("");
  const [appendSubmitting, setAppendSubmitting] = useState(false);

  const [acceptText, setAcceptText] = useState("");
  const [acceptError, setAcceptError] = useState("");
  const [acceptSubmitting, setAcceptSubmitting] = useState(false);

  const [actionError, setActionError] = useState("");
  const [actionMessage, setActionMessage] = useState("");
  const [submittingAction, setSubmittingAction] = useState<string | null>(null);

  const [confirmKind, setConfirmKind] = useState<ConfirmKind>(null);
  const [revertPreview, setRevertPreview] = useState<PreviewState | null>(null);
  const [revertDialogOpen, setRevertDialogOpen] = useState(false);
  const [revertLoading, setRevertLoading] = useState(false);
  const [revertError, setRevertError] = useState("");

  const [editOpen, setEditOpen] = useState(false);
  const [editInitial, setEditInitial] = useState<EditInitialState | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editModule, setEditModule] = useState("");
  const [editBrief, setEditBrief] = useState("");
  const [editError, setEditError] = useState("");
  const [editSaving, setEditSaving] = useState(false);
  const [editBriefLocked, setEditBriefLocked] = useState(false);
  const [editBriefCopied, setEditBriefCopied] = useState(false);
  const [editLatest, setEditLatest] = useState<EditLatestSnapshot | null>(null);
  const [editDirty, setEditDirty] = useState<EditDirtyState>(EMPTY_EDIT_DIRTY);
  const [editCanEdit, setEditCanEdit] = useState(true);
  const [editNeedsReload, setEditNeedsReload] = useState(false);
  const [editReloading, setEditReloading] = useState(false);

  const mountedRef = useRef(true);
  const ticketIdRef = useRef(ticketId);
  const loadAbortRef = useRef<AbortController | null>(null);
  const inFlightGetsRef = useRef<Set<AbortController>>(new Set());
  const nonSilentGetsRef = useRef<Set<AbortController>>(new Set());
  const detailSeqRef = useRef(0);
  const appliedDetailSeqRef = useRef(0);
  const activeWritesRef = useRef(0);
  const pendingRefreshRef = useRef(false);
  const pollAbortRef = useRef<AbortController | null>(null);
  const requestIdTrackerRef = useRef(new RequestIdTracker());
  const appendLockRef = useRef(false);
  const acceptLockRef = useRef(false);
  const actionLockRef = useRef(false);
  const editLockRef = useRef(false);
  const editReloadLockRef = useRef(false);
  const editReloadAbortRef = useRef<AbortController | null>(null);
  const editSessionRef = useRef(0);
  const editOpenRef = useRef(false);
  const editInitialRef = useRef<EditInitialState | null>(null);
  const editDirtyRef = useRef<EditDirtyState>(EMPTY_EDIT_DIRTY);
  const editNeedsReloadRef = useRef(false);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const markedReadTicketIdRef = useRef<string | null>(null);
  const ticketSummaryCtxRef = useRef(ticketSummaryCtx);

  ticketIdRef.current = ticketId;
  ticketSummaryCtxRef.current = ticketSummaryCtx;
  editOpenRef.current = editOpen;
  editInitialRef.current = editInitial;
  editDirtyRef.current = editDirty;
  editNeedsReloadRef.current = editNeedsReload;

  const abortDetailLoads = useCallback(() => {
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    for (const controller of inFlightGetsRef.current) {
      controller.abort();
    }
    inFlightGetsRef.current.clear();
  }, []);

  const cancelEditReload = useCallback(() => {
    const controller = editReloadAbortRef.current;
    editReloadAbortRef.current = null;
    if (controller) {
      inFlightGetsRef.current.delete(controller);
      controller.abort();
    }
    editReloadLockRef.current = false;
    setEditReloading(false);
  }, []);

  const clearEditState = useCallback(() => {
    editSessionRef.current += 1;
    cancelEditReload();
    editOpenRef.current = false;
    editInitialRef.current = null;
    editDirtyRef.current = EMPTY_EDIT_DIRTY;
    editNeedsReloadRef.current = false;
    setEditOpen(false);
    setEditInitial(null);
    setEditTitle("");
    setEditModule("");
    setEditBrief("");
    setEditError("");
    setEditSaving(false);
    setEditBriefLocked(false);
    setEditBriefCopied(false);
    setEditLatest(null);
    setEditDirty(EMPTY_EDIT_DIRTY);
    setEditCanEdit(true);
    setEditNeedsReload(false);
    setEditReloading(false);
  }, [cancelEditReload]);

  const closeEditDialog = useCallback(() => {
    editSessionRef.current += 1;
    cancelEditReload();
    editOpenRef.current = false;
    editNeedsReloadRef.current = false;
    setEditOpen(false);
    setEditNeedsReload(false);
    setEditError("");
    setEditLatest(null);
  }, [cancelEditReload]);

  const handleAccessLost = useCallback(() => {
    detailSeqRef.current += 1;
    appliedDetailSeqRef.current = detailSeqRef.current;
    pendingRefreshRef.current = false;
    abortDetailLoads();
    nonSilentGetsRef.current.clear();
    if (refreshTimerRef.current !== null) {
      clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
    setDetail(null);
    setLoading(false);
    setError("你已无法查看这张工单");
    setAppendText("");
    setAppendUploads([]);
    setAppendError("");
    setAcceptText("");
    setAcceptError("");
    setActionError("");
    setActionMessage("");
    setConfirmKind(null);
    setRevertPreview(null);
    setRevertDialogOpen(false);
    setRevertError("");
    clearEditState();
  }, [abortDetailLoads, clearEditState]);

  const applyLatestToEdit = useCallback((latest: TicketDetail, mode: "refresh" | "conflict") => {
    const prevInitial = editInitialRef.current;
    if (!prevInitial || !editOpenRef.current) return;

    const latestActions = latest.actions ?? [];
    const nextCanEdit = latestActions.includes("edit");
    const nextCanEditBrief = latestActions.includes("edit_brief");
    const dirty = editDirtyRef.current;

    if (latest.redacted) {
      const nextModuleBaseline = dirty.module
        ? mode === "conflict"
          ? (latest.module ?? null)
          : prevInitial.module
        : (latest.module ?? null);
      const nextInitial: EditInitialState = {
        title: "",
        module: nextModuleBaseline,
        brief: null,
        originalText: "",
        redacted: true,
        canEditBrief: false,
      };
      const nextDirty: EditDirtyState = {
        title: false,
        module: dirty.module,
        brief: false,
      };
      editInitialRef.current = nextInitial;
      editDirtyRef.current = nextDirty;
      setEditTitle("");
      setEditBrief("");
      if (!dirty.module) {
        setEditModule(latest.module ?? "");
      }
      setEditInitial(nextInitial);
      setEditDirty(nextDirty);
      setEditBriefLocked(false);
      setEditCanEdit(nextCanEdit);
      setEditLatest(
        mode === "conflict" ? { title: "", module: latest.module ?? null, brief: null } : null,
      );
      if (!nextCanEdit) {
        setEditError("当前状态不能再编辑");
      }
      return;
    }

    const nextInitial: EditInitialState = {
      title: prevInitial.title,
      module: prevInitial.module,
      brief: prevInitial.brief,
      originalText: latest.original_text ?? "",
      redacted: false,
      canEditBrief: nextCanEditBrief,
    };

    if (!dirty.title) {
      setEditTitle(latest.title);
      nextInitial.title = latest.title;
    } else if (mode === "conflict") {
      nextInitial.title = latest.title;
    }

    if (!dirty.module) {
      setEditModule(latest.module ?? "");
      nextInitial.module = latest.module ?? null;
    } else if (mode === "conflict") {
      nextInitial.module = latest.module ?? null;
    }

    if (!dirty.brief) {
      setEditBrief(latest.brief ?? "");
      nextInitial.brief = latest.brief ?? null;
    } else if (mode === "conflict") {
      nextInitial.brief = latest.brief ?? null;
    }

    if (prevInitial.canEditBrief && !nextCanEditBrief) {
      setEditBriefLocked(true);
      nextInitial.canEditBrief = false;
    }

    editInitialRef.current = nextInitial;
    setEditInitial(nextInitial);
    setEditCanEdit(nextCanEdit);

    if (!nextCanEdit) {
      setEditError("当前状态不能再编辑");
    }

    if (mode === "conflict") {
      setEditLatest({
        title: latest.title,
        module: latest.module ?? null,
        brief: latest.brief ?? null,
      });
    }
  }, []);

  const loadDetail = useCallback(async (opts?: { silent?: boolean; force?: boolean }): Promise<boolean> => {
    const targetTicketId = ticketId;
    if (opts?.silent && !opts?.force && activeWritesRef.current > 0) {
      pendingRefreshRef.current = true;
      return false;
    }
    const seq = ++detailSeqRef.current;
    if (!opts?.silent) {
      abortDetailLoads();
      setLoading(true);
      setError("");
    }
    const controller = new AbortController();
    inFlightGetsRef.current.add(controller);
    if (!opts?.silent) {
      loadAbortRef.current = controller;
      nonSilentGetsRef.current.add(controller);
    }
    try {
      const response = await apiRequest<TicketDetail>(
        `/business-query/tickets/${encodeURIComponent(targetTicketId)}`,
        { method: "GET", signal: controller.signal },
      );
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        ticketIdRef.current !== targetTicketId ||
        seq <= appliedDetailSeqRef.current
      ) {
        return false;
      }
      appliedDetailSeqRef.current = seq;
      const normalized = normalizeTicketDetail(response.data);
      setDetail(normalized);
      if (opts?.silent && editOpenRef.current) {
        if (editNeedsReloadRef.current) {
          editNeedsReloadRef.current = false;
          setEditNeedsReload(false);
          setEditError("工单内容已被别人修改，请核对后再保存");
          applyLatestToEdit(normalized, "conflict");
        } else {
          applyLatestToEdit(normalized, "refresh");
        }
      }
      setError("");
      setLoading(false);
      if (!opts?.silent && canVisitAgent && markedReadTicketIdRef.current !== targetTicketId) {
        markedReadTicketIdRef.current = targetTicketId;
        void apiPost("/notifications/read", { ticket_id: targetTicketId })
          .then(() => {
            if (mountedRef.current) {
              void ticketSummaryCtxRef.current?.refresh();
            }
          })
          .catch(() => {});
      }
      return true;
    } catch (err) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        ticketIdRef.current !== targetTicketId ||
        seq <= appliedDetailSeqRef.current
      ) {
        return false;
      }
      const isAccessLost =
        err instanceof ApiClientError &&
        (err.status === 403 || err.status === 404 || err.code === "FORBIDDEN" || err.code === "TICKET_NOT_FOUND");
      if (opts?.silent && isAccessLost) {
        handleAccessLost();
        return false;
      }
      if (!opts?.silent) {
        if (isAccessLost) {
          clearEditState();
          setDetail(null);
        }
        setError(getTicketErrorMessage(err, "工单详情加载失败"));
      }
      return false;
    } finally {
      inFlightGetsRef.current.delete(controller);
      const wasNonSilent = nonSilentGetsRef.current.delete(controller);
      if (
        wasNonSilent &&
        mountedRef.current &&
        ticketIdRef.current === targetTicketId &&
        nonSilentGetsRef.current.size === 0
      ) {
        setLoading(false);
      }
    }
  }, [ticketId, canVisitAgent, applyLatestToEdit, abortDetailLoads, handleAccessLost, clearEditState]);

  const beginWrite = useCallback(() => {
    activeWritesRef.current += 1;
    detailSeqRef.current += 1;
    appliedDetailSeqRef.current = detailSeqRef.current;
    abortDetailLoads();
  }, [abortDetailLoads]);

  const endWrite = useCallback((opts?: { skipRefresh?: boolean }) => {
    activeWritesRef.current = Math.max(0, activeWritesRef.current - 1);
    if (opts?.skipRefresh) {
      pendingRefreshRef.current = false;
      return;
    }
    if (activeWritesRef.current === 0 && pendingRefreshRef.current) {
      pendingRefreshRef.current = false;
      void loadDetail({ silent: true });
    }
  }, [loadDetail]);

  async function handleIdempotencyConflict(
    action: string,
    payload: unknown,
    setErrorFn: (message: string) => void,
    targetTicketId: string,
  ) {
    const refreshed = await loadDetail({ silent: true, force: true });
    if (!mountedRef.current || ticketIdRef.current !== targetTicketId) return;
    if (refreshed) {
      requestIdTrackerRef.current.rotate(action, payload);
      setErrorFn("上一次提交可能已经生效，请核对下方记录后再决定是否重发");
    } else {
      setErrorFn("上一次提交可能已经生效，刷新工单失败，请稍后重试");
    }
  }

  const scheduleSilentRefresh = useCallback(() => {
    if (typeof document !== "undefined" && document.hidden) {
      return;
    }
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      if (!mountedRef.current) return;
      if (typeof document !== "undefined" && document.hidden) return;
      void loadDetail({ silent: true });
      void ticketSummaryCtxRef.current?.refresh();
    }, SSE_COALESCE_MS);
  }, [loadDetail]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelEditReload();
      abortDetailLoads();
      pollAbortRef.current?.abort();
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, [abortDetailLoads, cancelEditReload]);

  useEffect(() => {
    detailSeqRef.current += 1;
    appliedDetailSeqRef.current = detailSeqRef.current;
    activeWritesRef.current = 0;
    pendingRefreshRef.current = false;
    abortDetailLoads();
    nonSilentGetsRef.current.clear();
    pollAbortRef.current?.abort();
    if (refreshTimerRef.current !== null) {
      clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
    requestIdTrackerRef.current.clear();
    appendLockRef.current = false;
    acceptLockRef.current = false;
    actionLockRef.current = false;
    editLockRef.current = false;
    editReloadLockRef.current = false;

    setDetail(null);
    setLoading(true);
    setError("");
    setAppendText("");
    setAppendUploads([]);
    setAppendError("");
    setAppendSubmitting(false);
    setAcceptText("");
    setAcceptError("");
    setAcceptSubmitting(false);
    setActionError("");
    setActionMessage("");
    setSubmittingAction(null);
    setConfirmKind(null);
    setRevertPreview(null);
    setRevertDialogOpen(false);
    setRevertLoading(false);
    setRevertError("");
    clearEditState();

    void loadDetail();
  }, [ticketId, loadDetail, abortDetailLoads, clearEditState]);

  useEffect(() => {
    const controller = new AbortController();
    let hasOpened = false;
    void followTicketsStream({
      signal: controller.signal,
      onOpen: () => {
        if (!mountedRef.current) return;
        setReconnecting(false);
        if (hasOpened) {
          if (refreshTimerRef.current !== null) {
            clearTimeout(refreshTimerRef.current);
            refreshTimerRef.current = null;
          }
          void loadDetail({ silent: true });
          void ticketSummaryCtxRef.current?.refresh();
        } else {
          hasOpened = true;
        }
      },
      onRetry: () => {
        if (mountedRef.current) setReconnecting(true);
      },
      onEvent: (event) => {
        if (!mountedRef.current) return;
        if (event.ticket_id === ticketIdRef.current) {
          scheduleSilentRefresh();
        }
      },
    });
    return () => {
      controller.abort();
    };
  }, [ticketId, loadDetail, scheduleSilentRefresh]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.hidden || !mountedRef.current) return;
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      void loadDetail({ silent: true });
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [loadDetail]);

  async function handleAppendSubmit() {
    if (appendLockRef.current) return;
    if (appendUploads.some((item) => item.status === "uploading")) return;
    const body = appendText.trim();
    if (!body) {
      setAppendError("请填写补充说明");
      return;
    }
    const attachmentIds = appendUploads
      .filter((item) => item.status === "uploaded" && item.attachmentId)
      .map((item) => item.attachmentId as string);
    const targetTicketId = ticketId;
    const payload = {
      body,
      ...(attachmentIds.length > 0 ? { attachment_ids: attachmentIds } : {}),
    };
    const requestId = requestIdTrackerRef.current.get("append", payload);
    appendLockRef.current = true;
    beginWrite();
    let refreshedAfterWrite = false;
    setAppendSubmitting(true);
    setAppendError("");
    try {
      await apiRequest(`/business-query/tickets/${encodeURIComponent(targetTicketId)}/messages`, {
        method: "POST",
        body: JSON.stringify({
          client_request_id: requestId,
          ...payload,
        }),
      });
      if (!mountedRef.current || ticketIdRef.current !== targetTicketId) return;
      requestIdTrackerRef.current.clear("append");
      setAppendText("");
      setAppendUploads([]);
      setActionMessage("补充说明已提交，正在处理中");
      refreshedAfterWrite = true;
      endWrite({ skipRefresh: true });
      await loadDetail({ silent: true });
    } catch (err) {
      if (!mountedRef.current || ticketIdRef.current !== targetTicketId) return;
      if (isIdempotencyConflict(err)) {
        refreshedAfterWrite = true;
        await handleIdempotencyConflict("append", payload, setAppendError, targetTicketId);
      } else {
        setAppendError(getTicketErrorMessage(err, "补充说明提交失败，请重试"));
      }
    } finally {
      appendLockRef.current = false;
      if (!refreshedAfterWrite) {
        endWrite();
      } else {
        endWrite({ skipRefresh: true });
      }
      if (mountedRef.current && ticketIdRef.current === targetTicketId) {
        setAppendSubmitting(false);
      }
    }
  }

  async function handleAcceptance(verdict: "ok" | "not_ok") {
    if (acceptLockRef.current) return;
    const body = acceptText.trim();
    if (verdict === "not_ok" && !body) {
      setAcceptError("请填写需要调整的地方");
      return;
    }
    const targetTicketId = ticketId;
    const payload = { verdict, ...(body ? { body } : {}) };
    const requestId = requestIdTrackerRef.current.get("accept", payload);
    acceptLockRef.current = true;
    beginWrite();
    let refreshedAfterWrite = false;
    setAcceptSubmitting(true);
    setAcceptError("");
    try {
      await apiRequest(`/business-query/tickets/${encodeURIComponent(targetTicketId)}/acceptance`, {
        method: "POST",
        body: JSON.stringify({
          client_request_id: requestId,
          ...payload,
        }),
      });
      if (!mountedRef.current || ticketIdRef.current !== targetTicketId) return;
      requestIdTrackerRef.current.clear("accept");
      setAcceptText("");
      refreshedAfterWrite = true;
      endWrite({ skipRefresh: true });
      await loadDetail({ silent: true });
    } catch (err) {
      if (!mountedRef.current || ticketIdRef.current !== targetTicketId) return;
      if (isIdempotencyConflict(err)) {
        refreshedAfterWrite = true;
        await handleIdempotencyConflict("accept", payload, setAcceptError, targetTicketId);
      } else {
        setAcceptError(getTicketErrorMessage(err, "验收提交失败，请重试"));
      }
    } finally {
      acceptLockRef.current = false;
      endWrite({ skipRefresh: refreshedAfterWrite });
      if (mountedRef.current && ticketIdRef.current === targetTicketId) {
        setAcceptSubmitting(false);
      }
    }
  }

  async function handleSimpleAction(action: "cancel" | "kill" | "continue" | "retry" | "redeploy") {
    if (actionLockRef.current) return;
    const targetTicketId = ticketId;
    const payload = { action };
    const requestId = requestIdTrackerRef.current.get(action, payload);
    actionLockRef.current = true;
    beginWrite();
    let refreshedAfterWrite = false;
    setSubmittingAction(action);
    setActionError("");
    setActionMessage("");
    try {
      await apiRequest(`/business-query/tickets/${encodeURIComponent(targetTicketId)}/actions`, {
        method: "POST",
        body: JSON.stringify({
          client_request_id: requestId,
          ...payload,
        }),
      });
      if (!mountedRef.current || ticketIdRef.current !== targetTicketId) return;
      requestIdTrackerRef.current.clear(action);
      setConfirmKind(null);
      setActionMessage("操作已提交，正在处理中");
      refreshedAfterWrite = true;
      endWrite({ skipRefresh: true });
      await loadDetail({ silent: true });
    } catch (err) {
      if (!mountedRef.current || ticketIdRef.current !== targetTicketId) return;
      if (isIdempotencyConflict(err)) {
        refreshedAfterWrite = true;
        await handleIdempotencyConflict(action, payload, setActionError, targetTicketId);
      } else {
        setActionError(getTicketErrorMessage(err, "操作提交失败，请重试"));
      }
      setConfirmKind(null);
    } finally {
      actionLockRef.current = false;
      endWrite({ skipRefresh: refreshedAfterWrite });
      if (mountedRef.current && ticketIdRef.current === targetTicketId) {
        setSubmittingAction(null);
      }
    }
  }

  async function handleStartRevertPreview() {
    if (actionLockRef.current) return;
    const targetTicketId = ticketId;
    pollAbortRef.current?.abort();
    const controller = new AbortController();
    pollAbortRef.current = controller;

    const payload = { action: "revert_preview" };
    const requestId = requestIdTrackerRef.current.get("revert_preview", payload);
    actionLockRef.current = true;
    setRevertLoading(true);
    setRevertError("");
    setActionError("");
    setRevertPreview(null);
    setSubmittingAction("revert_preview");

    try {
      const response = await apiRequest<{ command_id: string }>(
        `/business-query/tickets/${encodeURIComponent(targetTicketId)}/actions`,
        {
          method: "POST",
          signal: controller.signal,
          body: JSON.stringify({
            client_request_id: requestId,
            ...payload,
          }),
        },
      );
      if (!mountedRef.current || controller.signal.aborted || ticketIdRef.current !== targetTicketId) return;
      requestIdTrackerRef.current.clear("revert_preview");
      const commandId = response.data.command_id;
      const startedAt = Date.now();

      while (!controller.signal.aborted) {
        const cmdResp = await apiRequest<TicketCommandResult>(
          `/business-query/tickets/${encodeURIComponent(targetTicketId)}/commands/${encodeURIComponent(commandId)}`,
          { method: "GET", signal: controller.signal },
        );
        if (!mountedRef.current || controller.signal.aborted || ticketIdRef.current !== targetTicketId) return;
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
          setActionError(getRejectMessage(cmd.code));
          return;
        }
        if (Date.now() - startedAt >= PREVIEW_TIMEOUT_MS) {
          setActionError("执行服务暂未响应");
          return;
        }
        await sleep(POLL_INTERVAL_MS, controller.signal);
      }
    } catch (err) {
      if (!mountedRef.current || controller.signal.aborted || ticketIdRef.current !== targetTicketId) return;
      if (isIdempotencyConflict(err)) {
        await handleIdempotencyConflict("revert_preview", payload, setActionError, targetTicketId);
      } else {
        setActionError(getTicketErrorMessage(err, "获取撤销预览失败，请重试"));
      }
    } finally {
      actionLockRef.current = false;
      if (mountedRef.current && !controller.signal.aborted && ticketIdRef.current === targetTicketId) {
        setRevertLoading(false);
        setSubmittingAction(null);
      }
    }
  }

  async function handleConfirmRevert() {
    if (actionLockRef.current || !revertPreview) return;
    if (isPreviewExpired(revertPreview.settledAt)) {
      setRevertError("撤销预览已过期，请重新预览");
      return;
    }
    const targetTicketId = ticketId;
    const payload = {
      action: "revert_confirm",
      preview_command_id: revertPreview.commandId,
    };
    const requestId = requestIdTrackerRef.current.get("revert_confirm", payload);
    actionLockRef.current = true;
    beginWrite();
    let refreshedAfterWrite = false;
    setSubmittingAction("revert_confirm");
    setRevertError("");
    try {
      await apiRequest(`/business-query/tickets/${encodeURIComponent(targetTicketId)}/actions`, {
        method: "POST",
        body: JSON.stringify({
          client_request_id: requestId,
          ...payload,
        }),
      });
      if (!mountedRef.current || ticketIdRef.current !== targetTicketId) return;
      requestIdTrackerRef.current.clear("revert_confirm");
      setRevertDialogOpen(false);
      setRevertPreview(null);
      setActionMessage("撤销单已创建，正在处理中");
      refreshedAfterWrite = true;
      endWrite({ skipRefresh: true });
      await loadDetail({ silent: true });
    } catch (err) {
      if (!mountedRef.current || ticketIdRef.current !== targetTicketId) return;
      if (isIdempotencyConflict(err)) {
        refreshedAfterWrite = true;
        await handleIdempotencyConflict("revert_confirm", payload, setRevertError, targetTicketId);
      } else {
        setRevertError(getTicketErrorMessage(err, "确认撤销失败，请重试"));
      }
    } finally {
      actionLockRef.current = false;
      endWrite({ skipRefresh: refreshedAfterWrite });
      if (mountedRef.current && ticketIdRef.current === targetTicketId) {
        setSubmittingAction(null);
      }
    }
  }

  function openEditDialog() {
    if (!detail) return;
    editSessionRef.current += 1;
    cancelEditReload();
    const canEditBrief = (detail.actions ?? []).includes("edit_brief");
    const initial: EditInitialState = {
      title: detail.title,
      module: detail.module ?? null,
      brief: detail.brief ?? null,
      originalText: detail.original_text ?? "",
      redacted: detail.redacted,
      canEditBrief,
    };
    editInitialRef.current = initial;
    editDirtyRef.current = EMPTY_EDIT_DIRTY;
    editOpenRef.current = true;
    editNeedsReloadRef.current = false;
    setEditInitial(initial);
    setEditTitle(detail.title);
    setEditModule(detail.module ?? "");
    setEditBrief(detail.brief ?? "");
    setEditError("");
    setEditBriefLocked(false);
    setEditBriefCopied(false);
    setEditLatest(null);
    setEditDirty(EMPTY_EDIT_DIRTY);
    setEditCanEdit(true);
    setEditNeedsReload(false);
    setEditReloading(false);
    setEditOpen(true);
  }

  async function handleEditSave() {
    if (editLockRef.current || !editInitial || !editCanEdit || editNeedsReloadRef.current) return;
    const dirty = editDirtyRef.current;
    const payload: Record<string, string | null> = {};
    const expected: Record<string, string | null> = {};

    if (!editInitial.redacted && dirty.title) {
      const nextTitle = editTitle.trim();
      if (!nextTitle) {
        setEditError("请填写标题");
        return;
      }
      if (nextTitle !== editInitial.title) {
        payload.title = nextTitle;
        expected.title = editInitial.title;
      }
    }

    if (dirty.module) {
      const nextModule = editModule || null;
      if (nextModule !== editInitial.module) {
        payload.module = nextModule;
        expected.module = editInitial.module;
      }
    }

    if (!editInitial.redacted && editInitial.canEditBrief && !editBriefLocked && dirty.brief) {
      const initialBrief = editInitial.brief ?? "";
      const initialHasContent = initialBrief.trim().length > 0;
      const nextHasContent = editBrief.trim().length > 0;
      if (initialHasContent && !nextHasContent) {
        setEditError("整理稿不能为空");
        return;
      }
      if (nextHasContent && editBrief !== initialBrief) {
        payload.brief = editBrief;
        expected.brief = editInitial.brief;
      }
    }

    if (Object.keys(payload).length === 0) {
      setEditOpen(false);
      return;
    }

    const targetTicketId = ticketId;
    editLockRef.current = true;
    beginWrite();
    setEditSaving(true);
    setEditError("");
    try {
      const response = await apiRequest<TicketDetail>(
        `/business-query/tickets/${encodeURIComponent(targetTicketId)}`,
        {
          method: "PATCH",
          body: JSON.stringify({ ...payload, expected }),
        },
      );
      if (!mountedRef.current || ticketIdRef.current !== targetTicketId) return;
      detailSeqRef.current += 1;
      appliedDetailSeqRef.current = detailSeqRef.current;
      abortDetailLoads();
      setDetail(normalizeTicketDetail(response.data));
      setEditOpen(false);
      setEditLatest(null);
      setEditNeedsReload(false);
      editNeedsReloadRef.current = false;
      setActionMessage("工单已更新");
    } catch (err) {
      if (!mountedRef.current || ticketIdRef.current !== targetTicketId) return;
      if (err instanceof ApiClientError && err.code === "TICKET_ALREADY_STARTED") {
        setEditBriefLocked(true);
        setEditError("已开始处理，请用补充说明");
      } else if (err instanceof ApiClientError && err.code === "TICKET_CHANGED") {
        setEditError("工单内容已被别人修改，请核对后再保存");
        const seq = ++detailSeqRef.current;
        abortDetailLoads();
        try {
          const latestResp = await apiRequest<TicketDetail>(
            `/business-query/tickets/${encodeURIComponent(targetTicketId)}`,
            { method: "GET" },
          );
          if (!mountedRef.current || ticketIdRef.current !== targetTicketId || seq <= appliedDetailSeqRef.current) return;
          appliedDetailSeqRef.current = seq;
          const latest = normalizeTicketDetail(latestResp.data);
          setDetail(latest);
          editNeedsReloadRef.current = false;
          setEditNeedsReload(false);
          applyLatestToEdit(latest, "conflict");
        } catch (refreshErr) {
          if (!mountedRef.current || ticketIdRef.current !== targetTicketId || seq <= appliedDetailSeqRef.current) return;
          const isAccessLost =
            refreshErr instanceof ApiClientError &&
            (refreshErr.status === 403 ||
              refreshErr.status === 404 ||
              refreshErr.code === "FORBIDDEN" ||
              refreshErr.code === "TICKET_NOT_FOUND");
          if (isAccessLost) {
            handleAccessLost();
            return;
          }
          editNeedsReloadRef.current = true;
          setEditNeedsReload(true);
          setEditError("暂时取不到最新内容，请稍后重试");
        }
      } else {
        setEditError(getTicketErrorMessage(err, "保存失败，请重试"));
      }
    } finally {
      editLockRef.current = false;
      endWrite();
      if (mountedRef.current && ticketIdRef.current === targetTicketId) {
        setEditSaving(false);
      }
    }
  }

  async function handleEditReload() {
    if (editReloadLockRef.current || !editOpenRef.current || !editNeedsReloadRef.current) return;
    const targetTicketId = ticketId;
    const editSession = editSessionRef.current;
    editReloadLockRef.current = true;
    setEditReloading(true);
    const seq = ++detailSeqRef.current;
    abortDetailLoads();
    const controller = new AbortController();
    editReloadAbortRef.current = controller;
    inFlightGetsRef.current.add(controller);
    try {
      const latestResp = await apiRequest<TicketDetail>(
        `/business-query/tickets/${encodeURIComponent(targetTicketId)}`,
        { method: "GET", signal: controller.signal },
      );
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        ticketIdRef.current !== targetTicketId ||
        editSession !== editSessionRef.current ||
        !editOpenRef.current ||
        seq <= appliedDetailSeqRef.current
      ) {
        return;
      }
      appliedDetailSeqRef.current = seq;
      const latest = normalizeTicketDetail(latestResp.data);
      setDetail(latest);
      editNeedsReloadRef.current = false;
      setEditNeedsReload(false);
      setEditError("工单内容已被别人修改，请核对后再保存");
      applyLatestToEdit(latest, "conflict");
    } catch (refreshErr) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        ticketIdRef.current !== targetTicketId ||
        editSession !== editSessionRef.current ||
        !editOpenRef.current ||
        seq <= appliedDetailSeqRef.current
      ) {
        return;
      }
      const isAccessLost =
        refreshErr instanceof ApiClientError &&
        (refreshErr.status === 403 ||
          refreshErr.status === 404 ||
          refreshErr.code === "FORBIDDEN" ||
          refreshErr.code === "TICKET_NOT_FOUND");
      if (isAccessLost) {
        handleAccessLost();
        return;
      }
      editNeedsReloadRef.current = true;
      setEditNeedsReload(true);
      setEditError("暂时取不到最新内容，请稍后重试");
    } finally {
      inFlightGetsRef.current.delete(controller);
      if (editReloadAbortRef.current === controller) {
        editReloadAbortRef.current = null;
        editReloadLockRef.current = false;
        if (mountedRef.current && ticketIdRef.current === targetTicketId) {
          setEditReloading(false);
        }
      }
    }
  }

  async function handleCopyEditBrief() {
    setEditBriefCopied(false);
    try {
      await navigator.clipboard?.writeText(editBrief);
      if (mountedRef.current) setEditBriefCopied(true);
    } catch {
      return;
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
    accepted_by_name: detail.accepted_by_name,
    current_user_id: session?.id,
  });
  const previewExpired = revertPreview ? isPreviewExpired(revertPreview.settledAt) : false;

  return (
    <main className={styles.page} data-testid="ticket-detail-page">
      <div className={styles.topbar}>
        <Link href="/agent/tickets" className={styles.backLink}>
          <ArrowLeft size={15} aria-hidden="true" />
          <span>工单</span>
        </Link>
        <div className={styles.topbarRight}>
          {actions.includes("edit") && (
            <button
              type="button"
              className={styles.editTopBtn}
              onClick={openEditDialog}
              data-testid="ticket-edit-button"
            >
              编辑
            </button>
          )}
        </div>
      </div>

      <div className={styles.container}>
        {reconnecting && (
          <div className={`${styles.banner} ${styles.bannerInfo}`} role="status" data-testid="ticket-sse-reconnecting">
            <WifiOff size={15} aria-hidden="true" />
            <span>实时连接已断开，正在重连，当前保留已有内容</span>
          </div>
        )}

        <div className={styles.layout} data-testid="ticket-detail-layout">
          <div className={styles.mainCol} data-testid="ticket-detail-main">
            <header className={styles.ticketHeader}>
              <div className={styles.ticketMetaTop}>
                <span className={styles.ticketNo}>{formatTicketNo(detail.ticket_no)}</span>
                {detail.reverted_by_ticket_no && (
                  <span className={styles.revertedTag}>已撤销</span>
                )}
              </div>
              <h1 className={styles.title}>{detail.title}</h1>
              {pendingCommands.length > 0 && (
                <div className={styles.headerAlerts}>
                  <div className={styles.pendingList} data-testid="ticket-pending-commands">
                    {pendingCommands.map((cmd) => (
                      <span key={cmd.command_id} className={styles.pendingPill}>
                        <LoaderCircle size={12} className="spin" aria-hidden="true" />
                        <span>{formatPendingCommandLabel(cmd.type)}处理中</span>
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </header>

            <TicketDetailTimeline detail={detail} currentUserId={session?.id} />
          </div>

          <TicketDetailSidebar
            detail={detail}
            currentUserId={session?.id}
            actions={actions}
            pendingCommands={pendingCommands}
            feedbackPending={feedbackPending}
            acceptanceText={acceptanceText}
            acceptText={acceptText}
            acceptError={acceptError}
            acceptSubmitting={acceptSubmitting}
            onAcceptTextChange={setAcceptText}
            onAcceptance={(verdict) => void handleAcceptance(verdict)}
            appendText={appendText}
            appendUploads={appendUploads}
            appendError={appendError}
            appendSubmitting={appendSubmitting}
            onAppendTextChange={setAppendText}
            onAppendUploadsChange={setAppendUploads}
            onAppendSubmit={() => void handleAppendSubmit()}
            actionError={actionError}
            actionMessage={actionMessage}
            submittingAction={submittingAction}
            revertLoading={revertLoading}
            onSimpleAction={(action) => void handleSimpleAction(action)}
            onConfirmKind={(kind) => setConfirmKind(kind)}
            onStartRevertPreview={() => void handleStartRevertPreview()}
          />
        </div>
      </div>

      <TicketEditDialog
        open={editOpen}
        editInitial={editInitial}
        editTitle={editTitle}
        editModule={editModule}
        editBrief={editBrief}
        editError={editError}
        editSaving={editSaving}
        editBriefLocked={editBriefLocked}
        editBriefCopied={editBriefCopied}
        editLatest={editLatest}
        editCanEdit={editCanEdit}
        editNeedsReload={editNeedsReload}
        editReloading={editReloading}
        onClose={closeEditDialog}
        onTitleChange={(nextValue) => {
          setEditTitle(nextValue);
          const baseline = editInitialRef.current?.title ?? "";
          const nextDirty = { ...editDirtyRef.current, title: nextValue !== baseline };
          editDirtyRef.current = nextDirty;
          setEditDirty(nextDirty);
        }}
        onModuleChange={(nextValue) => {
          setEditModule(nextValue);
          const baseline = editInitialRef.current?.module ?? null;
          const nextDirty = { ...editDirtyRef.current, module: (nextValue || null) !== baseline };
          editDirtyRef.current = nextDirty;
          setEditDirty(nextDirty);
        }}
        onBriefChange={(nextValue) => {
          setEditBrief(nextValue);
          const baseline = editInitialRef.current?.brief ?? "";
          const nextDirty = { ...editDirtyRef.current, brief: nextValue !== baseline };
          editDirtyRef.current = nextDirty;
          setEditDirty(nextDirty);
        }}
        onCopyBrief={() => void handleCopyEditBrief()}
        onReload={() => void handleEditReload()}
        onSave={() => void handleEditSave()}
      />

      <TicketConfirmDialog
        confirmKind={confirmKind}
        submittingAction={submittingAction}
        onClose={() => setConfirmKind(null)}
        onConfirm={(kind) => void handleSimpleAction(kind)}
      />

      <TicketRevertDialog
        open={revertDialogOpen}
        previewData={revertPreview?.data ?? null}
        previewExpired={previewExpired}
        revertError={revertError}
        submittingAction={submittingAction}
        actions={actions}
        onClose={() => setRevertDialogOpen(false)}
        onConfirm={() => void handleConfirmRevert()}
      />
    </main>
  );
}
