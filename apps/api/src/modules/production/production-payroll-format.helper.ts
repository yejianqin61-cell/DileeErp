import { UnprocessableEntityException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import * as XLSX from "xlsx";
import type { AuditService } from "../../platform/audit/audit.service";
import type { AuditActorNames } from "../../platform/audit/audit-actor.service";
import type { CurrentUser } from "../../platform/auth/auth.service";

/** 明细三张表（工序盘点 / 订单号盘点 / 当月工序明细）末尾的审计四列。 */
export const DETAIL_AUDIT_HEADER = ["创建人", "创建时间", "最后修改人", "最后修改时间"] as const;

/** 总表 sheet 名（与导出文件名、导出面板按钮同名）。 */
export const MONTHLY_REPORT_SHEET = "生产月报表";
/** 多单位无法相加时写进格子的文字。 */
export const UNIT_MIXED_MARKER = "单位不一致，不合计";
/** 总表末列的列名（把非完工量的口径写进列名本身）。 */
export const ROW_TOTAL_LABEL = "各工序合计（非完工量）";
/** 「工序月度汇总」sheet 名。 */
export const MONTHLY_OPERATION_SUMMARY_SHEET = "工序月度汇总";

export const EXPORT_ROW_LIMIT = 10000;
/** 执行方式的中文写法。 */
export const EXECUTION_MODE_LABELS: Record<string, string> = { in_house: "本厂", outsourced: "外发", outsourced_production: "外发" };
/** 未关联订单生产计量在导出里的显式分组名。 */
export const UNLINKED_MEASUREMENT_LABEL = "未关联订单计量";
/** `production_payroll_sources.source_snapshot` 里识别未关联订单生产计量的标记。 */
export const STANDALONE_MEASUREMENT_KIND = "standalone_measurement";

export type PayrollExportFilters = { operation_id?: string; month?: string; order_no?: string };
export type ReportRow = Prisma.EmployeeDailyReportGetPayload<{
  include: { employee: { include: { department: true } }; productionOrderOperation: true };
}>;
export type MeasurementSnapshot = Record<string, string | null | undefined>;
export type StandaloneMeasurementRow = Prisma.ProductionPayrollSourceGetPayload<{
  include: { employee: { include: { department: true } } };
}> &
  AuditActorNames;

/** 严格校验 `YYYY-MM`（含 `1900 <= YYYY` 与 `01 <= MM <= 12`），防止非法月份生成 `Invalid Date` 或触发 `Date.UTC(0..99)` 1900 年偏移。 */
export function isValidYearMonth(month: string | null | undefined): month is string {
  if (typeof month !== "string") return false;
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) return false;
  const yearNum = Number(match[1]);
  const monthNum = Number(match[2]);
  return yearNum >= 1900 && monthNum >= 1 && monthNum <= 12;
}

export function monthRange(month: string): { from: Date; to: Date } {
  const [yearPart, monthPart] = month.split("-");
  const year = Number(yearPart);
  const monthNum = Number(monthPart);
  const from = new Date(`${String(year).padStart(4, "0")}-${String(monthNum).padStart(2, "0")}-01T00:00:00.000Z`);
  const nextYear = monthNum === 12 ? year + 1 : year;
  const nextMonth = monthNum === 12 ? 1 : monthNum + 1;
  const to = new Date(`${String(nextYear).padStart(4, "0")}-${String(nextMonth).padStart(2, "0")}-01T00:00:00.000Z`);
  return { from, to };
}

export function trimZeros(value: string): string {
  return value.replace(/0+$/, "").replace(/\.$/, "");
}

/** 分钟 -> 小时展示（最多 8 位小数、去掉尾随零）。 */
export function hours(durationMinutes: Prisma.Decimal | null | undefined): number | null {
  if (durationMinutes === null || durationMinutes === undefined) return null;
  return Number(trimZeros(new Prisma.Decimal(durationMinutes).div(60).toFixed(8)));
}

/** 工时列（工序月度汇总）取值：没有计时工时就是空单元格，不是 0。 */
export function hoursOrBlank(durationMinutes: Prisma.Decimal | null | undefined): number | null {
  const value = durationMinutes ? new Prisma.Decimal(durationMinutes) : null;
  if (!value || value.eq(0)) return null;
  return hours(value);
}

/** 数值单元格：落成 Excel 数字类型，空值返回 null。 */
export function num(value: Prisma.Decimal | string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 按码位排序比较器（避免 localeCompare 因运行环境 ICU 差异导致列序/行序漂移）。 */
export function byCodeUnit(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * 按 UTF-16 码元上限安全截断字符串，同时绝不把 UTF-16 代理对（emoji / 扩展汉字）切成半个字符。
 * Excel 工作表名上限是 31 个 UTF-16 码元（`xlsx` 检查 `name.length > 31`）。
 */
function sliceUtf16Safe(text: string, maxCodeUnits: number): string {
  let out = "";
  for (const codePoint of text) {
    if (out.length + codePoint.length > maxCodeUnits) break;
    out += codePoint;
  }
  return out;
}

/**
 * Excel 工作表名规则：≤31 UTF-16 字符、不得含 `[ ] : * ? / \`、同一工作簿内不得重名（大小写不敏感）。
 */
export function uniqueSheetName(name: string, used: Set<string>): string {
  const forbidden = "[]:*?/\\";
  const cleaned = [...name].map((char) => (forbidden.includes(char) ? " " : char)).join("").trim();
  const base = sliceUtf16Safe(cleaned, 31) || "明细";
  let candidate = base;
  for (let index = 2; used.has(candidate.toLowerCase()); index += 1) {
    const suffix = `(${index})`;
    const prefix = sliceUtf16Safe(base, Math.max(0, 31 - suffix.length));
    candidate = `${prefix}${suffix}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

export function invalidExportFilter(message: string): UnprocessableEntityException {
  return new UnprocessableEntityException({ code: "INVALID_EXPORT_FILTER", message, details: [] });
}

/** 多 sheet 工作簿构建与审计记录落库。 */
export async function buildPayrollWorkbook(
  audit: AuditService,
  sheets: Array<{ name: string; rows: Array<Array<string | number | null>> }>,
  auditDetails: Record<string, unknown>,
  user: CurrentUser,
): Promise<Buffer> {
  const book = XLSX.utils.book_new();
  const used = new Set<string>();
  for (const definition of sheets) {
    const sheet = XLSX.utils.aoa_to_sheet(definition.rows);
    const width = Math.max(...definition.rows.map((row) => row.length), 14);
    sheet["!cols"] = Array.from({ length: width }, () => ({ wch: 18 }));
    XLSX.utils.book_append_sheet(book, sheet, uniqueSheetName(definition.name, used));
  }
  await audit.record("production_payroll_export", "employee_daily_report", user.id, undefined, { ...auditDetails });
  return XLSX.write(book, { type: "buffer", bookType: "xlsx" });
}
