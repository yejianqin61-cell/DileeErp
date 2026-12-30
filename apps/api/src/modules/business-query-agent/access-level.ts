/**
 * 两档数据档位（docs/design/business-query-agent-v0-architecture-2026-10-23.md「两档权限如何判定」）。
 *
 * 为什么不复用 `surface_scope`：表面权限只决定「菜单里显示什么」，而这里判的是**数据可见性**
 * （财务字段）。`administrator` 在表面权限里是最高档，在数据档位里只是 operational ——
 * 管理员要查财务事实必须显式分配 `laoban`/`caiwu`，这是工程布局的明文决定，不得放开。
 */

export {
  lowerAccessLevel,
  resolveAccessLevel,
  type AgentAccessLevel,
  type ResolvedAccessLevel,
} from "../../platform/authorization/agent-access-level";
