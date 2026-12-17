/**
 * 员工花名册口径（人事导入/导出唯一权威定义）。
 *
 * 子模块职责拆分：
 *   - `employee-roster-schema.helper.ts`：字段定义、表头别名、导入/导出表头常量与两级表头定位；
 *   - `employee-roster-fields.helper.ts`：单元格取值、日期/布尔/枚举规范化、身份证解析与派生列计算；
 *   - 本文件：整批逐行解析校验（`parseEmployeeRosterRows`）与导出行拼装（`rosterDerived` / `employeeExportRow`），并重导出完整公开契约。
 */

import { beijingDateTime } from "../../platform/time/beijing-time";
import {
  type ContractStatus,
  EMPLOYEE_TYPE_LABELS,
  type IdCardIdentity,
  type IdCardResult,
  deriveAge,
  deriveBirthdayThisMonth,
  deriveContractSituation,
  deriveContractStatus,
  deriveTenure,
  employeeTypeLabel,
  employmentStatusLabel,
  formatRosterDate,
  formatRosterFlag,
  fullYearsBetween,
  parseEmploymentStatus,
  parseIdCard,
  parseRosterDate,
  parseRosterFlag,
  parseRosterGender,
  textCell,
  toBeijingCalendarUtcDate,
} from "./employee-roster-fields.helper";
import {
  EMPLOYEE_DERIVED_HEADERS,
  EMPLOYEE_EXPORT_HEADERS,
  EMPLOYEE_FIELD_LABELS,
  EMPLOYEE_FIELD_MAX_LENGTH,
  EMPLOYEE_HEADER_ALIASES,
  EMPLOYEE_IGNORED_HEADERS,
  EMPLOYEE_IMPORT_HEADERS,
  EMPLOYEE_IMPORT_SAMPLE_ROW,
  type EmployeeRosterField,
  IDENTIFY_HEADER_FIELDS,
  type LocatedHeader,
  RECOGNIZED_EMPLOYEE_HEADERS,
  flattenHeaderRow,
  locateHeaderRow,
  normalizeHeaderCellText,
  resolveHeaderIndexes,
} from "./employee-roster-schema.helper";

export {
  EMPLOYEE_DERIVED_HEADERS,
  EMPLOYEE_EXPORT_HEADERS,
  EMPLOYEE_FIELD_LABELS,
  EMPLOYEE_FIELD_MAX_LENGTH,
  EMPLOYEE_HEADER_ALIASES,
  EMPLOYEE_IGNORED_HEADERS,
  EMPLOYEE_IMPORT_HEADERS,
  EMPLOYEE_IMPORT_SAMPLE_ROW,
  EMPLOYEE_TYPE_LABELS,
  deriveAge,
  deriveBirthdayThisMonth,
  deriveContractSituation,
  deriveContractStatus,
  deriveTenure,
  employeeTypeLabel,
  employmentStatusLabel,
  flattenHeaderRow,
  formatRosterDate,
  formatRosterFlag,
  fullYearsBetween,
  locateHeaderRow,
  parseEmploymentStatus,
  parseIdCard,
  parseRosterDate,
  parseRosterFlag,
  parseRosterGender,
  resolveHeaderIndexes,
  textCell,
  type ContractStatus,
  type EmployeeRosterField,
  type IdCardIdentity,
  type IdCardResult,
  type LocatedHeader,
};

/** 单行解析结果：已通过全部与数据库无关的校验。 */
export type EmployeeImportRow = {
  line: number;
  employeeNo: string;
  name: string;
  departmentText: string;
  positionText: string;
  employeeType?: "workshop" | "non_workshop";
  employmentStatus?: "active" | "left" | "inactive";
  birthDate?: Date;
  gender?: "男" | "女";
  ethnicity?: string;
  idCardNo?: string;
  education?: string;
  bloodType?: string;
  socialInsurance?: boolean;
  commercialInsurance?: boolean;
  contractStart?: Date;
  contractEnd?: Date;
  laborContractStart?: Date;
  laborContractEnd?: Date;
  homeAddress?: string;
  currentAddress?: string;
  phone?: string;
  emergencyContact?: string;
  emergencyPhone?: string;
  hiredOn?: Date;
  leftOn?: Date;
  remark?: string;
};

export type EmployeeImportError = { row: number; field?: string; reason: string };

export type EmployeeRosterParseResult = {
  headerRow: number;
  documentLayout: boolean;
  missingRequired: string[];
  presentFields: EmployeeRosterField[];
  blocked: boolean;
  ignoredColumns: string[];
  ignoredTrailingRows: number;
  dataRowCount: number;
  addressedFromIdCard: number;
  errors: EmployeeImportError[];
  rows: EmployeeImportRow[];
};

