export type AgentAccessLevel = "full" | "operational";
export type ResolvedAccessLevel = AgentAccessLevel | "denied";

const FULL_ROLE_KEYS = ["laoban", "caiwu"] as const;

export function resolveAccessLevel(roleKeys: readonly string[]): ResolvedAccessLevel {
  if (roleKeys.some((key) => (FULL_ROLE_KEYS as readonly string[]).includes(key))) return "full";
  return roleKeys.length > 0 ? "operational" : "denied";
}

export function lowerAccessLevel(a: AgentAccessLevel, b: AgentAccessLevel): AgentAccessLevel {
  return a === "operational" || b === "operational" ? "operational" : "full";
}
