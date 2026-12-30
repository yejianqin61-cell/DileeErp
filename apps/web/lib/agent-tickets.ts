export type TicketDisplayStatus =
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

export type TicketModule =
  | "sales"
  | "procurement"
  | "production"
  | "warehouse"
  | "finance"
  | "hr"
  | "qc"
  | "home"
  | "reports"
  | "other";

export type TicketScope = "action_required" | "mine" | "all";

export type TicketActionName =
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

export type TicketWorkerStatus = {
  online: boolean;
  last_seen_at: string | null;
  current_ticket_no: string | null;
  queue_length: number;
};

export type TicketSummary = {
  action_required: number;
  unread?: number;
  worker: TicketWorkerStatus;
  enabled: boolean;
  can_create: boolean;
};

export type TicketListItem = {
  id: string;
  ticket_no: string | null;
  source: string;
  requester_id: string | null;
  title: string;
  module: string | null;
  page_path: string | null;
  visibility: string;
  redacted: boolean;
  exec_state: string | null;
  display_status: string;
  display_label?: string;
  reverted_by_ticket_no: string | null;
  revert_of_ticket_id: string | null;
  created_at: string;
  updated_at: string;
};

export type TicketListResponse = {
  items: TicketListItem[];
  next_cursor: string | null;
};

export type TicketAttachment = {
  id: string;
  file_name: string;
  mime_type: string;
  file_size: string;
};

export type TicketMessage = {
  id: string;
  author_id: string | null;
  kind: string;
  body: string;
  attachments: TicketAttachment[];
  created_at: string;
};

export type TicketNotice = {
  seq: number;
  at: string;
  data: Record<string, unknown> | null;
};

export type TicketPendingCommand = {
  command_id: string;
  type: string;
  created_at: string;
};

export type TicketRevertPreviewData = {
  main_sha?: string | null;
  merges?: string[];
  files?: string[];
  later_overlaps?: string[];
  touches_database?: boolean | null;
  already_reverted_by?: string | null;
};

export type TicketRevertPreview = {
  command_id: string;
  created_at: string;
  settled_at: string | null;
  status: string;
  ticket_no: string | null;
  code: string | null;
  message: string | null;
  data: TicketRevertPreviewData | null;
};

export type TicketSnapshotWatch = {
  asked_at?: string | null;
  detail?: string | null;
  decided?: string | null;
};

export type TicketSnapshotResult = {
  outcome?: string | null;
  summary?: string | null;
  duration_ms?: number | null;
  at?: string | null;
};

export type TicketSnapshotDeploy = {
  ok?: boolean | null;
  rolled_back?: boolean | null;
  release?: string | null;
  failure?: string | null;
  warning?: string | null;
  at?: string | null;
};

export type TicketExecSnapshot = {
  state?: string | null;
  turns_count?: number | null;
  created_at?: string | null;
  updated_at?: string | null;
  branch?: string | null;
  base_sha?: string | null;
  revert_of?: string | null;
  reverted_by?: string | null;
  watch?: TicketSnapshotWatch | null;
  result?: TicketSnapshotResult | null;
  deploy?: TicketSnapshotDeploy | null;
};

export type TicketDetail = {
  id: string;
  ticket_no: string | null;
  source: string;
  requester_id: string | null;
  title: string;
  original_text?: string;
  brief?: string | null;
  module: string | null;
  page_path?: string | null;
  visibility: string;
  redacted: boolean;
  exec_state: string | null;
  display_status: string;
  display_label?: string;
  exec_snapshot: TicketExecSnapshot | null;
  live_release: string | null;
  live_at: string | null;
  accepted_at: string | null;
  accepted_by: string | null;
  acceptance_kind: string | null;
  cancelled_at: string | null;
  revert_of_ticket_id: string | null;
  reverted_by_ticket_no: string | null;
  messages: TicketMessage[];
  attachments: TicketAttachment[];
  notices: TicketNotice[];
  actions: TicketActionName[];
  pending_commands?: TicketPendingCommand[];
  last_revert_preview: TicketRevertPreview | null;
  created_at: string;
  updated_at: string;
};

export type TicketCommandResult = {
  command_id: string;
  ticket_id: string;
  type: string;
  created_at: string;
  settled_at: string | null;
  status: string;
  ticket_no: string | null;
  code: string | null;
  message: string | null;
  data: TicketRevertPreviewData | null;
};

export type TicketSseEvent = {
  ticket_id: string;
  ticket_no: string | null;
  display_status: string;
  updated_at: string;
};

export const PREVIEW_MAX_AGE_MS = 15 * 60_000;
export const PREVIEW_TIMEOUT_MS = 60_000;

