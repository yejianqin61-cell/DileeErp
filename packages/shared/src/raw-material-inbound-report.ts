import { beijingDate, beijingDateTime, beijingStamp } from "./beijing-time";

/**
 * 原料仓储「原料入库单明细表」的共享契约。
 *
 * 页面、只读取数与 Excel 导出共用同一份列定义、行组装与筛选口径：
 * 一行 = 一张已过账的原料入库单；同一订单、同一物料、同一颜色多次入库逐笔分行，不汇总。
 * 采购数量按该订单对应物料（订单 + 物料 + 单位）的已下单采购明细统计；
 * 入库数量取本行入库单的实际入库数量；未入库数量 = 采购数量 − 该订单对应物料（含颜色）的总入库数量。
 */
export type RawMaterialInboundReportRow = {
  order_no: string;
  customer_name: string;
  supplier_name: string;
  inbound_no: string;
  warehouse_name: string;
  material_name: string;
  specification_model: string;
  color: string;
  unit: string;
  purchase_quantity: string;
  /** 入库时间只显示日期（YYYY-MM-DD，北京时间）。 */
  inbound_date: string;
  inbound_quantity: string;
  uninbound_quantity: string;
};

export type RawMaterialInboundReportColumn = {
  key: keyof RawMaterialInboundReportRow;
  label: string;
  /** 百分比宽度；DataTable 固定布局下必须合计 100%。 */
  width: string;
  numeric: boolean;
};

export const RAW_MATERIAL_INBOUND_REPORT_COLUMNS: readonly RawMaterialInboundReportColumn[] = [
  { key: "order_no", label: "订单号", width: "8%", numeric: false },
  { key: "customer_name", label: "客户名称", width: "10%", numeric: false },
  { key: "supplier_name", label: "供应商", width: "9%", numeric: false },
  { key: "inbound_no", label: "入库单号", width: "9%", numeric: false },
  { key: "warehouse_name", label: "仓库名称", width: "7%", numeric: false },
  { key: "material_name", label: "物料名称", width: "11%", numeric: false },
  { key: "specification_model", label: "规格型号", width: "8%", numeric: false },
  { key: "color", label: "颜色", width: "6%", numeric: false },
  { key: "unit", label: "单位", width: "5%", numeric: false },
  { key: "purchase_quantity", label: "采购数量", width: "6%", numeric: true },
  { key: "inbound_date", label: "入库时间", width: "8%", numeric: false },
  { key: "inbound_quantity", label: "入库数量", width: "6%", numeric: true },
  { key: "uninbound_quantity", label: "未入库数量", width: "7%", numeric: true },
] as const;

export const RAW_MATERIAL_INBOUND_REPORT_SHEET_NAME = "原料入库单明细表";
export const RAW_MATERIAL_INBOUND_REPORT_TITLE = "迪礼ERP　原料入库单明细表";
/** Excel 导出路径（交给 downloadFile，需要完整 `/api/v1` 前缀）。 */
export const RAW_MATERIAL_INBOUND_REPORT_EXPORT_PATH = "/api/v1/inventory/raw-material-inbound-report/export.xlsx";
/** 屏幕取数路径（交给 apiGet，它会补 `/api/v1`）。 */
export const RAW_MATERIAL_INBOUND_REPORT_DATA_PATH = "/inventory/raw-material-inbound-report";

export type RawMaterialInboundReportFilter = {
  order_no?: string | null;
  customer_name?: string | null;
  supplier_name?: string | null;
  inbound_no?: string | null;
  warehouse_name?: string | null;
  material_name?: string | null;
  color?: string | null;
  inbound_date_from?: string | null;
  inbound_date_to?: string | null;
};

export type RawMaterialInboundReportSource = {
  order_no: string;
  customer_name: string;
  supplier_name: string;
  inbound_no: string;
  warehouse_name: string;
  material_name: string;
  specification_model: string;
  color: string;
  unit: string;
  purchase_quantity: string | number;
  inbound_time?: Date | string | number | null;
  inbound_quantity: string | number;
};

const textOf = (value: string | null | undefined): string => String(value ?? "").trim();

/** 归一化：小写 + 去掉所有空白，与全站 fuzzyMatch 同语义。 */
function normalize(value: string | number | null | undefined): string {
  return String(value ?? "").toLowerCase().replace(/\s+/g, "");
}

