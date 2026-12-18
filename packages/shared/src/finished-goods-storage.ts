import { beijingDateTime, beijingStamp } from "./beijing-time";

/**
 * 成品储存情况：页面、接口与 Excel 导出共用的字段与展示口径。
 *
 * 导出字段顺序固定为 9 列；`numeric` 列在页面上右对齐，在 xlsx 里写数值单元格，
 * 方便仓库直接在 Excel 里求和核对。
 */
export type FinishedGoodsStorageRow = {
  order_no: string;
  customer_name: string;
  product_name: string;
  order_quantity: string;
  unit: string;
  inbound_quantity: string;
  uninbound_quantity: string;
  outbound_quantity: string;
  stock_quantity: string;
};

export type FinishedGoodsStorageFilter = {
  order_no?: string | null;
  keyword?: string | null;
};

export type FinishedGoodsStorageColumn = {
  key: keyof FinishedGoodsStorageRow;
  label: string;
  /** 百分比宽度；DataTable 固定布局下必须合计 100%。 */
  width: string;
  numeric: boolean;
};

export const FINISHED_GOODS_STORAGE_COLUMNS: readonly FinishedGoodsStorageColumn[] = [
  { key: "order_no", label: "订单号", width: "12%", numeric: false },
  { key: "customer_name", label: "客户名称", width: "14%", numeric: false },
  { key: "product_name", label: "产品名称", width: "23%", numeric: false },
  { key: "order_quantity", label: "订单数量", width: "9%", numeric: true },
  { key: "unit", label: "单位", width: "6%", numeric: false },
  { key: "inbound_quantity", label: "已入库数量", width: "9%", numeric: true },
  { key: "uninbound_quantity", label: "未入库数量", width: "9%", numeric: true },
  { key: "outbound_quantity", label: "已出库数量", width: "9%", numeric: true },
  { key: "stock_quantity", label: "现存数量", width: "9%", numeric: true },
] as const;

export const FINISHED_GOODS_STORAGE_SHEET_NAME = "成品储存情况";
export const FINISHED_GOODS_STORAGE_TITLE = "迪礼ERP　成品储存情况";

/** 屏幕取数路径（交给 apiGet，它会补 `/api/v1`）。 */
export const FINISHED_GOODS_STORAGE_DATA_PATH = "/finished-goods/storage-report";
/** Excel 导出路径（交给 downloadFile，需要完整 `/api/v1` 前缀）。 */
export const FINISHED_GOODS_STORAGE_EXPORT_PATH = "/api/v1/finished-goods/storage-report/export.xlsx";

export type FinishedGoodsStorageMeta = {
  generated_at?: string;
  row_count?: number;
  filters?: { order_no?: string | null; keyword?: string | null };
};

/** 数量字符串 → 去尾零的十进制文本；`-0` 归一成 `0`，空值按 `0` 处理。 */
export function formatFinishedGoodsStorageQuantity(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === "") return "0";
  const text = String(value).trim();
  if (!text) return "0";
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) return text;
  const negative = text.startsWith("-");
  const [integerPart, fractionPart = ""] = text.replace(/^-/, "").split(".");
  const trimmedInteger = integerPart.replace(/^0+(?=\d)/, "");
  const trimmedFraction = fractionPart.replace(/0+$/, "");
  const digits = trimmedFraction ? `${trimmedInteger}.${trimmedFraction}` : trimmedInteger;
  return negative && digits !== "0" ? `-${digits}` : digits;
}

/** 筛选条件拼查询串；空条件不拼一个只有 `?` 的尾巴。 */
export function finishedGoodsStorageQueryString(filters: FinishedGoodsStorageFilter = {}): string {
  const params = new URLSearchParams();
  const orderNo = (filters.order_no ?? "").trim();
  const keyword = (filters.keyword ?? "").trim();
  if (orderNo) params.set("order_no", orderNo);
  if (keyword) params.set("keyword", keyword);
  return params.toString() ? `?${params.toString()}` : "";
}

export function finishedGoodsStorageDataUrl(filters: FinishedGoodsStorageFilter = {}): string {
  return `${FINISHED_GOODS_STORAGE_DATA_PATH}${finishedGoodsStorageQueryString(filters)}`;
}

export function finishedGoodsStorageExportUrl(filters: FinishedGoodsStorageFilter = {}): string {
  return `${FINISHED_GOODS_STORAGE_EXPORT_PATH}${finishedGoodsStorageQueryString(filters)}`;
}

export function finishedGoodsStorageFilterSummary(filters: FinishedGoodsStorageFilter = {}): string {
  const orderNo = (filters.order_no ?? "").trim();
  const keyword = (filters.keyword ?? "").trim();
  return `订单号：${orderNo || "全部"}；关键词：${keyword || "全部"}`;
}

const safeFilePart = (value: string): string => value.replace(/[\\/:*?"<>|]/g, "_");

/** 文件名包含导出时间与范围：有筛选写「当前筛选」，无筛选写「全部」。 */
export function finishedGoodsStorageFileName(filters: FinishedGoodsStorageFilter = {}, generatedAt: Date = new Date()): string {
  const orderNo = (filters.order_no ?? "").trim();
  const keyword = (filters.keyword ?? "").trim();
  const scope = orderNo || keyword ? "当前筛选" : "全部";
  const orderPart = orderNo ? `_${safeFilePart(orderNo)}` : "";
  return `成品储存情况_${scope}${orderPart}_${beijingStamp(generatedAt)}.xlsx`;
}

export const FINISHED_GOODS_STORAGE_CALIBER_NOTE = [
  "口径说明：",
  "① 已入库数量＝该订单该产品该颜色已过账成品入库单累计数量（草稿、已冲销不计）；已出库数量＝该订单该产品该颜色已过账/已发出/已签收成品出库单累计数量（草稿、已取消、已冲销不计）。",
  "② 未入库数量＝订单数量−已入库数量；现存数量＝已入库数量−已出库数量。",
  "③ 同一产品存在多个颜色/规格时按颜色/规格分行独立统计，不做合并；导出数据与页面当前筛选范围一致。",
].join("\n");

/** 导出说明行（筛选条件 + 生成时间 + 行数）。 */
export function finishedGoodsStorageInfoText(filters: FinishedGoodsStorageFilter, rowCount: number, generatedAt: Date): string {
  return `筛选条件：${finishedGoodsStorageFilterSummary(filters)}　生成时间：${beijingDateTime(generatedAt, { seconds: true })}　共 ${rowCount} 行`;
}
