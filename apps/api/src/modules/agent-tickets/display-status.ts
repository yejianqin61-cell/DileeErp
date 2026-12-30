export type DisplayStatus =
  | "cancelled"
  | "queued"
  | "needs_info"
  | "building"
  | "deploying"
  | "not_live"
  | "awaiting_acceptance"
  | "completed"
  | "failed"
  | "unknown";

export type DisplayStatusInput = {
  execState?: string | null;
  execSnapshot?: unknown;
  cancelledAt?: Date | string | null;
  acceptedAt?: Date | string | null;
  revertedByTicketNo?: string | null;
};

export const DISPLAY_STATUS_LABELS: Record<DisplayStatus, string> = {
  cancelled: "已取消",
  queued: "排队中",
  needs_info: "需要补充",
  building: "修改中",
  deploying: "上线中",
  not_live: "未上线",
  awaiting_acceptance: "待验收",
  completed: "已完成",
  failed: "未成功",
  unknown: "状态未知",
};

function readDeployOk(snapshot: unknown): boolean | null {
  if (!snapshot || typeof snapshot !== "object") return null;
  const deploy = (snapshot as Record<string, unknown>).deploy;
  if (!deploy || typeof deploy !== "object") return null;
  const ok = (deploy as Record<string, unknown>).ok;
  return typeof ok === "boolean" ? ok : null;
}

export function resolveDisplayStatus(input: DisplayStatusInput): {
  display_status: DisplayStatus;
  label: string;
} {
  let status: DisplayStatus;
  if (input.cancelledAt != null) {
    status = "cancelled";
  } else if (!input.execState) {
    status = "queued";
  } else if (input.execState === "received" || input.execState === "queued") {
    status = "queued";
  } else if (input.execState === "needs_info") {
    status = "needs_info";
  } else if (input.execState === "building") {
    status = "building";
  } else if (
    input.execState === "deploying" ||
    (input.execState === "gated" && readDeployOk(input.execSnapshot) !== false)
  ) {
    status = "deploying";
  } else if (
    (input.execState === "gated" && readDeployOk(input.execSnapshot) === false) ||
    input.execState === "rolled_back"
  ) {
    status = "not_live";
  } else if (input.execState === "done" && input.acceptedAt == null) {
    status = "awaiting_acceptance";
  } else if (input.execState === "done" && input.acceptedAt != null) {
    status = "completed";
  } else if (input.execState === "failed") {
    status = "failed";
  } else {
    status = "unknown";
  }
  return { display_status: status, label: DISPLAY_STATUS_LABELS[status] };
}
