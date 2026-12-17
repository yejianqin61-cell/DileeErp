import type { ActionField } from "../components/ui/action-dialog";
import type { AuditRow } from "../components/data/audit-columns";
import { fuzzyMatch } from "./fuzzy-search";

export type Employee = AuditRow & {
  id: string;
  employeeNo: string;
  name: string;
  employeeType: string;
  employmentStatus: string;
  hiredOn?: string;
  leftOn?: string;
  remark?: string;
  /** 逻辑删除时间：有值 = 已从员工列表移除，可在「已删除」筛选里看到并恢复。 */
  deletedAt?: string | null;
  department?: { id: string; name: string };
  position?: { id: string; name: string };
  birthDate?: string;
  gender?: string;
  ethnicity?: string;
  idCardNo?: string;
  education?: string;
  bloodType?: string;
  socialInsurance?: boolean;
  commercialInsurance?: boolean;
  contractStart?: string;
  contractEnd?: string;
  laborContractStart?: string;
  laborContractEnd?: string;
  homeAddress?: string;
  currentAddress?: string;
  phone?: string;
  emergencyContact?: string;
  emergencyPhone?: string;
  age?: number | null;
  tenureYears?: number | null;
  birthdayThisMonth?: boolean | null;
  /** 劳动合同 + 劳务合同合并后的档位：正常 / 即将过期（1 个月内）/ 已过期；"" = 两份都没填结束时间 */
  contractSituation?: string;
};

export type RecordItem = AuditRow & {
  id: string;
  employeeId: string;
  attendanceDate?: string;
  attendanceType?: string;
  workStartTime?: string;
  workEndTime?: string;
  periodStart?: string;
  periodEnd?: string;
  score?: string;
  grade?: string;
};

export type Ledger = {
  id: string;
  employeeId: string;
  periodStart: string;
  periodEnd: string;
  payableAmount: string;
  status: string;
  currency: string;
};

export type Payment = {
  id: string;
  paymentNo: string;
  paymentDate: string;
  amount: string;
  currency: string;
  status: string;
};

export type BankRef = {
  id: string;
  bankName: string;
  accountNumber: string;
  isActive: boolean;
};

export type OrganizationItem = {
  id: string;
  code: string;
  name: string;
  departmentId?: string;
  isActive: boolean;
};

export type EmployeeTypeItem = {
  id: string;
  key: string;
  label: string;
  isActive: boolean;
};

export type EmployeeImportError = {
  row: number;
  field?: string;
  reason: string;
};

export type EmployeeImportResult = {
  imported: number;
  total: number;
  successCount: number;
  errorCount: number;
  autoNumbered?: number;
  inferredEmployeeTypes?: number;
  ignoredColumns?: string[];
  ignoredTrailingRows?: number;
  headerRow?: number;
  missingColumns?: string[];
  hints?: string[];
  errors: EmployeeImportError[];
};

export type EmployeeFilters = {
  query: string;
  status: string;
  departmentId: string;
  positionId: string;
  employeeType: string;
  birthday: string;
};

export const DEFAULT_EMPLOYEE_TYPES: EmployeeTypeItem[] = [
  {
    id: "employee_type_workshop",
    key: "workshop",
    label: "车间",
    isActive: true,
  },
  {
    id: "employee_type_non_workshop",
    key: "non_workshop",
    label: "非车间",
    isActive: true,
  },
];

/** 「是否」类字段用下拉而不是开关：留空 = 未登记，必须和「否」区分开。 */
const YES_NO_OPTIONS = [
  { value: "true", label: "是" },
  { value: "false", label: "否" },
];

const GENDER_OPTIONS = [
  { value: "男", label: "男" },
  { value: "女", label: "女" },
];

export const isoDate = (value?: string) => value?.slice(0, 10) ?? "";

const flagDefault = (value?: boolean) =>
  value === true ? "true" : value === false ? "false" : "";

export const contractCell = (status?: string) => status || "-";