const TEXT_FIELDS: readonly EmployeeRosterField[] = [
  "employee_no", "name", "department", "position", "status", "employee_type",
  "education", "blood_type", "gender", "ethnicity", "id_card_no",
  "home_address", "current_address", "phone", "emergency_contact", "emergency_phone", "remark",
];

const isBlankRow = (row: readonly unknown[]) => !row.some((cell) => String(cell ?? "").trim());

function extractDocumentLayoutRows(
  indexed: ReadonlyArray<{ line: number; row: unknown[] }>,
  indexes: ReadonlyMap<EmployeeRosterField, number>,
): { data: Array<{ line: number; row: unknown[] }>; ignoredTrailingRows: number } {
  const firstNonBlank = indexed.findIndex((item) => !isBlankRow(item.row));
  if (firstNonBlank < 0) return { data: [], ignoredTrailingRows: 0 };
  const body = indexed.slice(firstNonBlank);
  const data: Array<{ line: number; row: unknown[] }> = [];
  let sawBlankAfterData = false;
  for (let idx = 0; idx < body.length; idx += 1) {
    const item = body[idx];
    if (isBlankRow(item.row)) {
      if (data.length > 0) sawBlankAfterData = true;
      continue;
    }
    if (sawBlankAfterData) {
      const populatedCoreFields = IDENTIFY_HEADER_FIELDS.filter(
        (field) => textCell(item.row, indexes.get(field)).length > 0,
      ).length;
      if (populatedCoreFields < 2) {
        const trailingCount = body.slice(idx).filter((candidate) => !isBlankRow(candidate.row)).length;
        return { data, ignoredTrailingRows: trailingCount };
      }
      sawBlankAfterData = false;
    }
    data.push(item);
  }
  return { data, ignoredTrailingRows: 0 };
}

