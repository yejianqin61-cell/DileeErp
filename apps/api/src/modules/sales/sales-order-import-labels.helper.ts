import * as XLSX from "xlsx";
import { ITEM_NO_MAX_LENGTH } from "./item-no";
import { MATERIAL_CATEGORY_LABELS, type MaterialCategoryKey } from "./sales-material-labels";

export const SALES_ORDER_IMPORT_MAX_ROWS = 400;
export const SALES_ORDER_IMPORT_MAX_DETAIL_ROWS = 200;

export type ImportedFact = { field: string; label: string; value: string; from: string };
export type ImportedUnknown = { where: string; text: string };
export type ImportedDetailRow = {
  group_name: string;
  name: string;
  color: string;
  barcode: string;
  quantity: string;
  unit: string;
  sort_order: number;
};
export type ImportedMaterialExtra = {
  label: string;
  content: string;
  spec_key: string | null;
  sort_order: number;
};

export type ParsedSalesOrder = {
  sheet_name: string;
  fields: Record<string, string>;
  details: ImportedDetailRow[];
  extras: ImportedMaterialExtra[];
  recognized: ImportedFact[];
  unrecognized: ImportedUnknown[];
  warnings: string[];
};

export type GridCell = { text: string; raw: unknown };
export type CellRange = { row: number; col: number };
export type Grid = {
  sheetName: string;
  cells: GridCell[][];
  width: number;
  rowOffset: number;
  colOffset: number;
  merges: Map<string, { endRow: number; endCol: number }>;
  otherSheets: string[];
};

export type ParserState = {
  grid: Grid;
  fields: Record<string, string>;
  details: ImportedDetailRow[];
  extras: ImportedMaterialExtra[];
  recognized: ImportedFact[];
  unrecognized: ImportedUnknown[];
  warnings: string[];
  consumed: Set<string>;
};

export type Layout = {
  headerRow: number;
  materialEnd: number;
};

export type HeaderFieldKey =
  | "factory"
  | "order_no"
  | "customer_code"
  | "customer_po_no"
  | "external_contract_no"
  | "order_date"
  | "delivery_date"
  | "quantity"
  | "product_name"
  | "item_no"
  | "region"
  | "attention_note"
  | "unit"
  | "currency";

export type HeaderHit = { key: HeaderFieldKey; label: string; alias: string; col: number };

export type Segment =
  | { kind: "material"; key: MaterialCategoryKey; label: string; col: number }
  | { kind: "fabric"; key: string; label: string; col: number }
  | { kind: "mark"; key: string; label: string; col: number }
  | { kind: "unknown"; label: string; col: number };

export const FIELD_MAX: Record<string, number> = {
  factory: 100,
  order_no: 100,
  customer_po_no: 100,
  external_contract_no: 100,
  product_name: 200,
  item_no: ITEM_NO_MAX_LENGTH,
  unit: 30,
  currency: 10,
  completion_remark: 100,
  attention_note: 2000,
  shipping_mark_front: 2000,
  shipping_mark_side: 2000,
};

export const HEADER_FIELDS: ReadonlyArray<readonly [HeaderFieldKey, string, readonly string[]]> = [
  ["factory", "工厂", ["工厂", "工厂名称", "生产工厂"]],
  ["order_no", "订单号", ["客户单号", "订单号", "销售单号", "生产单号", "单号"]],
  ["customer_code", "客户", ["客户代码", "客户名称", "客户简称", "客户"]],
  [
    "customer_po_no",
    "客户 PO 号",
    ["客户po", "客户po号", "po号", "po", "客户订单号", "客户订单编号"],
  ],
  ["external_contract_no", "外部合同号", ["合同号", "合同编号", "外部合同号"]],
  ["order_date", "下单日期", ["下单日期", "订单日期", "接单日期"]],
  ["delivery_date", "完工日期", ["完工日期", "交货日期", "交期"]],
  ["quantity", "数量", ["数量", "订单数量", "总数量", "合计数量"]],
  ["product_name", "品名规格", ["品名规格", "品名", "产品名称", "产品规格"]],
  ["item_no", "货号", ["货号", "货号/型号"]],
  ["region", "地区", ["地区", "销往地区", "国家", "区域"]],
  ["attention_note", "注意事项", ["注意事项", "注意", "备注"]],
  ["unit", "单位", ["单位", "计量单位"]],
  ["currency", "币种", ["币种", "货币"]],
];

