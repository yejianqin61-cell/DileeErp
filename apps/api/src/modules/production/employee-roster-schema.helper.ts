/**
 * 员工花名册 —— 表头契约、字段别名与两级表头定位（纯函数）。
 *
 * 从 `employee-roster.ts` 拆出，承载：
 *   1. 花名册 26 个导入字段定义、别名表、长度约束及导入/导出表头常量；
 *   2. 单级/两级合并表头拍平（`flattenHeaderRow`）与列下标映射（`resolveHeaderIndexes`）；
 *   3. 系统模板与文档版手工花名册的自适应表头行定位（`locateHeaderRow`）。
 */

export type EmployeeRosterField =
  | "employee_no"
  | "name"
  | "department"
  | "position"
  | "status"
  | "employee_type"
  | "birth_date"
  | "education"
  | "blood_type"
  | "hired_on"
  | "left_on"
  | "social_insurance"
  | "commercial_insurance"
  | "contract_start"
  | "contract_end"
  | "labor_contract_start"
  | "labor_contract_end"
  | "gender"
  | "ethnicity"
  | "id_card_no"
  | "home_address"
  | "current_address"
  | "phone"
  | "emergency_contact"
  | "emergency_phone"
  | "remark";

/** 表头别名：左边是内部字段，右边是文件里可以出现的列名（数组顺序即匹配优先级）。 */
export const EMPLOYEE_HEADER_ALIASES: Record<EmployeeRosterField, readonly string[]> = {
  employee_no: ["工号", "员工工号", "员工编号", "工号/编号"],
  name: ["姓名", "员工姓名"],
  department: ["部门", "部门名称", "部门编码", "所属部门"],
  position: ["职务", "岗位", "岗位名称", "岗位编码", "职务/岗位"],
  status: ["状态", "员工状态", "在职状态"],
  employee_type: ["员工类型", "类型"],
  birth_date: ["出生日期", "出生年月", "生日"],
  education: ["学历"],
  blood_type: ["血型"],
  hired_on: ["入职日期", "入职时间", "到岗日期"],
  left_on: ["离职日期", "离职时间", "离岗日期"],
  social_insurance: ["是否缴纳社保", "社保"],
  commercial_insurance: ["是否缴纳商业险", "商业险"],
  contract_start: ["合同开始时间", "合同起止时间-开始时间", "劳动合同开始时间", "合同起始时间", "合同开始日期"],
  contract_end: ["合同结束时间", "合同起止时间-结束时间", "劳动合同结束时间", "合同终止时间", "合同到期时间", "合同结束日期"],
  labor_contract_start: ["劳务合同开始时间", "劳务合同-开始时间", "劳务合同起始时间", "劳务合同开始日期"],
  labor_contract_end: ["劳务合同结束时间", "劳务合同-结束时间", "劳务合同终止时间", "劳务合同到期时间", "劳务合同结束日期"],
  gender: ["性别"],
  ethnicity: ["民族"],
  id_card_no: ["身份证号码", "身份证号", "身份证"],
  home_address: ["家庭住址", "户籍地址", "身份证住址"],
  current_address: ["现住地址", "现居地址", "现住址"],
  phone: ["联系方式", "联系电话", "手机号码", "手机号", "电话"],
  emergency_contact: ["紧急联络人", "紧急联系人"],
  emergency_phone: ["紧急联络人联系电话", "紧急联系人电话", "紧急联络电话", "紧急联系人联系电话"],
  remark: ["备注", "员工备注"],
};

/** 花名册里由公式派生、不导入也不落库的列（导出时实时计算，导入时静默忽略）。 */
export const EMPLOYEE_DERIVED_HEADERS = [
  "年龄",
  "工龄",
  "当月生日员工",
  "合同即将到期人员",
  "劳务合同即将到期人员",
] as const;

/** 花名册里纯排版用的列（序号），导入时忽略。 */
export const EMPLOYEE_IGNORED_HEADERS = ["序号", ...EMPLOYEE_DERIVED_HEADERS] as const;

/** 导入模板的表头（26 列）：花名册的全部非派生字段 + 系统必需三列。 */
export const EMPLOYEE_IMPORT_HEADERS = [
  "工号",
  "姓名",
  "部门",
  "职务",
  "状态",
  "出生日期",
  "学历",
  "血型",
  "入职日期",
  "离职日期",
  "员工类型",
  "是否缴纳社保",
  "是否缴纳商业险",
  "合同开始时间",
  "合同结束时间",
  "劳务合同开始时间",
  "劳务合同结束时间",
  "性别",
  "民族",
  "身份证号码",
  "家庭住址",
  "现住地址",
  "联系方式",
  "紧急联络人",
  "紧急联络人联系电话",
  "备注",
] as const;

