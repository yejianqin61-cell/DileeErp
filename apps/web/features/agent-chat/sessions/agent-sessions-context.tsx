"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ApiClientError, apiDelete, apiGet, apiPatch } from "../../../lib/api-client";
import type { AgentSessionSummary } from "../../../lib/agent-chat";
import { formatBeijingDate } from "../../../lib/audit-time";
import { useSessionProfile } from "../../../lib/session-context";
import { translatorFor } from "../i18n";
import { AgentSettingsContext } from "../settings/settings";

export const SIDEBAR_SESSION_LIMIT = 20;

export type SessionGroupKey = "today" | "yesterday" | "earlier";

export type SessionGroup = {
  key: SessionGroupKey;
  items: AgentSessionSummary[];
};

export type SessionHandlers = {
  onNewConversation?: () => void;
  onSelectSession?: (sessionId: string) => void;
  onSessionDeleted?: (sessionId: string) => void;
};

export type AgentSessionsContextValue = {
  sessions: AgentSessionSummary[];
  truncated: boolean;
  loading: boolean;
  loaded: boolean;
  error: string;
  errorCause: unknown;
  actionError: string;
  currentSessionId: string | null;
  busy: boolean;
  reload: () => Promise<void>;
  upsertSession: (session: AgentSessionSummary) => void;
  touchSession: (sessionId: string, updatedAt?: string) => void;
  patchSessionTitle: (sessionId: string, title: string) => void;
  renameSession: (sessionId: string, title: string) => Promise<boolean>;
  deleteSession: (sessionId: string) => Promise<boolean>;
  setCurrentSessionId: (sessionId: string | null) => void;
  setBusy: (busy: boolean) => void;
  registerHandlers: (handlers: SessionHandlers | null) => void;
  getHandlers: () => SessionHandlers | null;
  clearActionError: () => void;
};

export const AgentSessionsContext = createContext<AgentSessionsContextValue | null>(null);

export function useAgentSessions() {
  return useContext(AgentSessionsContext);
}

export function groupSessionsByBeijingDay(
  sessions: readonly AgentSessionSummary[],
  now: Date = new Date(),
): SessionGroup[] {
  const todayKey = formatBeijingDate(now);
  const yesterdayKey = formatBeijingDate(new Date(now.getTime() - 86_400_000));
  const buckets: Record<SessionGroupKey, AgentSessionSummary[]> = {
    today: [],
    yesterday: [],
    earlier: [],
  };
  for (const session of sessions) {
    const dayKey = formatBeijingDate(session.updated_at);
    if (dayKey === todayKey) buckets.today.push(session);
    else if (dayKey === yesterdayKey) buckets.yesterday.push(session);
    else buckets.earlier.push(session);
  }
  const result: SessionGroup[] = [];
  for (const key of ["today", "yesterday", "earlier"] as const) {
    if (buckets[key].length > 0) result.push({ key, items: buckets[key] });
  }
  return result;
}

let activeUserId: string | null | undefined = undefined;
let userGeneration = 0;

export function syncActiveUser(userId: string | null): number {
  if (activeUserId !== userId) {
    activeUserId = userId;
    userGeneration += 1;
  }
  return userGeneration;
}

export function getUserGeneration(): number {
  return userGeneration;
}

export function AgentSessionsProvider({ children }: { children: ReactNode }) {
  const profile = useSessionProfile();
  const userId = profile?.id ?? null;
  syncActiveUser(userId);
  const userKey = userId ?? "__anon__";
  return <AgentSessionsProviderInner key={userKey}>{children}</AgentSessionsProviderInner>;
}