/**
 * 人事页三张 `DataTable` 的显式列宽：
 * - 导入错误明细（无审计列）：12% + 18% + 70% = 100%
 * - 员工目录（14 业务列 + 1 操作列 = 84%，余下 16% 留给 auditColumns 产出的两列）
 * - 考勤与绩效（4 业务列 = 84%，余下 16% 留给 auditColumns 产出的两列）
 */
export const HR_COLUMN_WIDTH = {
  errorRowNo: "12%",
  errorField: "18%",
  errorReason: "70%",

  employeeNo: "6%",
  employeeName: "6%",
  employeeOrg: "6%",
  employeeGender: "4%",
  employeeBirthDate: "6%",
  employeeAge: "4%",
  employeeEducation: "4%",
  employeeHiredOn: "6%",
  employeeTenure: "4%",
  employeePhone: "6%",
  employeeContract: "5%",
  employeeType: "4%",
  employeeStatus: "5%",
  employeeLeftOn: "6%",
  employeeActions: "12%",

  recordType: "8%",
  recordEmployee: "16%",
  recordPeriod: "48%",
  recordResult: "12%",
} as const;

export function employeeRosterFields(
  employee: Employee | undefined,
  departments: OrganizationItem[],
  positions: OrganizationItem[],
  employeeTypes: EmployeeTypeItem[],
): ActionField[] {
  return [
    { name: "employee_no", label: "工号", placeholder: "留空自动生成", defaultValue: employee?.employeeNo ?? "" },
    { name: "name", label: "姓名", required: true, defaultValue: employee?.name ?? "" },
    {
      name: "department_id",
      label: "部门",
      type: "select",
      required: true,
      canAddCategory: true,
      defaultValue: employee?.department?.id,
      options: departments
        .filter((item) => item.isActive)
        .map((item) => ({ value: item.id, label: `${item.code} / ${item.name}` })),
    },
    {
      name: "position_id",
      label: "职务",
      type: "select",
      required: true,
      canAddCategory: true,
      defaultValue: employee?.position?.id,
      options: positions
        .filter((item) => item.isActive)
        .map((item) => ({ value: item.id, label: `${item.code} / ${item.name}` })),
    },
    {
      name: "employee_type",
      label: "员工类型",
      type: "select",
      required: true,
      defaultValue: employee?.employeeType ?? "workshop",
      options: employeeTypes.map((item) => ({ value: item.key, label: item.label })),
    },
    { name: "hired_on", label: "入职日期", type: "date", defaultValue: isoDate(employee?.hiredOn) },
    { name: "left_on", label: "离职日期", type: "date", defaultValue: isoDate(employee?.leftOn) },
    { name: "birth_date", label: "出生日期", type: "date", defaultValue: isoDate(employee?.birthDate), placeholder: "留空则按身份证推算" },
    { name: "gender", label: "性别", type: "select", defaultValue: employee?.gender, options: GENDER_OPTIONS },
    { name: "ethnicity", label: "民族", defaultValue: employee?.ethnicity ?? "" },
    { name: "id_card_no", label: "身份证号码", defaultValue: employee?.idCardNo ?? "", placeholder: "填对可自动推算出生日期与性别" },
    { name: "education", label: "学历", defaultValue: employee?.education ?? "" },
    { name: "blood_type", label: "血型", defaultValue: employee?.bloodType ?? "" },
    { name: "social_insurance", label: "是否缴纳社保", type: "select", defaultValue: flagDefault(employee?.socialInsurance), options: YES_NO_OPTIONS },
    { name: "commercial_insurance", label: "是否缴纳商业险", type: "select", defaultValue: flagDefault(employee?.commercialInsurance), options: YES_NO_OPTIONS },
    { name: "contract_start", label: "合同开始时间", type: "date", defaultValue: isoDate(employee?.contractStart) },
    { name: "contract_end", label: "合同结束时间", type: "date", defaultValue: isoDate(employee?.contractEnd) },
    { name: "labor_contract_start", label: "劳务合同开始时间", type: "date", defaultValue: isoDate(employee?.laborContractStart) },
    { name: "labor_contract_end", label: "劳务合同结束时间", type: "date", defaultValue: isoDate(employee?.laborContractEnd) },
    { name: "phone", label: "联系方式", defaultValue: employee?.phone ?? "" },
    { name: "home_address", label: "家庭住址", defaultValue: employee?.homeAddress ?? "" },
    { name: "current_address", label: "现住地址", defaultValue: employee?.currentAddress ?? "" },
    { name: "emergency_contact", label: "紧急联络人", defaultValue: employee?.emergencyContact ?? "" },
    { name: "emergency_phone", label: "紧急联络人联系电话", defaultValue: employee?.emergencyPhone ?? "" },
    { name: "remark", label: "备注", type: "textarea", defaultValue: employee?.remark ?? "" },
  ];
}

