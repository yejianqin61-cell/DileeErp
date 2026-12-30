"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { LogOut, UserPlus } from "lucide-react";
import { ApiClientError, apiGet, apiPatch, apiPost } from "../../lib/api-client";
import { clearSessionCache } from "../../lib/clear-session-cache";
import { fetchSessionProfile, type ManagedUser, type SessionProfile } from "../../lib/session";
import { canManageAccounts, describeSurfaceScope, hasAllModules, MODULE_LABELS, SECTION_LABELS, SURFACE_ROLES, surfaceRoleName, type SurfaceSection } from "../../lib/surface-permission";
import { formatBeijingShort } from "../../lib/audit-time";
// 搜索语义全站统一（空格分词的 AND、忽略大小写与空白、空查询不过滤），见 lib/fuzzy-search.ts。
import { fuzzyMatch } from "../../lib/fuzzy-search";
import { notifyError, notifySuccess } from "../ui/toaster";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { ActionDialog, type ActionField } from "../ui/action-dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";

const ROLE_OPTIONS = SURFACE_ROLES.map((role) => ({ value: role.key, label: role.name }));
const PASSWORD_HINT = "至少 10 位，且同时包含字母和数字";
const SESSION_LOST_CODES = ["UNAUTHORIZED", "UNAUTHENTICATED", "AUTH_REQUIRED", "SESSION_EXPIRED"];

/**
 * 账号管理中心。
 *
 * 分区与权限（用户拍板）：
 *   * **所有人**：改自己的姓名、改自己的密码、退出登录、看自己的权限范围；
 *   * **仅老板/财务**：新建账号、重置他人密码、停用/启用、改角色。
 *
 * 注意"仅老板/财务"是**表面权限**（界面分区），不是后端拦截——后端对所有角色一律放行，
 * 这是用户明确要的模型。真正的防线是登录与会话。
 */
