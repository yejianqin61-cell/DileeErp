export const BEIJING_TIME_ZONE = "Asia/Shanghai";

const DATE_TIME_PARTS = new Intl.DateTimeFormat("en-CA", {
  timeZone: BEIJING_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

const DATE_PARTS = new Intl.DateTimeFormat("en-CA", {
  timeZone: BEIJING_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export type Instant = Date | string | number | null | undefined;
type BeijingParts = { year: string; month: string; day: string; hour: string; minute: string; second: string };

/** Date / ISO 字符串 / 毫秒数 → Date；空值与非法输入 → null。 */
export function toInstant(value: Instant): Date | null {
  if (value === null || value === undefined || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function partsOf(date: Date): BeijingParts {
  const values: Record<string, string> = {};
  for (const part of DATE_TIME_PARTS.formatToParts(date)) values[part.type] = part.value;
  return {
    year: values.year,
    month: values.month,
    day: values.day,
    hour: values.hour,
    minute: values.minute,
    second: values.second,
  };
}

/** `2026-09-16 14:30`（到分，默认）；`{ seconds: true }` → `2026-09-16 14:30:05`。空值 → `""`。 */
export function beijingDateTime(value: Instant, options: { seconds?: boolean } = {}): string {
  const date = toInstant(value);
  if (!date) return "";
  const parts = partsOf(date);
  const base = `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
  return options.seconds ? `${base}:${parts.second}` : base;
}

/** 同年省略年份（`09-16 14:30`），跨年带年份（`2025-12-31 09:05`）。 */
export function beijingDateTimeShort(value: Instant, options: { now?: Instant } = {}): string {
  const date = toInstant(value);
  if (!date) return "";
  const parts = partsOf(date);
  const reference = toInstant(options.now) ?? new Date();
  const sameYear = parts.year === partsOf(reference).year;
  const clock = `${parts.hour}:${parts.minute}`;
  return sameYear ? `${parts.month}-${parts.day} ${clock}` : `${parts.year}-${parts.month}-${parts.day} ${clock}`;
}

/** `2026-09-16`。空值 → `""`。 */
export function beijingDate(value: Instant): string {
  const date = toInstant(value);
  if (!date) return "";
  const values: Record<string, string> = {};
  for (const part of DATE_PARTS.formatToParts(date)) values[part.type] = part.value;
  return `${values.year}-${values.month}-${values.day}`;
}

/** `20260916143000`（导出文件名里的紧凑北京时间戳）。 */
export function beijingStamp(value: Instant = new Date()): string {
  const date = toInstant(value);
  if (!date) return "";
  const parts = partsOf(date);
  return `${parts.year}${parts.month}${parts.day}${parts.hour}${parts.minute}${parts.second}`;
}

// Web 侧既有命名别名（保持零改动兼容）
export const formatBeijing = beijingDateTime;
export const formatBeijingShort = beijingDateTimeShort;
export const formatBeijingDate = beijingDate;
