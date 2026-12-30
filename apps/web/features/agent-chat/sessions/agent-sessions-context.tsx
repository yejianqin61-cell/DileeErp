"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ApiClientError, apiDelete, apiGet, apiPatch } from "../../../lib/api-client";
import type { AgentSessionSummary } from "../../../lib/agent-chat";
import { formatBeijingDate } from "../../../lib/audit-time";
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
  actionError: string;
  currentSessionId: string | null;
  busy: boolean;
  reload: () => Promise<void>;
  upsertSession: (session: AgentSessionSummary) => void;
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

export function AgentSessionsProvider({ children }: { children: ReactNode }) {
  const { settings } = useContext(AgentSettingsContext);
  const translateRef = useRef(translatorFor(settings.locale));
  translateRef.current = translatorFor(settings.locale);

  const [allSessions, setAllSessions] = useState<AgentSessionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const handlersRef = useRef<SessionHandlers | null>(null);
  const requestSeqRef = useRef(0);

  const reload = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setError("");
    try {
      const response = await apiGet<{ sessions: AgentSessionSummary[] }>("/business-query/sessions");
      if (seq !== requestSeqRef.current) return;
      setAllSessions(response.data.sessions);
      setLoaded(true);
    } catch (cause) {
      if (seq !== requestSeqRef.current) return;
      setError(cause instanceof ApiClientError ? cause.message : translateRef.current("historyFailed"));
      setLoaded(true);
    } finally {
      if (seq === requestSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const upsertSession = useCallback((session: AgentSessionSummary) => {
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

  const renameSession = useCallback(async (sessionId: string, title: string) => {
    setActionError("");
    try {
      const result = (await apiPatch<{ title: string }>(`/business-query/sessions/${encodeURIComponent(sessionId)}`, { title })).data;
      setAllSessions((prev) => prev.map((item) => (
        item.session_id === sessionId ? { ...item, title: result.title, display_title: result.title } : item
      )));
      return true;
    } catch (cause) {
      setActionError(cause instanceof ApiClientError ? cause.message : translateRef.current("renameFailed"));
      return false;
    }
  }, []);

  const deleteSession = useCallback(async (sessionId: string) => {
    setActionError("");
    try {
      await apiDelete(`/business-query/sessions/${encodeURIComponent(sessionId)}`);
      setAllSessions((prev) => prev.filter((item) => item.session_id !== sessionId));
      handlersRef.current?.onSessionDeleted?.(sessionId);
      return true;
    } catch (cause) {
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
    actionError,
    currentSessionId,
    busy,
    reload,
    upsertSession,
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
    actionError,
    currentSessionId,
    busy,
    reload,
    upsertSession,
    renameSession,
    deleteSession,
    registerHandlers,
    getHandlers,
    clearActionError,
  ]);

  return <AgentSessionsContext.Provider value={value}>{children}</AgentSessionsContext.Provider>;
}