function AgentSessionsProviderInner({ children }: { children: ReactNode }) {
  const { settings } = useContext(AgentSettingsContext);
  const translateRef = useRef(translatorFor(settings.locale));
  translateRef.current = translatorFor(settings.locale);

  const [allSessions, setAllSessions] = useState<AgentSessionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [errorCause, setErrorCause] = useState<unknown>(null);
  const [actionError, setActionError] = useState("");
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const handlersRef = useRef<SessionHandlers | null>(null);
  const requestSeqRef = useRef(0);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  const reload = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setError("");
    setErrorCause(null);
    try {
      const response = await apiGet<{ sessions: AgentSessionSummary[] }>("/business-query/sessions");
      if (!aliveRef.current || seq !== requestSeqRef.current) return;
      setAllSessions(response.data.sessions);
      setLoaded(true);
    } catch (cause) {
      if (!aliveRef.current || seq !== requestSeqRef.current) return;
      setErrorCause(cause);
      setError(cause instanceof ApiClientError ? cause.message : translateRef.current("historyFailed"));
      setLoaded(true);
    } finally {
      if (aliveRef.current && seq === requestSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const upsertSession = useCallback((session: AgentSessionSummary) => {
    if (!aliveRef.current) return;
    setAllSessions((prev) => {
      const existing = prev.find((item) => item.session_id === session.session_id);
      if (existing) {
        const merged = {
          ...existing,
          ...session,
          title: session.title !== undefined ? session.title : existing.title,
          display_title: session.display_title !== undefined ? session.display_title : existing.display_title,
        };
        return [merged, ...prev.filter((item) => item.session_id !== session.session_id)];
      }
      return [session, ...prev];
    });
  }, []);

  const touchSession = useCallback((sessionId: string, updatedAt = new Date().toISOString()) => {
    if (!aliveRef.current) return;
    setAllSessions((prev) => {
      const existing = prev.find((item) => item.session_id === sessionId);
      if (!existing) return prev;
      return [{ ...existing, updated_at: updatedAt }, ...prev.filter((item) => item.session_id !== sessionId)];
    });
  }, []);

  const patchSessionTitle = useCallback((sessionId: string, title: string) => {
    if (!aliveRef.current) return;
    setAllSessions((prev) => prev.map((item) => (
      item.session_id === sessionId ? { ...item, title, display_title: title } : item
    )));
  }, []);

  const renameSession = useCallback(async (sessionId: string, title: string) => {
    setActionError("");
    try {
      const result = (await apiPatch<{ title: string }>(`/business-query/sessions/${encodeURIComponent(sessionId)}`, { title })).data;
      if (!aliveRef.current) return false;
      patchSessionTitle(sessionId, result.title);
      return true;
    } catch (cause) {
      if (!aliveRef.current) return false;
      setActionError(cause instanceof ApiClientError ? cause.message : translateRef.current("renameFailed"));
      return false;
    }
  }, [patchSessionTitle]);

  const deleteSession = useCallback(async (sessionId: string) => {
    setActionError("");
    try {
      await apiDelete(`/business-query/sessions/${encodeURIComponent(sessionId)}`);
      if (!aliveRef.current) return false;
      setAllSessions((prev) => prev.filter((item) => item.session_id !== sessionId));
      handlersRef.current?.onSessionDeleted?.(sessionId);
      return true;
    } catch (cause) {
      if (!aliveRef.current) return false;
      setActionError(cause instanceof ApiClientError ? cause.message : translateRef.current("removeFailed"));
      return false;
    }
  }, []);

  const registerHandlers = useCallback((handlers: SessionHandlers | null) => {
    handlersRef.current = handlers;
  }, []);

  const getHandlers = useCallback(() => handlersRef.current, []);

  const clearActionError = useCallback(() => setActionError(""), []);

  const sessions = useMemo(() => allSessions.slice(0, SIDEBAR_SESSION_LIMIT), [allSessions]);
  const truncated = allSessions.length > SIDEBAR_SESSION_LIMIT;

  const value = useMemo<AgentSessionsContextValue>(() => ({
    sessions,
    truncated,
    loading,
    loaded,
    error,
    errorCause,
    actionError,
    currentSessionId,
    busy,
    reload,
    upsertSession,
    touchSession,
    patchSessionTitle,
    renameSession,
    deleteSession,
    setCurrentSessionId,
    setBusy,
    registerHandlers,
    getHandlers,
    clearActionError,
  }), [
    sessions,
    truncated,
    loading,
    loaded,
    error,
    errorCause,
    actionError,
    currentSessionId,
    busy,
    reload,
    upsertSession,
    touchSession,
    patchSessionTitle,
    renameSession,
    deleteSession,
    registerHandlers,
    getHandlers,
    clearActionError,
  ]);

  return <AgentSessionsContext.Provider value={value}>{children}</AgentSessionsContext.Provider>;
}