export function employeePayload(values: Record<string, string>, mode: "create" | "edit") {
  const blank = mode === "edit" ? null : undefined;
  const text = (key: string) => (values[key]?.trim() ? values[key].trim() : blank);
  const flag = (key: string) =>
    values[key] === "true" ? true : values[key] === "false" ? false : blank;
  return {
    employee_no: values.employee_no?.trim() || undefined,
    name: values.name?.trim(),
    department_id: values.department_id,
    position_id: values.position_id,
    employee_type: values.employee_type,
    hired_on: values.hired_on || undefined,
    left_on: values.left_on || undefined,
    remark: text("remark"),
    birth_date: values.birth_date || blank,
    gender: text("gender"),
    ethnicity: text("ethnicity"),
    id_card_no: text("id_card_no"),
    education: text("education"),
    blood_type: text("blood_type"),
    social_insurance: flag("social_insurance"),
    commercial_insurance: flag("commercial_insurance"),
    contract_start: values.contract_start || blank,
    contract_end: values.contract_end || blank,
    labor_contract_start: values.labor_contract_start || blank,
    labor_contract_end: values.labor_contract_end || blank,
    home_address: text("home_address"),
    current_address: text("current_address"),
    phone: text("phone"),
    emergency_contact: text("emergency_contact"),
    emergency_phone: text("emergency_phone"),
  };
}

export function attendanceFormFields(
  employeeOptions: { value: string; label: string }[],
  todayIso: string,
): ActionField[] {
  return [
    {
      name: "employee_id",
      label: "员工",
      type: "select",
      required: true,
      options: employeeOptions,
    },
    {
      name: "attendance_date",
      label: "考勤日期",
      type: "date",
      required: true,
      defaultValue: todayIso,
    },
    {
      name: "work_start_time",
      label: "上班时间",
      type: "time",
      required: true,
      defaultValue: "09:00",
    },
    {
      name: "work_end_time",
      label: "下班时间",
      type: "time",
      required: true,
      defaultValue: "18:00",
    },
    {
      name: "attendance_type",
      label: "考勤类型",
      required: true,
      defaultValue: "出勤",
    },
    { name: "remark", label: "备注", type: "textarea" },
  ];
}

export function performanceFormFields(
  employeeOptions: { value: string; label: string }[],
): ActionField[] {
  return [
    {
      name: "employee_id",
      label: "员工",
      type: "select",
      required: true,
      options: employeeOptions,
    },
    {
      name: "period_start",
      label: "周期开始",
      type: "date",
      required: true,
    },
    { name: "period_end", label: "周期结束", type: "date", required: true },
    { name: "score", label: "评分", type: "number", defaultValue: "100" },
    { name: "grade", label: "等级", defaultValue: "A" },
  ];
}

export function filterEmployees(employees: Employee[], filters: EmployeeFilters): Employee[] {
  const query = filters.query.trim().toLowerCase();
  return employees.filter((item) => {
    const state = item.deletedAt ? "deleted" : item.employmentStatus;
    return (
      (!query ||
        fuzzyMatch(query, [
          item.employeeNo,
          item.name,
          item.department?.name,
          item.position?.name,
          item.gender,
          item.education,
          item.phone,
        ])) &&
      (filters.status ? state === filters.status : state !== "deleted") &&
      (!filters.departmentId || item.department?.id === filters.departmentId) &&
      (!filters.positionId || item.position?.id === filters.positionId) &&
      (!filters.employeeType || item.employeeType === filters.employeeType) &&
      (filters.birthday !== "this_month" || item.birthdayThisMonth === true)
    );
  });
}
