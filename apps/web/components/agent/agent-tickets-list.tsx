"use client";

import Link from "next/link";
import { type FormEvent, type KeyboardEvent, useCallback, useContext, useEffect, useRef, useState } from "react";
import { AlertTriangle, ArrowLeft, Search, WifiOff } from "lucide-react";
import {
  buildTicketsListQuery,
  formatModuleLabel,
  formatRequester,
  formatTicketNo,
  getTicketErrorMessage,
  MODULE_FILTER_OPTIONS,
  normalizeTicketListResponse,
  normalizeTicketSummary,
  SCOPE_OPTIONS,
  STATUS_FILTER_OPTIONS,
  type TicketListItem,
  type TicketListResponse,
  type TicketScope,
  type TicketSummary,
} from "../../lib/agent-tickets";
import { followTicketsStream } from "../../lib/agent-tickets-stream";
import { apiGet } from "../../lib/api-client";
import { formatBeijingShort } from "../../lib/audit-time";
import { SessionContext } from "../../lib/session-context";
import { EmptyState, ErrorState, LoadingState } from "../feedback/states";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { TicketStatusBadge } from "./ticket-status-badge";
import styles from "./agent-tickets.module.css";

const PAGE_LIMIT = 20;
const SSE_COALESCE_MS = 500;

function compareByUpdatedDesc(a: TicketListItem, b: TicketListItem): number {
  const ta = Date.parse(a.updated_at);
  const tb = Date.parse(b.updated_at);
  if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
    return tb - ta;
  }
  return b.updated_at.localeCompare(a.updated_at);
}

function mergePageItems(
  prev: TicketListItem[],
  incoming: TicketListItem[],
  options: {
    mode: "replace" | "append" | "refresh_first_page";
    prevPage1Ids?: Set<string>;
    nextCursor?: string | null;
    statusFilter?: string;
    moduleFilter?: string;
  },
): TicketListItem[] {
  if (options.mode === "replace") {
    return incoming;
  }

  const byId = new Map<string, TicketListItem>();
  if (options.mode === "refresh_first_page") {
    const incomingIds = new Set(incoming.map((item) => item.id));
    if (options.nextCursor !== null) {
      for (const row of prev) {
        if (incomingIds.has(row.id)) continue;
        if (options.prevPage1Ids && options.prevPage1Ids.has(row.id)) continue;
        if (options.statusFilter && row.display_status !== options.statusFilter) continue;
        if (options.moduleFilter && row.module !== options.moduleFilter) continue;
        byId.set(row.id, row);
      }
    }
    for (const row of incoming) {
      byId.set(row.id, row);
    }
    return Array.from(byId.values()).sort(compareByUpdatedDesc);
  }

  for (const row of prev) {
    byId.set(row.id, row);
  }
  for (const row of incoming) {
    const existing = byId.get(row.id);
    if (!existing) {
      byId.set(row.id, row);
    } else if (compareByUpdatedDesc(row, existing) < 0) {
      byId.set(row.id, row);
    }
  }
  return Array.from(byId.values()).sort(compareByUpdatedDesc);
}

export function AgentTicketsList() {
  const session = useContext(SessionContext);
  const [scope, setScope] = useState<TicketScope>("action_required");
  const [statusFilter, setStatusFilter] = useState("");
  const [moduleFilter, setModuleFilter] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [items, setItems] = useState<TicketListItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [summary, setSummary] = useState<TicketSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [reconnecting, setReconnecting] = useState(false);
  const mountedRef = useRef(true);
  const filterEpochRef = useRef(0);
  const page1IdsRef = useRef<Set<string>>(new Set());
  const hasLoadedMoreRef = useRef(false);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadSummary = useCallback(async () => {
    try {
      const response = await apiGet<TicketSummary>("/business-query/tickets/summary");
      if (mountedRef.current) {
        setSummary(normalizeTicketSummary(response.data));
      }
    } catch {
      return;
    }
  }, []);

  const loadList = useCallback(async (opts?: { silent?: boolean; cursor?: string | null; append?: boolean }) => {
    const isAppend = Boolean(opts?.append);
    const isSilentRefresh = Boolean(opts?.silent) && !isAppend;
    const epoch = isAppend || isSilentRefresh ? filterEpochRef.current : ++filterEpochRef.current;

    if (isAppend) {
      setLoadingMore(true);
    } else if (!isSilentRefresh) {
      hasLoadedMoreRef.current = false;
      page1IdsRef.current = new Set();
      setLoading(true);
      setError("");
    }

    try {
      const qs = buildTicketsListQuery({
        scope,
        status: statusFilter || undefined,
        module: moduleFilter || undefined,
        q: searchQuery || undefined,
        cursor: opts?.cursor ?? null,
        limit: PAGE_LIMIT,
      });
      const response = await apiGet<TicketListResponse>(`/business-query/tickets?${qs}`);
      if (!mountedRef.current || epoch !== filterEpochRef.current) return;
      const normalized = normalizeTicketListResponse(response.data);

      if (isAppend) {
        hasLoadedMoreRef.current = true;
        setItems((prev) => mergePageItems(prev, normalized.items, { mode: "append" }));
        setNextCursor(normalized.next_cursor);
      } else if (isSilentRefresh) {
        const prevPage1Ids = page1IdsRef.current;
        page1IdsRef.current = new Set(normalized.items.map((row) => row.id));
        setItems((prev) =>
          mergePageItems(prev, normalized.items, {
            mode: "refresh_first_page",
            prevPage1Ids,
            nextCursor: normalized.next_cursor,
            statusFilter: statusFilter || undefined,
            moduleFilter: moduleFilter || undefined,
          }),
        );
        if (!hasLoadedMoreRef.current || normalized.next_cursor === null) {
          setNextCursor(normalized.next_cursor);
        }
      } else {
        page1IdsRef.current = new Set(normalized.items.map((row) => row.id));
        setItems(normalized.items);
        setNextCursor(normalized.next_cursor);
      }
      setError("");
    } catch (err) {
      if (!mountedRef.current || epoch !== filterEpochRef.current) return;
      if (!isSilentRefresh) {
        setError(getTicketErrorMessage(err, "工单列表加载失败"));
      }
    } finally {
      if (mountedRef.current) {
        if (isAppend) {
          setLoadingMore(false);
        } else if (!isSilentRefresh && epoch === filterEpochRef.current) {
          setLoading(false);
        }
      }
    }
  }, [scope, statusFilter, moduleFilter, searchQuery]);

  const scheduleSilentRefresh = useCallback(() => {
    if (typeof document !== "undefined" && document.hidden) {
      return;
    }
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      if (!mountedRef.current) return;
      if (typeof document !== "undefined" && document.hidden) return;
      void loadList({ silent: true });
      void loadSummary();
    }, SSE_COALESCE_MS);
  }, [loadList, loadSummary]);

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
    void loadSummary();
  }, [loadSummary]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    const controller = new AbortController();
    void followTicketsStream({
      signal: controller.signal,
      onOpen: () => {
        if (mountedRef.current) setReconnecting(false);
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
      void loadList({ silent: true });
      void loadSummary();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [loadList, loadSummary]);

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
          {summary && (
            <span className={styles.subtitle}>
              {summary.worker.online ? "执行服务在线" : "执行服务离线"}
            </span>
          )}
        </div>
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
          <span>工单功能当前已关闭，仅可查看历史工单</span>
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
      {!loading && error && <ErrorState message={error} onRetry={() => void loadList()} />}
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
                onClick={() => void loadList({ cursor: nextCursor, append: true })}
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