/** 拆词 AND 匹配；空查询不过滤。 */
export function rawMaterialInboundReportMatches(query: string | null | undefined, fields: Array<string | number | null | undefined>): boolean {
  const tokens = String(query ?? "").trim().toLowerCase().split(/\s+/).map(normalize).filter(Boolean);
  if (!tokens.length) return true;
  const haystack = fields.map(normalize).join(" ");
  return tokens.every((token) => haystack.includes(token));
}

/** 数量字符串/数字 → 万分之一整数，保留 4 位小数精度（与 DECIMAL(18,4) 对齐）。 */
function parseScaled(value: string | number | null | undefined): bigint {
  const text = String(value ?? "").trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) return 0n;
  const negative = text.startsWith("-");
  const [integerPart, fractionPart = ""] = (negative ? text.slice(1) : text).split(".");
  const fraction = (fractionPart + "0000").slice(0, 4);
  const scaled = BigInt(integerPart || "0") * 10000n + BigInt(fraction || "0");
  return negative ? -scaled : scaled;
}

/** 万分之一整数 → 去尾零的十进制文本，`-0` 归一成 `0`。 */
export function formatRawMaterialInboundReportQuantity(value: string | number | bigint | null | undefined): string {
  const scaled = typeof value === "bigint" ? value : parseScaled(value);
  if (scaled === 0n) return "0";
  const negative = scaled < 0n;
  const absolute = negative ? -scaled : scaled;
  const integerPart = absolute / 10000n;
  const fractionPart = (absolute % 10000n).toString().padStart(4, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${integerPart.toString()}${fractionPart ? `.${fractionPart}` : ""}`;
}

const byText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/**
 * 组装报表行。
 *
 * - 每条来源是一条原料入库单记录，不按订单/物料/颜色合并（多次入库逐笔分行）；
 * - 入库时间取入库单过账时间，按北京时间只输出日期（YYYY-MM-DD）；
 * - 未入库数量 = 采购数量 − 该订单对应物料（含颜色）的总入库数量，允许为负（超收）；
 *   总入库数量覆盖该订单该物料该颜色的全部已过账入库单，不随页面筛选条件缩小；
 * - 同一物料多个颜色由物料主数据区分，颜色不同即不同行。
 */
export function buildRawMaterialInboundReportRows(sources: readonly RawMaterialInboundReportSource[]): RawMaterialInboundReportRow[] {
  const groupKeyOf = (source: RawMaterialInboundReportSource): string => [
    textOf(source.order_no),
    textOf(source.material_name),
    textOf(source.specification_model),
    textOf(source.color),
    textOf(source.unit),
  ].join("\u0000");
  const totalInboundByKey = new Map<string, bigint>();
  for (const source of sources) {
    const key = groupKeyOf(source);
    const current = totalInboundByKey.get(key) ?? 0n;
    totalInboundByKey.set(key, current + parseScaled(source.inbound_quantity));
  }
  const rows = sources.map((source): RawMaterialInboundReportRow => {
    const purchase = parseScaled(source.purchase_quantity);
    const inbound = parseScaled(source.inbound_quantity);
    const totalInbound = totalInboundByKey.get(groupKeyOf(source)) ?? inbound;
    return {
      order_no: textOf(source.order_no),
      customer_name: textOf(source.customer_name),
      supplier_name: textOf(source.supplier_name),
      inbound_no: textOf(source.inbound_no),
      warehouse_name: textOf(source.warehouse_name),
      material_name: textOf(source.material_name),
      specification_model: textOf(source.specification_model),
      color: textOf(source.color),
      unit: textOf(source.unit),
      purchase_quantity: formatRawMaterialInboundReportQuantity(purchase),
      inbound_date: beijingDate(source.inbound_time),
      inbound_quantity: formatRawMaterialInboundReportQuantity(inbound),
      uninbound_quantity: formatRawMaterialInboundReportQuantity(purchase - totalInbound),
    };
  });
  rows.sort((left, right) =>
    byText(left.order_no, right.order_no)
    || byText(left.material_name, right.material_name)
    || byText(left.color, right.color)
    || byText(left.unit, right.unit)
    || byText(left.inbound_date, right.inbound_date)
    || byText(left.inbound_no, right.inbound_no));
  return rows;
}

/** 页面与导出共用筛选：每个条件按子串（拆词 AND、忽略大小写与空白）匹配；日期区间含两端。 */
export function filterRawMaterialInboundReportRows(
  rows: readonly RawMaterialInboundReportRow[],
  filter: RawMaterialInboundReportFilter = {},
): RawMaterialInboundReportRow[] {
  const from = textOf(filter.inbound_date_from);
  const to = textOf(filter.inbound_date_to);
  return rows.filter((row) => {
    if (!rawMaterialInboundReportMatches(filter.order_no, [row.order_no])) return false;
    if (!rawMaterialInboundReportMatches(filter.customer_name, [row.customer_name])) return false;
    if (!rawMaterialInboundReportMatches(filter.supplier_name, [row.supplier_name])) return false;
    if (!rawMaterialInboundReportMatches(filter.inbound_no, [row.inbound_no])) return false;
    if (!rawMaterialInboundReportMatches(filter.warehouse_name, [row.warehouse_name])) return false;
    if (!rawMaterialInboundReportMatches(filter.material_name, [row.material_name])) return false;
    if (!rawMaterialInboundReportMatches(filter.color, [row.color])) return false;
    if (from && row.inbound_date < from) return false;
    if (to && row.inbound_date > to) return false;
    return true;
  });
}

export function rawMaterialInboundReportQueryString(filter: RawMaterialInboundReportFilter = {}): string {
  const params = new URLSearchParams();
  const keys: Array<keyof RawMaterialInboundReportFilter> = [
    "order_no", "customer_name", "supplier_name", "inbound_no", "warehouse_name",
    "material_name", "color", "inbound_date_from", "inbound_date_to",
  ];
  for (const key of keys) {
    const value = textOf(filter[key]);
    if (value) params.set(key, value);
  }
  return params.toString() ? `?${params.toString()}` : "";
}

export function rawMaterialInboundReportDataUrl(filter: RawMaterialInboundReportFilter = {}): string {
  return `${RAW_MATERIAL_INBOUND_REPORT_DATA_PATH}${rawMaterialInboundReportQueryString(filter)}`;
}

export function rawMaterialInboundReportExportUrl(filter: RawMaterialInboundReportFilter = {}): string {
  return `${RAW_MATERIAL_INBOUND_REPORT_EXPORT_PATH}${rawMaterialInboundReportQueryString(filter)}`;
}

export function rawMaterialInboundReportFilterSummary(filter: RawMaterialInboundReportFilter = {}): string {
  const labels: Array<[string, keyof RawMaterialInboundReportFilter]> = [
    ["订单号", "order_no"],
    ["客户名称", "customer_name"],
    ["供应商", "supplier_name"],
    ["入库单号", "inbound_no"],
    ["仓库名称", "warehouse_name"],
    ["物料名称", "material_name"],
    ["颜色", "color"],
    ["入库时间起", "inbound_date_from"],
    ["入库时间止", "inbound_date_to"],
  ];
  return labels.map(([label, key]) => `${label}：${textOf(filter[key]) || "全部"}`).join("；");
}

const safeFilePart = (value: string): string => value.replace(/[\\/:*?"<>|]/g, "_");

export function rawMaterialInboundReportFileName(filter: RawMaterialInboundReportFilter = {}, generatedAt: Date = new Date()): string {
  const hasFilter = Boolean(rawMaterialInboundReportQueryString(filter));
  const orderNo = textOf(filter.order_no);
  const scope = hasFilter ? "当前筛选" : "全部";
  const orderPart = orderNo ? `_${safeFilePart(orderNo)}` : "";
  return `原料入库单明细表_${scope}${orderPart}_${beijingStamp(generatedAt)}.xlsx`;
}

export const RAW_MATERIAL_INBOUND_REPORT_CALIBER_NOTE = [
  "口径说明：",
  "① 仅列入已过账（入库成功）的原料入库单，草稿、已冲销不计；同一订单、同一物料、同一颜色多次入库逐笔分行，不汇总。",
  "② 采购数量＝该订单对应物料的已下单采购明细订购数量合计（草稿、已取消采购单不计，按订单＋物料＋单位汇总）；入库数量＝本行入库单的实际入库数量；未入库数量＝采购数量−该订单对应物料（含颜色）的总入库数量（负数为超收）。",
  "③ 入库时间取入库单过账时间，按北京时间只显示日期；同一物料多个颜色按物料颜色分别成行；导出数据与页面当前筛选条件一致。",
].join("\n");

export function rawMaterialInboundReportInfoText(filter: RawMaterialInboundReportFilter, rowCount: number, generatedAt: Date): string {
  return `筛选条件：${rawMaterialInboundReportFilterSummary(filter)}　生成时间：${beijingDateTime(generatedAt, { seconds: true })}　共 ${rowCount} 行`;
}
