"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Bell, ClipboardList, Coins, Factory, History, LayoutDashboard, LogOut, Package, ShieldCheck, Sparkles, UserCog, Users, WalletCards } from "lucide-react";
import type { ReactNode } from "react";
import { AgentSettingsContext, AgentSettingsProvidedContext, useAgentSettingsState } from "../../features/agent-chat/settings/settings";
import themeStyles from "../../features/agent-chat/settings/theme.module.css";
import { clearSessionCache } from "../../lib/clear-session-cache";
import {
  formatTicketBadgeCount,
  getTicketErrorMessage,
  normalizeTicketSummary,
  type TicketSummary,
} from "../../lib/agent-tickets";
import { cn } from "../../lib/utils";
import { ApiClientError, apiGet, apiPost } from "../../lib/api-client";
import { fetchSessionProfile, type SessionProfile } from "../../lib/session";
import { SessionContext, syncActiveUser } from "../../lib/session-context";
import { canVisitPath, surfaceRoleName } from "../../lib/surface-permission";
import { TicketSummaryContext } from "../../lib/ticket-summary-context";
import { AgentSettingsMenu } from "../agent/agent-settings-menu";
import { Button } from "../ui/button";
import { notifyError } from "../ui/toaster";
import { AccessDenied } from "./access-denied";

const SESSION_LOST_CODES = ["UNAUTHORIZED", "UNAUTHENTICATED", "AUTH_REQUIRED", "SESSION_EXPIRED"];

