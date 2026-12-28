import { beijingDateTime, beijingStamp } from "./beijing-time";

/**
 * 原料仓储「物料库存情况明细表」的共享契约。
 *
 * 页面、只读查询与 Excel 导出共用同一份列定义、行组装与筛选口径：
 * 行按「物料 + 颜色」分组（同一物料不同单位分行，不做单位换算），
 * 现存原料数量 = 已过账库存（原料仓 + 报废仓）+ 待入库（未过账草稿）。
 */
export type RawMaterialStockReportRow = {
  material_code: string;
  order_no: string;
  name: string;
  specification_model: string;
  color: string;
  unit: string;
  current_quantity: string;
  remark: string;
};

export type RawMaterialStockReportColumn = {
  key: keyof RawMaterialStockReportRow;
  label: string;
  /** 百分比宽度；DataTable 固定布局下必须合计 100%。 */
  width: string;
  numeric: boolean;
};

export const RAW_MATERIAL_STOCK_REPORT_COLUMNS: readonly RawMaterialStockReportColumn[] = [
  { key: "material_code", label: "物料编码", width: "14%", numeric: false },
  { key: "order_no", label: "订单号", width: "14%", numeric: false },
  { key: "name", label: "名称", width: "18%", numeric: false },
  { key: "specification_model", label: "规格型号", width: "16%", numeric: false },
  { key: "color", label: "颜色", width: "8%", numeric: false },
  { key: "unit", label: "单位", width: "6%", numeric: false },
  { key: "current_quantity", label: "现存原料数量", width: "12%", numeric: true },
  { key: "remark", label: "备注", width: "12%", numeric: false },
] as const;

export const RAW_MATERIAL_STOCK_REPORT_SHEET_NAME = "物料库存情况明细表";
export const RAW_MATERIAL_STOCK_REPORT_TITLE = "迪礼ERP　物料库存情况明细表";
/** Excel 导出路径（交给 downloadFile，需要完整 `/api/v1` 前缀）。 */
export const RAW_MATERIAL_STOCK_REPORT_EXPORT_PATH = "/api/v1/inventory/raw-material-stock-report/export.xlsx";
/** 屏幕取数路径（交给 apiGet，它会补 `/api/v1`）。 */
export const RAW_MATERIAL_STOCK_REPORT_DATA_PATH = "/inventory/raw-material-stock-report";

export type RawMaterialStockReportFilter = {
  keyword?: string | null;
  order_no?: string | null;
};

export type RawMaterialStockReportMaterial = {
  id: string;
  materialCode: string;
  name: string;
  specificationModel?: string | null;
  color?: string | null;
  remark?: string | null;
  defaultUnitId?: string | null;
};

export type RawMaterialStockReportUnit = { id: string; name: string };

export type RawMaterialStockReportBalance = {
  material_id: string;
  unit_id?: string | null;
  unit_name?: string | null;
  order_no?: string | null;
  order_nos?: readonly string[] | null;
  quantity: string | number;
  material?: RawMaterialStockReportMaterial | null;
};

export type RawMaterialStockReportPending = {
  material_id: string;
  unit_id?: string | null;
  quantity: string | number;
};

export type RawMaterialStockReportSources = {
  materials: readonly RawMaterialStockReportMaterial[];
  units: readonly RawMaterialStockReportUnit[];
  balances: readonly RawMaterialStockReportBalance[];
  pending?: readonly RawMaterialStockReportPending[];
};

const textOf = (value: string | null | undefined): string => String(value ?? "").trim();

/** 归一化：小写 + 去掉所有空白，与全站 fuzzyMatch 同语义。 */
function normalize(value: string | number | null | undefined): string {
  return String(value ?? "").toLowerCase().replace(/\s+/g, "");
}