export const PROCESS_LABELS: ReadonlyArray<readonly [string, string, readonly string[]]> = [
  ["sample_requirement", "样品要求", ["样品要求", "产前样", "大货样", "大样", "产前样品"]],
  [
    "cutting_requirement",
    "裁布要求",
    ["裁布要求", "大裁开布要求", "开布要求", "小裁要求", "大裁", "小裁", "裁布"],
  ],
  ["edge_requirement", "拉边要求", ["拉边要求", "拉边"]],
  ["joining_requirement", "合片要求", ["合片要求", "合片"]],
  ["top_stitch_requirement", "打顶要求", ["打顶要求", "打顶"]],
  ["sewing_requirement", "缝伞要求", ["缝伞要求", "缝伞"]],
  ["strap_requirement", "伞带要求", ["伞带要求"]],
  ["hang_tag_note", "吊牌位置", ["吊牌位置", "吊牌图稿", "吊牌"]],
  ["qc_requirement", "质检报告", ["质检报告", "质量检测报告", "质量检测", "质检"]],
];

export const FABRIC_LABELS: ReadonlyArray<readonly [string, string, readonly string[]]> = [
  ["fabric_usage_canopy", "伞面布量", ["伞面"]],
  ["fabric_usage_strap", "伞带布量", ["伞带"]],
  ["fabric_usage_wood_ear", "木耳布量", ["木耳"]],
  ["fabric_usage_top", "天布布量", ["天布"]],
  ["fabric_usage_bag", "布套布量", ["布套"]],
];

export const MATERIAL_LABEL_ALIASES: Record<MaterialCategoryKey, readonly string[]> = {
  rib_spec: ["伞骨（孔对孔）", "伞骨(孔对孔)", "伞骨", "伞架"],
  canopy_spec: ["伞布规格", "伞布", "面料规格", "布料规格"],
  handle_spec: ["伞头"],
  handle_strap_spec: ["伞头带"],
  tail_spec: ["伞尾、笠", "伞尾/笠", "伞尾", "伞笠", "伞尾、伞笠"],
  runner_spec: ["伞束、珠", "伞束", "伞珠", "伞束、伞珠"],
  strap_spec: ["伞带"],
  strap_fastener_spec: ["伞带粘扣", "粘扣", "魔术贴"],
  inner_label_spec: ["内标"],
  woven_label_spec: ["织标", "织唛"],
  hang_tag_spec: ["吊牌"],
  opp_spec: ["opp", "opp袋", "opp套"],
  bag_spec: ["布套", "伞套"],
  packaging_spec: ["包装明细", "包装方式", "包装"],
  top_fabric_spec: ["天布"],
  wood_ear_spec: ["木耳", "木耳花"],
  keychain_spec: ["钥匙扣"],
  printing_spec: ["印刷"],
};

export const MARK_LABELS: ReadonlyArray<readonly [string, string, readonly string[]]> = [
  ["shipping_mark_front", "正唛", ["正唛", "正唛头"]],
  ["shipping_mark_side", "侧唛", ["侧唛", "侧唛头"]],
];

export const DETAIL_NAME_ALIASES = [
  "品番/品名",
  "品番",
  "品名",
  "产品名称",
  "名称",
  "英文名",
  "名字",
  "款式",
  "花号",
  "花色",
  "型号",
];
export const DETAIL_COLOR_ALIASES = ["カラー", "颜色", "配色", "色号"];
export const DETAIL_BARCODE_ALIASES = ["条码", "条形码", "barcode", "货号"];
export const DETAIL_QTY_ALIASES = ["数量", "件数", "qty", "套数"];

const WHITESPACE = /[\s\u3000]+/g;
const TRAILING_NOTE = /[（(][^（）()]*[）)]\s*$/;
const pad2 = (value: number): string => String(value).padStart(2, "0");

export const collapse = (text: string): string => text.replace(WHITESPACE, " ").trim();
export const labelKey = (text: string): string =>
  text.replace(WHITESPACE, "").replace(/[：:]/g, "").toLowerCase();
export const fabricKey = (text: string): string =>
  labelKey(text).replace(/[（(]?y\/?dz[）)]?/g, "");
export const isBlank = (text: string): boolean => text.trim() === "";

export function formatNumber(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(6)));
}

function cellText(cell: XLSX.CellObject | undefined): string {
  if (!cell || cell.t === "e") return "";
  const value = cell.v;
  if (value === null || value === undefined) return "";
  const display = typeof cell.w === "string" ? cell.w.trim() : "";
  if (typeof value === "number") {
    if (display && /[^\d.,\-+eE\s]/.test(display)) return collapse(display);
    return formatNumber(value);
  }
  if (typeof value === "boolean") return value ? "是" : "否";
  if (value instanceof Date) {
    return `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())}`;
  }
  return collapse(String(value));
}

