"use client";

import Link from "next/link";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { Bell } from "lucide-react";
import { AgentSettingsContext } from "../../features/agent-chat/settings/settings";
import themeStyles from "../../features/agent-chat/settings/theme.module.css";
import { cn } from "../../lib/utils";
import {
  formatNotificationKind,
  formatTicketBadgeCount,
  formatTicketNo,
  normalizeNotificationsResponse,
  type TicketNotificationItem,
  type TicketNotificationsResponse,
} from "../../lib/agent-tickets";
import { apiGet, apiPost } from "../../lib/api-client";
import { formatBeijingShort } from "../../lib/audit-time";
import { EmptyState, ErrorState, LoadingState } from "../feedback/states";
import { Button } from "../ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "../ui/sheet";
import styles from "./agent-tickets.module.css";
import listStyles from "./agent-tickets-list.module.css";

type TicketNotificationsPanelProps = {
  unreadCount: number;
  canLoad: boolean;
  refreshSignal?: number;
  onAfterRead?: () => void;
};

export function TicketNotificationsPanel({
  unreadCount,
  canLoad,
  refreshSignal = 0,
  onAfterRead,
}: TicketNotificationsPanelProps) {
  const { theme } = useContext(AgentSettingsContext);
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<TicketNotificationItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [markingAll, setMarkingAll] = useState(false);
  const [markError, setMarkError] = useState("");
  const mountedRef = useRef(true);
  const fetchSeqRef = useRef(0);
  const lastRefreshSignalRef = useRef(refreshSignal);
  const markingAllLockRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadNotifications = useCallback(async () => {
    if (!canLoad) return;
    const seq = ++fetchSeqRef.current;
    setLoading(true);
    setError("");
    setMarkError("");
    try {
      const response = await apiGet<TicketNotificationsResponse>("/notifications?limit=20");
      if (!mountedRef.current || seq !== fetchSeqRef.current) return;
      setItems(normalizeNotificationsResponse(response.data));
      setError("");
    } catch {
      if (!mountedRef.current || seq !== fetchSeqRef.current) return;
      setError("通知加载失败，请重试");
    } finally {
      if (mountedRef.current && seq === fetchSeqRef.current) {
        setLoading(false);
      }
    }
  }, [canLoad]);

  useEffect(() => {
    if (open && canLoad) {
      void loadNotifications();
    }
  }, [open, canLoad, loadNotifications]);

  useEffect(() => {
    if (refreshSignal === lastRefreshSignalRef.current) return;
    lastRefreshSignalRef.current = refreshSignal;
    if (open && canLoad) {
      void loadNotifications();
    }
  }, [refreshSignal, open, canLoad, loadNotifications]);

  const unreadIds = items.filter((item) => item.read_at === null).map((item) => item.id);
  const badge = formatTicketBadgeCount(unreadCount);

  async function handleMarkAllRead() {
    if (!canLoad || unreadIds.length === 0 || markingAllLockRef.current) return;
    markingAllLockRef.current = true;
    setMarkingAll(true);
    setMarkError("");
    try {
      await apiPost("/notifications/read", { ids: unreadIds });
      if (!mountedRef.current) return;
      const nowIso = new Date().toISOString();
      const idSet = new Set(unreadIds);
      setItems((prev) => prev.map((item) => (idSet.has(item.id) ? { ...item, read_at: nowIso } : item)));
      onAfterRead?.();
    } catch {
      if (!mountedRef.current) return;
      setMarkError("标记已读失败，请重试");
    } finally {
      markingAllLockRef.current = false;
      if (mountedRef.current) {
        setMarkingAll(false);
      }
    }
  }

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={`${styles.notifButton} ${listStyles.notifButton}`}
          data-testid="ticket-notifications-button"
        >
          <Bell size={14} aria-hidden="true" />
          <span>通知</span>
          {badge && (
            <span
              className={styles.notifBadge}
              data-testid="ticket-notifications-badge"
              aria-label={`${unreadCount} 条未读通知`}
            >
              {badge}
            </span>
          )}
        </Button>
      </SheetTrigger>
      <SheetContent
        side="right"
        className={cn(themeStyles.root, styles.notifSheet)}
        data-agent-theme={theme}
        data-testid="ticket-notifications-panel"
      >
        <SheetHeader>
          <SheetTitle>站内通知</SheetTitle>
          <SheetDescription>最近 20 条工单动态</SheetDescription>
        </SheetHeader>

        <div className={styles.notifToolbar}>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className={styles.notifMarkAllBtn}
            disabled={!canLoad || unreadIds.length === 0 || markingAll}
            onClick={() => void handleMarkAllRead()}
          >
            {markingAll ? "处理中..." : "全部标为已读"}
          </Button>
          {markError && (
            <p className={styles.errorText} role="alert">
              {markError}
            </p>
          )}
        </div>

        <div className={styles.notifBody}>
          {loading && <LoadingState label="正在加载通知" />}
          {!loading && error && (
            <ErrorState message={error} onRetry={() => void loadNotifications()} />
          )}
          {!loading && !error && items.length === 0 && (
            <EmptyState title="暂无通知" description="有新的工单动态时会在这里显示" />
          )}
          {!loading && !error && items.length > 0 && (
            <ul className={styles.notifList}>
              {items.map((item) => {
                const isUnread = item.read_at === null;
                return (
                  <li key={item.id} className={styles.notifItem}>
                    <Link
                      href={`/agent/tickets/${item.ticket_id}`}
                      className={`${styles.notifLink} ${isUnread ? styles.notifLinkUnread : ""}`}
                      onClick={() => setOpen(false)}
                    >
                      <div className={styles.notifMeta}>
                        <span className={styles.notifKind}>{formatNotificationKind(item.kind)}</span>
                        {isUnread && <span className={styles.notifUnreadTag}>未读</span>}
                      </div>
                      <div className={styles.notifTitleRow}>
                        <span className={styles.ticketNo}>{formatTicketNo(item.ticket_no)}</span>
                        <span className={styles.notifTitle}>{item.title}</span>
                      </div>
                      <span className={styles.mutedText}>{formatBeijingShort(item.created_at)}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
