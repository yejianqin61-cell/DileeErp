import { resolveDisplayStatus } from "./display-status";

export type TicketVisibility = "normal" | "finance";
export type TicketReadLevel = "full" | "redacted" | "none";
export type TicketAcceptanceKind = "user" | "delegate";

export type TicketActionName =
  | "edit"
  | "edit_brief"
  | "append"
  | "cancel"
  | "kill"
  | "continue"
  | "retry"
  | "redeploy"
  | "revert_preview"
  | "revert_confirm"
  | "accept";

export type TicketCommandAction =
  | "cancel"
  | "kill"
  | "continue"
  | "retry"
  | "redeploy"
  | "revert_preview"
  | "revert_confirm";

export type TicketPolicyState = {
  ticketNo: string | null;
  execState: string | null;
  execSnapshot: unknown;
  cancelledAt: Date | string | null;
  acceptedAt: Date | string | null;
  revertOfTicketId: string | null;
  revertedByTicketNo: string | null;
  hasPendingFeedback?: boolean;
  canEditBrief?: boolean;
};

export type TicketActionRequiredState = {
  source: string;
  execState: string | null;
  execSnapshot: unknown;
  cancelledAt: Date | string | null;
  acceptedAt: Date | string | null;
  revertedByTicketNo: string | null;
};

export type TicketPermissions = {
  readLevel: TicketReadLevel;
  canOperate: boolean;
  canAppend: boolean;
  acceptanceKind: TicketAcceptanceKind | null;
};

export const UNSETTLED_COMMAND_STATES = ["pending", "leased"] as const;
export const FEEDBACK_COMMAND_TYPES = ["append", "retry"] as const;

const FULL_FINANCE_ROLES = new Set(["laoban", "caiwu"]);
const OPERATOR_ROLES = new Set(["laoban", "administrator"]);

function hasAnyRole(roleKeys: readonly string[]): boolean {
  return roleKeys.length > 0;
}

function hasRoleIn(roleKeys: readonly string[], allowed: ReadonlySet<string>): boolean {
  return roleKeys.some((key) => allowed.has(key));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function readDeployOk(snapshot: unknown): boolean | null {
  const root = asRecord(snapshot);
  const deploy = root ? asRecord(root.deploy) : null;
  return deploy && typeof deploy.ok === "boolean" ? deploy.ok : null;
}

function hasPendingWatch(snapshot: unknown): boolean {
  const root = asRecord(snapshot);
  const watch = root ? asRecord(root.watch) : null;
  return watch !== null && watch.decided == null;
}

export function resolveTicketVisibility(input: {
  financeRelated?: boolean;
  module?: string | null;
  pagePath?: string | null;
}): TicketVisibility {
  if (input.financeRelated === true) return "finance";
  if (input.module === "finance") return "finance";
  if (typeof input.pagePath === "string" && input.pagePath.startsWith("/finance")) return "finance";
  return "normal";
}

export function resolveTicketReadLevel(
  roleKeys: readonly string[],
  isRequester: boolean,
  visibility: string,
): TicketReadLevel {
  if (!hasAnyRole(roleKeys)) return "none";
  if (visibility !== "finance") return "full";
  if (isRequester || hasRoleIn(roleKeys, FULL_FINANCE_ROLES)) return "full";
  if (roleKeys.includes("administrator")) return "redacted";
  return "none";
}

export function resolveAcceptanceKind(
  roleKeys: readonly string[],
  isRequester: boolean,
): TicketAcceptanceKind | null {
  if (!hasAnyRole(roleKeys)) return null;
  if (isRequester) return "user";
  if (hasRoleIn(roleKeys, OPERATOR_ROLES)) return "delegate";
  return null;
}

export function resolveTicketPermissions(
  roleKeys: readonly string[],
  isRequester: boolean,
  visibility: string,
): TicketPermissions {
  const readLevel = resolveTicketReadLevel(roleKeys, isRequester, visibility);
  const canOperate = hasAnyRole(roleKeys) && (isRequester || hasRoleIn(roleKeys, OPERATOR_ROLES));
  const canAppend = readLevel === "full";
  const acceptanceKind = resolveAcceptanceKind(roleKeys, isRequester);
  return { readLevel, canOperate, canAppend, acceptanceKind };
}

export function resolveAvailableActions(
  roleKeys: readonly string[],
  isRequester: boolean,
  visibility: string,
  state: TicketPolicyState,
): TicketActionName[] {
  const perms = resolveTicketPermissions(roleKeys, isRequester, visibility);
  if (state.cancelledAt != null) return [];

  const actions: TicketActionName[] = [];
  const execState = state.execState;
  const isRevertTicket = state.revertOfTicketId != null;

  if (perms.canOperate && state.acceptedAt == null) {
    actions.push("edit");
    if (perms.readLevel === "full" && state.canEditBrief === true) {
      actions.push("edit_brief");
    }
  }

  if (perms.canAppend && !isRevertTicket) {
    actions.push("append");
  }

  if (perms.canOperate) {
    if (execState == null || execState === "received" || execState === "queued" || execState === "needs_info") {
      actions.push("cancel");
    }
    if (execState === "building") {
      actions.push("kill");
    }
    if (hasPendingWatch(state.execSnapshot)) {
      actions.push("continue");
    }
    if (execState === "failed" || execState === "needs_info") {
      actions.push("retry");
    }
    if (execState === "rolled_back" || (execState === "gated" && readDeployOk(state.execSnapshot) === false)) {
      actions.push("redeploy");
    }
    if (execState === "done" && !isRevertTicket && !state.revertedByTicketNo && state.ticketNo != null) {
      actions.push("revert_preview", "revert_confirm");
    }
  }

  if (
    perms.acceptanceKind !== null &&
    execState === "done" &&
    state.acceptedAt == null &&
    !state.hasPendingFeedback
  ) {
    actions.push("accept");
  }

  return actions;
}

export function isTicketActionRequired(
  roleKeys: readonly string[],
  isRequester: boolean,
  state: TicketActionRequiredState,
): boolean {
  if (!hasAnyRole(roleKeys)) return false;
  if (state.cancelledAt != null) return false;
  if (state.revertedByTicketNo != null) return false;
  if (state.source === "import") return false;

  const display = resolveDisplayStatus({
    execState: state.execState,
    execSnapshot: state.execSnapshot,
    cancelledAt: state.cancelledAt,
    acceptedAt: state.acceptedAt,
    revertedByTicketNo: state.revertedByTicketNo,
  }).display_status;

  const pendingWatch = hasPendingWatch(state.execSnapshot);
  if (
    isRequester &&
    (display === "needs_info" ||
      display === "awaiting_acceptance" ||
      display === "not_live" ||
      display === "failed" ||
      pendingWatch)
  ) {
    return true;
  }

  if (hasRoleIn(roleKeys, OPERATOR_ROLES) && (display === "not_live" || pendingWatch)) {
    return true;
  }

  return false;
}
