"use client";

import { useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { AgentComposer } from "../../components/agent/agent-composer";
import { AgentConversationHeader } from "../../components/agent/agent-conversation-header";
import { AgentHistoryDialog, type AgentHistoryEntry } from "../../components/agent/agent-history-dialog";
import { AgentThread } from "../../components/agent/agent-thread";
import { AgentWelcomeHeading, AgentWelcomeSuggestions } from "../../components/agent/agent-welcome";
import { ErrorState, LoadingState } from "../../components/feedback/states";
import { EMPTY_BRANCHES, addBranch, ancestryOf, isBranchState, parentOf, revealing, selectVersion, versionsOf, visiblePath, type BranchState } from "../../features/agent-chat/chat/branches";
import { browserSessionStore, getDraftVersion, loadDraft, saveDraft } from "../../features/agent-chat/chat/drafts";
import { translatorFor } from "../../features/agent-chat/i18n";
import { getUserGeneration, publishSessionEvent, useAgentSessions } from "../../features/agent-chat/sessions/agent-sessions-context";
import { AgentSettingsContext, AgentSettingsProvidedContext, useAgentSettingsState } from "../../features/agent-chat/settings/settings";
import themeStyles from "../../features/agent-chat/settings/theme.module.css";
import { cacheAccessLevel, clearCachedSession, readCachedSession, writeCachedSession } from "../../lib/agent-cache";
import { openAgentCacheStore } from "../../lib/agent-cache-idb";
import { followTicketsStream } from "../../lib/agent-tickets-stream";
import { ApiClientError, apiDelete, apiGet, apiPatch, apiPost } from "../../lib/api-client";
import { initialBusinessQueryState, isBusyPhase, normalizeTicketDraft, reduce, type QuerySourceView, type TicketDraftTicketInfo } from "../../lib/business-query-state";
import { followRunStream } from "../../lib/business-query-stream";
import { useSessionProfile } from "../../lib/session-context";
import { useTicketSummary } from "../../lib/ticket-summary-context";
import {
  buildDraftContextRunIds,
  createClientMessageId,
  isTerminalRunState,
  mergeTurns,
  sessionTitleFromRuns,
  truncateSessionTitle,
  turnFromActiveState,
  turnFromSnapshotRun,
  type AgentSessionSummary,
  type AgentSnapshotRun,
  type AgentTurn,
} from "../../lib/agent-chat";

const HISTORY_LIMIT = 20;
const PHASE_KEYS = { submitting: "phaseSubmitting", connecting: "phaseConnecting", streaming: "phaseStreaming", disconnected: "phaseDisconnected", done: "phaseDone", error: "phaseError", cancelled: "phaseCancelled" } as const;

const isUnreachable = (cause: unknown) => !(cause instanceof ApiClientError) || cause.code === "REQUEST_ERROR";

type Notice = { message: string; action: "submit" | "reload" | null; resend?: Resend };

type Resend = { question: string; parent: string | null };

export default function AgentPage() {
  const profile = useSessionProfile();
  return <AgentPageInner key={profile?.id ?? "__anon__"} />;
}

function AgentPageInner() {
  const [state, dispatch] = useReducer(reduce, initialBusinessQueryState);
  const settingsProvided = useContext(AgentSettingsProvidedContext);
  const parentAppearance = useContext(AgentSettingsContext);
  const localAppearance = useAgentSettingsState();
  const appearance = settingsProvided ? parentAppearance : localAppearance;
  const sessionsCtx = useAgentSessions();
  const t = useMemo(() => translatorFor(appearance.settings.locale), [appearance.settings.locale]);
  const translate = useRef(t);
  translate.current = t;
  const [history, setHistory] = useState<AgentTurn[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);
  const [scrollSignal, setScrollSignal] = useState(0);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyEntries, setHistoryEntries] = useState<AgentHistoryEntry[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [historyTruncated, setHistoryTruncated] = useState(false);
  const [historyActionError, setHistoryActionError] = useState("");
  const streamAbort = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const submitLock = useRef(false);
  const busy = isBusyPhase(state.phase);
  const [syncing, setSyncing] = useState(false);
  const epoch = useRef(0);
  const bootstrappedRef = useRef(false);
  const pendingListRef = useRef<{
    ticket: number;
    since: number;
    drafted: string | null | undefined;
    shown: boolean;
    answered: boolean;
    offline: boolean;
    cacheRead: boolean;
    cachedSessionId: string | null;
  } | null>(null);
  const profile = useSessionProfile();
  const ticketSummary = useTicketSummary();
  const ticketEnabled = Boolean(ticketSummary?.summary?.enabled);
  const canCreateTicket = Boolean(ticketSummary?.summary?.enabled && ticketSummary?.summary?.can_create);
  const requestedSessionRef = useRef<string | null>(
    typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("session") : null,
  );
  const requestedNewRef = useRef<boolean>(
    typeof window !== "undefined" && new URLSearchParams(window.location.search).get("new") === "1",
  );
  const [ticketIntent, setTicketIntent] = useState(() => {
    if (typeof window === "undefined") return false;
    const params = new URLSearchParams(window.location.search);
    return !params.get("session") && params.get("intent") === "ticket";
  });
  const ticketIntentRef = useRef(ticketIntent);
  ticketIntentRef.current = ticketIntent;
  const [submittedTickets, setSubmittedTickets] = useState<Record<string, TicketDraftTicketInfo>>({});
  const [ticketUpdates, setTicketUpdates] = useState<Record<string, { ticket_no: string | null; display_status: string }>>({});
  const userId = profile?.id ?? null;
  const level = cacheAccessLevel(profile?.role_keys ?? []);
  const cache = useMemo(() => {
    const store = userId ? openAgentCacheStore() : null;
    return store && userId ? { store, userId, level } : null;
  }, [userId, level]);
  const drafts = useMemo(() => (cache ? { ...cache, session: browserSessionStore() } : null), [cache]);
  const typed = useRef(0);
  const latestInputRef = useRef("");
  const prevCacheUserRef = useRef<string | null | undefined>(undefined);
  if (prevCacheUserRef.current !== userId) {
    prevCacheUserRef.current = userId;
    bootstrappedRef.current = false;
    pendingListRef.current = null;
  }

  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      epoch.current += 1;
      if (pendingListRef.current && !pendingListRef.current.answered) pendingListRef.current = null;
      streamAbort.current?.abort();
    };
  }, []);

  const keepDraft = useCallback((target: string | null, text: string) => {
    if (drafts && aliveRef.current) void saveDraft(drafts, target, text);
  }, [drafts]);

  const showDraft = useCallback((target: string | null, since = typed.current) => {
    if (typed.current !== since) return;
    latestInputRef.current = "";
    setInput("");
    if (drafts) void loadDraft(drafts, target).then((text) => { if (aliveRef.current && typed.current === since) { latestInputRef.current = text; setInput(text); } });
  }, [drafts]);

  const edit = useCallback((text: string) => {
    typed.current += 1;
    latestInputRef.current = text;
    setInput(text);
    keepDraft(sessionId, text);
  }, [keepDraft, sessionId]);

  const [branchMap, setBranchMap] = useState<Record<string, BranchState>>({});
  const [pendingParent, setPendingParent] = useState<string | null>(null);
  const branches = (sessionId ? branchMap[sessionId] : undefined) ?? EMPTY_BRANCHES;

  const keepBranches = useCallback((target: string, next: BranchState) => {
    setBranchMap((map) => ({ ...map, [target]: next }));
    if (cache) void cache.store.set(`branches:${cache.userId}:${target}`, next).catch(() => undefined);
  }, [cache]);

  useEffect(() => {
    if (!cache || !sessionId) return;
    void cache.store.get(`branches:${cache.userId}:${sessionId}`)
      .then((stored) => {
        if (isBranchState(stored)) setBranchMap((map) => (map[sessionId] ? map : { ...map, [sessionId]: stored }));
      })
      .catch(() => undefined);
  }, [cache, sessionId]);

  const followStream = useCallback((runId: string, lastSeq: number) => {
    streamAbort.current?.abort();
    const abort = new AbortController();
    streamAbort.current = abort;
    void followRunStream({
      runId,
      lastSeq,
      signal: abort.signal,
      onOpen: () => dispatch({ type: "CONNECTED" }),
      onEvent: (event) => dispatch({ type: "EVENT", event }),
      onRetry: () => dispatch({ type: "DISCONNECTED" }),
    }).catch((cause) => {
      if (abort.signal.aborted) return;
      if (cache && (cause as { refused?: boolean }).refused) void clearCachedSession(cache.store, cache.userId);
      setNotice({ message: cause instanceof Error ? cause.message : translate.current("streamLost"), action: "reload" });
    }).finally(() => {
      if (streamAbort.current === abort) streamAbort.current = null;
    });
  }, [cache]);

  const hydrateSession = useCallback(async (targetSessionId: string, accept: () => boolean, onBeforeApply?: () => void) => {
    const startGen = getUserGeneration();
    const snapshot = (await apiGet<{ session_id: string; runs: AgentSnapshotRun[] }>(`/business-query/sessions/${encodeURIComponent(targetSessionId)}`)).data;
    if (!accept() || getUserGeneration() !== startGen) return;
    onBeforeApply?.();
    if (cache) void writeCachedSession(cache.store, cache.userId, targetSessionId, snapshot.runs);
    const lastRun = snapshot.runs.at(-1);
    setHistory(snapshot.runs.slice(0, -1).map(turnFromSnapshotRun));
    if (!lastRun) {
      dispatch({ type: "RESET" });
      return;
    }
    dispatch({
      type: "SNAPSHOT_RESTORED",
      snapshot: {
        runId: lastRun.run_id,
        state: lastRun.state,
        question: lastRun.question,
        answer: lastRun.answer,
        sources: lastRun.sources as QuerySourceView[],
        ticketDraft: normalizeTicketDraft(lastRun.ticket_draft),
        latestSeq: lastRun.latest_seq,
        errorCode: lastRun.error_code,
      },
    });
    if (!isTerminalRunState(lastRun.state)) followStream(lastRun.run_id, lastRun.latest_seq);
  }, [cache, followStream]);

  const hasSessionsCtx = Boolean(sessionsCtx);
  const sessionsCtxLoaded = sessionsCtx?.loaded ?? false;
  const sessionsCtxSessionsRef = useRef<AgentSessionSummary[]>(sessionsCtx?.sessions ?? []);
  sessionsCtxSessionsRef.current = sessionsCtx?.sessions ?? [];
  const sessionsCtxErrorRef = useRef<string>(sessionsCtx?.error ?? "");
  sessionsCtxErrorRef.current = sessionsCtx?.error ?? "";
  const sessionsCtxErrorCauseRef = useRef<unknown>(sessionsCtx?.errorCause ?? null);
  sessionsCtxErrorCauseRef.current = sessionsCtx?.errorCause ?? null;

  useEffect(() => {
    if (bootstrappedRef.current) return;
    const requestedSessionId = requestedSessionRef.current;
    const requestedNew = requestedNewRef.current;
    const needsSharedList = hasSessionsCtx && !ticketIntentRef.current && !requestedSessionId && !requestedNew;
    if (needsSharedList && !sessionsCtxLoaded) {
      let pending = pendingListRef.current;
      if (!pending) {
        pending = {
          ticket: ++epoch.current,
          since: typed.current,
          drafted: undefined as string | null | undefined,
          shown: false,
          answered: false,
          offline: false,
          cacheRead: false,
          cachedSessionId: null,
        };
        pendingListRef.current = pending;
      }
      if (cache && !pending.cacheRead) {
        pending.cacheRead = true;
        setSyncing(true);
        void readCachedSession(cache.store, cache.userId, cache.level).then((cached) => {
          if (!cached || pending.answered || !aliveRef.current || pending.ticket !== epoch.current) return;
          pending.shown = true;
          pending.cachedSessionId = cached.session_id;
          setSessionId(cached.session_id);
          setHistory(cached.runs.map(turnFromSnapshotRun));
          if (pending.drafted !== cached.session_id) {
            pending.drafted = cached.session_id;
            showDraft(cached.session_id, pending.since);
          }
          setLoading(false);
          if (pending.offline) {
            setLoadError("");
            setNotice({ message: translate.current("offlineNotice"), action: "reload" });
          }
        });
      }
      return;
    }

    const pending = needsSharedList ? pendingListRef.current : null;
    if (pending) {
      pendingListRef.current = null;
      if (pending.ticket !== epoch.current) {
        bootstrappedRef.current = true;
        return;
      }
    }

    bootstrappedRef.current = true;
    let cancelled = false;
    const ticket = pending ? pending.ticket : ++epoch.current;
    const current = () => !cancelled && aliveRef.current && ticket === epoch.current;
    const since = pending ? pending.since : typed.current;
    const stateRef = pending ?? {
      ticket,
      since,
      drafted: undefined as string | null | undefined,
      shown: false,
      answered: false,
      offline: false,
      cacheRead: false,
      cachedSessionId: null,
    };
    const draftFor = (target: string | null) => {
      if (stateRef.drafted === target) return;
      stateRef.drafted = target;
      showDraft(target, since);
    };
    const accept = () => {
      if (!current()) return false;
      stateRef.answered = true;
      return true;
    };
    if (requestedSessionId) {
      requestedSessionRef.current = null;
      if (typeof window !== "undefined" && window.location.search) {
        window.history.replaceState(window.history.state, "", "/agent");
      }
      setSyncing(false);
      setLoadError("");
      setLoading(true);
      setSessionId(requestedSessionId);
      setHistory([]);
      draftFor(requestedSessionId);
      void (async () => {
        try {
          await hydrateSession(requestedSessionId, accept);
        } catch (cause) {
          if (!current()) return;
          stateRef.answered = true;
          if (cache) void clearCachedSession(cache.store, cache.userId);
          setSessionId(null);
          setHistory([]);
          setLoadError(cause instanceof ApiClientError ? cause.message : translate.current("sessionFailed"));
        } finally {
          if (current()) setLoading(false);
        }
      })();
      return () => {
        cancelled = true;
        if (!stateRef.answered) {
          requestedSessionRef.current = requestedSessionId;
          bootstrappedRef.current = false;
        }
        streamAbort.current?.abort();
      };
    }
    if (ticketIntentRef.current || requestedNew) {
      accept();
      requestedNewRef.current = false;
      if (typeof window !== "undefined" && window.location.search) {
        window.history.replaceState(window.history.state, "", "/agent");
      }
      setSyncing(false);
      setSessionId(null);
      setHistory([]);
      draftFor(null);
      setLoading(false);
      return () => {
        cancelled = true;
        if (!stateRef.answered) bootstrappedRef.current = false;
        streamAbort.current?.abort();
      };
    }
    if (cache && !stateRef.cacheRead) {
      stateRef.cacheRead = true;
      setSyncing(true);
      void readCachedSession(cache.store, cache.userId, cache.level).then((cached) => {
        if (!cached || stateRef.answered || !current()) return;
        stateRef.shown = true;
        stateRef.cachedSessionId = cached.session_id;
        setSessionId(cached.session_id);
        setHistory(cached.runs.map(turnFromSnapshotRun));
        draftFor(cached.session_id);
        setLoading(false);
        if (stateRef.offline) {
          setLoadError("");
          setNotice({ message: translate.current("offlineNotice"), action: "reload" });
        }
      });
    }
    void (async () => {
      try {
        let sessions: AgentSessionSummary[];
        if (hasSessionsCtx) {
          if (sessionsCtxErrorCauseRef.current !== null) throw sessionsCtxErrorCauseRef.current;
          if (sessionsCtxErrorRef.current) throw new Error(sessionsCtxErrorRef.current);
          sessions = sessionsCtxSessionsRef.current;
        } else {
          sessions = (await apiGet<{ sessions: AgentSessionSummary[] }>("/business-query/sessions")).data.sessions;
        }
        if (!current()) return;
        const latest = sessions[0];
        if (!latest) {
          accept();
          if (cache) void clearCachedSession(cache.store, cache.userId);
          setSessionId(null);
          setHistory([]);
          draftFor(null);
        } else {
          const hasInput = typed.current !== since && latestInputRef.current.length > 0;
          const cachedId = stateRef.cachedSessionId;
          const keepCached = hasInput && cachedId !== null && sessions.some((item) => item.session_id === cachedId);
          const targetId = keepCached ? cachedId : latest.session_id;
          const applyTarget = () => {
            setSessionId(targetId);
            if (typed.current !== since && latestInputRef.current.length > 0) {
              draftFor(targetId);
            } else {
              stateRef.drafted = targetId;
              showDraft(targetId, typed.current);
            }
          };
          const deferSwitch = stateRef.shown && targetId !== cachedId;
          if (!deferSwitch) applyTarget();
          await hydrateSession(targetId, accept, deferSwitch ? applyTarget : undefined);
        }
        if (current()) setSyncing(false);
      } catch (cause) {
        if (!current()) return;
        if (cache && isUnreachable(cause)) {
          stateRef.offline = true;
          if (stateRef.shown) {
            setNotice({ message: translate.current("offlineNotice"), action: "reload" });
            return;
          }
        } else {
          stateRef.answered = true;
          if (cache) void clearCachedSession(cache.store, cache.userId);
          setHistory([]);
        }
        setLoadError(cause instanceof ApiClientError ? cause.message : translate.current("unreachable"));
      } finally {
        if (current()) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      if (!stateRef.answered) bootstrappedRef.current = false;
      streamAbort.current?.abort();
    };
  }, [cache, hydrateSession, showDraft, hasSessionsCtx, sessionsCtxLoaded]);

  const revoked = state.error?.code === "ACCESS_REVOKED";
  const previousPhase = useRef(state.phase);
  useEffect(() => {
    const finished = isBusyPhase(previousPhase.current) && !isBusyPhase(state.phase) && state.phase !== "idle";
    previousPhase.current = state.phase;
    if (!cache) return;
    if (revoked) {
      void clearCachedSession(cache.store, cache.userId);
      return;
    }
    if (!finished || !sessionId) return;
    const ticket = epoch.current;
    const startGen = getUserGeneration();
    void apiGet<{ runs: AgentSnapshotRun[] }>(`/business-query/sessions/${encodeURIComponent(sessionId)}`)
      .then(async ({ data }) => {
        if (aliveRef.current && ticket === epoch.current && getUserGeneration() === startGen) await writeCachedSession(cache.store, cache.userId, sessionId, data.runs);
      })
      .catch(() => undefined);
  }, [cache, revoked, sessionId, state.phase]);

  useEffect(() => {
    if (!loading && !loadError) inputRef.current?.focus();
  }, [loading, loadError]);

  const submit = useCallback(async (questionOverride?: string, resend?: Resend) => {
    const question = (resend?.question ?? questionOverride ?? input).trim();
    const fromInput = resend === undefined && questionOverride === undefined;
    if (!question || syncing || isBusyPhase(state.phase) || submitLock.current) return;
    submitLock.current = true;
    setNotice(null);
    const settled = turnFromActiveState(state);
    if (settled) setHistory((previous) => mergeTurns(previous, settled));
    const ids = mergeTurns(history, settled).map((turn) => turn.runId);
    const parent = resend ? resend.parent : visiblePath(ids, branches).at(-1) ?? null;
    const context = ancestryOf(ids, branches, parent);
    setPendingParent(parent);
    dispatch({ type: "SUBMIT", question, sessionId: sessionId ?? "pending" });
    if (fromInput) { latestInputRef.current = ""; setInput(""); }
    setScrollSignal((value) => value + 1);
    let activeSessionId = sessionId;
    const submitEpoch = epoch.current;
    const submitUserId = userId;
    const submitUserGen = getUserGeneration();
    const sameUser = () => getUserGeneration() === submitUserGen;
    const canUpdateUi = () => aliveRef.current && sameUser() && submitEpoch === epoch.current;
    const saveMovedDraft = (targetId: string | null, text: string) => {
      if (!drafts) return;
      if (targetId !== sessionId) {
        const targetVersion = getDraftVersion(drafts, targetId);
        void saveDraft(drafts, sessionId, "");
        if (getDraftVersion(drafts, targetId) === targetVersion) void saveDraft(drafts, targetId, text);
      } else {
        void saveDraft(drafts, targetId, text);
      }
    };
    try {
      if (!activeSessionId) {
        activeSessionId = (await apiPost<{ session_id: string }>("/business-query/sessions")).data.session_id;
        if (!sameUser()) return;
        if (canUpdateUi()) setSessionId(activeSessionId);
      }
      if (!sameUser()) return;
      const created = (await apiPost<{ run_id: string; state: string }>(`/business-query/sessions/${encodeURIComponent(activeSessionId)}/runs`, {
        question,
        client_message_id: createClientMessageId(),
        context_run_ids: context,
      })).data;
      if (!sameUser()) return;
      const nowIso = new Date().toISOString();
      if (!sessionId) {
        const collapsed = truncateSessionTitle(question);
        publishSessionEvent(submitUserId, submitUserGen, {
          type: "upsert",
          session: {
            session_id: activeSessionId,
            title: null,
            display_title: collapsed || null,
            created_at: nowIso,
            updated_at: nowIso,
          },
        });
      } else {
        publishSessionEvent(submitUserId, submitUserGen, {
          type: "touch",
          sessionId: activeSessionId,
          updatedAt: nowIso,
        });
      }
      if (fromInput && drafts) {
        if (canUpdateUi()) {
          const current = latestInputRef.current;
          if (current === "" || current.trim() === question) {
            void saveDraft(drafts, sessionId, "");
            if (activeSessionId !== sessionId) void saveDraft(drafts, activeSessionId, "");
          } else {
            saveMovedDraft(activeSessionId, current);
          }
        } else {
          const sourceVersion = getDraftVersion(drafts, sessionId);
          void loadDraft(drafts, sessionId).then((stored) => {
            if (!sameUser() || getDraftVersion(drafts, sessionId) !== sourceVersion) return;
            if (stored === "" || stored.trim() === question) {
              void saveDraft(drafts, sessionId, "");
              if (activeSessionId !== sessionId) void saveDraft(drafts, activeSessionId, "");
            } else if (activeSessionId !== sessionId) {
              saveMovedDraft(activeSessionId, stored);
            }
          });
        }
      }
      if (!canUpdateUi()) return;
      keepBranches(activeSessionId, addBranch(branches, created.run_id, parent));
      dispatch({ type: "RUN_CREATED", runId: created.run_id });
      followStream(created.run_id, 0);
    } catch (cause) {
      if (!sameUser()) return;
      const targetSessionId = activeSessionId ?? sessionId;
      if (!resend && targetSessionId && targetSessionId !== sessionId) {
        const nowIso = new Date().toISOString();
        publishSessionEvent(submitUserId, submitUserGen, {
          type: "upsert",
          session: {
            session_id: targetSessionId,
            title: null,
            display_title: null,
            created_at: nowIso,
            updated_at: nowIso,
          },
        });
      }
      if (!canUpdateUi()) {
        if (!resend && drafts) {
          const sourceVersion = getDraftVersion(drafts, sessionId);
          void loadDraft(drafts, sessionId).then((stored) => {
            if (!sameUser() || getDraftVersion(drafts, sessionId) !== sourceVersion) return;
            const nextText = stored === "" || stored.trim() === question ? question : stored;
            if (targetSessionId !== sessionId && targetSessionId) saveMovedDraft(targetSessionId, nextText);
            else void saveDraft(drafts, targetSessionId, nextText);
          });
        }
        return;
      }
      let nextResend = resend;
      if (!resend) {
        const current = latestInputRef.current;
        const shouldRestore = current === "" || current.trim() === question;
        const nextText = shouldRestore ? question : current;
        if (shouldRestore) {
          latestInputRef.current = question;
          setInput(question);
        } else {
          nextResend = { question, parent };
        }
        if (drafts) {
          if (targetSessionId !== sessionId && targetSessionId) saveMovedDraft(targetSessionId, nextText);
          else void saveDraft(drafts, targetSessionId, nextText);
        }
      }
      dispatch({ type: "RESET" });
      const message = cause instanceof ApiClientError ? cause.message : cause instanceof Error ? cause.message : translate.current("submitFailed");
      setNotice({ message, action: "submit", resend: nextResend });
    } finally {
      submitLock.current = false;
    }
  }, [branches, drafts, followStream, history, input, keepBranches, sessionId, state, syncing, userId]);

  const submitRef = useRef(submit);
  useEffect(() => { submitRef.current = submit; }, [submit]);

  const cancel = useCallback(async () => {
    if (!state.runId) return;
    try {
      const result = (await apiPost<{ state: string }>(`/business-query/runs/${encodeURIComponent(state.runId)}/cancel`)).data;
      if (result.state === "cancelled") dispatch({ type: "EVENT", event: { seq: state.lastSeq + 1, type: "cancelled", data: { state: "cancelled" } } });
    } catch (cause) {
      setNotice({ message: cause instanceof ApiClientError ? cause.message : translate.current("cancelFailed"), action: null });
    }
  }, [state.lastSeq, state.runId]);

  const retryTurn = useCallback((question: string) => { void submitRef.current(question); }, []);

  const pickSuggestion = useCallback((question: string) => {
    edit(question);
    setNotice(null);
    setTimeout(() => inputRef.current?.focus(), 0);
  }, [edit]);

  const startNewConversation = useCallback(() => {
    if (isBusyPhase(state.phase)) return;
    epoch.current += 1;
    setSyncing(false);
    setTicketIntent(false);
    streamAbort.current?.abort();
    setNotice(null);
    setHistory([]);
    setSessionId(null);
    showDraft(null);
    dispatch({ type: "RESET" });
    setTimeout(() => inputRef.current?.focus(), 0);
  }, [showDraft, state.phase]);

  const startTicketConversation = useCallback(() => {
    if (isBusyPhase(state.phase)) return;
    epoch.current += 1;
    setSyncing(false);
    setTicketIntent(true);
    if (typeof window !== "undefined" && window.location.search) {
      window.history.replaceState(window.history.state, "", "/agent");
    }
    streamAbort.current?.abort();
    setNotice(null);
    setHistory([]);
    setSessionId(null);
    showDraft(null);
    dispatch({ type: "RESET" });
    setTimeout(() => inputRef.current?.focus(), 0);
  }, [showDraft, state.phase]);

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    setHistoryError("");
    setHistoryActionError("");
    try {
      const sessions = (await apiGet<{ sessions: AgentSessionSummary[] }>("/business-query/sessions")).data.sessions;
      const limited = sessions.slice(0, HISTORY_LIMIT);
      setHistoryTruncated(sessions.length > limited.length);
      const entries = await Promise.all(limited.map(async (session): Promise<AgentHistoryEntry> => {
        if (session.display_title !== undefined) {
          return { ...session, title: session.display_title ?? session.title ?? translate.current("emptySession"), runCount: null };
        }
        try {
          const snapshot = (await apiGet<{ runs: AgentSnapshotRun[] }>(`/business-query/sessions/${encodeURIComponent(session.session_id)}`)).data;
          const derived = snapshot.runs.some((run) => run.question.trim()) ? sessionTitleFromRuns(snapshot.runs) : translate.current("emptySession");
          return { ...session, title: session.title ?? derived, runCount: snapshot.runs.length };
        } catch {
          return { ...session, title: session.title ?? translate.current("unreadableSession"), runCount: 0 };
        }
      }));
      setHistoryEntries(entries);
    } catch (cause) {
      setHistoryError(cause instanceof ApiClientError ? cause.message : translate.current("historyFailed"));
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  const switchSession = useCallback(async (targetSessionId: string) => {
    setHistoryOpen(false);
    if (targetSessionId === sessionId) return;
    const ticket = ++epoch.current;
    const current = () => ticket === epoch.current;
    setSyncing(false);
    streamAbort.current?.abort();
    setNotice(null);
    setSessionId(targetSessionId);
    setHistory([]);
    showDraft(targetSessionId);
    dispatch({ type: "RESET" });
    setLoadError("");
    setLoading(true);
    try {
      await hydrateSession(targetSessionId, current);
    } catch (cause) {
      if (current()) setLoadError(cause instanceof ApiClientError ? cause.message : translate.current("sessionFailed"));
    } finally {
      if (current()) setLoading(false);
    }
  }, [hydrateSession, sessionId, showDraft]);

  const renameSession = useCallback(async (targetSessionId: string, title: string) => {
    setHistoryActionError("");
    try {
      const result = (await apiPatch<{ title: string }>(`/business-query/sessions/${encodeURIComponent(targetSessionId)}`, { title })).data;
      setHistoryEntries((entries) => entries.map((entry) => (entry.session_id === targetSessionId ? { ...entry, title: result.title } : entry)));
      sessionsCtx?.patchSessionTitle(targetSessionId, result.title);
    } catch (cause) {
      setHistoryActionError(cause instanceof ApiClientError ? cause.message : translate.current("renameFailed"));
    }
  }, [sessionsCtx]);

  const deleteSession = useCallback(async (targetSessionId: string) => {
    setHistoryActionError("");
    try {
      await apiDelete(`/business-query/sessions/${encodeURIComponent(targetSessionId)}`);
      setHistoryEntries((entries) => entries.filter((entry) => entry.session_id !== targetSessionId));
      keepDraft(targetSessionId, "");
      if (targetSessionId !== sessionId) return;
      startNewConversation();
      if (cache) void clearCachedSession(cache.store, cache.userId);
    } catch (cause) {
      setHistoryActionError(cause instanceof ApiClientError ? cause.message : translate.current("removeFailed"));
    }
  }, [cache, keepDraft, sessionId, startNewConversation]);

  const sessionsSetCurrent = sessionsCtx?.setCurrentSessionId;
  const sessionsSetBusy = sessionsCtx?.setBusy;
  const sessionsRegister = sessionsCtx?.registerHandlers;

  useEffect(() => {
    sessionsSetCurrent?.(sessionId);
  }, [sessionsSetCurrent, sessionId]);

  useEffect(() => {
    sessionsSetBusy?.(busy);
    return () => {
      sessionsSetBusy?.(false);
    };
  }, [sessionsSetBusy, busy]);

  useEffect(() => {
    if (!sessionsRegister) return;
    sessionsRegister({
      onNewConversation: startNewConversation,
      onSelectSession: (targetSessionId) => { void switchSession(targetSessionId); },
      onSessionDeleted: (targetSessionId) => {
        setHistoryEntries((entries) => entries.filter((entry) => entry.session_id !== targetSessionId));
        keepDraft(targetSessionId, "");
        if (targetSessionId === sessionId) {
          startNewConversation();
          if (cache) void clearCachedSession(cache.store, cache.userId);
        }
      },
    });
    return () => { sessionsRegister(null); };
  }, [sessionsRegister, startNewConversation, switchSession, keepDraft, sessionId, cache]);

  const themed = { "data-agent-theme": appearance.theme };

  const allTurns = useMemo(() => mergeTurns(history, turnFromActiveState(state)), [history, state]);
  const ids = useMemo(() => allTurns.map((turn) => turn.runId), [allTurns]);
  const tracked = useMemo(() => (ids.includes("pending") ? addBranch(branches, "pending", pendingParent) : branches), [branches, ids, pendingParent]);
  const shownBranches = busy && state.runId ? revealing(ids, tracked, state.runId) : tracked;
  const byId = useMemo(() => new Map(allTurns.map((turn) => [turn.runId, turn])), [allTurns]);
  const turns = useMemo(() => visiblePath(ids, shownBranches).flatMap((id) => byId.get(id) ?? []), [byId, ids, shownBranches]);
  const versions = useMemo(() => new Map(turns.map((turn) => [turn.runId, versionsOf(ids, shownBranches, turn.runId)])), [ids, shownBranches, turns]);
  const draftContextByRunId = useMemo(() => {
    const branchRunIds = turns.map((turn) => turn.runId);
    const draftRunIds = turns.filter((turn) => turn.ticketDraft).map((turn) => turn.runId);
    const map = new Map<string, string[]>();
    for (const turn of turns) {
      if (!turn.ticketDraft) continue;
      map.set(turn.runId, buildDraftContextRunIds(branchRunIds, turn.runId, 200, draftRunIds));
    }
    return map;
  }, [turns]);
  const hasSubmittedDraft = ticketEnabled && turns.some(
    (turn) => (turn.ticketDraft?.status === "submitted" && turn.ticketDraft.ticket?.id) || submittedTickets[turn.runId],
  );
  useEffect(() => {
    if (!hasSubmittedDraft) return;
    const controller = new AbortController();
    void followTicketsStream({
      signal: controller.signal,
      onEvent: (event) => {
        setTicketUpdates((prev) => ({
          ...prev,
          [event.ticket_id]: {
            ticket_no: event.ticket_no,
            display_status: event.display_status,
          },
        }));
      },
    });
    return () => {
      controller.abort();
    };
  }, [hasSubmittedDraft]);
  const handleDraftSubmitted = useCallback((runId: string, ticket: TicketDraftTicketInfo) => {
    setSubmittedTickets((prev) => ({ ...prev, [runId]: ticket }));
  }, []);

  if (loading) return <div className={`agent-loading ${themeStyles.root}`} {...themed}><LoadingState label={t("preparing")} /></div>;
  if (loadError) return <div className={`agent-loading ${themeStyles.root}`} {...themed}><ErrorState message={loadError} onRetry={() => window.location.reload()} /></div>;

  const editTurn = (runId: string, question: string) => { void submit(undefined, { question, parent: parentOf(ids, branches, runId) }); };
  const chooseVersion = (runId: string) => { if (sessionId) keepBranches(sessionId, selectVersion(ids, branches, runId)); };
  const retryNotice = notice?.action === "submit" ? () => { void submit(undefined, notice.resend); } : notice?.action === "reload" ? () => window.location.reload() : undefined;
  const empty = turns.length === 0;
  const currentSession = sessionId ? sessionsCtx?.sessions.find((item) => item.session_id === sessionId) : undefined;
  const activeSessionTitle = (currentSession?.display_title ?? currentSession?.title)
    || (turns[0]?.question ? truncateSessionTitle(turns[0].question) : t("emptySession"));
  const activeTurn = busy ? turns.at(-1) : undefined;
  const hasThreadStatusRow = Boolean(activeTurn && (activeTurn.toolSteps.length > 0 || !activeTurn.answer));
  const visiblePhaseLabel = state.phase === "idle" || state.phase === "done" || (state.phase === "streaming" && hasThreadStatusRow) ? "" : t(PHASE_KEYS[state.phase]);
  const livePhaseLabel = state.phase === "idle" ? "" : t(PHASE_KEYS[state.phase]);
  const lastTurn = turns.at(-1);
  const lastTurnIsSubmittableDraft = Boolean(
    ticketEnabled &&
    lastTurn?.ticketDraft &&
    lastTurn.ticketDraft.status !== "submitted" &&
    !lastTurn.ticketDraft.ticket?.id &&
    !submittedTickets[lastTurn.runId],
  );

  return <AgentSettingsContext.Provider value={appearance}>
    <div className={`agent-workspace ${themeStyles.root}`} data-testid="page-agent" data-empty={empty ? "true" : "false"} {...themed}>
      <AgentConversationHeader
        empty={empty}
        title={activeSessionTitle}
        sessionId={sessionId}
        busy={busy}
        onNewConversation={startNewConversation}
        onOpenHistory={() => { setHistoryOpen(true); void loadHistory(); }}
        onRenameSession={renameSession}
        onDeleteSession={deleteSession}
      />
      <div className="agent-stage" data-empty={empty ? "true" : "false"}>
        {empty
          ? <div key="content" className="agent-welcome-top" data-testid="agent-welcome"><AgentWelcomeHeading /></div>
          : <AgentThread
            key="content"
            turns={turns}
            versions={versions}
            locked={busy || syncing}
            onEditTurn={editTurn}
            onSelectVersion={chooseVersion}
            onPickSuggestion={pickSuggestion}
            onRetryTurn={retryTurn}
            scrollSignal={scrollSignal}
            ticketEnabled={ticketEnabled}
            draftContextByRunId={draftContextByRunId}
            submittedTickets={submittedTickets}
            ticketUpdates={ticketUpdates}
            onDraftSubmitted={handleDraftSubmitted}
          />}
        <AgentComposer
          key="composer"
          value={input}
          onChange={edit}
          onSubmit={() => { void submit(); }}
          onStop={() => { void cancel(); }}
          busy={busy}
          canStop={Boolean(state.runId)}
          sendDisabled={syncing}
          placeholder={ticketIntent ? t("ticketPlaceholder") : lastTurnIsSubmittableDraft ? t("draftInputPlaceholder") : undefined}
          phaseLabel={visiblePhaseLabel}
          ariaLivePhaseLabel={livePhaseLabel}
          notice={notice?.message ?? null}
          onRetryNotice={retryNotice}
          onDismissNotice={() => setNotice(null)}
          inputRef={inputRef}
          showTicketIntent={canCreateTicket}
          onTicketIntent={startTicketConversation}
          ticketIntentActive={ticketIntent}
          showFootnote={!empty}
        />
        {empty && <div key="suggestions" className="agent-welcome-bottom"><AgentWelcomeSuggestions onPickSuggestion={pickSuggestion} /></div>}
      </div>
    </div>
    <AgentHistoryDialog
      open={historyOpen}
      onOpenChange={setHistoryOpen}
      entries={historyEntries}
      loading={historyLoading}
      error={historyError}
      actionError={historyActionError}
      currentSessionId={sessionId}
      truncated={historyTruncated}
      onSelect={(targetSessionId) => { void switchSession(targetSessionId); }}
      onReload={() => { void loadHistory(); }}
      onRename={(targetSessionId, title) => { void renameSession(targetSessionId, title); }}
      onDelete={(targetSessionId) => { void deleteSession(targetSessionId); }}
    />
  </AgentSettingsContext.Provider>;
}
