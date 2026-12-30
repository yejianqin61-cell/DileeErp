"use client";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { Loader2, MoreHorizontal, Pencil, Search, SquarePen, Ticket, Trash2 } from "lucide-react";
import { useTranslate, type TranslationKey } from "../../features/agent-chat/i18n";
import { groupSessionsByBeijingDay, useAgentSessions } from "../../features/agent-chat/sessions/agent-sessions-context";
import { AgentSettingsContext } from "../../features/agent-chat/settings/settings";
import themeStyles from "../../features/agent-chat/settings/theme.module.css";
import type { AgentSessionSummary } from "../../lib/agent-chat";
import { formatBeijingShort } from "../../lib/audit-time";
import { useTicketSummary } from "../../lib/ticket-summary-context";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";

const GROUP_LABEL_KEYS: Record<"today" | "yesterday" | "earlier", TranslationKey> = {
  today: "groupToday",
  yesterday: "groupYesterday",
  earlier: "groupEarlier",
};

function labelForSession(session: AgentSessionSummary, fallback: string): string {
  const candidate = session.display_title ?? session.title;
  return candidate && candidate.trim() ? candidate : fallback;
}

export function AgentSessionSidebar() {
  const t = useTranslate();
  const pathname = usePathname();
  const router = useRouter();
  const sessionsCtx = useAgentSessions();
  const ticketSummary = useTicketSummary();
  const { theme } = useContext(AgentSettingsContext);

  const [query, setQuery] = useState("");
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<{ top: number; left: number } | null>(null);
  const [editing, setEditing] = useState<{ sessionId: string; title: string } | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [busyHintVisible, setBusyHintVisible] = useState(false);

  const listRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const menuContentRef = useRef<HTMLDivElement | null>(null);
  const triggerRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const menuActionChosenRef = useRef(false);
  const pendingDeleteReturnFocusRef = useRef<string | null>(null);

  const isOnAgent = pathname === "/agent";
  const isOnTickets = pathname === "/agent/tickets" || pathname.startsWith("/agent/tickets/");
  const pendingCount = ticketSummary?.summary?.action_required ?? 0;

  const busy = sessionsCtx?.busy ?? false;

  useEffect(() => {
    if (!busy) setBusyHintVisible(false);
  }, [busy]);

  const emptyLabel = t("emptySession");
  const filteredSessions = useMemo(() => {
    const all = sessionsCtx?.sessions ?? [];
    const normalized = query.trim().toLowerCase();
    if (!normalized) return all;
    return all.filter((session) => labelForSession(session, emptyLabel).toLowerCase().includes(normalized));
  }, [sessionsCtx?.sessions, query, emptyLabel]);

  const groups = useMemo(() => groupSessionsByBeijingDay(filteredSessions), [filteredSessions]);

  if (!sessionsCtx) return null;

  function openMenuFor(sessionId: string) {
    const trigger = triggerRefs.current.get(sessionId);
    if (trigger) {
      const rect = trigger.getBoundingClientRect();
      const top = Math.min(rect.bottom + 4, Math.max(8, window.innerHeight - 120));
      const left = Math.min(Math.max(8, rect.right - 136), Math.max(8, window.innerWidth - 152));
      setMenuAnchor({ top, left });
    } else {
      setMenuAnchor(null);
    }
    menuActionChosenRef.current = false;
    setMenuOpenId(sessionId);
  }

  function handleMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const container = menuContentRef.current;
    if (!container) return;
    const items = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(index + 1) % items.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(index - 1 + items.length) % items.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  }

  function handleNewConversation() {
    if (busy) {
      setBusyHintVisible(true);
      return;
    }
    setMenuOpenId(null);
    if (isOnAgent) {
      const handlers = sessionsCtx?.getHandlers();
      if (handlers?.onNewConversation) {
        handlers.onNewConversation();
        return;
      }
    }
    router.push("/agent?new=1");
  }

  function handleSelectSession(sessionId: string) {
    if (busy) {
      setBusyHintVisible(true);
      return;
    }
    setMenuOpenId(null);
    if (isOnAgent) {
      const handlers = sessionsCtx?.getHandlers();
      if (handlers?.onSelectSession) {
        handlers.onSelectSession(sessionId);
        return;
      }
    }
    router.push(`/agent?session=${encodeURIComponent(sessionId)}`);
  }

  async function handleRenameKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (!editing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      setEditing(null);
      return;
    }
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    const title = editing.title.trim();
    if (!title) return;
    const targetId = editing.sessionId;
    setEditing(null);
    await sessionsCtx?.renameSession(targetId, title);
  }

  return <>
    <aside className="agent-sidebar" data-testid="agent-sidebar" aria-label={t("appName")}>
      <h2 className="agent-sidebar-heading">{t("appName")}</h2>
      <button
        type="button"
        className={cn("agent-sidebar-row", isOnAgent && !sessionsCtx.currentSessionId && "agent-sidebar-row-active")}
        onClick={handleNewConversation}
        disabled={busy}
        title={busy ? t("busyHint") : t("newConversationHint")}
        data-testid="agent-sidebar-new"
      >
        <SquarePen size={16} strokeWidth={1.6} aria-hidden="true" />
        <span>{t("newChatShort")}</span>
      </button>
      <label className="agent-sidebar-search">
        <Search size={16} strokeWidth={1.6} aria-hidden="true" />
        <input
          ref={searchInputRef}
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t("searchConversations")}
          aria-label={t("searchConversations")}
          data-testid="agent-sidebar-search"
        />
      </label>
      <Link
        href="/agent/tickets"
        className={cn("agent-sidebar-row", isOnTickets && "agent-sidebar-row-active")}
        aria-current={isOnTickets ? "page" : undefined}
        data-testid="agent-sidebar-tickets"
      >
        <Ticket size={16} strokeWidth={1.6} aria-hidden="true" />
        <span>{t("tickets")}</span>
        {pendingCount > 0 && (
          <span className="agent-sidebar-badge" data-testid="agent-sidebar-tickets-pending">
            {t("ticketsPendingCount", { count: pendingCount })}
          </span>
        )}
      </Link>

      {busyHintVisible && busy && (
        <p className="agent-sidebar-hint" role="status" data-testid="agent-sidebar-busy-hint">
          {t("busyHint")}
        </p>
      )}
      {sessionsCtx.actionError && (
        <p className="agent-sidebar-error" role="alert" data-testid="agent-sidebar-action-error">
          {sessionsCtx.actionError}
        </p>
      )}

      <div className="agent-sidebar-list-wrap" ref={listRef}>
        {sessionsCtx.loading && !sessionsCtx.loaded && (
          <p className="agent-sidebar-hint" data-testid="agent-sidebar-loading">
            <Loader2 size={12} className="spin" aria-hidden="true" /> {t("historyLoading")}
          </p>
        )}
        {!sessionsCtx.loading && sessionsCtx.error && (
          <div className="agent-sidebar-error" role="alert" data-testid="agent-sidebar-error">
            <div>{sessionsCtx.error}</div>
            <Button variant="secondary" size="sm" onClick={() => void sessionsCtx.reload()}>
              {t("historyReload")}
            </Button>
          </div>
        )}
        {sessionsCtx.loaded && !sessionsCtx.error && groups.length === 0 && (
          <p className="agent-sidebar-hint" data-testid="agent-sidebar-empty">
            {query.trim() ? t("noSearchResults") : t("historyEmpty")}
          </p>
        )}
        {groups.map((group) => (
          <section key={group.key} data-testid={`agent-sidebar-group-${group.key}`}>
            <div className="agent-sidebar-cap">{t(GROUP_LABEL_KEYS[group.key])}</div>
            <ul className="agent-sidebar-group">
              {group.items.map((session) => {
                const label = labelForSession(session, emptyLabel);
                const isActive = isOnAgent && session.session_id === sessionsCtx.currentSessionId;
                const isEditing = editing?.sessionId === session.session_id;
                const isMenuOpen = menuOpenId === session.session_id;
                const deleteDisabled = busy && isActive;
                return (
                  <li
                    key={session.session_id}
                    className={cn("agent-sidebar-item", isActive && "agent-sidebar-item-active")}
                    data-testid="agent-sidebar-row"
                  >
                    {isEditing ? (
                      <input
                        className="agent-sidebar-rename"
                        aria-label={t("sessionName")}
                        autoFocus
                        maxLength={100}
                        value={editing.title}
                        onChange={(event) => setEditing({ sessionId: session.session_id, title: event.target.value })}
                        onKeyDown={(event) => void handleRenameKeyDown(event)}
                        onBlur={() => setEditing(null)}
                      />
                    ) : (
                      <>
                        <button
                          type="button"
                          className="agent-sidebar-item-btn"
                          aria-current={isActive ? "true" : undefined}
                          aria-disabled={busy ? "true" : undefined}
                          title={formatBeijingShort(session.updated_at)}
                          data-testid="agent-sidebar-item"
                          data-session-id={session.session_id}
                          onClick={() => handleSelectSession(session.session_id)}
                        >
                          {label}
                        </button>
                        <DialogPrimitive.Root
                          open={isMenuOpen}
                          modal={false}
                          onOpenChange={(next) => {
                            if (next) openMenuFor(session.session_id);
                            else setMenuOpenId((prev) => (prev === session.session_id ? null : prev));
                          }}
                        >
                          <DialogPrimitive.Trigger asChild>
                            <button
                              ref={(el) => {
                                if (el) triggerRefs.current.set(session.session_id, el);
                                else triggerRefs.current.delete(session.session_id);
                              }}
                              type="button"
                              className="agent-sidebar-item-more"
                              aria-label={t("sessionActions")}
                              title={t("sessionActions")}
                              aria-haspopup="menu"
                              aria-expanded={isMenuOpen}
                              data-testid="agent-sidebar-more"
                              onClick={(event) => event.stopPropagation()}
                            >
                              <MoreHorizontal size={15} strokeWidth={1.6} />
                            </button>
                          </DialogPrimitive.Trigger>
                          <DialogPrimitive.Portal>
                            <DialogPrimitive.Content
                              ref={menuContentRef}
                              aria-describedby={undefined}
                              className={cn("agent-sidebar-menu", themeStyles.root)}
                              data-agent-theme={theme}
                              data-testid="agent-sidebar-menu"
                              style={menuAnchor ? { top: `${menuAnchor.top}px`, left: `${menuAnchor.left}px` } : undefined}
                              onKeyDown={handleMenuKeyDown}
                              onOpenAutoFocus={(event) => {
                                event.preventDefault();
                                const first = menuContentRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
                                first?.focus();
                              }}
                              onCloseAutoFocus={(event) => {
                                if (menuActionChosenRef.current) {
                                  event.preventDefault();
                                  menuActionChosenRef.current = false;
                                  return;
                                }
                                event.preventDefault();
                                triggerRefs.current.get(session.session_id)?.focus();
                              }}
                              onPointerDownOutside={(event) => {
                                const trigger = triggerRefs.current.get(session.session_id);
                                if (trigger && trigger.contains(event.target as Node)) return;
                                setMenuOpenId(null);
                              }}
                            >
                              <DialogPrimitive.Title id={`session-menu-title-${session.session_id}`} className="sr-only">{t("sessionActions")}</DialogPrimitive.Title>
                              <div
                                role="menu"
                                className="agent-sidebar-menu-list"
                                aria-labelledby={`session-menu-title-${session.session_id}`}
                                aria-describedby={deleteDisabled ? `busy-delete-hint-${session.session_id}` : undefined}
                              >
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="agent-sidebar-menu-item"
                                  onClick={() => {
                                    menuActionChosenRef.current = true;
                                    setMenuOpenId(null);
                                    setEditing({ sessionId: session.session_id, title: label });
                                  }}
                                >
                                  <Pencil size={13} strokeWidth={1.6} aria-hidden="true" />
                                  <span>{t("rename")}</span>
                                </button>
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="agent-sidebar-menu-item agent-sidebar-menu-item-danger"
                                  disabled={deleteDisabled}
                                  aria-disabled={deleteDisabled ? "true" : undefined}
                                  title={deleteDisabled ? t("busyDeleteCurrentHint") : undefined}
                                  onClick={() => {
                                    if (deleteDisabled) return;
                                    menuActionChosenRef.current = true;
                                    pendingDeleteReturnFocusRef.current = session.session_id;
                                    setMenuOpenId(null);
                                    setRemoving(session.session_id);
                                  }}
                                >
                                  <Trash2 size={13} strokeWidth={1.6} aria-hidden="true" />
                                  <span>{t("remove")}</span>
                                </button>
                              </div>
                              {deleteDisabled && (
                                <p
                                  id={`busy-delete-hint-${session.session_id}`}
                                  className="agent-sidebar-menu-hint"
                                  data-testid="agent-sidebar-menu-busy-hint"
                                >
                                  {t("busyDeleteCurrentHint")}
                                </p>
                              )}
                            </DialogPrimitive.Content>
                          </DialogPrimitive.Portal>
                        </DialogPrimitive.Root>
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>

      {sessionsCtx.truncated && (
        <div className="agent-sidebar-foot" data-testid="agent-sidebar-truncated">
          {t("historyTruncated")}
        </div>
      )}
    </aside>

    <Dialog open={removing !== null} onOpenChange={(next) => { if (!next) setRemoving(null); }}>
      <DialogContent
        role="alertdialog"
        className={themeStyles.root}
        data-agent-theme={theme}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const returnId = pendingDeleteReturnFocusRef.current;
          pendingDeleteReturnFocusRef.current = null;
          const trigger = returnId ? triggerRefs.current.get(returnId) : undefined;
          if (trigger && trigger.isConnected) {
            trigger.focus();
            return;
          }
          searchInputRef.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>{t("removeTitle")}</DialogTitle>
          <DialogDescription>{t("removeDescription")}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="secondary" onClick={() => setRemoving(null)}>{t("cancel")}</Button>
          <Button
            onClick={() => {
              const target = removing;
              setRemoving(null);
              if (target) void sessionsCtx.deleteSession(target);
            }}
          >
            {t("removeConfirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}
