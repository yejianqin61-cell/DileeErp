/**
 * 员工花名册 —— 单元格规范化、身份证身份提取与派生列实时计算（纯函数）。
 *
 * 从 `employee-roster.ts` 拆出，供员工导入/导出及采购物料、盘点、其他应付等 Excel 导入模块复用。
 */

import { lookupRegion, type ChinaRegion } from "./china-region";
import { normalizeHeaderCellText } from "./employee-roster-schema.helper";

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const EXCEL_SERIAL_MIN = 10000;
/** 9999-12-31 对应的 Excel 序列号（兼容 2065–2099+ 长期合同，同时仍能挡住 8 位纯数字文本与 11 位手机号）。 */
const EXCEL_SERIAL_MAX = 2958465;
const CONTRACT_EXPIRY_WINDOW_DAYS = 31;
const ISO_TIMESTAMP_WITH_TZ_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

/**
 * 将任意时刻归一化为北京时间（UTC+8）自然日对应的 UTC 零点 Date：
 *   - 既兼容 `new Date(Date.UTC(2026, 4, 1))` 这类零点测试夹具（+8h 仍落在该自然日 08:00Z），
 *   - 又消除北京时间 00:00–07:59（对应前一日 16:00–23:59Z）时的跨日/跨月滞后，以及不同宿主机 TZ 下 `Date` 与 ISO 字符串的日期漂移。
 */
export function toBeijingCalendarUtcDate(instant: Date): Date {
  const shifted = new Date(instant.getTime() + BEIJING_OFFSET_MS);
  return new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()));
}

export function textCell(row: readonly unknown[], column: number | undefined): string {
  if (column === undefined) return "";
  return String(row[column] ?? "").trim();
}

/**
 * 日期解析：容忍 Date、常见分隔符、Excel 序列号与带时间文本，归一化成 UTC 零点。
 */
