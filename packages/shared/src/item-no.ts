/** 与数据库列 `sales_orders.item_no VARCHAR(100)` 一致。 */
export const ITEM_NO_MAX_LENGTH = 100;

/** 展示/入库用的归一值。空串与纯空白一律变成 `null`（= 没有货号）。 */
export function normalizeItemNo(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const collapsed = value.replace(/\s+/gu, " ").trim();
  return collapsed === "" ? null : collapsed;
}

/** 匹配/分组用的键。没有货号时是空串（不是 `null`，方便当 Map 的键用）。 */
export function itemNoKey(value: string | null | undefined): string {
  const normalized = normalizeItemNo(value);
  return normalized === null ? "" : normalized.replace(/\s+/gu, "").toUpperCase();
}

/** 需要「没有货号」与「有货号」分开处理时用它；否则直接用 `itemNoKey`。 */
export function itemNoKeyOrNull(value: string | null | undefined): string | null {
  const key = itemNoKey(value);
  return key === "" ? null : key;
}