/** 拆词 AND 匹配；空查询不过滤。 */
export function rawMaterialStockReportMatches(query: string | null | undefined, fields: Array<string | number | null | undefined>): boolean {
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
export function formatRawMaterialStockQuantity(value: string | number | bigint | null | undefined): string {
  const scaled = typeof value === "bigint" ? value : parseScaled(value);
  if (scaled === 0n) return "0";
  const negative = scaled < 0n;
  const absolute = negative ? -scaled : scaled;
  const integerPart = absolute / 10000n;
  const fractionPart = (absolute % 10000n).toString().padStart(4, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${integerPart.toString()}${fractionPart ? `.${fractionPart}` : ""}`;
}

/**
 * 组装报表行。
 *
 * - `balances` 可以是后端原始事实聚合行（同一物料/单位/订单可能多行），也可以是页面已合并的余额行；
 * - 没有余额记录的物料补一行默认单位 0 库存（与页面「库存汇总」一致，避免整类物料从明细里消失）；
 * - 订单号收集该物料/单位下全部关联订单，按升序用「、」连接；无订单号时留空；
 * - 相同物料 + 颜色 + 单位合并为一行。
 */
export function buildRawMaterialStockReportRows(sources: RawMaterialStockReportSources): RawMaterialStockReportRow[] {
  const materialMap = new Map(sources.materials.map((material) => [material.id, material]));
  const unitNameMap = new Map(sources.units.map((unit) => [unit.id, unit.name]));
  type Bucket = {
    material: RawMaterialStockReportMaterial;
    unitId: string;
    unitName: string;
    quantity: bigint;
    orderNos: Set<string>;
  };
  const buckets = new Map<string, Bucket>();
  const keyOf = (materialId: string, color: string, unitId: string): string => `${materialId}\u0000${color}\u0000${unitId}`;
  const bucketFor = (material: RawMaterialStockReportMaterial, unitId: string, unitName: string): Bucket => {
    const color = textOf(material.color);
    const key = keyOf(material.id, color, unitId);
    const current = buckets.get(key);
    if (current) {
      if (!current.unitName && unitName) current.unitName = unitName;
      return current;
    }
    const created: Bucket = { material, unitId, unitName, quantity: 0n, orderNos: new Set<string>() };
    buckets.set(key, created);
    return created;
  };
  const addOrderNos = (bucket: Bucket, row: RawMaterialStockReportBalance) => {
    for (const orderNo of row.order_nos ?? []) {
      const value = textOf(orderNo);
      if (value) bucket.orderNos.add(value);
    }
    const single = textOf(row.order_no);
    if (single) bucket.orderNos.add(single);
  };

  for (const row of sources.balances) {
    const material = materialMap.get(row.material_id) ?? row.material ?? null;
    if (!material) continue;
    const unitId = textOf(row.unit_id) || textOf(material.defaultUnitId);
    const unitName = textOf(row.unit_name) || unitNameMap.get(unitId) || "";
    const bucket = bucketFor(material, unitId, unitName);
    bucket.quantity += parseScaled(row.quantity);
    addOrderNos(bucket, row);
  }

  for (const row of sources.pending ?? []) {
    const material = materialMap.get(row.material_id);
    if (!material) continue;
    const unitId = textOf(row.unit_id) || textOf(material.defaultUnitId);
    const unitName = unitNameMap.get(unitId) || "";
    const bucket = bucketFor(material, unitId, unitName);
    bucket.quantity += parseScaled(row.quantity);
  }

  // 没有余额记录的物料补一行默认单位 0 库存（与页面库存汇总的 mergeMaterialBalances 同口径）。
  for (const material of sources.materials) {
    const unitId = textOf(material.defaultUnitId);
    if (!unitId) continue;
    const key = keyOf(material.id, textOf(material.color), unitId);
    if (!buckets.has(key)) {
      buckets.set(key, { material, unitId, unitName: unitNameMap.get(unitId) ?? "", quantity: 0n, orderNos: new Set<string>() });
    }
  }

  const rows = [...buckets.values()].map((bucket) => ({
    material_code: textOf(bucket.material.materialCode),
    order_no: [...bucket.orderNos].sort().join("、"),
    name: textOf(bucket.material.name),
    specification_model: textOf(bucket.material.specificationModel),
    color: textOf(bucket.material.color),
    unit: bucket.unitName,
    current_quantity: formatRawMaterialStockQuantity(bucket.quantity),
    remark: textOf(bucket.material.remark),
  }));

  const byText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
  rows.sort((left, right) =>
    byText(left.material_code, right.material_code)
    || byText(left.color, right.color)
    || byText(left.unit, right.unit)
    || byText(left.order_no, right.order_no));
  return rows;
}

/** 页面与导出共用筛选：关键词匹配可见列，订单号筛选匹配订单号列。 */
export function filterRawMaterialStockReportRows(
  rows: readonly RawMaterialStockReportRow[],
  filter: RawMaterialStockReportFilter = {},
): RawMaterialStockReportRow[] {
  return rows.filter((row) => {
    const keywordOk = rawMaterialStockReportMatches(filter.keyword, [
      row.material_code, row.order_no, row.name, row.specification_model,
      row.color, row.unit, row.remark,
    ]);
    if (!keywordOk) return false;
    return rawMaterialStockReportMatches(filter.order_no, [row.order_no]);
  });
}

export function rawMaterialStockReportQueryString(filter: RawMaterialStockReportFilter = {}): string {
  const params = new URLSearchParams();
  const keyword = textOf(filter.keyword);
  const orderNo = textOf(filter.order_no);
  if (keyword) params.set("keyword", keyword);
  if (orderNo) params.set("order_no", orderNo);
  return params.toString() ? `?${params.toString()}` : "";
}

export function rawMaterialStockReportDataUrl(filter: RawMaterialStockReportFilter = {}): string {
  return `${RAW_MATERIAL_STOCK_REPORT_DATA_PATH}${rawMaterialStockReportQueryString(filter)}`;
}

export function rawMaterialStockReportExportUrl(filter: RawMaterialStockReportFilter = {}): string {
  return `${RAW_MATERIAL_STOCK_REPORT_EXPORT_PATH}${rawMaterialStockReportQueryString(filter)}`;
}

export function rawMaterialStockReportFilterSummary(filter: RawMaterialStockReportFilter = {}): string {
  return `订单号：${textOf(filter.order_no) || "全部"}；关键词：${textOf(filter.keyword) || "全部"}`;
}

const safeFilePart = (value: string): string => value.replace(/[\\/:*?"<>|]/g, "_");

export function rawMaterialStockReportFileName(filter: RawMaterialStockReportFilter = {}, generatedAt: Date = new Date()): string {
  const keyword = textOf(filter.keyword);
  const orderNo = textOf(filter.order_no);
  const scope = keyword || orderNo ? "当前筛选" : "全部";
  const orderPart = orderNo ? `_${safeFilePart(orderNo)}` : "";
  return `物料库存情况明细表_${scope}${orderPart}_${beijingStamp(generatedAt)}.xlsx`;
}

export const RAW_MATERIAL_STOCK_REPORT_CALIBER_NOTE = [
  "口径说明：",
  "① 数据取查询时点的实时库存；现存原料数量＝已过账库存（原料仓 + 报废仓）＋待入库（未过账草稿），与页面「库存汇总」同口径。",
  "② 按物料＋颜色分行展示，不合并不同颜色；同一物料不同单位分行展示、不做单位换算。",
  "③ 导出数据与页面当前筛选条件一致。",
].join("\n");

export function rawMaterialStockReportInfoText(filter: RawMaterialStockReportFilter, rowCount: number, generatedAt: Date): string {
  return `筛选条件：${rawMaterialStockReportFilterSummary(filter)}　生成时间：${beijingDateTime(generatedAt, { seconds: true })}　共 ${rowCount} 行`;
}
