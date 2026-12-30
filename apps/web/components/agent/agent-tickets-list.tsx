"use client";

import Link from "next/link";
import {
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { AlertTriangle, Plus, Search, WifiOff } from "lucide-react";
import {
  buildTicketsListQuery,
  formatModuleLabel,
  formatRequester,
  formatTicketNo,
  formatTicketRelativeTime,
  getActionRequiredMeta,
  getTicketErrorMessage,
  MODULE_FILTER_OPTIONS,
  normalizeTicketListResponse,
  SCOPE_OPTIONS,
  STATUS_FILTER_OPTIONS,
  type TicketListItem,
  type TicketListResponse,
  type TicketScope,
} from "../../lib/agent-tickets";
import { followTicketsStream } from "../../lib/agent-tickets-stream";
import { AgentSettingsContext } from "../../features/agent-chat/settings/settings";
import themeStyles from "../../features/agent-chat/settings/theme.module.css";
import { apiGet } from "../../lib/api-client";
import { formatBeijing } from "../../lib/audit-time";
import { SessionContext } from "../../lib/session-context";
import { canVisitPath } from "../../lib/surface-permission";
import { useTicketSummary } from "../../lib/ticket-summary-context";
import { cn } from "../../lib/utils";
import { EmptyState, ErrorState, LoadingState } from "../feedback/states";
import { Button } from "../ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { TicketNotificationsPanel } from "./ticket-notifications-panel";
import { TicketStatusBadge } from "./ticket-status-badge";
import styles from "./agent-tickets-list.module.css";

const PAGE_LIMIT = 20;
const REFRESH_MAX_LIMIT = 50;
const TODO_PREVIEW_LIMIT = 5;
const TODO_FETCH_LIMIT = 50;
const SSE_COALESCE_MS = 500;
const FILTER_ALL = "__all__";

function dedupeById(rows: TicketListItem[]): TicketListItem[] {
  const seen = new Set<string>();
  const result: TicketListItem[] = [];
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    result.push(row);
  }
  return result;
}