export function parseRosterDate(value: unknown): Date | null {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) return null;
  let year = 0; let month = 0; let day = 0;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const bj = toBeijingCalendarUtcDate(value);
    year = bj.getUTCFullYear(); month = bj.getUTCMonth() + 1; day = bj.getUTCDate();
  } else if (typeof value === "number") {
    if (!Number.isFinite(value) || value < EXCEL_SERIAL_MIN || value > EXCEL_SERIAL_MAX) return null;
    const serial = Math.floor(value);
    const epoch = new Date(Date.UTC(1899, 11, 30));
    const date = new Date(epoch.getTime() + serial * MS_PER_DAY);
    year = date.getUTCFullYear(); month = date.getUTCMonth() + 1; day = date.getUTCDate();
  } else {
    const trimmed = String(value).trim();
    if (ISO_TIMESTAMP_WITH_TZ_RE.test(trimmed)) {
      const parsedInstant = new Date(trimmed);
      if (Number.isNaN(parsedInstant.getTime())) return null;
      const bj = toBeijingCalendarUtcDate(parsedInstant);
      year = bj.getUTCFullYear(); month = bj.getUTCMonth() + 1; day = bj.getUTCDate();
    } else {
      const datePart = trimmed.split(/[ T]/)[0];
      const match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(datePart)
        ?? /^(\d{4})(\d{2})(\d{2})$/.exec(datePart)
        ?? /^(\d{4})年(\d{1,2})月(\d{1,2})日?$/.exec(datePart);
      if (!match) return null;
      year = Number(match[1]); month = Number(match[2]); day = Number(match[3]);
    }
  }
  if (year < 1900 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (Number.isNaN(date.getTime()) || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date;
}

/** 「是/否」类单元格：空 → undefined，认不出 → null（调用方报错）。 */
export function parseRosterFlag(value: unknown): boolean | undefined | null {
  const text = normalizeHeaderCellText(value).toLowerCase();
  if (!text) return undefined;
  if (["是", "有", "y", "yes", "true", "1", "√", "已缴", "缴纳"].includes(text)) return true;
  if (["否", "无", "n", "no", "false", "0", "×", "x", "未缴", "不缴"].includes(text)) return false;
  return null;
}

/** 是否类的单元格在导出时写回「是/否/空」。 */
export const formatRosterFlag = (value: boolean | null | undefined) => (value === true ? "是" : value === false ? "否" : "");

/** 性别：统一成花名册口径的「男/女」，空 → undefined，认不出 → null。 */
export function parseRosterGender(value: unknown): "男" | "女" | undefined | null {
  const text = normalizeHeaderCellText(value).toLowerCase();
  if (!text) return undefined;
  if (["男", "男性", "m", "male"].includes(text)) return "男";
  if (["女", "女性", "f", "female"].includes(text)) return "女";
  return null;
}

/** 在职状态：中文/英文都能认；空 → undefined，认不出 → null。 */
export function parseEmploymentStatus(value: unknown): "active" | "left" | "inactive" | undefined | null {
  const text = normalizeHeaderCellText(value).toLowerCase();
  if (!text) return undefined;
  if (["在职", "active", "在岗", "正常"].includes(text)) return "active";
  if (["离职", "left", "已离职", "辞职"].includes(text)) return "left";
  if (["停用", "inactive", "已停用", "禁用"].includes(text)) return "inactive";
  return null;
}

/** 员工类型：车间/非车间（兼容历史上手写的「车间员工/非车间员工」）。 */
export const EMPLOYEE_TYPE_LABELS: Record<string, "workshop" | "non_workshop"> = {
  "车间": "workshop",
  "车间员工": "workshop",
  "workshop": "workshop",
  "非车间": "non_workshop",
  "非车间员工": "non_workshop",
  "non_workshop": "non_workshop",
};

export const employeeTypeLabel = (value: string) => (value === "workshop" ? "车间" : value === "non_workshop" ? "非车间" : value);

export const employmentStatusLabel = (value: string) =>
  (value === "active" ? "在职" : value === "left" ? "离职" : value === "inactive" ? "停用" : value);

// ---------------------------------------------------------------------------
// 身份证 → 出生日期 / 性别 / 省市县
// ---------------------------------------------------------------------------

const ID_CARD_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const ID_CARD_CHECK_CODES = "10X98765432";

export type IdCardIdentity = {
  birthDate: Date;
  gender: "男" | "女";
  region: ChinaRegion;
};
export type IdCardResult = { ok: true; value: IdCardIdentity } | { ok: false; reason: string };

/** 身份证号 → 出生日期 + 性别 + 省 / 市 / 区县（支持 18 位校验位核验与 15 位老号）。 */
export function parseIdCard(value: unknown): IdCardResult {
  const text = String(value ?? "").replace(/\s+/g, "").toUpperCase();
  if (!text) return { ok: false, reason: "为空" };
  if (/^\d{17}[\dX]$/.test(text)) {
    const expected = ID_CARD_CHECK_CODES[ID_CARD_WEIGHTS.reduce((sum, weight, index) => sum + weight * Number(text[index]), 0) % 11];
    if (expected !== text[17]) return { ok: false, reason: "校验位不匹配，请核对号码" };
    const birthDate = parseRosterDate(`${text.slice(6, 10)}-${text.slice(10, 12)}-${text.slice(12, 14)}`);
    if (!birthDate) return { ok: false, reason: "出生日期段无法解析" };
    return { ok: true, value: { birthDate, gender: Number(text[16]) % 2 === 1 ? "男" : "女", region: lookupRegion(text.slice(0, 6)) } };
  }
  if (/^\d{15}$/.test(text)) {
    const birthDate = parseRosterDate(`19${text.slice(6, 8)}-${text.slice(8, 10)}-${text.slice(10, 12)}`);
    if (!birthDate) return { ok: false, reason: "出生日期段无法解析" };
    return { ok: true, value: { birthDate, gender: Number(text[14]) % 2 === 1 ? "男" : "女", region: lookupRegion(text.slice(0, 6)) } };
  }
  return { ok: false, reason: "必须为 18 位（或 15 位）身份证号" };
}

// ---------------------------------------------------------------------------
// 派生列（不落库，导出时按当天北京时间自然日实时计算）
// ---------------------------------------------------------------------------

/** 整年数（满年才算 1 年），from 为 UTC 零点，to 统一按北京时间自然日比较。 */
export function fullYearsBetween(from: Date, to: Date): number {
  const toDay = toBeijingCalendarUtcDate(to);
  let years = toDay.getUTCFullYear() - from.getUTCFullYear();
  const monthDelta = toDay.getUTCMonth() - from.getUTCMonth();
  if (monthDelta < 0 || (monthDelta === 0 && toDay.getUTCDate() < from.getUTCDate())) years -= 1;
  return Math.max(0, years);
}

export const deriveAge = (birthDate: Date | null | undefined, today: Date = new Date()) => (birthDate ? String(fullYearsBetween(birthDate, today)) : "");
export const deriveTenure = (hiredOn: Date | null | undefined, today: Date = new Date()) => (hiredOn ? String(fullYearsBetween(hiredOn, today)) : "");
export const deriveBirthdayThisMonth = (birthDate: Date | null | undefined, today: Date = new Date()) =>
  (birthDate ? (birthDate.getUTCMonth() === toBeijingCalendarUtcDate(today).getUTCMonth() ? "1" : "0") : "");

export type ContractStatus = "" | "正常" | "即将过期" | "已过期";

const CONTRACT_SEVERITY: Record<ContractStatus, number> = { "": 0, "正常": 1, "即将过期": 2, "已过期": 3 };

/** 单份合同的档位：结束时间已过 → `已过期`；31 天内到期 → `即将过期`；更远 → `正常`；未填 → `""`。 */
export function deriveContractStatus(end: Date | null | undefined, today: Date = new Date()): ContractStatus {
  if (!end) return "";
  const endDay = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate());
  const todayDay = toBeijingCalendarUtcDate(today).getTime();
  if (endDay < todayDay) return "已过期";
  if (endDay - todayDay <= CONTRACT_EXPIRY_WINDOW_DAYS * MS_PER_DAY) return "即将过期";
  return "正常";
}

/** 劳动合同 + 劳务合同 → 合并「合同情况」档位（取最紧急的一档）。 */
export function deriveContractSituation(contractEnd: Date | null | undefined, laborContractEnd: Date | null | undefined, today: Date = new Date()): ContractStatus {
  return [deriveContractStatus(contractEnd, today), deriveContractStatus(laborContractEnd, today)]
    .reduce<ContractStatus>((worst, current) => (CONTRACT_SEVERITY[current] > CONTRACT_SEVERITY[worst] ? current : worst), "");
}

/** 导出用的日期文本（UTC 零点 → YYYY-MM-DD）。 */
export const formatRosterDate = (value: Date | null | undefined) => (value ? value.toISOString().slice(0, 10) : "");