/** 模板示例行（工号留空自动生成；身份证号为校验位自洽示例）。 */
export const EMPLOYEE_IMPORT_SAMPLE_ROW = [
  "",
  "张三",
  "生产部",
  "合片工",
  "在职",
  "1990-05-20",
  "初中",
  "O",
  "2020-03-30",
  "",
  "车间",
  "是",
  "否",
  "2026-03-30",
  "2027-03-29",
  "",
  "",
  "男",
  "汉",
  "350212199005200456",
  "福建省厦门市同安区…",
  "同安区…",
  "138 0000 0000",
  "李四",
  "139 0000 0000",
  "",
] as const;

/** 导出列（含 5 个派生列与审计列），可直接回灌导入。 */
export const EMPLOYEE_EXPORT_HEADERS = [
  "序号",
  "工号",
  "姓名",
  "部门",
  "职务",
  "状态",
  "出生日期",
  "年龄",
  "学历",
  "血型",
  "入职日期",
  "是否缴纳社保",
  "是否缴纳商业险",
  "合同起止时间-开始时间",
  "合同起止时间-结束时间",
  "劳务合同-开始时间",
  "劳务合同-结束时间",
  "性别",
  "民族",
  "身份证号码",
  "家庭住址",
  "现住地址",
  "联系方式",
  "紧急联络人",
  "紧急联络人联系电话",
  "工龄",
  "当月生日员工",
  "合同即将到期人员",
  "劳务合同即将到期人员",
  "员工类型",
  "部门编码",
  "岗位编码",
  "绑定系统用户名",
  "离职日期",
  "员工备注",
  "创建时间",
  "更新时间",
  "创建人",
  "最后修改人",
] as const;

export const EMPLOYEE_FIELD_LABELS: Record<EmployeeRosterField, string> = {
  employee_no: "工号",
  name: "姓名",
  department: "部门",
  position: "职务",
  status: "状态",
  employee_type: "员工类型",
  birth_date: "出生日期",
  education: "学历",
  blood_type: "血型",
  hired_on: "入职日期",
  left_on: "离职日期",
  social_insurance: "是否缴纳社保",
  commercial_insurance: "是否缴纳商业险",
  contract_start: "合同开始时间",
  contract_end: "合同结束时间",
  labor_contract_start: "劳务合同开始时间",
  labor_contract_end: "劳务合同结束时间",
  gender: "性别",
  ethnicity: "民族",
  id_card_no: "身份证号码",
  home_address: "家庭住址",
  current_address: "现住地址",
  phone: "联系方式",
  emergency_contact: "紧急联络人",
  emergency_phone: "紧急联络人联系电话",
  remark: "备注",
};

/** 各文本字段的长度上限（与 employees 表列宽及 DTO @MaxLength 一致）。 */
export const EMPLOYEE_FIELD_MAX_LENGTH: Partial<Record<EmployeeRosterField, number>> = {
  employee_no: 80,
  name: 100,
  education: 50,
  blood_type: 10,
  ethnicity: 50,
  id_card_no: 30,
  home_address: 500,
  current_address: 500,
  phone: 50,
  emergency_contact: 100,
  emergency_phone: 50,
  remark: 500,
};

/** 认出这是一张员工表的最小列集合：姓名 + 部门 + 职务。 */
export const IDENTIFY_HEADER_FIELDS: readonly EmployeeRosterField[] = ["name", "department", "position"];
const REQUIRED_HEADER_FIELDS: readonly EmployeeRosterField[] = IDENTIFY_HEADER_FIELDS;
const REQUIRED_HEADER_LABELS: Record<string, string> = {
  name: "姓名",
  department: "部门",
  position: "职务/岗位",
};
const HEADER_SEARCH_LIMIT = 10;

export const normalizeHeaderCellText = (value: unknown) => String(value ?? "").replace(/\s+/g, "").trim();

export const RECOGNIZED_EMPLOYEE_HEADERS = new Set<string>(
  Object.values(EMPLOYEE_HEADER_ALIASES).flatMap((aliases) => aliases.map(normalizeHeaderCellText)),
);
const STANDALONE_EMPLOYEE_HEADERS = new Set<string>([
  ...RECOGNIZED_EMPLOYEE_HEADERS,
  ...EMPLOYEE_IGNORED_HEADERS.map(normalizeHeaderCellText),
]);
const SUB_HEADER_TOKEN_RE = /^(开始时间|结束时间|开始|结束|起始时间|终止时间|开始日期|结束日期|到期时间)$/;

/**
 * 把可能的两级表头拍平成一维列名：
 * - 父表头为空且左侧尚无父表头时直接输出子表头（避免前导 `"-序号"`）；
 * - 父表头为空但子表头自身已是独立一级表头（且 `${lastParent}-${child}` 并非已知复合别名）时，
 *   按独立列处理并清空 `lastParent`，避免合并父列向后无限污染相邻单列。
 */
