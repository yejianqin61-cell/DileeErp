"use client";

import Link from "next/link";
import { type FormEvent, type KeyboardEvent, useCallback, useContext, useEffect, useRef, useState } from "react";
import { AlertTriangle, ArrowLeft, Plus, Search, WifiOff } from "lucide-react";
import {
  buildTicketsListQuery,
  formatModuleLabel,
  formatRequester,
  formatTicketNo,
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
import { apiGet } from "../../lib/api-client";
import { formatBeijingShort } from "../../lib/audit-time";
import { SessionContext } from "../../lib/session-context";
import { canVisitPath } from "../../lib/surface-permission";
import { useTicketSummary } from "../../lib/ticket-summary-context";
import { EmptyState, ErrorState, LoadingState } from "../feedback/states";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { TicketNotificationsPanel } from "./ticket-notifications-panel";
import { TicketStatusBadge } from "./ticket-status-badge";
import styles from "./agent-tickets.module.css";

const PAGE_LIMIT = 20;
const REFRESH_MAX_LIMIT = 50;
const SSE_COALESCE_MS = 500;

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
  const ticketSummaryCtx = useTicketSummary();
  const summary = ticketSummaryCtx?.summary ?? null;
  const canVisitAgent = session ? canVisitPath(session.surface_sections, "/agent") : false;
  const [scope, setScope] = useState<TicketScope>("action_required");
  const [notificationsRefreshSeq, setNotificationsRefreshSeq] = useState(0);
  const [statusFilter, setStatusFilter] = useState("");
  const [moduleFilter, setModuleFilter] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [items, setItems] = useState<TicketListItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [reconnecting, setReconnecting] = useState(false);
  const mountedRef = useRef(true);
  const filterEpochRef = useRef(0);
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
      setNotificationsRefreshSeq((prev) => prev + 1);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [runSilentRefresh]);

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

  return (
    <main className={styles.page}>
      <header className={styles.header}>
        <div className={styles.headerMain}>
          <Link href="/agent" className={styles.backLink}>
            <ArrowLeft size={14} aria-hidden="true" />
            <span>返回对话</span>
          </Link>
          <h1 className={styles.title}>工单</h1>
          <TicketNotificationsPanel
            unreadCount={summary?.unread ?? 0}
            canLoad={canVisitAgent}
            refreshSignal={notificationsRefreshSeq}
            onAfterRead={loadSummary}
          />
          {summary && (
            <span className={styles.subtitle}>
              {summary.worker.online ? "执行服务在线" : "执行服务离线"}
            </span>
          )}
        </div>
        {summary?.enabled && summary?.can_create && (
          <div className={styles.headerMain}>
            <Button asChild size="sm" className={styles.createLink} data-testid="ticket-create-link">
              <Link href="/agent?intent=ticket">
                <Plus size={14} aria-hidden="true" />
                <span>和 AI 说需求</span>
              </Link>
            </Button>
            <Link href="/agent/tickets/new" className={styles.backLink} data-testid="ticket-manual-link">
              手动填写
            </Link>
          </div>
        )}
      </header>

      {summary && !summary.worker.online && (
        <div className={`${styles.banner} ${styles.bannerWarning}`} role="status" data-testid="ticket-worker-offline">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>执行服务离线，需求已保存，恢复后会自动开始</span>
        </div>
      )}

      {summary && !summary.enabled && (
        <div className={`${styles.banner} ${styles.bannerInfo}`} role="status" data-testid="ticket-disabled-banner">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>提单功能暂未开放，仅可查看历史工单</span>
        </div>
      )}

      {reconnecting && (
        <div className={`${styles.banner} ${styles.bannerInfo}`} role="status" data-testid="ticket-sse-reconnecting">
          <WifiOff size={15} aria-hidden="true" />
          <span>实时连接已断开，正在重连，当前保留已有内容</span>
        </div>
      )}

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
          <select
            className={styles.filterSelect}
            aria-label="按状态筛选"
            value={statusFilter}
            onChange={(event) => setStatusFilter(event.target.value)}
            data-testid="ticket-filter-status"
          >
            <option value="">全部状态</option>
            {STATUS_FILTER_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>

          <select
            className={styles.filterSelect}
            aria-label="按模块筛选"
            value={moduleFilter}
            onChange={(event) => setModuleFilter(event.target.value)}
            data-testid="ticket-filter-module"
          >
            <option value="">全部模块</option>
            {MODULE_FILTER_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>

          <form className={styles.searchForm} onSubmit={handleSearchSubmit}>
            <Input
              className={styles.searchInput}
              aria-label="搜索工单"
              placeholder="搜索编号或标题"
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              data-testid="ticket-search-input"
            />
            <Button type="submit" variant="secondary" size="sm" aria-label="搜索">
              <Search size={14} aria-hidden="true" />
              <span>搜索</span>
            </Button>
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
                  <th style={{ width: 100 }}>编号</th>
                  <th>标题</th>
                  <th style={{ width: 112 }}>状态</th>
                  <th style={{ width: 84 }}>模块</th>
                  <th style={{ width: 108 }}>提单人</th>
                  <th style={{ width: 136 }}>更新时间</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id} data-testid="ticket-row">
                    <td className={`${styles.ticketNo} ${styles.colNo}`}>{formatTicketNo(item.ticket_no)}</td>
                    <td className={`cell-ellipsis ${styles.colTitle}`} title={item.title}>
                      <div className={styles.titleCell}>
                        <Link href={`/agent/tickets/${item.id}`} className={styles.rowLink}>
                          {item.title}
                        </Link>
                        {item.reverted_by_ticket_no && (
                          <span className={styles.revertedTag}>已撤销</span>
                        )}
                      </div>
                    </td>
                    <td className={styles.colStatus}>
                      <TicketStatusBadge status={item.display_status} />
                    </td>
                    <td className={`${styles.mutedText} ${styles.colMeta}`}>{formatModuleLabel(item.module)}</td>
                    <td className={`${styles.mutedText} ${styles.colMeta}`}>
                      {formatRequester(item.source, item.requester_id, session?.id, item.requester_name)}
                    </td>
                    <td className={`${styles.mutedText} ${styles.colTime}`}>{formatBeijingShort(item.updated_at)}</td>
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
    </main>
  );
}
