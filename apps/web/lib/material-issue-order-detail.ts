/**
 * 领料单 / 补料单页面「按订单号查询明细」的前端口径（纯函数，无 React / 无网络依赖）。
 *
 * 屏幕表格与导出接口共用同一组列名、列宽和展示规则：
 *   - 行列定义写在这里，组件只翻译成 TanStack 列，避免屏幕与导出的列名/顺序漂移；
 *   - 数量统一去尾零、`-0` 归一成 `0`；空颜色/空文本显示 `-`；
 *   - 查询 URL 与导出 URL 用同一组参数拼法，导出永远就是屏幕上这一单。
 */

export type MaterialIssueOrderDetailRow = {
  order_no: string;
  material_name: string;
  color: string;
  unit: string;
  purchase_quantity: string;
  inbound_quantity: string;
  pending_inbound_quantity: string;
  production_issue_date: string;
  issue_quantity: string;
  issue_total_quantity: string;
  stock_quantity: string;
};

export type MaterialIssueOrderDetailMeta = {
  generated_at?: string;
  row_count?: number;
  row_limit?: number;
  filters?: { order_no?: string | null };
};

export type MaterialIssueOrderDetailColumn = {
  key: keyof MaterialIssueOrderDetailRow;
  label: string;
  width: string;
  numeric: boolean;
  /** 只有「采购未入库量」「库存量」允许为负且需要标红（超收 / 负库存）。 */
  negativeIsAlert?: boolean;
};

/**
 * 十一列。宽度合计 **100%**：`DataTable` 是固定布局，不写全会让浏览器按剩余空间均分，
 * 表宽与导出件就对不上了。守卫见 `material-issue-order-detail.test.mjs`。
 */
export const MATERIAL_ISSUE_ORDER_DETAIL_COLUMNS: MaterialIssueOrderDetailColumn[] = [
  { key: "order_no", label: "订单号", width: "9%", numeric: false },
  { key: "material_name", label: "物料名称", width: "18%", numeric: false },
  { key: "color", label: "颜色", width: "7%", numeric: false },
  { key: "unit", label: "单位", width: "5%", numeric: false },
  { key: "purchase_quantity", label: "采购数量", width: "8%", numeric: true },
  { key: "inbound_quantity", label: "采购入库量", width: "8%", numeric: true },
  { key: "pending_inbound_quantity", label: "采购未入库量", width: "9%", numeric: true, negativeIsAlert: true },
  { key: "production_issue_date", label: "生产领用日期", width: "10%", numeric: false },
  { key: "issue_quantity", label: "领用数量", width: "8%", numeric: true },
  { key: "issue_total_quantity", label: "领用合计数量", width: "9%", numeric: true },
  { key: "stock_quantity", label: "库存量", width: "9%", numeric: true, negativeIsAlert: true },
];

/** 屏幕取数路径（交给 `apiGet`，它会补 `/api/v1`）。 */
export const MATERIAL_ISSUE_ORDER_DETAIL_PATH = "/production/material-issue-order-details";
/** Excel 导出路径（交给 `downloadFile`，需要完整 `/api/v1` 前缀）。 */
export const MATERIAL_ISSUE_ORDER_DETAIL_EXPORT_PATH = "/api/v1/production/reports/material-issue-order-details.xlsx";

/** 筛选条件拼查询串；空订单号返回空串（页面此时不会发请求）。 */
export function materialIssueOrderDetailQueryString(orderNo: string): string {
  const value = (orderNo ?? "").trim();
  return value ? `?${new URLSearchParams({ order_no: value }).toString()}` : "";
}

export function materialIssueOrderDetailDataUrl(orderNo: string): string {
  return `${MATERIAL_ISSUE_ORDER_DETAIL_PATH}${materialIssueOrderDetailQueryString(orderNo)}`;
}

export function materialIssueOrderDetailExportUrl(orderNo: string): string {
  return `${MATERIAL_ISSUE_ORDER_DETAIL_EXPORT_PATH}${materialIssueOrderDetailQueryString(orderNo)}`;
}

/**
 * 数量显示：去掉无意义尾零、`-0` 归一成 `0`，空值显示 `-`。
 *
 * 与采购与仓储报表同一套显示口径（那张表的 `formatReportQuantity`），
 * 但这里单独实现是为了让本页的 lib 测试不依赖另一个报表模块；两处的规则由测试向量保持一致。
 */
export function formatMaterialIssueQuantity(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "-";
  const text = String(value).trim();
  if (!text) return "-";
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) return text;
  const negative = text.startsWith("-");
  const [integerPart, fractionPart = ""] = text.replace(/^-/, "").split(".");
  const trimmedInteger = integerPart.replace(/^0+(?=\d)/, "");
  const trimmedFraction = fractionPart.replace(/0+$/, "");
  const digits = trimmedFraction ? `${trimmedInteger}.${trimmedFraction}` : trimmedInteger;
  return negative && digits !== "0" ? `-${digits}` : digits;
}

/** 只有真正的负数才标红；`-0` / `-0.000` 不算负。 */
export function isNegativeMaterialIssueQuantity(value: string | number | null | undefined): boolean {
  if (value === null || value === undefined) return false;
  const text = String(value).trim();
  if (!text) return false;
  const parsed = Number(text);
  return Number.isFinite(parsed) && parsed < 0;
}

/** 颜色 / 文本列的空值展示规则。 */
export function displayMaterialIssueText(value: string | null | undefined): string {
  const text = String(value ?? "").trim();
  return text || "-";
}

/** 页面上的口径说明：用户问「这个数怎么来的」时，答案就在表格下面。 */
export const MATERIAL_ISSUE_ORDER_DETAIL_NOTES: string[] = [
  "一行 = 该订单一个物料颜色在一个生产领用日期上的领料＋补料合计；同一物料多个颜色按颜色分行。",
  "采购数量按该订单已下单的采购明细统计；采购入库量只算已过账入库；采购未入库量＝采购数量−采购入库量（负数为超收）。",
  "领用合计数量＝该订单同物料同颜色的领料＋补料在全部生产领用日期上的累计合计（每一行都是同一个合计，不是截至当天的滚动累计）；库存量是查询时点的物料级当前结存，不按订单拆账。",
];