/** 按花名册口径逐行解析 + 校验（纯函数：不碰数据库）。 */
export function parseEmployeeRosterRows(rows: readonly unknown[][]): EmployeeRosterParseResult {
  const header = locateHeaderRow(rows);
  const result: EmployeeRosterParseResult = {
    headerRow: header.headerRow < 0 ? -1 : header.headerRow + 1,
    documentLayout: header.documentLayout,
    missingRequired: header.missingRequired,
    presentFields: [...header.indexes.keys()],
    blocked: header.headerRow < 0 || header.missingRequired.length > 0,
    ignoredColumns: header.headerRow < 0 ? [] : [...new Set(header.labels.map(normalizeHeaderCellText).filter((label) => label && !RECOGNIZED_EMPLOYEE_HEADERS.has(label) && !(EMPLOYEE_IGNORED_HEADERS as readonly string[]).includes(label)))],
    ignoredTrailingRows: 0,
    dataRowCount: 0,
    addressedFromIdCard: 0,
    errors: [],
    rows: [],
  };
  if (header.headerRow < 0) {
    result.errors.push(header.missingRequired.length < IDENTIFY_HEADER_FIELDS.length
      ? { row: 1, reason: `缺少必需列：${header.missingRequired.join("、")}` }
      : { row: 1, reason: `未找到员工表头：首行需要包含「姓名、部门/部门编码、职务/岗位/岗位编码」，或直接下载系统模板（列：${EMPLOYEE_IMPORT_HEADERS.join("、")}）` });
    return result;
  }
  if (header.missingRequired.length) {
    result.errors.push({ row: result.headerRow, reason: `缺少必需列：${header.missingRequired.join("、")}` });
    return result;
  }

  const indexed = rows.slice(header.dataStartRow).map((row, index) => ({ line: header.dataStartRow + index + 1, row }));
  let data = indexed;
  if (header.documentLayout) {
    const extracted = extractDocumentLayoutRows(indexed, header.indexes);
    data = extracted.data;
    result.ignoredTrailingRows = extracted.ignoredTrailingRows;
  } else {
    data = data.filter((item) => !isBlankRow(item.row));
  }
  result.dataRowCount = data.length;
  if (!data.length) {
    result.blocked = true;
    result.errors.push({ row: 0, reason: "未检测到数据行" });
  }

  const indexes = header.indexes;
  const raw = (row: readonly unknown[], field: EmployeeRosterField) => { const column = indexes.get(field); return column === undefined ? undefined : row[column]; };
  const text = (row: readonly unknown[], field: EmployeeRosterField) => textCell(row, indexes.get(field));
  const seenNos = new Set<string>();
  const seenIdCards = new Set<string>();
  const todayUtc = toBeijingCalendarUtcDate(new Date());
  let addressedFromIdCard = 0;

  for (const { line, row } of data) {
    const errors: EmployeeImportError[] = [];
    const fail = (field: EmployeeRosterField | "列数", reason: string) => errors.push({ row: line, field: field === "列数" ? undefined : EMPLOYEE_FIELD_LABELS[field], reason });

    const texts: Partial<Record<EmployeeRosterField, string>> = {};
    for (const field of TEXT_FIELDS) {
      const value = text(row, field);
      texts[field] = value;
      const limit = EMPLOYEE_FIELD_MAX_LENGTH[field];
      if (limit && value.length > limit) fail(field, `长度不能超过${limit}个字符`);
    }

    const name = texts.name ?? "";
    if (!name) fail("name", "不能为空");

    const employeeNo = texts.employee_no ?? "";
    if (employeeNo) {
      if (seenNos.has(employeeNo)) fail("employee_no", "文件内工号重复");
      else seenNos.add(employeeNo);
    }

    const departmentText = texts.department ?? "";
    const positionText = texts.position ?? "";
    if (!departmentText) fail("department", "不能为空");
    if (!positionText) fail("position", "不能为空");

    const employeeTypeText = texts.employee_type ?? "";
    const employeeType = EMPLOYEE_TYPE_LABELS[employeeTypeText];
    if (employeeTypeText && !employeeType) fail("employee_type", "仅允许车间/车间员工/非车间/非车间员工");

    const statusRaw = texts.status ?? "";
    const employmentStatus = parseEmploymentStatus(statusRaw);
    if (statusRaw && employmentStatus === null) fail("status", "仅允许在职/离职/停用（或 active/left/inactive）");

    const flag = (field: EmployeeRosterField) => {
      const value = parseRosterFlag(raw(row, field));
      if (value === null) fail(field, "仅允许是/否（或 1/0、Y/N）");
      return value ?? undefined;
    };
    const socialInsurance = flag("social_insurance");
    const commercialInsurance = flag("commercial_insurance");

    const date = (field: EmployeeRosterField) => {
      const value = raw(row, field);
      if (value === undefined || value === null || !String(value).trim()) return undefined;
      const parsed = parseRosterDate(value);
      if (!parsed) fail(field, "日期格式必须为 YYYY-MM-DD");
      return parsed;
    };
    const hiredOn = date("hired_on");
    const leftOn = date("left_on");
    let birthDate = date("birth_date");
    const contractStart = date("contract_start");
    const contractEnd = date("contract_end");
    const laborContractStart = date("labor_contract_start");
    const laborContractEnd = date("labor_contract_end");

    if (hiredOn && leftOn && leftOn < hiredOn) fail("left_on", "不能早于入职日期");
    if (contractStart && contractEnd && contractEnd < contractStart) fail("contract_end", "不能早于合同开始时间");
    if (laborContractStart && laborContractEnd && laborContractEnd < laborContractStart) fail("labor_contract_end", "不能早于劳务合同开始时间");
    if (employmentStatus === "active" && leftOn) fail("left_on", "状态为在职时不能填离职日期");

    const idCardText = texts.id_card_no ?? "";
    let gender = parseRosterGender(texts.gender);
    if (texts.gender && gender === null) fail("gender", "仅允许男/女");
    let idCardNo: string | undefined;
    let regionLabel = "";
    if (idCardText) {
      const parsed = parseIdCard(idCardText);
      if (!parsed.ok) fail("id_card_no", parsed.reason);
      else {
        idCardNo = idCardText.replace(/\s+/g, "").toUpperCase();
        if (seenIdCards.has(idCardNo)) fail("id_card_no", "文件内身份证号码重复");
        else seenIdCards.add(idCardNo);
        regionLabel = parsed.value.region.label;
        if (birthDate && birthDate.getTime() !== parsed.value.birthDate.getTime()) fail("birth_date", "与身份证号推算的出生日期不一致");
        else if (!birthDate) birthDate = parsed.value.birthDate;
        if (gender && gender !== parsed.value.gender) fail("gender", "与身份证号推算的性别不一致");
        else if (!gender) gender = parsed.value.gender;
      }
    }
    if (birthDate && birthDate.getTime() > todayUtc.getTime()) fail("birth_date", "不能晚于今天");
    const homeAddress = texts.home_address || regionLabel;
    if (!texts.home_address && regionLabel) addressedFromIdCard += 1;

    if (errors.length) { result.errors.push(...errors); continue; }
    result.rows.push({
      line,
      employeeNo,
      name,
      departmentText,
      positionText,
      employeeType: employeeType ?? undefined,
      employmentStatus: employmentStatus ?? undefined,
      birthDate: birthDate ?? undefined,
      gender: gender ?? undefined,
      ethnicity: texts.ethnicity || undefined,
      idCardNo,
      education: texts.education || undefined,
      bloodType: texts.blood_type || undefined,
      socialInsurance,
      commercialInsurance,
      contractStart: contractStart ?? undefined,
      contractEnd: contractEnd ?? undefined,
      laborContractStart: laborContractStart ?? undefined,
      laborContractEnd: laborContractEnd ?? undefined,
      homeAddress: homeAddress || undefined,
      currentAddress: texts.current_address || undefined,
      phone: texts.phone || undefined,
      emergencyContact: texts.emergency_contact || undefined,
      emergencyPhone: texts.emergency_phone || undefined,
      hiredOn: hiredOn ?? undefined,
      leftOn: leftOn ?? undefined,
      remark: texts.remark || undefined,
    });
  }
  result.addressedFromIdCard = addressedFromIdCard;
  return result;
}

