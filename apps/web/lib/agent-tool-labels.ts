export type AgentToolLocale = "zh-CN" | "en-US";

export const AGENT_TOOL_LABELS: Record<string, string> = {
  order_query: "订单",
  sales_query: "销售",
  procurement_query: "采购",
  production_query: "生产",
  warehouse_query: "库存",
  finance_query: "财务",
  catalog_query: "工具目录",
  report_gap: "缺口声明",
  ticket_intake: "需求整理",
};

export const AGENT_TOOL_LABELS_EN: Record<string, string> = {
  order_query: "orders",
  sales_query: "sales",
  procurement_query: "procurement",
  production_query: "production",
  warehouse_query: "inventory",
  finance_query: "finance",
  catalog_query: "tool catalog",
  report_gap: "gap report",
  ticket_intake: "ticket intake",
};

export const AGENT_OPERATION_LABELS: Record<string, string> = {
  describe_module: "查看工具说明",
  declare_gap: "登记缺口",
  ask: "补充信息",
  draft: "整理工单草稿",
  search_documents: "单号检索",
  search_orders: "销售订单",
  list_documents: "订单列表筛选",
  get_order_overview: "订单全链路",
  get_order_status: "订单状态",
  get_order_timeline: "订单时间线",
  get_order_alerts: "订单阻塞告警",
  get_order_attachments: "订单附件",
  get_sales_order: "销售单",
  get_customer: "客户资料",
  get_bom: "BOM 物料清单",
  get_sales_returns: "销售退货",
  get_purchase_plans: "采购计划",
  list_overdue_arrivals: "到货超期清单",
  get_purchase_orders: "采购订单",
  get_receipts: "采购到货",
  get_incoming_inspections: "来料检验",
  get_production_orders: "生产任务",
  get_operation_progress: "工序进度",
  get_operation_reports: "工序报工",
  get_outsource_flow: "外协流转",
  get_raw_material_balance: "原料库存",
  list_low_stock_materials: "库存不足物料清单",
  get_inventory_facts: "成品库存",
  get_material_movements: "物料出入库流水",
  get_finished_goods_qc: "成品质检",
  get_finished_goods_inbounds: "成品入库",
  get_finished_goods_outbounds: "成品出库",
  get_receivables: "应收账款",
  get_customer_payments: "客户收款",
  get_payables: "应付账款",
  get_supplier_payments: "供应商付款",
  get_reconciliations: "对账记录",
  get_order_cost_profit: "订单成本利润",
  get_order_payroll: "订单工资",
};

export const AGENT_OPERATION_LABELS_EN: Record<string, string> = {
  describe_module: "tool documentation",
  declare_gap: "gap report",
  ask: "more details",
  draft: "ticket draft",
  search_documents: "document lookup",
  search_orders: "sales orders",
  list_documents: "order list filter",
  get_order_overview: "order overview",
  get_order_status: "order status",
  get_order_timeline: "order timeline",
  get_order_alerts: "order alerts",
  get_order_attachments: "order attachments",
  get_sales_order: "sales order",
  get_customer: "customer profile",
  get_bom: "BOM",
  get_sales_returns: "sales returns",
  get_purchase_plans: "purchase plans",
  list_overdue_arrivals: "overdue arrivals",
  get_purchase_orders: "purchase orders",
  get_receipts: "purchase receipts",
  get_incoming_inspections: "incoming inspections",
  get_production_orders: "production orders",
  get_operation_progress: "operation progress",
  get_operation_reports: "operation reports",
  get_outsource_flow: "outsource flow",
  get_raw_material_balance: "raw material stock",
  list_low_stock_materials: "low stock materials",
  get_inventory_facts: "finished goods stock",
  get_material_movements: "material movements",
  get_finished_goods_qc: "finished goods QC",
  get_finished_goods_inbounds: "finished goods inbounds",
  get_finished_goods_outbounds: "finished goods outbounds",
  get_receivables: "receivables",
  get_customer_payments: "customer payments",
  get_payables: "payables",
  get_supplier_payments: "supplier payments",
  get_reconciliations: "reconciliations",
  get_order_cost_profit: "order cost and profit",
  get_order_payroll: "order payroll",
};

export function toolDomainLabel(tool: string, locale: AgentToolLocale = "zh-CN"): string {
  if (locale === "en-US") return AGENT_TOOL_LABELS_EN[tool] ?? "business data";
  return AGENT_TOOL_LABELS[tool] ?? "业务数据";
}

export function toolOperationLabel(tool: string, operation: string, locale: AgentToolLocale = "zh-CN"): string {
  if (locale === "en-US") return AGENT_OPERATION_LABELS_EN[operation] ?? AGENT_TOOL_LABELS_EN[tool] ?? "business data";
  return AGENT_OPERATION_LABELS[operation] ?? AGENT_TOOL_LABELS[tool] ?? "业务数据";
}

export type AgentToolStepStatus = "pending" | "running" | "success" | "error";

export function normalizeToolStatus(status: string): AgentToolStepStatus {
  if (status === "running") return "running";
  if (status === "completed" || status === "success") return "success";
  if (status === "failed" || status === "error") return "error";
  return "pending";
}