export function flattenHeaderRow(parentRow: unknown[], childRow: unknown[] = []): string[] {
  const hasChild = childRow.length > 0;
  const width = Math.max(parentRow.length, childRow.length);
  const labels: string[] = [];
  let lastParent = "";
  for (let column = 0; column < width; column += 1) {
    const parentCell = normalizeHeaderCellText(parentRow[column]);
    const child = normalizeHeaderCellText(childRow[column]);
    if (!hasChild) {
      labels.push(parentCell);
      continue;
    }
    if (parentCell) {
      lastParent = parentCell;
      labels.push(child ? `${parentCell}-${child}` : parentCell);
      continue;
    }
    if (!child) {
      labels.push("");
      continue;
    }
    if (!lastParent) {
      labels.push(child);
      continue;
    }
    const composite = `${lastParent}-${child}`;
    if (!RECOGNIZED_EMPLOYEE_HEADERS.has(composite) && (STANDALONE_EMPLOYEE_HEADERS.has(child) || !SUB_HEADER_TOKEN_RE.test(child))) {
      lastParent = "";
      labels.push(child);
      continue;
    }
    labels.push(composite);
  }
  return labels;
}

/** 在表头行里找出每个字段落在哪一列（同名字段取最左列）。 */
export function resolveHeaderIndexes(labels: readonly string[]): Map<EmployeeRosterField, number> {
  const indexes = new Map<EmployeeRosterField, number>();
  const normalized = labels.map(normalizeHeaderCellText);
  for (const field of Object.keys(EMPLOYEE_HEADER_ALIASES) as EmployeeRosterField[]) {
    const aliases = EMPLOYEE_HEADER_ALIASES[field].map(normalizeHeaderCellText);
    for (const alias of aliases) {
      const column = normalized.indexOf(alias);
      if (column >= 0) { indexes.set(field, column); break; }
    }
  }
  return indexes;
}

export type LocatedHeader = {
  headerRow: number;
  dataStartRow: number;
  labels: string[];
  indexes: Map<EmployeeRosterField, number>;
  missingRequired: string[];
  documentLayout: boolean;
};

/** 定位表头行并解析列映射（同时兼容系统模板与带标题/两级表头/尾部批注的手工花名册）。 */
export function locateHeaderRow(rows: readonly unknown[][]): LocatedHeader {
  let best = { index: -1, score: 0, labels: [] as string[], indexes: new Map<EmployeeRosterField, number>() };
  for (let index = 0; index < Math.min(rows.length, HEADER_SEARCH_LIMIT); index += 1) {
    const labels = flattenHeaderRow(rows[index] ?? []);
    const indexes = resolveHeaderIndexes(labels);
    const score = IDENTIFY_HEADER_FIELDS.filter((field) => indexes.has(field)).length;
    if (score > best.score) best = { index, score, labels, indexes };
    if (score === IDENTIFY_HEADER_FIELDS.length) break;
  }
  if (best.score < IDENTIFY_HEADER_FIELDS.length) {
    const missing = (best.score >= 2 ? IDENTIFY_HEADER_FIELDS.filter((field) => !best.indexes.has(field)) : IDENTIFY_HEADER_FIELDS)
      .map((field) => REQUIRED_HEADER_LABELS[field]);
    return { headerRow: -1, dataStartRow: -1, labels: best.labels, indexes: new Map(), missingRequired: missing, documentLayout: false };
  }
  const headerRow = best.index;
  const parent = flattenHeaderRow(rows[headerRow] ?? []);
  const childCandidate = rows[headerRow + 1];
  const childLooksLikeSubHeader = Array.isArray(childCandidate)
    && childCandidate.some((value) => normalizeHeaderCellText(value).length > 0)
    && childCandidate.every((value) => {
      const text = normalizeHeaderCellText(value);
      return !text || text.length <= 16 || STANDALONE_EMPLOYEE_HEADERS.has(text);
    })
    && childCandidate.some((value) => SUB_HEADER_TOKEN_RE.test(normalizeHeaderCellText(value)));
  const labels = childLooksLikeSubHeader ? flattenHeaderRow(rows[headerRow] ?? [], childCandidate) : parent;
  const indexes = resolveHeaderIndexes(labels);
  const dataStartRow = headerRow + (childLooksLikeSubHeader ? 2 : 1);
  const missingRequired = REQUIRED_HEADER_FIELDS.filter((field) => !indexes.has(field)).map((field) => REQUIRED_HEADER_LABELS[field]);
  return { headerRow, dataStartRow, labels, indexes, documentLayout: headerRow > 0 || childLooksLikeSubHeader, missingRequired };
}
