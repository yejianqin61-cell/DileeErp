/** 销售单结算方式：值 → 中文标签（API 校验/导出与 Web 下拉共用同一份）。 */
export const SALES_ORDER_SETTLEMENT_METHODS = [
  ["tt", "T/T 电汇"],
  ["letter_of_credit", "信用证 L/C"],
  ["cash", "现金"],
  ["monthly", "月结"],
  ["other", "其他"],
] as const;

export type SalesOrderSettlementMethod = (typeof SALES_ORDER_SETTLEMENT_METHODS)[number][0];

export const SALES_ORDER_SETTLEMENT_METHOD_VALUES: readonly SalesOrderSettlementMethod[] =
  SALES_ORDER_SETTLEMENT_METHODS.map(([value]) => value);

export function salesOrderSettlementMethodLabel(value: string | null | undefined): string {
  return SALES_ORDER_SETTLEMENT_METHODS.find(([key]) => key === value)?.[1] ?? (value || "-");
}

/** 销售单状态：值 → 中文标签（列表/导出共用）。 */
export const SALES_ORDER_STATUS_LABELS = {
  draft: "草稿",
  confirmed: "已确认",
  closed: "已关闭",
} as const;

export function salesOrderStatusLabel(value: string | null | undefined): string {
  if (!value) return "-";
  return SALES_ORDER_STATUS_LABELS[value as keyof typeof SALES_ORDER_STATUS_LABELS] ?? value;
}
