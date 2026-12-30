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
  | "accept"
  | "edit"
  | "edit_brief";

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

export type TicketNotificationItem = {
  id: string;
  ticket_id: string;
  ticket_no: string | null;
  title: string;
  redacted: boolean;
  kind: string;
  display_status: string;
  read_at: string | null;
  created_at: string;
};

export type TicketNotificationsResponse = {
  items: TicketNotificationItem[];
};

export const NOTIFICATION_KIND_LABELS: Record<string, string> = {
  needs_info: "需要你补充",
  stalled: "处理时间较长，请决定继续或终止",
  awaiting_acceptance: "已上线，请验收",
  failed: "未成功",
  not_live: "未上线",
};

export function formatNotificationKind(kind: string | null | undefined): string {
  if (!kind) return "有新动态";
  return NOTIFICATION_KIND_LABELS[kind] ?? "有新动态";
}

export function normalizeNotificationsResponse(
  raw: { items?: Array<Partial<TicketNotificationItem>> | null } | null | undefined,
): TicketNotificationItem[] {
  return asArray<Partial<TicketNotificationItem>>(raw?.items).map((item) => ({
    id: asString(item?.id),
    ticket_id: asString(item?.ticket_id),
    ticket_no: asNullableString(item?.ticket_no),
    title: asString(item?.title),
    redacted: Boolean(item?.redacted),
    kind: asString(item?.kind),
    display_status: asString(item?.display_status, "unknown"),
    read_at: asNullableString(item?.read_at),
    created_at: asString(item?.created_at),
  }));
}

export type TicketListItem = {
  id: string;
  ticket_no: string | null;
  source: string;
  requester_id: string | null;
  requester_name?: string | null;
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
  author_name?: string | null;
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
  requester_name?: string | null;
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
  accepted_by_name?: string | null;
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
  { value: "mine", label: "我的" },
  { value: "all", label: "全部" },
];

export type ActionRequiredMeta = {
  hint: string;
  actionLabel: string;
  primary: boolean;
};

export function getActionRequiredMeta(displayStatus: string | null | undefined): ActionRequiredMeta {
  if (displayStatus === "awaiting_acceptance") {
    return {
      hint: "改动已上线，请你看看对不对",
      actionLabel: "去验收",
      primary: true,
    };
  }
  if (displayStatus === "needs_info") {
    return {
      hint: "需要你补充说明",
      actionLabel: "去回答",
      primary: false,
    };
  }
  return {
    hint: "需要你处理",
    actionLabel: "查看",
    primary: false,
  };
}

const BEIJING_PARTS_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function getBeijingParts(date: Date): {
  year: number;
  month: number;
  day: number;
  hour: string;
  minute: string;
  dayMs: number;
} {
  const map: Record<string, string> = {};
  for (const part of BEIJING_PARTS_FORMATTER.formatToParts(date)) {
    map[part.type] = part.value;
  }
  const year = Number(map.year);
  const month = Number(map.month);
  const day = Number(map.day);
  const hour = map.hour === "24" ? "00" : map.hour;
  const minute = map.minute;
  return {
    year,
    month,
    day,
    hour,
    minute,
    dayMs: Date.UTC(year, month - 1, day),
  };
}