/** 导出 / 列表读模型里的派生列（年龄、工龄、当月生日、合同情况）。 */
export function rosterDerived(
  row: { birthDate?: Date | null; hiredOn?: Date | null; contractEnd?: Date | null; laborContractEnd?: Date | null },
  today: Date = new Date(),
) {
  return {
    age: row.birthDate ? Number(deriveAge(row.birthDate, today)) : null,
    tenureYears: row.hiredOn ? Number(deriveTenure(row.hiredOn, today)) : null,
    birthdayThisMonth: row.birthDate ? deriveBirthdayThisMonth(row.birthDate, today) === "1" : null,
    contractStatus: deriveContractStatus(row.contractEnd, today),
    laborContractStatus: deriveContractStatus(row.laborContractEnd, today),
    contractSituation: deriveContractSituation(row.contractEnd, row.laborContractEnd, today),
  };
}

/** 导出一行：按 EMPLOYEE_EXPORT_HEADERS 的顺序拼值，实时计算派生列。 */
export function employeeExportRow(
  row: {
    employeeNo: string; name: string; employeeType: string; employmentStatus: string;
    department?: { code: string; name: string } | null;
    position?: { code: string; name: string } | null;
    birthDate?: Date | null; gender?: string | null; ethnicity?: string | null; idCardNo?: string | null;
    education?: string | null; bloodType?: string | null;
    hiredOn?: Date | null; leftOn?: Date | null;
    socialInsurance?: boolean | null; commercialInsurance?: boolean | null;
    contractStart?: Date | null; contractEnd?: Date | null; laborContractStart?: Date | null; laborContractEnd?: Date | null;
    homeAddress?: string | null; currentAddress?: string | null; phone?: string | null;
    emergencyContact?: string | null; emergencyPhone?: string | null; remark?: string | null;
    userId?: string | null; createdAt: Date; updatedAt: Date;
    created_by_name?: string | null; updated_by_name?: string | null;
  },
  index: number,
  username: string,
  today: Date = new Date(),
) {
  const derived = rosterDerived(row, today);
  return {
    "序号": index + 1,
    "工号": row.employeeNo,
    "姓名": row.name,
    "部门": row.department?.name ?? "",
    "职务": row.position?.name ?? "",
    "状态": employmentStatusLabel(row.employmentStatus),
    "出生日期": formatRosterDate(row.birthDate),
    "年龄": derived.age ?? "",
    "学历": row.education ?? "",
    "血型": row.bloodType ?? "",
    "入职日期": formatRosterDate(row.hiredOn),
    "是否缴纳社保": formatRosterFlag(row.socialInsurance),
    "是否缴纳商业险": formatRosterFlag(row.commercialInsurance),
    "合同起止时间-开始时间": formatRosterDate(row.contractStart),
    "合同起止时间-结束时间": formatRosterDate(row.contractEnd),
    "劳务合同-开始时间": formatRosterDate(row.laborContractStart),
    "劳务合同-结束时间": formatRosterDate(row.laborContractEnd),
    "性别": row.gender ?? "",
    "民族": row.ethnicity ?? "",
    "身份证号码": row.idCardNo ?? "",
    "家庭住址": row.homeAddress ?? "",
    "现住地址": row.currentAddress ?? "",
    "联系方式": row.phone ?? "",
    "紧急联络人": row.emergencyContact ?? "",
    "紧急联络人联系电话": row.emergencyPhone ?? "",
    "工龄": derived.tenureYears ?? "",
    "当月生日员工": row.birthDate ? (derived.birthdayThisMonth ? "1" : "0") : "",
    "合同即将到期人员": derived.contractStatus,
    "劳务合同即将到期人员": derived.laborContractStatus,
    "员工类型": employeeTypeLabel(row.employeeType),
    "部门编码": row.department?.code ?? "",
    "岗位编码": row.position?.code ?? "",
    "绑定系统用户名": row.userId ? username : "",
    "离职日期": formatRosterDate(row.leftOn),
    "员工备注": row.remark ?? "",
    "创建时间": beijingDateTime(row.createdAt, { seconds: true }),
    "更新时间": beijingDateTime(row.updatedAt, { seconds: true }),
    "创建人": row.created_by_name ?? "",
    "最后修改人": row.updated_by_name ?? "",
  };
}
