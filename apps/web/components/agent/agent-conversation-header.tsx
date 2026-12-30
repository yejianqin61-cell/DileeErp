"use client";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useContext, useRef, useState } from "react";
import { History, MoreHorizontal, Pencil, SquarePen, Trash2 } from "lucide-react";
import { useTranslate } from "../../features/agent-chat/i18n";
import { AgentSettingsContext } from "../../features/agent-chat/settings/settings";
import themeStyles from "../../features/agent-chat/settings/theme.module.css";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";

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
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<{ top: number; left: number } | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuContentRef = useRef<HTMLDivElement | null>(null);
  const actionChosenRef = useRef(false);

  const blockedHint = busy ? t("busyHint") : undefined;

  function openMenu() {
    const trigger = triggerRef.current;
    if (trigger) {
      const rect = trigger.getBoundingClientRect();
      const top = Math.min(rect.bottom + 4, Math.max(8, window.innerHeight - 120));
      const left = Math.min(Math.max(8, rect.right - 136), Math.max(8, window.innerWidth - 152));
      setMenuAnchor({ top, left });
    } else {
      setMenuAnchor(null);
    }
    actionChosenRef.current = false;
    setMenuOpen(true);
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
        <span className="agent-topbar-title" data-testid="agent-topbar-title">
          {empty ? t("appName") : title}
        </span>
      </div>
      <div className="agent-topbar-right">
        <div className="agent-topbar-mobile">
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
          <DialogPrimitive.Root
            open={menuOpen}
            modal={false}
            onOpenChange={(next) => {
              if (next) openMenu();
              else setMenuOpen(false);
            }}
          >
            <DialogPrimitive.Trigger asChild>
              <button
                ref={triggerRef}
                type="button"
                className="agent-topbar-more"
                aria-label={t("sessionActions")}
                title={t("sessionActions")}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                data-testid="agent-topbar-more"
              >
                <MoreHorizontal size={18} strokeWidth={1.6} />
              </button>
            </DialogPrimitive.Trigger>
            <DialogPrimitive.Portal>
              <DialogPrimitive.Content
                ref={menuContentRef}
                role="menu"
                aria-label={t("sessionActions")}
                className={cn("agent-sidebar-menu", themeStyles.root)}
                data-agent-theme={theme}
                data-testid="agent-topbar-menu"
                style={menuAnchor ? { top: `${menuAnchor.top}px`, left: `${menuAnchor.left}px` } : undefined}
                onKeyDown={handleMenuKeyDown}
                onOpenAutoFocus={(event) => {
                  event.preventDefault();
                  const first = menuContentRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
                  first?.focus();
                }}
                onCloseAutoFocus={(event) => {
                  if (actionChosenRef.current) {
                    event.preventDefault();
                    actionChosenRef.current = false;
                    return;
                  }
                  event.preventDefault();
                  triggerRef.current?.focus();
                }}
                onPointerDownOutside={(event) => {
                  if (triggerRef.current && triggerRef.current.contains(event.target as Node)) return;
                  setMenuOpen(false);
                }}
              >
                <DialogPrimitive.Title className="sr-only">{t("sessionActions")}</DialogPrimitive.Title>
                <button
                  type="button"
                  role="menuitem"
                  className="agent-sidebar-menu-item"
                  onClick={() => {
                    actionChosenRef.current = true;
                    setMenuOpen(false);
                    setRenameValue(title);
                    setRenameOpen(true);
                  }}
                >
                  <Pencil size={13} strokeWidth={1.6} aria-hidden="true" />
                  <span>{t("rename")}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="agent-sidebar-menu-item agent-sidebar-menu-item-danger"
                  disabled={busy}
                  aria-disabled={busy ? "true" : undefined}
                  title={busy ? t("busyDeleteCurrentHint") : undefined}
                  onClick={() => {
                    if (busy) return;
                    actionChosenRef.current = true;
                    setMenuOpen(false);
                    setDeleteOpen(true);
                  }}
                >
                  <Trash2 size={13} strokeWidth={1.6} aria-hidden="true" />
                  <span>{t("remove")}</span>
                </button>
                {busy && (
                  <p className="agent-sidebar-menu-hint">{t("busyDeleteCurrentHint")}</p>
                )}
              </DialogPrimitive.Content>
            </DialogPrimitive.Portal>
          </DialogPrimitive.Root>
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
      <DialogContent role="alertdialog" className={themeStyles.root} data-agent-theme={theme}>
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
