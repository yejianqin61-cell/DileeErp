/**
 * 跨仓调拨的共享契约：API 校验、库存汇总与 Web 页面使用同一份仓库/字段口径。
 *
 * 源仓固定同安仓，目标仓只允许大田仓、晋江仓；调拨目的固定「供目标仓库生产使用」。
 * 这里只放纯常量与纯函数，不引入任何运行时依赖。
 */
export const WAREHOUSE_TRANSFER_SOURCE = "tongan";
export const WAREHOUSE_TRANSFER_SOURCE_LABEL = "同安仓";
export const WAREHOUSE_TRANSFER_TARGET_CODES = ["daitan", "jinjiang"] as const;
export const WAREHOUSE_TRANSFER_PURPOSE = "target_production";
export const WAREHOUSE_TRANSFER_PURPOSE_LABEL = "供目标仓库生产使用";
/** 调拨通知发出日期（YYYY-MM-DD）。 */
export const WAREHOUSE_TRANSFER_NOTICE_DATE_LABEL = "通知日期";
/** 一张调拨单最多行数，与后端 DTO / 服务共用。 */
export const WAREHOUSE_TRANSFER_MAX_LINES = 100;

/** 通知日期必须是真实存在的 `YYYY-MM-DD`（回读一致，拒绝 2026-02-31 这类归一化日期）。 */
export function isWarehouseTransferNoticeDate(value: string | null | undefined): boolean {
  const text = (value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const parsed = new Date(`${text}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === text;
}

/** 仓库固定列（顺序即页面展示顺序）。 */
export const WAREHOUSE_TRANSFER_WAREHOUSE_OPTIONS: ReadonlyArray<{ code: string; name: string }> = [
  { code: "tongan", name: "同安仓" },
  { code: "daitan", name: "大田仓" },
  { code: "jinjiang", name: "晋江仓" },
];

const WAREHOUSE_NAMES: Readonly<Record<string, string>> = Object.fromEntries(
  WAREHOUSE_TRANSFER_WAREHOUSE_OPTIONS.map((warehouse) => [warehouse.code, warehouse.name]),
);

export type WarehouseTransferTargetOption = { value: string; label: string };

/** 目标仓下拉：只给大田/晋江，顺序固定。 */
export const WAREHOUSE_TRANSFER_TARGET_OPTIONS: ReadonlyArray<WarehouseTransferTargetOption> = WAREHOUSE_TRANSFER_TARGET_CODES.map((code) => ({
  value: code,
  label: WAREHOUSE_NAMES[code] ?? code,
}));

export function warehouseTransferWarehouseLabel(code: string | null | undefined): string {
  const key = (code ?? "").trim();
  return key ? (WAREHOUSE_NAMES[key] ?? key) : "";
}

export function warehouseTransferTargetLabel(code: string | null | undefined): string {
  return warehouseTransferWarehouseLabel(code);
}

export function isWarehouseTransferTarget(code: string | null | undefined): code is (typeof WAREHOUSE_TRANSFER_TARGET_CODES)[number] {
  return WAREHOUSE_TRANSFER_TARGET_CODES.includes((code ?? "").trim() as (typeof WAREHOUSE_TRANSFER_TARGET_CODES)[number]);
}

/** 与后端 parseQuantity 同一条边界：大于零、最多 4 位小数的十进制字符串。 */
export function isPositiveTransferQuantity(value: string | null | undefined): boolean {
  const text = (value ?? "").trim();
  return /^\d+(?:\.\d{1,4})?$/.test(text) && Number(text) > 0;
}

/** 十进制数量（最多 4 位小数）转成万分之一整数，用于不经过浮点的精确比较。 */
function quantityScaled(value: string | number | null | undefined): bigint | null {
  const text = String(value ?? "").trim();
  if (!/^\d+(?:\.\d{1,4})?$/.test(text)) return null;
  const [integerPart, fractionPart = ""] = text.split(".");
  return BigInt(integerPart) * 10000n + BigInt((fractionPart + "0000").slice(0, 4));
}

/** 本次调拨数量是否不超过现存原料数量；非法或超出都返回 false。 */
export function isTransferQuantityWithinAvailable(quantity: string | number | null | undefined, available: string | number | null | undefined): boolean {
  const requested = quantityScaled(quantity);
  if (requested === null || requested <= 0n) return false;
  const availableText = String(available ?? "0").trim() || "0";
  const availableScaled = quantityScaled(availableText.startsWith("-") ? "0" : availableText);
  if (availableScaled === null) return false;
  return requested <= availableScaled;
}

/** 从三仓库存行里读取某一仓库的现存数量；缺列按 0 处理。 */
export function warehouseTransferQuantityOf(row: Record<string, unknown>, warehouseCode: string): string {
  const value = row[warehouseCode];
  if (value === null || value === undefined) return "0";
  const text = String(value).trim();
  return text || "0";
}

/** 明细摘要：`物料名（颜色） × 数量单位`，多条用「、」连接；旧记录无颜色时保持原格式。 */
export function transferLineSummary(lines: ReadonlyArray<{
  material_name?: string | null;
  material_code?: string | null;
  color?: string | null;
  quantity: string;
  unit_name?: string | null;
}>): string {
  return lines
    .map((line) => {
      const color = (line.color ?? "").trim();
      const name = `${line.material_name ?? line.material_code ?? "物料"}${color ? `（${color}）` : ""}`;
      return `${name} × ${line.quantity}${line.unit_name ?? ""}`;
    })
    .join("、") || "-";
}