export function AgentTicketsList() {
  const session = useContext(SessionContext);
  const { theme } = useContext(AgentSettingsContext);
  const ticketSummaryCtx = useTicketSummary();
  const summary = ticketSummaryCtx?.summary ?? null;
  const canVisitAgent = session ? canVisitPath(session.surface_sections, "/agent") : false;
  const [scope, setScope] = useState<TicketScope>("mine");
  const [notificationsRefreshSeq, setNotificationsRefreshSeq] = useState(0);
  const [statusFilter, setStatusFilter] = useState("");
  const [moduleFilter, setModuleFilter] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [todoItems, setTodoItems] = useState<TicketListItem[]>([]);
  const [todoNextCursor, setTodoNextCursor] = useState<string | null>(null);
  const [todoLoadingMore, setTodoLoadingMore] = useState(false);
  const [todoError, setTodoError] = useState(false);
  const [todoLoadMoreError, setTodoLoadMoreError] = useState(false);
  const [todoExpanded, setTodoExpanded] = useState(false);
  const [timeNow, setTimeNow] = useState(() => Date.now());
  const [items, setItems] = useState<TicketListItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [reconnecting, setReconnecting] = useState(false);
  const mountedRef = useRef(true);
  const filterEpochRef = useRef(0);
  const todoSeqRef = useRef(0);
  const todoItemsRef = useRef<TicketListItem[]>([]);
  const todoNextCursorRef = useRef<string | null>(null);
  const todoFailedFromCountRef = useRef<number | null>(null);
  const todoRefreshInFlightRef = useRef(false);
  const todoLoadMoreInFlightRef = useRef(false);
  const todoPendingRefreshRef = useRef(false);
  const todoPendingLoadMoreRef = useRef(false);
  const itemsRef = useRef<TicketListItem[]>([]);
  const nextCursorRef = useRef<string | null>(null);
  const refreshInFlightRef = useRef(false);
  const loadMoreInFlightRef = useRef(false);
  const pendingRefreshRef = useRef(false);
  const pendingLoadMoreRef = useRef(false);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadSummary = useCallback(() => {
    if (!ticketSummaryCtx) return;
    void ticketSummaryCtx.refresh();
  }, [ticketSummaryCtx]);
  const loadSummaryRef = useRef(loadSummary);
  loadSummaryRef.current = loadSummary;

  const runLoadMoreTodosRef = useRef<() => Promise<void>>(async () => {});

  const loadActionRequired = useCallback(async () => {
    if (todoLoadMoreInFlightRef.current) {
      todoPendingRefreshRef.current = true;
      return;
    }
    const seq = ++todoSeqRef.current;
    todoRefreshInFlightRef.current = true;
    const targetCount = Math.max(todoItemsRef.current.length, TODO_FETCH_LIMIT);
    const maxRequests = Math.ceil(targetCount / TODO_FETCH_LIMIT) + 2;
    const collected: TicketListItem[] = [];
    const seenIds = new Set<string>();
    const visitedCursors = new Set<string>();
    let cursor: string | null = null;
    let finalCursor: string | null = null;
    let requests = 0;

    try {
      while (requests < maxRequests) {
        requests += 1;
        const qs = buildTicketsListQuery({
          scope: "action_required",
          cursor,
          limit: TODO_FETCH_LIMIT,
        });
        const response = await apiGet<TicketListResponse>(`/business-query/tickets?${qs}`);
        if (!mountedRef.current || seq !== todoSeqRef.current) return;
        const normalized = normalizeTicketListResponse(response.data);
        if (normalized.items.length === 0) {
          finalCursor = normalized.next_cursor;
          break;
        }
        let added = 0;
        for (const row of normalized.items) {
          if (seenIds.has(row.id)) continue;
          seenIds.add(row.id);
          collected.push(row);
          added += 1;
        }
        finalCursor = normalized.next_cursor;
        if (
          added === 0 ||
          !finalCursor ||
          finalCursor === cursor ||
          collected.length >= targetCount ||
          visitedCursors.has(finalCursor) ||
          requests >= maxRequests
        ) {
          break;
        }
        visitedCursors.add(finalCursor);
        cursor = finalCursor;
      }
      todoItemsRef.current = collected;
      todoNextCursorRef.current = finalCursor;
      setTodoItems(collected);
      setTodoNextCursor(finalCursor);
      setTodoError(false);
      if (
        !finalCursor ||
        (todoFailedFromCountRef.current !== null && collected.length > todoFailedFromCountRef.current)
      ) {
        todoFailedFromCountRef.current = null;
        setTodoLoadMoreError(false);
      }
    } catch {
      if (!mountedRef.current || seq !== todoSeqRef.current) return;
      setTodoError(true);
    } finally {
      if (seq === todoSeqRef.current) {
        todoRefreshInFlightRef.current = false;
        if (mountedRef.current && todoPendingLoadMoreRef.current) {
          todoPendingLoadMoreRef.current = false;
          if (todoNextCursorRef.current) {
            void runLoadMoreTodosRef.current();
          } else {
            setTodoLoadingMore(false);
          }
        }
      }
    }
  }, []);
  const loadActionRequiredRef = useRef(loadActionRequired);
  loadActionRequiredRef.current = loadActionRequired;

  const runLoadMoreTodos = useCallback(async () => {
    if (todoLoadMoreInFlightRef.current) return;
    if (todoRefreshInFlightRef.current) {
      todoPendingLoadMoreRef.current = true;
      setTodoLoadingMore(true);
      return;
    }
    const cursor = todoNextCursorRef.current;
    if (!cursor) {
      todoFailedFromCountRef.current = null;
      setTodoLoadMoreError(false);
      setTodoLoadingMore(false);
      return;
    }
    const seq = ++todoSeqRef.current;
    todoLoadMoreInFlightRef.current = true;
    setTodoLoadingMore(true);

    try {
      const qs = buildTicketsListQuery({
        scope: "action_required",
        cursor,
        limit: TODO_FETCH_LIMIT,
      });
      const response = await apiGet<TicketListResponse>(`/business-query/tickets?${qs}`);
      if (!mountedRef.current || seq !== todoSeqRef.current) return;
      const normalized = normalizeTicketListResponse(response.data);
      const merged = dedupeById([...todoItemsRef.current, ...normalized.items]);
      todoItemsRef.current = merged;
      todoNextCursorRef.current = normalized.next_cursor;
      setTodoItems(merged);
      setTodoNextCursor(normalized.next_cursor);
      todoFailedFromCountRef.current = null;
      setTodoLoadMoreError(false);
    } catch {
      if (!mountedRef.current || seq !== todoSeqRef.current) return;
      todoFailedFromCountRef.current = todoItemsRef.current.length;
      setTodoLoadMoreError(true);
    } finally {
      if (seq === todoSeqRef.current) {
        todoLoadMoreInFlightRef.current = false;
        if (mountedRef.current) {
          setTodoLoadingMore(false);
          if (todoPendingRefreshRef.current) {
            todoPendingRefreshRef.current = false;
            void loadActionRequiredRef.current();
          }
        }
      }
    }
  }, []);
  runLoadMoreTodosRef.current = runLoadMoreTodos;

  const loadInitial = useCallback(async () => {
    const epoch = ++filterEpochRef.current;
    pendingRefreshRef.current = false;
    pendingLoadMoreRef.current = false;
    refreshInFlightRef.current = false;
    loadMoreInFlightRef.current = false;
    setLoading(true);
    setLoadingMore(false);
    setError("");

    try {
      const qs = buildTicketsListQuery({
        scope,
        status: statusFilter || undefined,
        module: moduleFilter || undefined,
        q: searchQuery || undefined,
        cursor: null,
        limit: PAGE_LIMIT,
      });
      const response = await apiGet<TicketListResponse>(`/business-query/tickets?${qs}`);
      if (!mountedRef.current || epoch !== filterEpochRef.current) return;
      const normalized = normalizeTicketListResponse(response.data);
      const deduped = dedupeById(normalized.items);
      itemsRef.current = deduped;
      nextCursorRef.current = normalized.next_cursor;
      setItems(deduped);
      setNextCursor(normalized.next_cursor);
      setError("");
    } catch (err) {
      if (!mountedRef.current || epoch !== filterEpochRef.current) return;
      setError(getTicketErrorMessage(err, "工单列表加载失败"));
    } finally {
      if (mountedRef.current && epoch === filterEpochRef.current) {
        setLoading(false);
      }
    }
  }, [scope, statusFilter, moduleFilter, searchQuery]);

  const runSilentRefreshRef = useRef<() => Promise<void>>(async () => {});

  const runLoadMore = useCallback(async () => {
    if (loadMoreInFlightRef.current) return;
    if (refreshInFlightRef.current) {
      pendingLoadMoreRef.current = true;
      setLoadingMore(true);
      return;
    }
    const cursor = nextCursorRef.current;
    if (!cursor) {
      setLoadingMore(false);
      return;
    }
    const epoch = filterEpochRef.current;
    loadMoreInFlightRef.current = true;
    setLoadingMore(true);

    try {
      const qs = buildTicketsListQuery({
        scope,
        status: statusFilter || undefined,
        module: moduleFilter || undefined,
        q: searchQuery || undefined,
        cursor,
        limit: PAGE_LIMIT,
      });
      const response = await apiGet<TicketListResponse>(`/business-query/tickets?${qs}`);
      if (!mountedRef.current || epoch !== filterEpochRef.current) return;
      const normalized = normalizeTicketListResponse(response.data);
      const merged = dedupeById([...itemsRef.current, ...normalized.items]);
      itemsRef.current = merged;
      nextCursorRef.current = normalized.next_cursor;
      setItems(merged);
      setNextCursor(normalized.next_cursor);
      setError("");
    } catch (err) {
      if (!mountedRef.current || epoch !== filterEpochRef.current) return;
      setError(getTicketErrorMessage(err, "工单列表加载失败"));
    } finally {
      if (epoch === filterEpochRef.current) {
        loadMoreInFlightRef.current = false;
        if (mountedRef.current) {
          setLoadingMore(false);
          if (pendingRefreshRef.current) {
            pendingRefreshRef.current = false;
            void runSilentRefreshRef.current();
          }
        }
      }
    }
  }, [scope, statusFilter, moduleFilter, searchQuery]);

  const runSilentRefresh = useCallback(async () => {
    if (loadMoreInFlightRef.current || refreshInFlightRef.current) {
      pendingRefreshRef.current = true;
      return;
    }
    const epoch = filterEpochRef.current;
    refreshInFlightRef.current = true;
    const targetCount = itemsRef.current.length;
    const maxRequests = Math.ceil(targetCount / REFRESH_MAX_LIMIT) + 2;
    const collected: TicketListItem[] = [];
    const seenIds = new Set<string>();
    const visitedCursors = new Set<string>();
    let cursor: string | null = null;
    let finalCursor: string | null = null;
    let requests = 0;

    try {
      while (requests < maxRequests) {
        requests += 1;
        const remaining = targetCount - collected.length;
        const limit = Math.min(REFRESH_MAX_LIMIT, Math.max(PAGE_LIMIT, remaining));
        const qs = buildTicketsListQuery({
          scope,
          status: statusFilter || undefined,
          module: moduleFilter || undefined,
          q: searchQuery || undefined,
          cursor,
          limit,
        });
        const response = await apiGet<TicketListResponse>(`/business-query/tickets?${qs}`);
        if (!mountedRef.current || epoch !== filterEpochRef.current) return;
        const normalized = normalizeTicketListResponse(response.data);
        if (normalized.items.length === 0) {
          finalCursor = normalized.next_cursor;
          break;
        }
        let added = 0;
        for (const row of normalized.items) {
          if (seenIds.has(row.id)) continue;
          seenIds.add(row.id);
          collected.push(row);
          added += 1;
        }
        finalCursor = normalized.next_cursor;
        if (
          added === 0 ||
          !finalCursor ||
          finalCursor === cursor ||
          collected.length >= targetCount ||
          visitedCursors.has(finalCursor) ||
          requests >= maxRequests
        ) {
          break;
        }
        visitedCursors.add(finalCursor);
        cursor = finalCursor;
      }
      itemsRef.current = collected;
      nextCursorRef.current = finalCursor;
      setItems(collected);
      setNextCursor(finalCursor);
      setError("");
    } catch {
      return;
    } finally {
      if (epoch === filterEpochRef.current) {
        refreshInFlightRef.current = false;
        if (mountedRef.current) {
          if (pendingLoadMoreRef.current) {
            pendingLoadMoreRef.current = false;
            if (nextCursorRef.current) {
              void runLoadMore();
            } else {
              setLoadingMore(false);
              if (pendingRefreshRef.current) {
                pendingRefreshRef.current = false;
                void runSilentRefreshRef.current();
              }
            }
          } else if (pendingRefreshRef.current) {
            pendingRefreshRef.current = false;
            void runSilentRefreshRef.current();
          }
        }
      }
    }
  }, [scope, statusFilter, moduleFilter, searchQuery, runLoadMore]);

  runSilentRefreshRef.current = runSilentRefresh;

  const scheduleSilentRefresh = useCallback(() => {
    if (typeof document !== "undefined" && document.hidden) {
      return;
    }
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      if (!mountedRef.current) return;
      if (typeof document !== "undefined" && document.hidden) return;
      void runSilentRefresh();
      void loadActionRequiredRef.current();
      void loadSummary();
      setNotificationsRefreshSeq((prev) => prev + 1);
    }, SSE_COALESCE_MS);
  }, [runSilentRefresh, loadSummary]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    void loadActionRequired();
  }, [loadActionRequired]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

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
          void runSilentRefreshRef.current();
          void loadActionRequiredRef.current();
          loadSummaryRef.current();
          setNotificationsRefreshSeq((prev) => prev + 1);
        } else {
          hasOpened = true;
        }
      },
      onRetry: () => {
        if (mountedRef.current) setReconnecting(true);
      },
      onEvent: () => {
        if (!mountedRef.current) return;
        scheduleSilentRefresh();
      },
    });
    return () => {
      controller.abort();
    };
  }, [scheduleSilentRefresh]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.hidden || !mountedRef.current) return;
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      void runSilentRefresh();
      void loadActionRequiredRef.current();
      setNotificationsRefreshSeq((prev) => prev + 1);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [runSilentRefresh]);

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;
    const startTimer = () => {
      if (timer !== null) return;
      timer = setInterval(() => {
        if (mountedRef.current && !document.hidden) {
          setTimeNow(Date.now());
        }
      }, 60_000);
    };
    const stopTimer = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const onVisibility = () => {
      if (document.hidden) {
        stopTimer();
      } else {
        if (mountedRef.current) {
          setTimeNow(Date.now());
        }
        startTimer();
      }
    };
    if (!document.hidden) {
      startTimer();
    }
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopTimer();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  function handleSearchSubmit(event: FormEvent) {
    event.preventDefault();
    setSearchQuery(searchInput.trim());
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % SCOPE_OPTIONS.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + SCOPE_OPTIONS.length) % SCOPE_OPTIONS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = SCOPE_OPTIONS.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextOption = SCOPE_OPTIONS[nextIndex];
    setScope(nextOption.value);
    tabRefs.current[nextIndex]?.focus();
  }

  function handleRowClick(event: MouseEvent<HTMLTableRowElement>) {
    if (event.detail > 1) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("a, button")) return;
    if (event.button !== 0 || event.altKey) return;
    const selection = typeof window !== "undefined" ? window.getSelection()?.toString() : "";
    if (selection && selection.length > 0) return;
    const link = event.currentTarget.querySelector("a");
    if (!link) return;
    if (event.ctrlKey || event.metaKey || event.shiftKey) {
      const href = link.getAttribute("href");
      if (href) {
        window.open(href, "_blank", "noopener,noreferrer");
      }
      return;
    }
    link.click();
  }

  function handleRowAuxClick(event: MouseEvent<HTMLTableRowElement>) {
    if (event.button !== 1) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("a, button")) return;
    const link = event.currentTarget.querySelector("a");
    const href = link?.getAttribute("href");
    if (!href) return;
    event.preventDefault();
    window.open(href, "_blank", "noopener,noreferrer");
  }

  const visibleTodoItems = todoExpanded ? todoItems : todoItems.slice(0, TODO_PREVIEW_LIMIT);
  const hasMoreTodos = todoItems.length > TODO_PREVIEW_LIMIT || Boolean(todoNextCursor);
  const todoTotalCount =
    summary !== null ? Math.max(summary.action_required, todoItems.length) : null;
  const todoCountLabel =
    todoTotalCount !== null
      ? String(todoTotalCount)
      : todoNextCursor
        ? `${todoItems.length}+`
        : String(todoItems.length);
  const expandButtonLabel = todoNextCursor
    ? todoTotalCount !== null
      ? `查看全部 ${todoTotalCount} 条`
      : "查看全部"
    : `查看全部 ${todoItems.length} 条`;

  return (
    <main className={styles.page}>
      <div className={styles.inner} data-testid="ticket-list-content">
        <header className={styles.header}>
          <div className={styles.headerTitleGroup}>
            <h1 className={styles.title}>工单</h1>
          </div>
          <div className={styles.headerActions}>
            <TicketNotificationsPanel
              unreadCount={summary?.unread ?? 0}
              canLoad={canVisitAgent}
              refreshSignal={notificationsRefreshSeq}
              onAfterRead={loadSummary}
            />
            {summary?.enabled && summary?.can_create && (
              <>
                <Link
                  href="/agent/tickets/new"
                  className={styles.secondaryLink}
                  data-testid="ticket-manual-link"
                >
                  手动填写
                </Link>
                <Link
                  href="/agent?intent=ticket"
                  className={styles.primaryBtn}
                  data-testid="ticket-create-link"
                >
                  <Plus size={15} aria-hidden="true" />
                  <span>提需求</span>
                </Link>
              </>
            )}
          </div>
        </header>

        {summary && !summary.worker.online && (
          <div
            className={`${styles.banner} ${styles.bannerWarning}`}
            role="status"
            data-testid="ticket-worker-offline"
          >
            <AlertTriangle size={15} aria-hidden="true" />
            <span>执行服务离线，需求已保存，恢复后会自动开始</span>
          </div>
        )}

        {summary && !summary.enabled && (
          <div
            className={`${styles.banner} ${styles.bannerInfo}`}
            role="status"
            data-testid="ticket-disabled-banner"
          >
            <AlertTriangle size={15} aria-hidden="true" />
            <span>提单功能暂未开放，仅可查看历史工单</span>
          </div>
        )}

        {reconnecting && (
          <div
            className={`${styles.banner} ${styles.bannerInfo}`}
            role="status"
            data-testid="ticket-sse-reconnecting"
          >
            <WifiOff size={15} aria-hidden="true" />
            <span>实时连接已断开，正在重连，当前保留已有内容</span>
          </div>
        )}

        {(todoItems.length > 0 || todoError) && (
          <section
            className={styles.todoSection}
            aria-label="等你处理"
            data-testid="ticket-action-required-section"
          >
            <h2 className={styles.sectionHeading}>
              <span>等你处理</span>
              {(todoItems.length > 0 || (summary !== null && summary.action_required > 0)) && (
                <span className={styles.sectionCount}>{todoCountLabel}</span>
              )}
            </h2>
            {todoError && (
              <div className={styles.todoAlertRow} role="alert" data-testid="ticket-action-required-error">
                <span className={styles.todoAlertMain}>
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span>待处理的工单没有加载出来</span>
                </span>
                <button
                  type="button"
                  className={styles.todoRetryBtn}
                  onClick={() => void loadActionRequired()}
                >
                  重试
                </button>
              </div>
            )}
            {todoItems.length > 0 && (
              <ul className={styles.todoList}>
                {visibleTodoItems.map((item) => {
                  const meta = getActionRequiredMeta(item.display_status);
                  return (
                    <li
                      key={item.id}
                      className={styles.todoItem}
                      data-testid="ticket-action-required-item"
                    >
                      <div className={styles.todoItemMain}>
                        <Link
                          href={`/agent/tickets/${encodeURIComponent(item.id)}`}
                          className={styles.todoTitleLink}
                        >
                          {item.title}
                        </Link>
                        <p className={styles.todoHint}>
                          <span>{formatTicketNo(item.ticket_no)}</span>
                          <span> · </span>
                          <span>{meta.hint}</span>
                        </p>
                      </div>
                      <Link
                        href={`/agent/tickets/${encodeURIComponent(item.id)}`}
                        className={meta.primary ? styles.primaryBtn : styles.secondaryBtn}
                      >
                        {meta.actionLabel}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            )}
            {hasMoreTodos && (
              <div className={styles.todoExpandRow}>
                {!todoExpanded ? (
                  <button
                    type="button"
                    className={styles.todoExpandBtn}
                    onClick={() => setTodoExpanded(true)}
                  >
                    {expandButtonLabel}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className={styles.todoExpandBtn}
                      onClick={() => setTodoExpanded(false)}
                    >
                      收起
                    </button>
                    {todoNextCursor &&
                      (todoLoadMoreError ? (
                        <span
                          className={styles.todoAlertRow}
                          role="alert"
                          data-testid="ticket-todo-load-more-error"
                        >
                          <span className={styles.todoAlertMain}>
                            <AlertTriangle size={14} aria-hidden="true" />
                            <span>没有加载出来</span>
                          </span>
                          <button
                            type="button"
                            className={styles.todoRetryBtn}
                            disabled={todoLoadingMore}
                            onClick={() => void runLoadMoreTodos()}
                          >
                            重试
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          className={styles.todoExpandBtn}
                          disabled={todoLoadingMore}
                          onClick={() => void runLoadMoreTodos()}
                          data-testid="ticket-todo-load-more"
                        >
                          {todoLoadingMore ? "加载中..." : "加载更多"}
                        </button>
                      ))}
                  </>
                )}
              </div>
            )}
          </section>
        )}

        <section className={styles.listSection} aria-label="工单列表">
          <div className={styles.toolbar}>
            <div className={styles.tabs} role="tablist" aria-label="工单范围">
              {SCOPE_OPTIONS.map((option, index) => {
                const active = scope === option.value;
                return (
                  <button
                    key={option.value}
                    ref={(el) => {
                      tabRefs.current[index] = el;
                    }}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    tabIndex={active ? 0 : -1}
                    className={`${styles.tab} ${active ? styles.tabActive : ""}`}
                    onClick={() => setScope(option.value)}
                    onKeyDown={(event) => handleTabKeyDown(event, index)}
                    data-testid={`ticket-scope-${option.value}`}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>

            <div className={styles.filters}>
              <Select
                value={statusFilter || FILTER_ALL}
                onValueChange={(value) => setStatusFilter(value === FILTER_ALL ? "" : value)}
              >
                <SelectTrigger
                  className={styles.selectTrigger}
                  aria-label="按状态筛选"
                  data-testid="ticket-filter-status"
                >
                  <SelectValue placeholder="状态" />
                </SelectTrigger>
                <SelectContent
                  className={cn(themeStyles.root, styles.selectContent)}
                  data-agent-theme={theme}
                >
                  <SelectItem value={FILTER_ALL}>全部状态</SelectItem>
                  {STATUS_FILTER_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              <Select
                value={moduleFilter || FILTER_ALL}
                onValueChange={(value) => setModuleFilter(value === FILTER_ALL ? "" : value)}
              >
                <SelectTrigger
                  className={styles.selectTrigger}
                  aria-label="按模块筛选"
                  data-testid="ticket-filter-module"
                >
                  <SelectValue placeholder="模块" />
                </SelectTrigger>
                <SelectContent
                  className={cn(themeStyles.root, styles.selectContent)}
                  data-agent-theme={theme}
                >
                  <SelectItem value={FILTER_ALL}>全部模块</SelectItem>
                  {MODULE_FILTER_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              <form className={styles.searchForm} onSubmit={handleSearchSubmit}>
                <Search size={14} className={styles.searchIcon} aria-hidden="true" />
                <input
                  type="search"
                  className={styles.searchInput}
                  aria-label="搜索工单"
                  placeholder="搜索编号或标题"
                  value={searchInput}
                  onChange={(event) => setSearchInput(event.target.value)}
                  data-testid="ticket-search-input"
                />
                <button type="submit" className={styles.searchSubmit} aria-label="搜索">
                  搜索
                </button>
              </form>
            </div>
          </div>

          {loading && <LoadingState label="正在加载工单" />}
          {!loading && error && <ErrorState message={error} onRetry={() => void loadInitial()} />}
          {!loading && !error && items.length === 0 && (
            <EmptyState title="暂无工单" description="当前筛选条件下没有工单记录" />
          )}

          {!loading && !error && items.length > 0 && (
            <>
              <div className={styles.tableWrap}>
                <table className={`table-bounded ${styles.table}`} data-testid="ticket-table">
                  <thead>
                    <tr>
                      <th style={{ width: 96 }}>编号</th>
                      <th>标题</th>
                      <th style={{ width: 108 }}>状态</th>
                      <th style={{ width: 84 }}>模块</th>
                      <th style={{ width: 96 }}>提单人</th>
                      <th style={{ width: 112 }}>更新时间</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item) => (
                      <tr
                        key={item.id}
                        data-testid="ticket-row"
                        onClick={handleRowClick}
                        onAuxClick={handleRowAuxClick}
                      >
                        <td className={styles.ticketNo}>{formatTicketNo(item.ticket_no)}</td>
                        <td className="cell-ellipsis" title={item.title}>
                          <div className={styles.titleCell}>
                            <Link
                              href={`/agent/tickets/${encodeURIComponent(item.id)}`}
                              className={styles.rowLink}
                            >
                              {item.title}
                            </Link>
                            {item.reverted_by_ticket_no && (
                              <span className={styles.revertedTag}>已撤销</span>
                            )}
                          </div>
                        </td>
                        <td>
                          <TicketStatusBadge status={item.display_status} />
                        </td>
                        <td className={styles.mutedText}>{formatModuleLabel(item.module)}</td>
                        <td className={styles.mutedText}>
                          {formatRequester(item.source, item.requester_id, session?.id, item.requester_name)}
                        </td>
                        <td
                          className={styles.timeText}
                          title={formatBeijing(item.updated_at)}
                        >
                          {formatTicketRelativeTime(item.updated_at, { now: timeNow })}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {nextCursor && (
                <div className={styles.loadMoreRow}>
                  <Button
                    variant="secondary"
                    disabled={loadingMore}
                    onClick={() => void runLoadMore()}
                    data-testid="ticket-load-more"
                  >
                    {loadingMore ? "加载中..." : "加载更多"}
                  </Button>
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </main>
  );
}