export const DISPLAY_STATUS_LABELS: Record<TicketDisplayStatus, string> = {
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

export const STATUS_FILTER_OPTIONS: ReadonlyArray<{ value: TicketDisplayStatus; label: string }> = [
  { value: "queued", label: "排队中" },
  { value: "needs_info", label: "需要补充" },
  { value: "building", label: "修改中" },
  { value: "deploying", label: "上线中" },
  { value: "not_live", label: "未上线" },
  { value: "awaiting_acceptance", label: "待验收" },
  { value: "completed", label: "已完成" },
  { value: "failed", label: "未成功" },
  { value: "cancelled", label: "已取消" },
];

export const SCOPE_OPTIONS: ReadonlyArray<{ value: TicketScope; label: string }> = [
  { value: "action_required", label: "等我处理" },
  { value: "mine", label: "我的" },
  { value: "all", label: "全部" },
];

export const MODULE_LABELS: Record<TicketModule, string> = {
  sales: "销售",
  procurement: "采购",
  production: "生产",
  warehouse: "仓库",
  finance: "财务",
  hr: "人事",
  qc: "质检",
  home: "首页",
  reports: "报表",
  other: "其他",
};

export const MODULE_FILTER_OPTIONS: ReadonlyArray<{ value: TicketModule; label: string }> = [
  { value: "sales", label: "销售" },
  { value: "procurement", label: "采购" },
  { value: "production", label: "生产" },
  { value: "warehouse", label: "仓库" },
  { value: "finance", label: "财务" },
  { value: "hr", label: "人事" },
  { value: "qc", label: "质检" },
  { value: "home", label: "首页" },
  { value: "reports", label: "报表" },
  { value: "other", label: "其他" },
];

export const ACTION_LABELS: Record<TicketActionName, string> = {
  append: "补充说明",
  cancel: "取消工单",
  kill: "终止执行",
  continue: "继续执行",
  retry: "重试",
  redeploy: "重新上线",
  revert_preview: "撤销",
  revert_confirm: "确认撤销",
  accept: "验收",
};

export const PENDING_COMMAND_LABELS: Record<string, string> = {
  submit: "提交",
  append: "补充说明",
  cancel: "取消工单",
  kill: "终止执行",
  continue: "继续执行",
  retry: "重试",
  redeploy: "重新上线",
  revert_preview: "撤销预览",
  revert_confirm: "确认撤销",
};

export const MESSAGE_KIND_LABELS: Record<string, string> = {
  append: "补充说明",
  acceptance: "验收反馈",
  system: "系统记录",
  reply: "执行回复",
};

export const TICKET_ERROR_MESSAGES: Record<string, string> = {
  FEEDBACK_PENDING: "有尚未处理的补充或重试正在处理中，请稍后再验收",
  ACTION_PENDING: "同类操作正在处理中，请等待结果后再试",
  PREVIEW_EXPIRED: "撤销预览已过期，请重新预览",
  REVERT_ALREADY_IN_PROGRESS: "该工单已有未结束的撤销单，请等待完成后再试",
  PREVIEW_STALE: "主干内容已更新，请重新预览后再确认撤销",
  PREVIEW_INVALID: "撤销预览无效，请重新预览",
  PREVIEW_REQUIRED: "请先生成撤销预览后再确认撤销",
  IDEMPOTENCY_CONFLICT: "请求内容与已提交的请求不一致，请刷新页面后重试",
  INVALID_STATE: "当前工单状态不允许此操作，请刷新后查看最新状态",
  AGENT_TICKETS_DISABLED: "工单功能当前已关闭，暂时无法提交新操作",
  AGENT_TICKETS_FORBIDDEN: "当前账号没有可用角色，无法访问工单",
  FORBIDDEN: "你没有权限执行此操作",
  TICKET_NOT_FOUND: "工单不存在或无权查看",
  COMMAND_NOT_FOUND: "未找到对应的操作记录",
  REQUEST_TIMEOUT: "请求超时，请重试",
};

export const TICKET_REJECT_MESSAGES: Record<string, string> = {
  TICKET_NOT_FOUND: "执行服务未找到这张工单",
  INVALID_STATE: "当前状态不允许执行此操作",
  NOT_ACTIVE: "当前没有正在执行的任务",
  PREVIEW_STALE: "主干内容已更新，请重新预览",
  NOTHING_TO_REVERT: "这张工单没有可撤销的改动",
  REVERT_BLOCKED: "后续改动存在冲突，暂时无法自动撤销",
  WORKSPACE_UNAVAILABLE: "执行环境暂不可用，请稍后重试",
  INVALID_PAYLOAD: "提交内容格式无效",
  INTERNAL_ERROR: "执行服务内部错误，请稍后重试",
};

export function formatDisplayStatus(status: string | null | undefined): string {
  if (!status) return DISPLAY_STATUS_LABELS.unknown;
  return (DISPLAY_STATUS_LABELS as Record<string, string>)[status] ?? DISPLAY_STATUS_LABELS.unknown;
}

export function formatModuleLabel(moduleKey: string | null | undefined): string {
  if (!moduleKey) return "—";
  return (MODULE_LABELS as Record<string, string>)[moduleKey] ?? moduleKey;
}

export function formatTicketNo(ticketNo: string | null | undefined): string {
  if (!ticketNo || ticketNo.trim().length === 0) return "等待编号";
  return ticketNo;
}

export function formatRequester(
  source: string,
  requesterId: string | null | undefined,
  currentUserId?: string | null,
): string {
  if (source === "feishu") return "飞书导入";
  if (source === "import") return "历史导入";
  if (!requesterId) return "未知";
  if (currentUserId && requesterId === currentUserId) return "我";
  return requesterId.slice(0, 8);
}

export function getNextStepText(
  displayStatus: string,
  revertedByTicketNo: string | null | undefined,
): string {
  if (revertedByTicketNo) {
    return `这张工单的改动已被 ${revertedByTicketNo} 撤销。`;
  }
  switch (displayStatus) {
    case "queued":
      return "已收到需求，正在排队等待执行。";
    case "needs_info":
      return "需要补充说明，请在下方填写后提交。";
    case "building":
      return "正在处理修改，有进展会自动更新。";
    case "deploying":
      return "修改已完成，正在上线中。";
    case "not_live":
      return "改动尚未上线，可尝试重新上线或联系管理员查看。";
    case "awaiting_acceptance":
      return "改动已上线，请核对后选择「可以了」或「还不对」完成验收。";
    case "completed":
      return "工单已完成。如发现问题，可查看是否支持撤销。";
    case "failed":
      return "本次执行未成功，可查看说明后选择重试或补充信息。";
    case "cancelled":
      return "工单已取消，不再继续处理。";
    default:
      return "当前状态暂无法识别，请稍后刷新查看。";
  }
}

export function formatAcceptanceText(input: {
  acceptance_kind: string | null | undefined;
  accepted_by: string | null | undefined;
}): string | null {
  if (input.acceptance_kind === "timeout") {
    return "7 天未反馈，系统自动完成";
  }
  if (input.acceptance_kind === "delegate") {
    const actor = input.accepted_by ? input.accepted_by.slice(0, 12) : "管理员";
    return `由 ${actor} 代为验收`;
  }
  if (input.acceptance_kind === "user") {
    return "提单人已验收";
  }
  if (input.acceptance_kind === "import") {
    return "历史工单已导入";
  }
  return null;
}

export function getTicketErrorMessage(error: unknown, fallback = "操作失败，请重试"): string {
  if (error && typeof error === "object") {
    const code = "code" in error && typeof error.code === "string" ? error.code : null;
    if (code && code in TICKET_ERROR_MESSAGES) {
      return TICKET_ERROR_MESSAGES[code];
    }
    if ("message" in error && typeof error.message === "string" && error.message.trim().length > 0) {
      return error.message;
    }
  }
  return fallback;
}

export function getRejectMessage(code: string | null | undefined, serverMessage?: string | null): string {
  if (code && code in TICKET_REJECT_MESSAGES) {
    return TICKET_REJECT_MESSAGES[code];
  }
  if (serverMessage && serverMessage.trim().length > 0) {
    return serverMessage;
  }
  return "执行服务拒绝了本次操作";
}

export function formatPendingCommandLabel(type: string): string {
  return PENDING_COMMAND_LABELS[type] ?? "操作";
}

export function isCommandTypePending(
  pendingCommands: ReadonlyArray<{ type: string }> | null | undefined,
  type: string,
): boolean {
  if (!pendingCommands || pendingCommands.length === 0) return false;
  return pendingCommands.some((cmd) => cmd.type === type);
}

export function hasPendingFeedbackCommand(
  pendingCommands: ReadonlyArray<{ type: string }> | null | undefined,
): boolean {
  if (!pendingCommands || pendingCommands.length === 0) return false;
  return pendingCommands.some((cmd) => cmd.type === "append" || cmd.type === "retry");
}

export function isPreviewExpired(
  previewAt: string | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!previewAt) return true;
  const time = Date.parse(previewAt);
  if (Number.isNaN(time)) return true;
  return nowMs - time > PREVIEW_MAX_AGE_MS;
}

export function buildTicketsListQuery(params: {
  scope?: TicketScope;
  status?: string;
  module?: string;
  q?: string;
  cursor?: string | null;
  limit?: number;
}): string {
  const search = new URLSearchParams();
  if (params.scope) search.set("scope", params.scope);
  if (params.status) search.set("status", params.status);
  if (params.module) search.set("module", params.module);
  if (params.q && params.q.trim().length > 0) search.set("q", params.q.trim());
  if (params.cursor) search.set("cursor", params.cursor);
  if (params.limit) search.set("limit", String(params.limit));
  return search.toString();
}

export function createClientRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}