export function formatTicketRelativeTime(
  value: string | number | Date | null | undefined,
  options?: { now?: string | number | Date },
): string {
  if (value === null || value === undefined || value === "") return "";
  const target = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(target.getTime())) return "";
  const nowRaw = options?.now;
  const now = nowRaw === undefined ? new Date() : nowRaw instanceof Date ? nowRaw : new Date(nowRaw);
  if (Number.isNaN(now.getTime())) return "";

  const diffMs = now.getTime() - target.getTime();
  if (diffMs >= 0 && diffMs < 60 * 60 * 1000) {
    const minutes = Math.max(1, Math.floor(diffMs / 60_000));
    return `${minutes} 分钟前`;
  }

  const targetParts = getBeijingParts(target);
  const nowParts = getBeijingParts(now);
  const dayDiff = Math.round((nowParts.dayMs - targetParts.dayMs) / 86_400_000);

  if (dayDiff === 0) {
    return `今天 ${targetParts.hour}:${targetParts.minute}`;
  }
  if (dayDiff === 1) {
    return "昨天";
  }
  if (targetParts.year === nowParts.year) {
    return `${targetParts.month}月${targetParts.day}日`;
  }
  const mm = String(targetParts.month).padStart(2, "0");
  const dd = String(targetParts.day).padStart(2, "0");
  return `${targetParts.year}-${mm}-${dd}`;
}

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
  edit: "编辑",
  edit_brief: "编辑整理稿",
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
  IDEMPOTENCY_CONFLICT: "上一次提交可能已经生效，请核对下方记录后再决定是否重发",
  INVALID_STATE: "当前工单状态不允许此操作，请刷新后查看最新状态",
  AGENT_TICKETS_DISABLED: "工单功能当前已关闭，暂时无法提交新操作",
  AGENT_TICKETS_FORBIDDEN: "当前账号没有可用角色，无法访问工单",
  CONTEXT_INVALID: "当前对话上下文无效，请刷新页面后重试",
  DRAFT_NOT_FOUND: "草稿不存在或已无法访问",
  FORBIDDEN: "你没有权限执行此操作",
  TICKET_NOT_FOUND: "工单不存在或无权查看",
  COMMAND_NOT_FOUND: "未找到对应的操作记录",
  TICKET_CHANGED: "工单内容已被别人修改，请核对后再保存",
  TICKET_ALREADY_STARTED: "已开始处理，请用补充说明",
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
  requesterName?: string | null,
): string {
  if (source === "feishu") return "飞书导入";
  if (source === "import") return "历史导入";
  if (requesterName && requesterName.trim().length > 0) return requesterName.trim();
  if (currentUserId && requesterId && requesterId === currentUserId) return "我";
  return "其他同事";
}

export function formatMessageAuthor(
  source: string,
  authorId: string | null | undefined,
  authorName?: string | null,
  currentUserId?: string | null,
): string {
  if (authorName && authorName.trim().length > 0) return authorName.trim();
  if (!authorId) return "系统";
  if (currentUserId && authorId === currentUserId) return "我";
  if (source === "feishu" || source === "import") return "其他同事";
  return "其他同事";
}

export function getNextStepText(
  displayStatus: string,
  revertedByTicketNo: string | null | undefined,
  permissions?: {
    canAccept?: boolean;
    canAppend?: boolean;
    canRedeploy?: boolean;
    canRetry?: boolean;
    canRevert?: boolean;
  },
): string {
  if (revertedByTicketNo) {
    return `这张工单的改动已被 ${revertedByTicketNo} 撤销。`;
  }
  const canAccept = permissions?.canAccept ?? true;
  const canAppend = permissions?.canAppend ?? true;
  const canRedeploy = permissions?.canRedeploy ?? true;
  const canRetry = permissions?.canRetry ?? true;
  const canRevert = permissions?.canRevert ?? true;
  switch (displayStatus) {
    case "queued":
      return "已收到需求，正在排队等待执行。";
    case "needs_info":
      return canAppend
        ? "需要补充说明，请在下方填写后提交。"
        : "等待提单人补充说明。";
    case "building":
      return "正在处理修改，有进展会自动更新。";
    case "deploying":
      return "修改已完成，正在上线中。";
    case "not_live":
      return canRedeploy
        ? "改动尚未上线，可尝试重新上线或联系管理员查看。"
        : "改动尚未上线，等待重新上线或管理员处理。";
    case "awaiting_acceptance":
      return canAccept
        ? "改动已上线，请核对后选择「可以了」或「还不对」完成验收。"
        : "改动已上线，等待提单人验收。";
    case "completed":
      return canRevert
        ? "工单已完成。如发现问题，可查看是否支持撤销。"
        : "工单已完成。";
    case "failed":
      if (canRetry && canAppend) {
        return "本次执行未成功，可查看说明后选择重试或补充说明。";
      }
      if (canRetry) {
        return "本次执行未成功，可查看说明后选择重试。";
      }
      if (canAppend) {
        return "本次执行未成功，可查看说明后补充说明。";
      }
      if (canRedeploy) {
        return "本次执行未成功，可查看说明后选择重新上线。";
      }
      return "本次执行未成功，等待后续处理。";
    case "cancelled":
      return "工单已取消，不再继续处理。";
    default:
      return "当前状态暂无法识别。";
  }
}

