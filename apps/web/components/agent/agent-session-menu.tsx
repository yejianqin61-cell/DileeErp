"use client";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useContext, useRef, useState } from "react";
import { MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { useTranslate } from "../../features/agent-chat/i18n";
import { AgentSettingsContext } from "../../features/agent-chat/settings/settings";
import themeStyles from "../../features/agent-chat/settings/theme.module.css";
import { cn } from "../../lib/utils";

export function AgentSessionMenu({
  idSuffix,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  menuTestId,
  triggerTestId,
  triggerClassName,
  triggerIconSize = 15,
  deleteDisabled = false,
  onRename,
  onDelete,
  onTriggerRef,
  testIdOnContainer = false,
}: {
  idSuffix: string;
  open?: boolean;
  onOpenChange?: (next: boolean) => void;
  menuTestId: string;
  triggerTestId: string;
  triggerClassName: string;
  triggerIconSize?: number;
  deleteDisabled?: boolean;
  onRename: () => void;
  onDelete: () => void;
  onTriggerRef?: (el: HTMLButtonElement | null) => void;
  testIdOnContainer?: boolean;
}) {
  const t = useTranslate();
  const { theme } = useContext(AgentSettingsContext);
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<{ top: number; left: number } | null>(null);
  const localTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuContentRef = useRef<HTMLDivElement | null>(null);
  const actionChosenRef = useRef(false);

  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (!isControlled) setUncontrolledOpen(next);
    controlledOnOpenChange?.(next);
  };

  function openMenu() {
    const trigger = localTriggerRef.current;
    if (trigger) {
      const rect = trigger.getBoundingClientRect();
      const top = Math.min(rect.bottom + 4, Math.max(8, window.innerHeight - 120));
      const left = Math.min(Math.max(8, rect.right - 136), Math.max(8, window.innerWidth - 152));
      setMenuAnchor({ top, left });
    } else {
      setMenuAnchor(null);
    }
    actionChosenRef.current = false;
    setOpen(true);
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

  const titleId = `session-menu-title-${idSuffix}`;
  const hintId = `busy-delete-hint-${idSuffix}`;

  return (
    <DialogPrimitive.Root
      open={open}
      modal={false}
      onOpenChange={(next) => {
        if (next) openMenu();
        else setOpen(false);
      }}
    >
      <DialogPrimitive.Trigger asChild>
        <button
          ref={(el) => {
            localTriggerRef.current = el;
            onTriggerRef?.(el);
          }}
          type="button"
          className={triggerClassName}
          aria-label={t("sessionActions")}
          title={t("sessionActions")}
          aria-haspopup="menu"
          aria-expanded={open}
          data-testid={triggerTestId}
          onClick={(event) => event.stopPropagation()}
        >
          <MoreHorizontal size={triggerIconSize} strokeWidth={1.6} />
        </button>
      </DialogPrimitive.Trigger>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Content
          ref={menuContentRef}
          aria-describedby={undefined}
          className={cn("agent-sidebar-menu", themeStyles.root)}
          data-agent-theme={theme}
          data-testid={testIdOnContainer ? menuTestId : undefined}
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
            localTriggerRef.current?.focus();
          }}
          onPointerDownOutside={(event) => {
            const trigger = localTriggerRef.current;
            if (trigger && trigger.contains(event.target as Node)) return;
            setOpen(false);
          }}
        >
          <DialogPrimitive.Title id={titleId} className="sr-only">{t("sessionActions")}</DialogPrimitive.Title>
          <div
            role="menu"
            className="agent-sidebar-menu-list"
            data-testid={testIdOnContainer ? undefined : menuTestId}
            aria-labelledby={titleId}
            aria-describedby={deleteDisabled ? hintId : undefined}
          >
            <button
              type="button"
              role="menuitem"
              className="agent-sidebar-menu-item"
              onClick={() => {
                actionChosenRef.current = true;
                setOpen(false);
                onRename();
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
                actionChosenRef.current = true;
                setOpen(false);
                onDelete();
              }}
            >
              <Trash2 size={13} strokeWidth={1.6} aria-hidden="true" />
              <span>{t("remove")}</span>
            </button>
          </div>
          {deleteDisabled && (
            <p
              id={hintId}
              className="agent-sidebar-menu-hint"
              data-testid="agent-sidebar-menu-busy-hint"
            >
              {t("busyDeleteCurrentHint")}
            </p>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