const navigation = [
  ["工作台", "/", LayoutDashboard],
  // 迪礼顾问：AI 问答页，四类角色都能进；数据档位由后端另判。
  ["迪礼顾问", "/agent", Sparkles],
  ["生产", "/production", Factory],
  ["采购", "/procurement", ClipboardList],
  ["质检", "/qc", ShieldCheck],
  ["财务", "/finance", Coins],
  ["仓库", "/warehouse", Package],
  ["人事", "/hr", Users],
  ["客户与销售", "/sales", WalletCards],
  // 返单与总结（2026-09-26）：按**货号**看历次批次与单据；工作台是按订单号看推进状态。
  ["返单与总结", "/reorder", History],
  ["报表与告警", "/reports", Bell],
] as const;

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const isAgentRoute = pathname === "/agent" || pathname.startsWith("/agent/");
  const appearance = useAgentSettingsState();
  const [ready, setReady] = useState(pathname === "/login");
  const [profile, setProfile] = useState<SessionProfile | null>(null);
  const [authError, setAuthError] = useState("");
  const [ticketSummary, setTicketSummary] = useState<TicketSummary | null>(null);
  const [ticketSummaryLoaded, setTicketSummaryLoaded] = useState(false);
  const [ticketSummaryError, setTicketSummaryError] = useState("");
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState("");
  const badgeUserRef = useRef<string | null>(null);
  const authSeqRef = useRef(0);
  const summarySeqRef = useRef(0);
  const loggingOutRef = useRef(false);
  const profileId = profile?.id ?? null;
  const canVisitAgent = profile ? canVisitPath(profile.surface_sections, "/agent") : false;
  useEffect(() => {
    if (pathname === "/login") {
      authSeqRef.current += 1;
      setReady(true);
      setAuthError("");
      return;
    }
    const seq = ++authSeqRef.current;
    let cancelled = false;
    setReady(false);
    setAuthError("");
    fetchSessionProfile().then((result) => {
      if (cancelled || seq !== authSeqRef.current) return;
      if (badgeUserRef.current !== result.id) {
        badgeUserRef.current = result.id;
        syncActiveUser(result.id);
        summarySeqRef.current += 1;
        setTicketSummary(null);
        setTicketSummaryLoaded(false);
        setTicketSummaryError("");
      }
      setProfile(result);
      setReady(true);
    }).catch((cause) => {
      if (cancelled || seq !== authSeqRef.current) return;
      if (
        cause instanceof ApiClientError &&
        SESSION_LOST_CODES.includes(cause.code)
      ) {
        badgeUserRef.current = null;
        syncActiveUser(null);
        summarySeqRef.current += 1;
        setTicketSummary(null);
        setTicketSummaryLoaded(false);
        setTicketSummaryError("");
        setProfile(null);
        void clearSessionCache().finally(() => { window.location.href = "/login"; });
        return;
      }
      setAuthError(cause instanceof ApiClientError ? cause.message : "无法连接服务，请稍后重试");
      setReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, [pathname]);
  const refreshTicketSummary = useCallback(async () => {
    if (!profileId || !canVisitAgent) return;
    const expectedUserId = profileId;
    const seq = ++summarySeqRef.current;
    try {
      const response = await apiGet<TicketSummary>("/business-query/tickets/summary");
      if (badgeUserRef.current !== expectedUserId || summarySeqRef.current !== seq) return;
      setTicketSummary(normalizeTicketSummary(response.data));
      setTicketSummaryError("");
      setTicketSummaryLoaded(true);
    } catch (err) {
      if (badgeUserRef.current !== expectedUserId || summarySeqRef.current !== seq) return;
      setTicketSummaryError(getTicketErrorMessage(err, "加载提单状态失败"));
      setTicketSummaryLoaded(true);
    }
  }, [profileId, canVisitAgent]);
  useEffect(() => {
    if (!profileId || !canVisitAgent) {
      summarySeqRef.current += 1;
      setTicketSummary(null);
      setTicketSummaryLoaded(false);
      setTicketSummaryError("");
      return;
    }
    const loadIfVisible = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      void refreshTicketSummary();
    };
    loadIfVisible();
    const timer = setInterval(loadIfVisible, 60_000);
    const onVisibility = () => {
      if (!document.hidden) void refreshTicketSummary();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [profileId, canVisitAgent, refreshTicketSummary]);
  const ticketSummaryValue = useMemo(
    () => ({
      summary: ticketSummary,
      loaded: ticketSummaryLoaded,
      error: ticketSummaryError,
      refresh: refreshTicketSummary,
    }),
    [ticketSummary, ticketSummaryLoaded, ticketSummaryError, refreshTicketSummary],
  );
  const ticketBadgeCount = ticketSummary?.action_required ?? 0;
  async function logout() {
    if (loggingOutRef.current) return;
    loggingOutRef.current = true;
    setLoggingOut(true);
    setLogoutError("");
    try {
      await apiPost("/auth/logout");
    } catch (cause) {
      const isUnauthorized =
        cause instanceof ApiClientError &&
        (cause.status === 401 || SESSION_LOST_CODES.includes(cause.code));
      if (!isUnauthorized) {
        loggingOutRef.current = false;
        setLoggingOut(false);
        setLogoutError("退出失败，请重试");
        notifyError("退出失败，请重试");
        return;
      }
    }
    badgeUserRef.current = null;
    syncActiveUser(null);
    summarySeqRef.current += 1;
    setTicketSummary(null);
    setTicketSummaryLoaded(false);
    setTicketSummaryError("");
    await clearSessionCache();
    window.location.href = "/login";
  }
  if (pathname === "/login") return <>{children}</>;
  if (!ready) return <div className="feedback-state"><span>正在验证登录状态...</span></div>;
  if (authError) return <div className="feedback-state"><span>{authError}</span><Button variant="secondary" onClick={() => window.location.reload()}>重试</Button></div>;
  if (!profile) return <div className="feedback-state"><span>正在读取权限...</span></div>;
  // 菜单只留他进得去的栏目（用户拍板：无权入口直接隐藏，别让人点进去撞门禁）。
  const visibleNavigation = navigation.filter(([, href]) => canVisitPath(profile.surface_sections, href));
  const allowed = canVisitPath(profile.surface_sections, pathname);
  const roles = profile.surface_roles.length ? profile.surface_roles.map(surfaceRoleName).join("、") : "未分配角色";
  if (isAgentRoute) {
    const accountLabel = `${profile.display_name}（${roles}）`;
    return <AgentSettingsProvidedContext.Provider value={true}>
      <AgentSettingsContext.Provider value={appearance}>
      <div className={cn("app-shell app-shell-agent", themeStyles.root)} data-agent-theme={appearance.theme}>
        <aside className="agent-rail" data-testid="app-icon-rail">
          <Link href="/" className="agent-rail-logo" title="迪礼管理系统" aria-label="迪礼管理系统">迪</Link>
          <nav aria-label="主导航" data-testid="app-nav" className="agent-rail-nav">
            {visibleNavigation.map(([label, href, Icon]) => {
              const badge = href === "/agent" ? formatTicketBadgeCount(ticketBadgeCount) : null;
              const active = pathname === href || (href === "/agent" && pathname.startsWith("/agent/"));
              return <Link
                key={href}
                href={href}
                data-testid={`nav-link-${href === "/" ? "dashboard" : href.slice(1).replace(/\//g, "-")}`}
                aria-label={label}
                title={label}
                data-tooltip={label}
                aria-current={active ? "page" : undefined}
                className={cn("agent-rail-item", active && "agent-rail-item-active")}
              >
                <Icon size={18} strokeWidth={1.6} />
                {badge && <span className="agent-rail-badge" data-testid="agent-tickets-badge" aria-label={`${ticketBadgeCount} 个待处理工单`}>{badge}</span>}
              </Link>;
            })}
          </nav>
          <div className="agent-rail-sp" />
          <div className="agent-rail-footer">
            <AgentSettingsMenu placement="right-end" buttonClassName="agent-rail-item" iconSize={18} />
            <Link
              href="/account"
              className="agent-rail-avatar"
              data-testid="user-menu-account"
              title={accountLabel}
              aria-label={accountLabel}
              data-tooltip={accountLabel}
            >
              {profile.display_name.slice(0, 1) || "-"}
            </Link>
            <div className="agent-rail-logout">
              {logoutError && <span role="alert" className="agent-rail-error" data-testid="logout-error">{logoutError}</span>}
              <Button
                variant="ghost"
                size="icon"
                className="agent-rail-item"
                title="退出登录"
                aria-label="退出登录"
                data-tooltip="退出登录"
                disabled={loggingOut}
                onClick={() => void logout()}
                data-testid="logout-button"
              >
                <LogOut size={18} strokeWidth={1.6} />
              </Button>
            </div>
          </div>
        </aside>
        <div className="shell-main shell-main-agent">
          <main className="content-area" data-testid="app-main" data-layout="fixed" data-shell="rail">
            <SessionContext.Provider value={profile}>
              <TicketSummaryContext.Provider value={ticketSummaryValue}>
                {allowed ? children : <AccessDenied profile={profile} pathname={pathname} />}
              </TicketSummaryContext.Provider>
            </SessionContext.Provider>
          </main>
        </div>
      </div>
    </AgentSettingsContext.Provider>
    </AgentSettingsProvidedContext.Provider>;
  }
  return <div className="app-shell">
    <aside className="sidebar">
      <div className="brand"><span className="brand-mark">迪</span><div><strong>迪礼管理系统</strong><small>厂内业务系统</small></div></div>
      <nav aria-label="主导航" data-testid="app-nav">
        {visibleNavigation.map(([label, href, Icon]) => {
          const badge = href === "/agent" ? formatTicketBadgeCount(ticketBadgeCount) : null;
          return <Link key={href} href={href} data-testid={`nav-link-${href === "/" ? "dashboard" : href.slice(1).replace(/\//g, "-")}`} className={cn("nav-item", pathname === href && "nav-item-active")}><Icon size={17} strokeWidth={1.8} /><span>{label}</span>{badge && <span className="nav-badge" data-testid="agent-tickets-badge" aria-label={`${ticketBadgeCount} 个待处理工单`}>{badge}</span>}</Link>;
        })}
        <Link href="/account" data-testid="nav-link-account" className={cn("nav-item", pathname === "/account" && "nav-item-active")}><UserCog size={17} strokeWidth={1.8} /><span>账号中心</span></Link>
      </nav>
    </aside>
    <div className="shell-main">
      <header className="topbar">
        <span className="environment-label">厂内系统</span>
        <div className="user-menu">
          <Link href="/account" className="user-menu-account" data-testid="user-menu-account" title="账号中心：改姓名、改密码、查看权限范围">
            <span className="user-dot">{profile.display_name.slice(0, 1) || "-"}</span>
            <span className="user-menu-name" title={profile.display_name}>{profile.display_name}</span>
            <span className="user-menu-role" data-testid="user-menu-role" title={roles}>{roles}</span>
          </Link>
          {logoutError && <span role="alert" className="feedback-error" data-testid="logout-error">{logoutError}</span>}
          <Button variant="ghost" size="icon" title="退出登录" aria-label="退出登录" disabled={loggingOut} onClick={() => void logout()} data-testid="logout-button"><LogOut size={16} /></Button>
        </div>
      </header>
      {/* 迪礼顾问是唯一「工作区自己滚动」的页面：把内容区定成视口高度并关掉外层滚动，
          对话区内部再单独滚动（styles 见 globals.css 的 .content-area[data-layout="fixed"]）。
          其它页面保持原来的整页滚动。 */}
      <main className="content-area" data-testid="app-main" data-layout={pathname === "/agent" || pathname.startsWith("/agent/") ? "fixed" : undefined}><SessionContext.Provider value={profile}><TicketSummaryContext.Provider value={ticketSummaryValue}>{allowed ? children : <AccessDenied profile={profile} pathname={pathname} />}</TicketSummaryContext.Provider></SessionContext.Provider></main>
    </div>
  </div>;
}

export function PageHeader({ title, description, children, breadcrumb }: { title: string; description?: string; children?: ReactNode; breadcrumb?: string[] }) {
  const parts = breadcrumb ? breadcrumb : [title];
  return <div className="page-header"><div><div className="breadcrumb">迪礼管理系统 {parts.map((seg, i) => <span key={i}><span>/</span> {seg}</span>)}</div><h1>{title}</h1>{description && <p>{description}</p>}</div>{children && <div className="page-actions">{children}</div>}</div>;
}
