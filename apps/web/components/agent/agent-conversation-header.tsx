"use client";

import Link from "next/link";
import { useContext, useRef, useState } from "react";
import { History, SquarePen, Ticket } from "lucide-react";
import { useTranslate } from "../../features/agent-chat/i18n";
import { AgentSettingsContext } from "../../features/agent-chat/settings/settings";
import themeStyles from "../../features/agent-chat/settings/theme.module.css";
import { useTicketSummary } from "../../lib/ticket-summary-context";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { AgentSessionMenu } from "./agent-session-menu";

export function AgentConversationHeader({
  empty,
  title,
  sessionId,
  busy,
  onNewConversation,
  onOpenHistory,
  onRenameSession,
  onDeleteSession,
}: {
  empty: boolean;
  title: string;
  sessionId: string | null;
  busy: boolean;
  onNewConversation: () => void;
  onOpenHistory: () => void;
  onRenameSession: (sessionId: string, title: string) => Promise<void>;
  onDeleteSession: (sessionId: string) => Promise<void>;
}) {
  const t = useTranslate();
  const { theme } = useContext(AgentSettingsContext);
  const ticketSummary = useTicketSummary();
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const blockedHint = busy ? t("busyHint") : undefined;
  const pendingCount = ticketSummary?.summary?.action_required ?? 0;

  async function submitRename(event: React.FormEvent) {
    event.preventDefault();
    const next = renameValue.trim();
    if (!next || !sessionId) return;
    setRenameOpen(false);
    await onRenameSession(sessionId, next);
  }

  return <>
    <header
      className={cn("agent-topbar", empty && "agent-topbar-empty")}
      data-testid="agent-topbar"
    >
      <div className="agent-topbar-left">
        <span
          className="agent-topbar-title"
          title={empty ? undefined : title}
          data-testid="agent-topbar-title"
        >
          {empty ? t("appName") : title}
        </span>
      </div>
      <div className="agent-topbar-right">
        <div className="agent-topbar-mobile">
          <Link
            href="/agent/tickets"
            className="agent-topbar-tickets"
            aria-label={pendingCount > 0 ? `${t("tickets")} ${t("ticketsPendingCount", { count: pendingCount })}` : t("tickets")}
            data-testid="agent-topbar-tickets"
          >
            <Ticket size={15} strokeWidth={1.6} aria-hidden="true" />
            <span>{t("tickets")}</span>
            {pendingCount > 0 && (
              <span className="agent-topbar-tickets-badge" data-testid="agent-topbar-tickets-pending">
                {pendingCount}
              </span>
            )}
          </Link>
          <Button
            variant="ghost"
            size="icon"
            onClick={onOpenHistory}
            disabled={busy}
            title={blockedHint ?? t("historyHint")}
            aria-label={t("history")}
            data-testid="agent-history-open"
          >
            <History size={16} strokeWidth={1.6} />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            onClick={onNewConversation}
            disabled={busy}
            title={blockedHint ?? t("newConversationHint")}
            aria-label={t("newConversation")}
            data-testid="agent-new-conversation"
          >
            <SquarePen size={16} strokeWidth={1.6} />
          </Button>
        </div>

        {!empty && sessionId && (
          <AgentSessionMenu
            idSuffix={`topbar-${sessionId}`}
            menuTestId="agent-topbar-menu"
            triggerTestId="agent-topbar-more"
            triggerClassName="agent-topbar-more"
            triggerIconSize={18}
            deleteDisabled={busy}
            onTriggerRef={(el) => { triggerRef.current = el; }}
            onRename={() => {
              setRenameValue(title);
              setRenameOpen(true);
            }}
            onDelete={() => setDeleteOpen(true)}
          />
        )}
      </div>
    </header>

    <Dialog open={renameOpen} onOpenChange={setRenameOpen}>
      <DialogContent className={themeStyles.root} data-agent-theme={theme}>
        <DialogHeader>
          <DialogTitle>{t("rename")}</DialogTitle>
          <DialogDescription>{t("sessionName")}</DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => void submitRename(event)} className="agent-rename-form">
          <input
            className="agent-sidebar-rename"
            aria-label={t("sessionName")}
            autoFocus
            maxLength={100}
            value={renameValue}
            onChange={(event) => setRenameValue(event.target.value)}
          />
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setRenameOpen(false)}>{t("cancel")}</Button>
            <Button type="submit" disabled={!renameValue.trim()}>{t("rename")}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>

    <Dialog open={deleteOpen} onOpenChange={setDeleteOpen}>
      <DialogContent
        role="alertdialog"
        className={themeStyles.root}
        data-agent-theme={theme}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const trigger = triggerRef.current;
          if (trigger && trigger.isConnected) trigger.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>{t("removeTitle")}</DialogTitle>
          <DialogDescription>{t("removeDescription")}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="secondary" onClick={() => setDeleteOpen(false)}>{t("cancel")}</Button>
          <Button
            onClick={() => {
              const target = sessionId;
              setDeleteOpen(false);
              if (target) void onDeleteSession(target);
            }}
          >
            {t("removeConfirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}