export const addressOf = (
  row: number,
  col: number,
  offset?: { rowOffset?: number; colOffset?: number },
): string =>
  `${XLSX.utils.encode_col(col + (offset?.colOffset ?? 0))}${row + (offset?.rowOffset ?? 0) + 1}`;

export function readGrid(buffer: Buffer): Grid {
  const book = XLSX.read(buffer, { type: "buffer", cellDates: false, dense: false });
  const dataSheets = book.SheetNames.filter((name) => Boolean(book.Sheets[name]?.["!ref"]));
  const sheetName = dataSheets[0];
  if (!sheetName) throw new Error("EMPTY_WORKBOOK");
  const sheet = book.Sheets[sheetName];
  const range = XLSX.utils.decode_range(sheet["!ref"]!);
  const lastRow = Math.min(range.e.r, range.s.r + SALES_ORDER_IMPORT_MAX_ROWS - 1);
  const cells: GridCell[][] = [];
  for (let row = range.s.r; row <= lastRow; row += 1) {
    const line: GridCell[] = [];
    for (let col = range.s.c; col <= range.e.c; col += 1) {
      const cell = sheet[XLSX.utils.encode_cell({ r: row, c: col })];
      line.push({ text: cellText(cell), raw: cell?.t === "e" ? undefined : cell?.v });
    }
    cells.push(line);
  }
  const merges = new Map<string, { endRow: number; endCol: number }>();
  for (const merge of sheet["!merges"] ?? []) {
    merges.set(`${merge.s.r - range.s.r}:${merge.s.c - range.s.c}`, {
      endRow: merge.e.r - range.s.r,
      endCol: merge.e.c - range.s.c,
    });
  }
  return {
    sheetName,
    cells,
    width: range.e.c - range.s.c + 1,
    rowOffset: range.s.r,
    colOffset: range.s.c,
    merges,
    otherSheets: dataSheets.slice(1),
  };
}

function validYmd(year: number, month: number, day: number): string {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return "";
  if (year < 1970 || year > 2199 || month < 1 || month > 12 || day < 1 || day > 31) return "";
  const formatted = `${String(year).padStart(4, "0")}-${pad2(month)}-${pad2(day)}`;
  const check = new Date(`${formatted}T00:00:00.000Z`);
  return !Number.isNaN(check.getTime()) && check.toISOString().slice(0, 10) === formatted
    ? formatted
    : "";
}

export function parseImportDate(value: unknown, text: string): string {
  if (typeof value === "number" && value > 20000 && value < 80000) {
    const parsed = XLSX.SSF.parse_date_code(value);
    if (parsed) {
      const ymd = validYmd(parsed.y, parsed.m, parsed.d);
      if (ymd) return ymd;
    }
  }
  const source = collapse(text);
  const full = /(?<!\d)(\d{4})\s*[.\-/年]\s*(\d{1,2})\s*[.\-/月]\s*(\d{1,2})(?!\d)/.exec(source);
  if (full) {
    const ymd = validYmd(Number(full[1]), Number(full[2]), Number(full[3]));
    if (ymd) return ymd;
  }
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?!\d)/.exec(source);
  if (us) {
    const year = Number(us[3].length === 2 ? `20${us[3]}` : us[3]);
    const month = Number(us[1]) > 12 ? Number(us[2]) : Number(us[1]);
    const day = Number(us[1]) > 12 ? Number(us[1]) : Number(us[2]);
    const ymd = validYmd(year, month, day);
    if (ymd) return ymd;
  }
  const short = /^(\d{2})\s*[.\-]\s*(\d{1,2})\s*[.\-]\s*(\d{1,2})(?!\d)/.exec(source);
  if (short) {
    const ymd = validYmd(Number(`20${short[1]}`), Number(short[2]), Number(short[3]));
    if (ymd) return ymd;
  }
  return "";
}

export function splitDateAndRemark(text: string, value: unknown): { date: string; remark: string } {
  const date = parseImportDate(value, text);
  if (!date) return { date: "", remark: "" };
  const source = collapse(text);
  const match =
    /((?<!\d)\d{4}\s*[.\-/年]\s*\d{1,2}\s*[.\-/月]\s*\d{1,2}(?!\d)(?:\s*日)?|^\d{1,2}\/\d{1,2}\/\d{2,4}(?!\d)|^\d{2}\s*[.\-]\s*\d{1,2}\s*[.\-]\s*\d{1,2}(?!\d))(?:\s+0{1,2}:00(?::00)?(?:\.0+)?)?/.exec(
      source,
    );
  const rest = match
    ? source.slice(match.index + match[0].length).replace(/^[\s：:、,，]+/, "")
    : "";
  return { date, remark: rest };
}