export function toolStepSummary(tool: string, operation: string, status: string, locale: AgentToolLocale = "zh-CN"): string {
  if (tool === "ticket_intake") {
    if (locale === "en-US") {
      switch (normalizeToolStatus(status)) {
        case "running":
          return "Organizing your request";
        case "success":
          return operation === "ask" ? "More details needed" : "Ticket draft ready";
        case "error":
          return "Could not organize request";
        default:
          return "Waiting to organize request";
      }
    }
    switch (normalizeToolStatus(status)) {
      case "running":
        return "正在整理需求";
      case "success":
        return operation === "ask" ? "需要你补充信息" : "已整理工单草稿";
      case "error":
        return "整理需求时出错";
      default:
        return "等待整理需求";
    }
  }
  const label = toolOperationLabel(tool, operation, locale);
  if (locale === "en-US") {
    switch (normalizeToolStatus(status)) {
      case "running":
        return `Querying ${label}`;
      case "success":
        return `Queried ${label}`;
      case "error":
        return `Could not retrieve ${label}`;
      default:
        return `Waiting to query ${label}`;
    }
  }
  switch (normalizeToolStatus(status)) {
    case "running":
      return `正在查询${label}`;
    case "success":
      return `已查询${label}`;
    case "error":
      return `未能查询${label}`;
    default:
      return `等待查询${label}`;
  }
}

export function toolStepStatusLabel(status: string, locale: AgentToolLocale = "zh-CN"): string {
  if (locale === "en-US") {
    switch (normalizeToolStatus(status)) {
      case "running":
        return "In progress";
      case "success":
        return "Completed";
      case "error":
        return "Failed";
      default:
        return "Pending";
    }
  }
  switch (normalizeToolStatus(status)) {
    case "running":
      return "进行中";
    case "success":
      return "已完成";
    case "error":
      return "失败";
    default:
      return "等待执行";
  }
}

const TOOL_ERROR_REASONS: Record<string, string> = {
  AGENT_TOOL_UNKNOWN: "该查询能力暂不可用",
  AGENT_TOOL_ARGUMENT_INVALID: "查询条件不完整，换一种问法可能更好",
  AGENT_OPERATION_NOT_IMPLEMENTED: "该查询能力尚未开放",
  AGENT_TOOL_FORBIDDEN: "当前数据档位不包含这类查询",
  AGENT_ACCESS_DENIED: "当前账号没有该数据的查看权限",
  AGENT_ACCESS_REVOKED: "当前账号的数据档位已变化",
  AGENT_DISABLED: "业务查询入口已关闭",
  AGENT_BUSY: "当前查询人数较多",
  AGENT_RUN_TIMEOUT: "查询耗时过长，已中断",
  AGENT_MODEL_TIMEOUT: "查询耗时过长，已中断",
  AGENT_MODEL_CONTEXT_EXCEEDED: "问题太长，超出模型可处理范围",
  AGENT_MODEL_UNAVAILABLE: "模型服务暂时不可用",
  AGENT_MODEL_AUTH: "模型服务配置异常",
  AGENT_MODEL_ERROR: "模型服务返回异常",
  AGENT_GAP_ARGUMENT_INVALID: "缺口声明格式不对",
  AGENT_GAP_OPERATION_UNKNOWN: "最近的工具名不存在",
  AGENT_GAP_PARAM_SUPPORTED: "现有工具支持这个条件",
  AGENT_GAP_NO_DATA: "查到 0 行，缺的是数据",
};

const TOOL_ERROR_REASONS_EN: Record<string, string> = {
  AGENT_TOOL_UNKNOWN: "This query capability is unavailable",
  AGENT_TOOL_ARGUMENT_INVALID: "Query conditions are incomplete; try rephrasing",
  AGENT_OPERATION_NOT_IMPLEMENTED: "This query capability is not available yet",
  AGENT_TOOL_FORBIDDEN: "Your current access level does not include this query",
  AGENT_ACCESS_DENIED: "You do not have permission to view this data",
  AGENT_ACCESS_REVOKED: "Your account access level has changed",
  AGENT_DISABLED: "Business query is disabled",
  AGENT_BUSY: "Too many queries are running right now",
  AGENT_RUN_TIMEOUT: "Query timed out and was interrupted",
  AGENT_MODEL_TIMEOUT: "Query timed out and was interrupted",
  AGENT_MODEL_CONTEXT_EXCEEDED: "Question is too long for the model to process",
  AGENT_MODEL_UNAVAILABLE: "Model service is temporarily unavailable",
  AGENT_MODEL_AUTH: "Model service configuration error",
  AGENT_MODEL_ERROR: "Model service returned an error",
  AGENT_GAP_ARGUMENT_INVALID: "Invalid gap report format",
  AGENT_GAP_OPERATION_UNKNOWN: "Unknown tool name",
  AGENT_GAP_PARAM_SUPPORTED: "Existing tool already supports this condition",
  AGENT_GAP_NO_DATA: "Returned 0 rows; data is missing",
};

export function toolErrorReason(code: string | undefined, locale: AgentToolLocale = "zh-CN"): string {
  if (locale === "en-US") {
    if (!code) return "Query did not complete";
    return TOOL_ERROR_REASONS_EN[code] ?? "Query did not complete";
  }
  if (!code) return "查询没有完成";
  return TOOL_ERROR_REASONS[code] ?? "查询没有完成";
}