export function formatAcceptanceText(input: {
  acceptance_kind: string | null | undefined;
  accepted_by: string | null | undefined;
  accepted_by_name?: string | null | undefined;
  current_user_id?: string | null | undefined;
}): string | null {
  if (input.acceptance_kind === "timeout") {
    return "7 天未反馈，系统自动完成";
  }
  if (input.acceptance_kind === "delegate") {
    const actor = input.accepted_by_name && input.accepted_by_name.trim().length > 0
      ? input.accepted_by_name.trim()
      : input.current_user_id && input.accepted_by === input.current_user_id
        ? "我"
        : "其他同事";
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

export function isIdempotencyConflict(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "IDEMPOTENCY_CONFLICT",
  );
}

export function getTicketErrorMessage(error: unknown, fallback = "操作失败，请重试"): string {
  if (error && typeof error === "object") {
    const code = "code" in error && typeof error.code === "string" ? error.code : null;
    if (code && code in TICKET_ERROR_MESSAGES) {
      return TICKET_ERROR_MESSAGES[code];
    }
  }
  return fallback;
}

export function getRejectMessage(code: string | null | undefined): string {
  if (code && code in TICKET_REJECT_MESSAGES) {
    return TICKET_REJECT_MESSAGES[code];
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

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalStringify(record[key])}`).join(",")}}`;
}

export class RequestIdTracker {
  private entries = new Map<string, { fingerprint: string; id: string }>();

  get(action: string, payload: unknown): string {
    const fingerprint = `${action}:${canonicalStringify(payload)}`;
    const existing = this.entries.get(action);
    if (existing && existing.fingerprint === fingerprint) {
      return existing.id;
    }
    const id = createClientRequestId();
    this.entries.set(action, { fingerprint, id });
    return id;
  }

  rotate(action: string, payload: unknown): string {
    const fingerprint = `${action}:${canonicalStringify(payload)}`;
    const id = createClientRequestId();
    this.entries.set(action, { fingerprint, id });
    return id;
  }

  clear(action?: string): void {
    if (action === undefined) {
      this.entries.clear();
    } else {
      this.entries.delete(action);
    }
  }
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function normalizeAttachments(raw: unknown): TicketAttachment[] {
  return asArray<Partial<TicketAttachment>>(raw).map((att) => ({
    id: asString(att?.id),
    file_name: asString(att?.file_name),
    mime_type: asString(att?.mime_type),
    file_size: asString(att?.file_size, "0"),
  }));
}

export function normalizeTicketSummary(raw: Partial<TicketSummary> | null | undefined): TicketSummary {
  const worker = raw?.worker;
  return {
    action_required: typeof raw?.action_required === "number" ? raw.action_required : 0,
    unread: typeof raw?.unread === "number" ? raw.unread : undefined,
    worker: {
      online: Boolean(worker?.online),
      last_seen_at: asNullableString(worker?.last_seen_at),
      current_ticket_no: asNullableString(worker?.current_ticket_no),
      queue_length: typeof worker?.queue_length === "number" ? worker.queue_length : 0,
    },
    enabled: Boolean(raw?.enabled),
    can_create: Boolean(raw?.can_create),
  };
}

export function normalizeTicketListItem(raw: Partial<TicketListItem> | null | undefined): TicketListItem {
  return {
    id: asString(raw?.id),
    ticket_no: asNullableString(raw?.ticket_no),
    source: asString(raw?.source, "web"),
    requester_id: asNullableString(raw?.requester_id),
    requester_name: asNullableString(raw?.requester_name),
    title: asString(raw?.title),
    module: asNullableString(raw?.module),
    page_path: asNullableString(raw?.page_path),
    visibility: asString(raw?.visibility, "normal"),
    redacted: Boolean(raw?.redacted),
    exec_state: asNullableString(raw?.exec_state),
    display_status: asString(raw?.display_status, "unknown"),
    display_label: typeof raw?.display_label === "string" ? raw.display_label : undefined,
    reverted_by_ticket_no: asNullableString(raw?.reverted_by_ticket_no),
    revert_of_ticket_id: asNullableString(raw?.revert_of_ticket_id),
    created_at: asString(raw?.created_at),
    updated_at: asString(raw?.updated_at),
  };
}

export function normalizeTicketListResponse(
  raw: { items?: Array<Partial<TicketListItem>> | null; next_cursor?: string | null } | null | undefined,
): TicketListResponse {
  return {
    items: asArray<Partial<TicketListItem>>(raw?.items).map((item) => normalizeTicketListItem(item)),
    next_cursor: asNullableString(raw?.next_cursor),
  };
}

function normalizeRevertPreviewData(raw: Partial<TicketRevertPreviewData> | null | undefined): TicketRevertPreviewData | null {
  if (!raw || typeof raw !== "object") return null;
  return {
    main_sha: asNullableString(raw.main_sha),
    merges: asArray<string>(raw.merges).filter((item): item is string => typeof item === "string"),
    files: asArray<string>(raw.files).filter((item): item is string => typeof item === "string"),
    later_overlaps: asArray<string>(raw.later_overlaps).filter((item): item is string => typeof item === "string"),
    touches_database: typeof raw.touches_database === "boolean" ? raw.touches_database : null,
    already_reverted_by: asNullableString(raw.already_reverted_by),
  };
}

export function normalizeTicketDetail(
  raw: (Partial<Omit<TicketDetail, "messages" | "last_revert_preview">> & {
    messages?: Array<Partial<TicketMessage>>;
    last_revert_preview?: (Partial<Omit<TicketRevertPreview, "data">> & { data?: Partial<TicketRevertPreviewData> | null }) | null;
  }) | null | undefined,
): TicketDetail {
  const messages = asArray<Partial<TicketMessage>>(raw?.messages).map((msg) => ({
    id: asString(msg?.id),
    author_id: asNullableString(msg?.author_id),
    author_name: asNullableString(msg?.author_name),
    kind: asString(msg?.kind, "system"),
    body: asString(msg?.body),
    attachments: normalizeAttachments(msg?.attachments),
    created_at: asString(msg?.created_at),
  }));
  const notices = asArray<Partial<TicketNotice>>(raw?.notices).map((notice, index) => ({
    seq: typeof notice?.seq === "number" ? notice.seq : index,
    at: asString(notice?.at),
    data: notice?.data && typeof notice.data === "object" ? notice.data : null,
  }));
  const pendingCommands = asArray<Partial<TicketPendingCommand>>(raw?.pending_commands).map((cmd) => ({
    command_id: asString(cmd?.command_id),
    type: asString(cmd?.type),
    created_at: asString(cmd?.created_at),
  }));
  const preview = raw?.last_revert_preview;
  return {
    id: asString(raw?.id),
    ticket_no: asNullableString(raw?.ticket_no),
    source: asString(raw?.source, "web"),
    requester_id: asNullableString(raw?.requester_id),
    requester_name: asNullableString(raw?.requester_name),
    title: asString(raw?.title),
    original_text: asString(raw?.original_text),
    brief: asNullableString(raw?.brief),
    module: asNullableString(raw?.module),
    page_path: asNullableString(raw?.page_path),
    visibility: asString(raw?.visibility, "normal"),
    redacted: Boolean(raw?.redacted),
    exec_state: asNullableString(raw?.exec_state),
    display_status: asString(raw?.display_status, "unknown"),
    display_label: typeof raw?.display_label === "string" ? raw.display_label : undefined,
    exec_snapshot: raw?.exec_snapshot && typeof raw.exec_snapshot === "object" ? raw.exec_snapshot : null,
    live_release: asNullableString(raw?.live_release),
    live_at: asNullableString(raw?.live_at),
    accepted_at: asNullableString(raw?.accepted_at),
    accepted_by: asNullableString(raw?.accepted_by),
    accepted_by_name: asNullableString(raw?.accepted_by_name),
    acceptance_kind: asNullableString(raw?.acceptance_kind),
    cancelled_at: asNullableString(raw?.cancelled_at),
    revert_of_ticket_id: asNullableString(raw?.revert_of_ticket_id),
    reverted_by_ticket_no: asNullableString(raw?.reverted_by_ticket_no),
    messages,
    attachments: normalizeAttachments(raw?.attachments),
    notices,
    actions: asArray<TicketActionName>(raw?.actions),
    pending_commands: pendingCommands,
    last_revert_preview: preview && typeof preview === "object"
      ? {
          command_id: asString(preview.command_id),
          created_at: asString(preview.created_at),
          settled_at: asNullableString(preview.settled_at),
          status: asString(preview.status),
          ticket_no: asNullableString(preview.ticket_no),
          code: asNullableString(preview.code),
          message: asNullableString(preview.message),
          data: normalizeRevertPreviewData(preview.data),
        }
      : null,
    created_at: asString(raw?.created_at),
    updated_at: asString(raw?.updated_at),
  };
}

export const MAX_TICKET_ATTACHMENTS = 5;
export const MAX_TICKET_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_TICKET_PAGE_PATH_LENGTH = 300;
export const MAX_TICKET_TITLE_LENGTH = 120;
export const MAX_TICKET_BRIEF_LENGTH = 8000;
export const TICKET_ATTACHMENT_ACCEPT = "application/pdf,image/jpeg,image/png,.xls,.xlsx";
export const TICKET_ATTACHMENT_HINT = "附件供人查看，请同时用文字说明需求";

const EXT_TO_ALLOWED_MIMES: Record<string, ReadonlySet<string>> = {
  ".pdf": new Set(["application/pdf"]),
  ".jpg": new Set(["image/jpeg"]),
  ".jpeg": new Set(["image/jpeg"]),
  ".png": new Set(["image/png"]),
  ".xls": new Set(["application/vnd.ms-excel"]),
  ".xlsx": new Set(["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"]),
};

function isSafeFromPathValue(trimmed: string): boolean {
  if (!trimmed || trimmed.length > MAX_TICKET_PAGE_PATH_LENGTH) return false;
  if (!trimmed.startsWith("/")) return false;
  if (trimmed.includes("//") || trimmed.includes("\\")) return false;
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) return false;
  if (/[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return false;
  return true;
}

export function sanitizeFromPath(raw: string | null | undefined): string {
  if (!raw) return "";
  const rawTrimmed = raw.trim();
  if (!rawTrimmed || rawTrimmed.length > MAX_TICKET_PAGE_PATH_LENGTH) return "";
  let decoded: string | null = null;
  try {
    decoded = decodeURIComponent(rawTrimmed);
  } catch {
    decoded = null;
  }
  if (decoded === null) {
    const partiallyDecoded = rawTrimmed.replace(/%[0-9a-fA-F]{2}/g, (match) => {
      try {
        return decodeURIComponent(match);
      } catch {
        return match;
      }
    });
    return isSafeFromPathValue(rawTrimmed) && isSafeFromPathValue(partiallyDecoded)
      ? rawTrimmed
      : "";
  }
  const decodedTrimmed = decoded.trim();
  if (!isSafeFromPathValue(decodedTrimmed)) return "";
  if (rawTrimmed.startsWith("/") && !isSafeFromPathValue(rawTrimmed)) return "";
  return decodedTrimmed;
}

export function validateTicketAttachmentFile(file: File): string | null {
  if (file.size > MAX_TICKET_ATTACHMENT_BYTES) {
    return `${file.name}：文件不能超过 20 MB`;
  }
  const lowerName = file.name.toLowerCase();
  const dotIndex = lowerName.lastIndexOf(".");
  const ext = dotIndex >= 0 ? lowerName.slice(dotIndex) : "";
  const allowedMimes = EXT_TO_ALLOWED_MIMES[ext];
  if (!allowedMimes) {
    return `${file.name}：不支持的文件类型，仅支持 PDF、JPG、PNG、Excel`;
  }
  const mime = file.type.trim().toLowerCase();
  if (mime && mime !== "application/octet-stream" && !allowedMimes.has(mime)) {
    return `${file.name}：不支持的文件类型，仅支持 PDF、JPG、PNG、Excel`;
  }
  return null;
}

export function formatTicketBadgeCount(count: number | null | undefined): string | null {
  if (typeof count !== "number" || count <= 0) return null;
  if (count > 99) return "99+";
  return String(count);
}

export type TicketNewDraft = {
  text: string;
  module: string;
  pagePath: string;
  financeRelated: boolean;
};

export function ticketDraftKey(userId: string): string {
  return `drafts:${userId}:ticket-new`;
}

export function loadTicketDraft(userId: string | null | undefined): TicketNewDraft | null {
  if (!userId) return null;
  try {
    if (typeof sessionStorage === "undefined") return null;
    const raw = sessionStorage.getItem(ticketDraftKey(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<TicketNewDraft>;
    return {
      text: typeof parsed.text === "string" ? parsed.text : "",
      module: typeof parsed.module === "string" ? parsed.module : "",
      pagePath: typeof parsed.pagePath === "string" ? sanitizeFromPath(parsed.pagePath) : "",
      financeRelated: Boolean(parsed.financeRelated),
    };
  } catch {
    return null;
  }
}

export function saveTicketDraft(userId: string | null | undefined, draft: TicketNewDraft): void {
  if (!userId) return;
  try {
    if (typeof sessionStorage === "undefined") return;
    const empty = !draft.text && !draft.module && !draft.pagePath && !draft.financeRelated;
    if (empty) {
      sessionStorage.removeItem(ticketDraftKey(userId));
      return;
    }
    sessionStorage.setItem(ticketDraftKey(userId), JSON.stringify(draft));
  } catch {
    return;
  }
}

export function clearTicketDraft(userId: string | null | undefined): void {
  if (!userId) return;
  try {
    if (typeof sessionStorage === "undefined") return;
    sessionStorage.removeItem(ticketDraftKey(userId));
  } catch {
    return;
  }
}