export function AccountCenter() {
  const [profile, setProfile] = useState<SessionProfile | null>(null);
  const [users, setUsers] = useState<ManagedUser[]>([]);
  /**
   * 账号列表的关键字（2026-11-13，用户：「所有表单是否都有搜索功能搜索框……因为现在单子多了，
   * 查找比较麻烦」）。可搜：用户名 / 姓名 / 角色名 / 状态 / 创建时间 —— 都是这张表看得见的列。
   * 角色搜的是**界面上那串中文**（`surfaceRoleName`），不是 `role_keys` 里的英文键：
   * 搜到了却看不出为什么命中，只会让人以为搜索坏了。
   */
  const [keyword, setKeyword] = useState("");

  /**
   * 关键字过滤后的账号（只按这张表**看得见**的列匹配：用户名 / 姓名 / 角色中文名 / 状态 / 创建时间）。
   * 用普通常量而不是 useMemo：这张表最多几十行，多算一次的代价远小于多一个依赖数组要维护。
   */
  const visibleUsers = keyword.trim()
    ? users.filter((user) => fuzzyMatch(keyword, [
        user.username,
        user.display_name,
        user.surface_roles.length ? user.surface_roles.map(surfaceRoleName).join("、") : user.role_keys.join("、"),
        user.is_active ? "启用" : "已停用",
        formatBeijingShort(user.created_at),
      ]))
    : users;
  const [loadError, setLoadError] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [savingName, setSavingName] = useState(false);
  const [passwords, setPasswords] = useState({ current: "", next: "", confirm: "" });
  const [changingPassword, setChangingPassword] = useState(false);
  const [passwordError, setPasswordError] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [roleTarget, setRoleTarget] = useState<ManagedUser | null>(null);
  const [passwordTarget, setPasswordTarget] = useState<ManagedUser | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState("");
  const loggingOutRef = useRef(false);

  const manager = canManageAccounts(profile);

  const load = useCallback(async () => {
    setLoadError("");
    try {
      const current = await fetchSessionProfile();
      setProfile(current);
      setDisplayName(current.display_name);
      if (canManageAccounts(current)) setUsers((await apiGet<ManagedUser[]>("/admin/users")).data);
      else setUsers([]);
    } catch (cause) {
      setLoadError(cause instanceof ApiClientError ? cause.message : "账号信息加载失败");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function saveDisplayName() {
    setSavingName(true);
    try {
      await apiPatch<SessionProfile>("/auth/me", { display_name: displayName });
      notifySuccess("姓名已更新");
      await load();
    } catch (cause) { notifyError(cause instanceof ApiClientError ? cause.message : "保存失败"); }
    finally { setSavingName(false); }
  }

  async function changePassword() {
    setPasswordError("");
    if (passwords.next !== passwords.confirm) { setPasswordError("两次输入的新密码不一致"); return; }
    setChangingPassword(true);
    try {
      await apiPost("/auth/password", { current_password: passwords.current, new_password: passwords.next });
      setPasswords({ current: "", next: "", confirm: "" });
      notifySuccess("密码已修改，其它设备上的登录已失效");
    } catch (cause) { setPasswordError(cause instanceof ApiClientError ? cause.message : "修改密码失败"); }
    finally { setChangingPassword(false); }
  }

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
    await clearSessionCache();
    window.location.href = "/login";
  }

  async function run(action: () => Promise<unknown>, success: string) {
    try { await action(); notifySuccess(success); await load(); }
    catch (cause) { notifyError(cause instanceof ApiClientError ? cause.message : "操作失败"); }
  }

  if (loadError) return <section className="panel panel-body status-danger" role="alert" data-testid="account-error">{loadError}</section>;
  if (!profile) return <section className="panel panel-body" data-testid="account-loading">正在加载账号信息...</section>;

  const sections = profile.surface_sections as SurfaceSection[];
  const roleNames = profile.surface_roles.length ? profile.surface_roles.map(surfaceRoleName).join("、") : "未分配角色";
  const createFields: ActionField[] = [
    { name: "username", label: "登录用户名", required: true, placeholder: "拼音或工号，例如 caiwu" },
    { name: "display_name", label: "姓名", required: true, placeholder: "员工真实姓名" },
    { name: "password", label: `初始密码（${PASSWORD_HINT}）`, required: true },
    { name: "role_keys", label: "角色", type: "select", required: true, options: ROLE_OPTIONS, defaultValue: "qita" },
  ];

  return <>
    <section className="panel" data-testid="account-profile-panel">
      <div className="panel-heading"><h2>我的资料</h2><span className="panel-note">姓名会显示在全站的「创建人 / 最后修改人」里</span></div>
      <div className="panel-body">
        <div className="ui-form-item">
          <Label htmlFor="account-display-name">姓名</Label>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <Input id="account-display-name" data-testid="account-display-name" value={displayName} maxLength={100} onChange={(event) => setDisplayName(event.target.value)} />
            <Button onClick={() => void saveDisplayName()} disabled={savingName || !displayName.trim() || displayName.trim() === profile.display_name} data-testid="account-save-name">{savingName ? "保存中" : "保存姓名"}</Button>
          </div>
        </div>
        <div className="ui-form-item"><Label>登录用户名</Label><p className="panel-note" data-testid="account-username">{profile.username}（用户名不可修改）</p></div>
        <div className="ui-form-item"><Label>我的角色</Label><p className="panel-note" data-testid="account-roles">{roleNames}</p></div>
        <div className="ui-form-item">
          <Label>我的权限范围</Label>
          <p className="panel-note" data-testid="account-surface-scope">页面可见范围：{describeSurfaceScope(profile.surface_sections, profile.surface_scope)}</p>
          <p className="panel-note" data-testid="account-surface-sections">可访问栏目：{sections.length ? sections.map((section) => SECTION_LABELS[section] ?? section).join("、") : "无"}</p>
          <p className="panel-note" data-testid="account-module-keys">
            实际权限（后端接口）：{hasAllModules(profile.module_keys) ? "全部业务模块，等同于管理员" : (profile.module_keys.length ? profile.module_keys.map((key) => MODULE_LABELS[key] ?? key).join("、") : "无模块权限")}
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <Button variant="secondary" disabled={loggingOut} onClick={() => void logout()} data-testid="account-logout"><LogOut size={15} />退出登录</Button>
          {logoutError && <span role="alert" className="feedback-error" data-testid="account-logout-error">{logoutError}</span>}
        </div>
      </div>
    </section>

    <section className="panel" data-testid="account-password-panel">
      <div className="panel-heading"><h2>修改密码</h2><span className="panel-note">{PASSWORD_HINT}；改完只保留当前设备</span></div>
      <div className="panel-body">
        <div className="ui-form-item"><Label htmlFor="account-current-password">当前密码</Label><Input id="account-current-password" type="password" data-testid="account-current-password" value={passwords.current} autoComplete="current-password" onChange={(event) => setPasswords((current) => ({ ...current, current: event.target.value }))} /></div>
        <div className="ui-form-item"><Label htmlFor="account-new-password">新密码</Label><Input id="account-new-password" type="password" data-testid="account-new-password" value={passwords.next} autoComplete="new-password" onChange={(event) => setPasswords((current) => ({ ...current, next: event.target.value }))} /></div>
        <div className="ui-form-item"><Label htmlFor="account-confirm-password">重复新密码</Label><Input id="account-confirm-password" type="password" data-testid="account-confirm-password" value={passwords.confirm} autoComplete="new-password" onChange={(event) => setPasswords((current) => ({ ...current, confirm: event.target.value }))} /></div>
        {passwordError && <p className="feedback-error" role="alert" data-testid="account-password-error">{passwordError}</p>}
        <Button onClick={() => void changePassword()} disabled={changingPassword || !passwords.current || !passwords.next || !passwords.confirm} data-testid="account-change-password">{changingPassword ? "提交中" : "修改密码"}</Button>
      </div>
    </section>

    {manager && <section className="panel" data-testid="account-admin-panel">
      <div className="panel-heading"><h2>账号管理</h2><span className="panel-note">仅老板、财务可见；系统始终保留至少一个老板账号</span><Button onClick={() => setCreateOpen(true)} data-testid="account-create-open"><UserPlus size={15} />新建账号</Button></div>
      <div className="panel-body">
        {/*
          手写表（共享 `<Table>` 原语，不是 DataTable）：列宽 + 超长省略 + hover 全文三件事自己写。
          `.table-bounded` 见 globals.css；宽度总和 100%：用户名 14% / 姓名 12% / 角色 22% / 状态 8% / 创建时间 14% / 操作 30%。
          角色列要装「角色名、角色名、…」的拼串（最长的自由文本），操作列要同时放三个按钮（改角色 / 重置密码 / 停用），
          两者拿大头；状态与时间定长，给得最少。用户名是登录名、定长短串，12~14% 够。
        */}
        {/*
          关键字搜索（2026-11-13，用户：「所有表单是否都有搜索功能搜索框……因为现在单子多了，
          查找比较麻烦」）。账号会越开越多，管理员找「那个账号」时只能一行行看。
          只过滤这张表，不动上方的个人资料与改密码区。
        */}
        <div className="filter-bar">
          <label>搜索用户名、姓名、角色、状态或创建时间
            <Input data-testid="account-search" value={keyword} onChange={(event) => setKeyword(event.target.value)} placeholder="输入关键词，空格分隔多个词" />
          </label>
          {keyword.trim() ? <span className="panel-note" data-testid="account-search-count">筛选后 {visibleUsers.length} / {users.length} 个账号</span> : null}
          {keyword.trim() ? <Button variant="secondary" onClick={() => setKeyword("")}>清除搜索</Button> : null}
        </div>
        <Table className="table-bounded">

          <TableHeader><TableRow>
            <TableHead className="cell-ellipsis" style={{ width: "14%" }} title="用户名">用户名</TableHead>
            <TableHead className="cell-ellipsis" style={{ width: "12%" }} title="姓名">姓名</TableHead>
            <TableHead className="cell-ellipsis" style={{ width: "22%" }} title="角色">角色</TableHead>
            <TableHead className="cell-ellipsis" style={{ width: "8%" }} title="状态">状态</TableHead>
            <TableHead className="cell-ellipsis" style={{ width: "14%" }} title="创建时间">创建时间</TableHead>
            <TableHead className="cell-ellipsis" style={{ width: "30%" }} title="操作">操作</TableHead>
          </TableRow></TableHeader>
          <TableBody>
            {visibleUsers.map((user) => <TableRow key={user.id} data-testid={`account-row-${user.username}`}>
              <TableCell className="cell-ellipsis" title={user.username}>{user.username}</TableCell>
              <TableCell className="cell-ellipsis" title={user.display_name}>{user.display_name}</TableCell>
              <TableCell className="cell-ellipsis" data-testid={`account-role-${user.username}`} title={user.surface_roles.length ? user.surface_roles.map(surfaceRoleName).join("、") : (user.role_keys.join("、") || "未分配")}>{user.surface_roles.length ? user.surface_roles.map(surfaceRoleName).join("、") : (user.role_keys.join("、") || "未分配")}</TableCell>
              <TableCell>{user.is_active ? "启用" : "已停用"}</TableCell>
              <TableCell>{formatBeijingShort(user.created_at)}</TableCell>
              <TableCell>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <Button variant="ghost" data-testid={`account-set-role-${user.username}`} onClick={() => setRoleTarget(user)}>改角色</Button>
                  <Button variant="ghost" data-testid={`account-reset-password-${user.username}`} onClick={() => setPasswordTarget(user)}>重置密码</Button>
                  <Button variant="ghost" data-testid={`account-toggle-active-${user.username}`} disabled={user.id === profile.id} onClick={() => void run(() => apiPatch(`/admin/users/${user.id}/active`, { is_active: !user.is_active }), user.is_active ? "账号已停用" : "账号已启用")}>{user.is_active ? "停用" : "启用"}</Button>
                </div>
              </TableCell>
            </TableRow>)}
            {!users.length && <TableRow><TableCell colSpan={6}>暂无账号</TableCell></TableRow>}
            {users.length > 0 && !visibleUsers.length && <TableRow><TableCell colSpan={6} data-testid="account-search-empty">没有匹配“{keyword.trim()}”的账号（共 {users.length} 个，换个关键词或清空搜索框）</TableCell></TableRow>}
          </TableBody>
        </Table>
      </div>
    </section>}

    <ActionDialog open={createOpen} title="新建账号" fields={createFields} submitLabel="创建账号" onOpenChange={setCreateOpen} onSubmit={async (values) => {
      await apiPost("/admin/users", { username: values.username, display_name: values.display_name, password: values.password, role_keys: [values.role_keys] });
      notifySuccess("账号已创建");
      await load();
    }} />
    <ActionDialog open={Boolean(roleTarget)} title={`修改角色：${roleTarget?.username ?? ""}`} fields={[{ name: "role_keys", label: "角色", type: "select", required: true, options: ROLE_OPTIONS, defaultValue: roleTarget?.surface_roles[0] ?? "qita" }]} onOpenChange={(open) => { if (!open) setRoleTarget(null); }} onSubmit={async (values) => {
      await apiPost(`/admin/users/${roleTarget?.id}/roles`, { role_keys: [values.role_keys] });
      notifySuccess("角色已修改");
      await load();
    }} />
    <ActionDialog open={Boolean(passwordTarget)} title={`重置密码：${passwordTarget?.username ?? ""}`} fields={[{ name: "password", label: `新密码（${PASSWORD_HINT}）`, required: true }]} submitLabel="重置密码" onOpenChange={(open) => { if (!open) setPasswordTarget(null); }} onSubmit={async (values) => {
      await apiPost(`/admin/users/${passwordTarget?.id}/reset-password`, { password: values.password });
      notifySuccess("密码已重置，该账号的登录已失效");
      await load();
    }} />
  </>;
}