function expandUnsignedDecimalToken(token: string, fallbackNum: number): string {
  const clean = token.replace(/^\+/, "");
  const sci = /^(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(clean);
  if (!sci) return formatNumber(fallbackNum);
  const intPart = sci[1];
  const fracPart = sci[2] ?? "";
  const exp = Number(sci[3]);
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > 40) return formatNumber(fallbackNum);
  const digits = `${intPart}${fracPart}`;
  const pointPos = intPart.length + exp;
  if (pointPos >= digits.length) {
    return `${digits}${"0".repeat(pointPos - digits.length)}`.replace(/^0+(?=\d)/, "");
  }
  if (pointPos <= 0) {
    const frac = `${"0".repeat(-pointPos)}${digits}`.replace(/0+$/, "");
    return frac ? `0.${frac}` : "0";
  }
  const left = digits.slice(0, pointPos).replace(/^0+(?=\d)/, "") || "0";
  const right = digits.slice(pointPos).replace(/0+$/, "");
  return right ? `${left}.${right}` : left;
}

export function parseQuantityCell(text: string): { quantity: string; unit: string } {
  const raw = collapse(text);
  let source = raw;
  if (raw.includes(",")) {
    const commaMatch = /^([+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?![\d,])(.*)$/.exec(
      raw,
    );
    if (!commaMatch) return { quantity: "", unit: "" };
    source = `${commaMatch[1].replace(/,/g, "")}${commaMatch[2]}`;
  }
  const match = /^([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?![eE\d.])\s*(.*)$/.exec(source);
  if (!match) return { quantity: "", unit: "" };
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num < 0) return { quantity: "", unit: "" };
  const unit = match[2].replace(/[（(][^）)]*[）)]/g, "").trim();
  return {
    quantity: expandUnsignedDecimalToken(match[1], num),
    unit: unit.length <= 10 ? unit : "",
  };
}

const materialLabelIndex = buildMaterialLabelIndex();
function buildMaterialLabelIndex(): Map<string, { key: MaterialCategoryKey; label: string }> {
  const index = new Map<string, { key: MaterialCategoryKey; label: string }>();
  for (const [key, label] of MATERIAL_CATEGORY_LABELS) {
    for (const alias of [label, ...(MATERIAL_LABEL_ALIASES[key] ?? [])]) {
      const aliasKey = labelKey(alias);
      if (aliasKey && !index.has(aliasKey)) index.set(aliasKey, { key, label });
    }
  }
  return index;
}

export function materialByText(text: string): { key: MaterialCategoryKey; label: string } | null {
  const direct = materialLabelIndex.get(labelKey(text));
  if (direct) return direct;
  let base = collapse(text);
  for (let guard = 0; guard < 3; guard += 1) {
    const stripped = base.replace(TRAILING_NOTE, "").trim();
    if (!stripped || stripped === base) break;
    base = stripped;
    const found = materialLabelIndex.get(labelKey(base));
    if (found) return found;
  }
  return null;
}

export function classifyLabel(text: string): Segment | null {
  const key = labelKey(text);
  if (!key) return null;
  const markedFabric = key.includes("y/dz") || key.includes("ydz");
  const fabric = FABRIC_LABELS.find(([, , aliases]) =>
    aliases.some((alias) => fabricKey(text) === labelKey(alias)),
  );
  if (fabric && markedFabric) return { kind: "fabric", key: fabric[0], label: fabric[1], col: 0 };
  const mark = MARK_LABELS.find(([, , aliases]) => aliases.some((alias) => key === labelKey(alias)));
  if (mark) return { kind: "mark", key: mark[0], label: mark[1], col: 0 };
  const material = materialByText(text);
  if (material) return { kind: "material", key: material.key, label: material.label, col: 0 };
  return null;
}

export const isHeaderLabelText = (text: string): boolean => {
  const key = labelKey(text);
  return HEADER_FIELDS.some(([, , aliases]) =>
    aliases.some((alias) => key.startsWith(labelKey(alias))),
  );
};

export const isFooterText = (text: string): boolean => {
  const key = labelKey(text);
  return (
    /^(制单|审核|制表时间)/.test(key) ||
    /^第\d+页/.test(key) ||
    key.startsWith("图片区") ||
    key.startsWith("核对提示")
  );
};
