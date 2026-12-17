import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import HrPage from "../app/hr/page";
import { Toaster } from "../components/ui/toaster";
import {
  DEFAULT_EMPLOYEE_TYPES,
  employeePayload,
  employeeRosterFields,
  filterEmployees,
  HR_COLUMN_WIDTH,
  type Employee,
  type OrganizationItem,
} from "../lib/hr-roster";
import { apiErr, apiOk, callsTo, stubApi, type StubbedCall } from "./helpers/api-stub";

const EP = {
  employees: "/api/v1/production/employees?include_deleted=true",
  departments: "/api/v1/production/departments",
  positions: "/api/v1/production/positions",
  attendance: "/api/v1/hr/attendance-records",
  performance: "/api/v1/hr/performance-records",
  ledgers: "/api/v1/hr/payroll-ledgers",
  salaryPayments: "/api/v1/hr/salary-payments",
  currencies: "/api/v1/dictionaries/currency/items",
  banks: "/api/v1/finance/banks",
} as const;

type Handler = (url: string, call: StubbedCall) => Response | Promise<Response> | undefined;

function stubHr(data: Partial<Record<keyof typeof EP, unknown>> = {}, extra?: Handler) {
  return stubApi((url, call) => {
    const injected = extra?.(url, call);
    if (injected) return injected;
    for (const [key, path] of Object.entries(EP) as Array<[keyof typeof EP, string]>) {
      if (url === path && call.method === "GET") return apiOk(data[key] ?? []);
    }
    return apiErr(404, "NOT_FOUND", `未打桩请求：${call.method} ${url}`);
  });
}

async function openHr(data: Partial<Record<keyof typeof EP, unknown>> = {}, extra?: Handler) {
  const calls = stubHr(data, extra);
  render(
    <>
      <HrPage />
      <Toaster />
    </>,
  );
  await screen.findByTestId("page-hr");
  return calls;
}

function panel(title: string) {
  const section = screen.getByRole("heading", { name: title }).closest("section");
  if (!section) throw new Error(`找不到面板：${title}`);
  return within(section as HTMLElement);
}

const parseJson = (body: unknown) => (typeof body === "string" ? JSON.parse(body) : body);

const baseDepartments: OrganizationItem[] = [
  { id: "dept-1", code: "D01", name: "生产部", isActive: true },
  { id: "dept-2", code: "D02", name: "质检部", isActive: true },
  { id: "dept-off", code: "D99", name: "停用部", isActive: false },
];

const basePositions: OrganizationItem[] = [
  { id: "pos-1", code: "P01", name: "缝纫工", isActive: true },
  { id: "pos-2", code: "P02", name: "巡检员", isActive: true },
  { id: "pos-off", code: "P99", name: "停用岗", isActive: false },
];

const baseEmployees: Employee[] = [
  {
    id: "emp-1",
    employeeNo: "E01",
    name: "张三",
    employeeType: "workshop",
    employmentStatus: "active",
    hiredOn: "2026-01-05T00:00:00.000Z",
    department: { id: "dept-1", name: "生产部" },
    position: { id: "pos-1", name: "缝纫工" },
    gender: "男",
    birthDate: "1990-05-20T00:00:00.000Z",
    ethnicity: "汉族",
    idCardNo: "350430198405208106",
    education: "本科",
    bloodType: "O",
    socialInsurance: true,
    commercialInsurance: false,
    contractStart: "2026-01-05T00:00:00.000Z",
    contractEnd: "2027-01-04T00:00:00.000Z",
    homeAddress: "福建省三明市建宁县 新民镇",
    phone: "13800138000",
    remark: "骨干员工",
    age: 36,
    tenureYears: 1,
    birthdayThisMonth: false,
    contractSituation: "正常",
  },
];

describe("对抗测试 1 · lib/hr-roster 纯函数边界契约", () => {
  it("HR_COLUMN_WIDTH 配平守卫：导入错误表=100%，员工目录=84%(+16%审计列)，考勤绩效=84%(+16%审计列)", () => {
    const pct = (v: string) => Number.parseInt(v.replace("%", ""), 10);
    expect(pct(HR_COLUMN_WIDTH.errorRowNo) + pct(HR_COLUMN_WIDTH.errorField) + pct(HR_COLUMN_WIDTH.errorReason)).toBe(100);

    const empSum =
      pct(HR_COLUMN_WIDTH.employeeNo) +
      pct(HR_COLUMN_WIDTH.employeeName) +
      pct(HR_COLUMN_WIDTH.employeeOrg) +
      pct(HR_COLUMN_WIDTH.employeeGender) +
      pct(HR_COLUMN_WIDTH.employeeBirthDate) +
      pct(HR_COLUMN_WIDTH.employeeAge) +
      pct(HR_COLUMN_WIDTH.employeeEducation) +
      pct(HR_COLUMN_WIDTH.employeeHiredOn) +
      pct(HR_COLUMN_WIDTH.employeeTenure) +
      pct(HR_COLUMN_WIDTH.employeePhone) +
      pct(HR_COLUMN_WIDTH.employeeContract) +
      pct(HR_COLUMN_WIDTH.employeeType) +
      pct(HR_COLUMN_WIDTH.employeeStatus) +
      pct(HR_COLUMN_WIDTH.employeeLeftOn) +
      pct(HR_COLUMN_WIDTH.employeeActions);
    expect(empSum).toBe(84);

    const recSum =
      pct(HR_COLUMN_WIDTH.recordType) +
      pct(HR_COLUMN_WIDTH.recordEmployee) +
      pct(HR_COLUMN_WIDTH.recordPeriod) +
      pct(HR_COLUMN_WIDTH.recordResult);
    expect(recSum).toBe(84);
  });

  it("employeePayload(create) vs employeePayload(edit)：空串、纯空白、布尔三态、入职/离职日期编辑留空不发 null", () => {
    const blankValues: Record<string, string> = {
      employee_no: "   ",
      name: "  李四  ",
      department_id: "dept-1",
      position_id: "pos-1",
      employee_type: "workshop",
      hired_on: "",
      left_on: "",
      remark: "  \t\n ",
      birth_date: "",
      gender: "   ",
      ethnicity: "",
      id_card_no: "  ",
      education: "",
      blood_type: "",
      social_insurance: "",
      commercial_insurance: "",
      contract_start: "",
      contract_end: "",
      labor_contract_start: "",
      labor_contract_end: "",
      home_address: "   ",
      current_address: "",
      phone: " ",
      emergency_contact: "",
      emergency_phone: "",
    };

    const created = employeePayload(blankValues, "create");
    expect(created.employee_no).toBeUndefined();
    expect(created.name).toBe("李四");
    expect(created.hired_on).toBeUndefined();
    expect(created.left_on).toBeUndefined();
    expect(created.remark).toBeUndefined();
    expect(created.birth_date).toBeUndefined();
    expect(created.gender).toBeUndefined();
    expect(created.id_card_no).toBeUndefined();
    expect(created.social_insurance).toBeUndefined();
    expect(created.commercial_insurance).toBeUndefined();
    expect(created.contract_start).toBeUndefined();
    expect(created.contract_end).toBeUndefined();
    expect(created.labor_contract_start).toBeUndefined();
    expect(created.labor_contract_end).toBeUndefined();
    expect(created.home_address).toBeUndefined();
    expect(created.phone).toBeUndefined();

    const edited = employeePayload(blankValues, "edit");
    expect(edited.employee_no).toBeUndefined();
    expect(edited.hired_on).toBeUndefined();
    expect(edited.left_on).toBeUndefined();
    expect(edited.remark).toBeNull();
    expect(edited.birth_date).toBeNull();
    expect(edited.gender).toBeNull();
    expect(edited.ethnicity).toBeNull();
    expect(edited.id_card_no).toBeNull();
    expect(edited.education).toBeNull();
    expect(edited.blood_type).toBeNull();
    expect(edited.social_insurance).toBeNull();
    expect(edited.commercial_insurance).toBeNull();
    expect(edited.contract_start).toBeNull();
    expect(edited.contract_end).toBeNull();
    expect(edited.labor_contract_start).toBeNull();
    expect(edited.labor_contract_end).toBeNull();
    expect(edited.home_address).toBeNull();
    expect(edited.current_address).toBeNull();
    expect(edited.phone).toBeNull();
    expect(edited.emergency_contact).toBeNull();
    expect(edited.emergency_phone).toBeNull();

    const triTrue = employeePayload({ ...blankValues, social_insurance: "true", commercial_insurance: "false" }, "create");
    expect(triTrue.social_insurance).toBe(true);
    expect(triTrue.commercial_insurance).toBe(false);

    const triEdit = employeePayload({ ...blankValues, social_insurance: "false", commercial_insurance: "true" }, "edit");
    expect(triEdit.social_insurance).toBe(false);
    expect(triEdit.commercial_insurance).toBe(true);
  });

  it("employeeRosterFields：未登记社保/商业险（undefined）默认值必须是空串而非 'false'，且停用部门/岗位不进选项", () => {
    const unregistered: Employee = {
      id: "emp-u",
      employeeNo: "E99",
      name: "未登记",
      employeeType: "non_workshop",
      employmentStatus: "active",
    };
    const fields = employeeRosterFields(unregistered, baseDepartments, basePositions, DEFAULT_EMPLOYEE_TYPES);
    const byName = Object.fromEntries(fields.map((f) => [f.name, f]));
    expect(byName.social_insurance.defaultValue).toBe("");
    expect(byName.commercial_insurance.defaultValue).toBe("");
    expect(byName.department_id.options?.map((o) => o.value)).toEqual(["dept-1", "dept-2"]);
    expect(byName.position_id.options?.map((o) => o.value)).toEqual(["pos-1", "pos-2"]);
  });

  it("filterEmployees：deletedAt 非空但 employmentStatus==='active' 的员工在全部状态与 active 筛选下均不泄漏，仅 deleted 可见；多词跨字段搜索；birthday 严格 === true", () => {
    const activeButDeleted: Employee = {
      id: "emp-del-active",
      employeeNo: "E88",
      name: "幽灵在职",
      employeeType: "workshop",
      employmentStatus: "active",
      deletedAt: "2026-11-01T00:00:00.000Z",
      department: { id: "dept-1", name: "生产部" },
      position: { id: "pos-1", name: "缝纫工" },
      birthdayThisMonth: true,
    };
    const bdayNull: Employee = {
      id: "emp-b-null",
      employeeNo: "E11",
      name: "生日空",
      employeeType: "workshop",
      employmentStatus: "active",
      birthdayThisMonth: null,
    };
    const bdayUndef: Employee = {
      id: "emp-b-undef",
      employeeNo: "E12",
      name: "生日未定义",
      employeeType: "workshop",
      employmentStatus: "active",
    };
    const bdayTrue: Employee = {
      id: "emp-b-true",
      employeeNo: "E13",
      name: "寿星",
      employeeType: "non_workshop",
      employmentStatus: "active",
      department: { id: "dept-2", name: "质检部" },
      position: { id: "pos-2", name: "巡检员" },
      education: "硕士",
      phone: "13799998888",
      birthdayThisMonth: true,
    };

    const all = [baseEmployees[0], activeButDeleted, bdayNull, bdayUndef, bdayTrue];
    const emptyFilter = { query: "", status: "", departmentId: "", positionId: "", employeeType: "", birthday: "" };

    expect(filterEmployees(all, emptyFilter).map((e) => e.id)).toEqual([
      "emp-1",
      "emp-b-null",
      "emp-b-undef",
      "emp-b-true",
    ]);

    expect(filterEmployees(all, { ...emptyFilter, status: "active" }).map((e) => e.id)).toEqual([
      "emp-1",
      "emp-b-null",
      "emp-b-undef",
      "emp-b-true",
    ]);

    expect(filterEmployees(all, { ...emptyFilter, status: "deleted" }).map((e) => e.id)).toEqual(["emp-del-active"]);
    expect(filterEmployees(all, { ...emptyFilter, query: "质检 巡检 硕士 9999" }).map((e) => e.id)).toEqual(["emp-b-true"]);
    expect(filterEmployees(all, { ...emptyFilter, birthday: "this_month" }).map((e) => e.id)).toEqual(["emp-b-true"]);
  });
});

describe("对抗测试 2 · 页面深层交互与嵌套弹窗状态保持", () => {
  it("登记考勤 -> 点新建员工（returnTo）-> 创建成功后返回考勤弹窗，已填日期/时间/备注保留且新员工自动选中", async () => {
    const newEmp: Employee = {
      id: "emp-new-1",
      employeeNo: "EMP-20260501-01",
      name: "新入职小王",
      employeeType: "workshop",
      employmentStatus: "active",
      department: { id: "dept-1", name: "生产部" },
      position: { id: "pos-1", name: "缝纫工" },
    };
    let currentEmployees = [...baseEmployees];

    const calls = await openHr(
      { employees: currentEmployees, departments: baseDepartments, positions: basePositions },
      (url, call) => {
        if (url === EP.employees && call.method === "GET") return apiOk(currentEmployees);
        if (url === "/api/v1/production/employees" && call.method === "POST") {
          currentEmployees = [...currentEmployees, newEmp];
          return apiOk(newEmp);
        }
        if (url === "/api/v1/hr/attendance-records" && call.method === "POST") {
          return apiOk({ id: "att-new" });
        }
        return undefined;
      },
    );

    await userEvent.click(screen.getByRole("button", { name: "登记考勤" }));
    const dialog = await screen.findByTestId("action-dialog");
    expect(within(dialog).getByRole("heading", { name: "登记考勤" })).toBeVisible();

    const dateInput = screen.getByTestId("action-field-attendance_date") as HTMLInputElement;
    await userEvent.clear(dateInput);
    await userEvent.type(dateInput, "2026-05-01");
    await userEvent.type(screen.getByTestId("action-field-remark"), "五一加班考勤备注");

    await userEvent.click(within(dialog).getByRole("button", { name: "新增类目" }));
    expect(await screen.findByRole("heading", { name: "新建员工" })).toBeVisible();

    const empRemarkField = screen.getByTestId("action-field-remark") as HTMLTextAreaElement;
    // 对抗断言 A：新建员工表单的「备注」不应被父弹窗「登记考勤」的同名字段「备注」污染
    const leakedRemarkIntoNewEmployee = empRemarkField.value;

    await userEvent.type(screen.getByTestId("action-field-name"), "新入职小王");
    await userEvent.click(screen.getByTestId("action-field-department_id"));
    await userEvent.click(await screen.findByRole("option", { name: "D01 / 生产部" }));
    await userEvent.click(screen.getByTestId("action-field-position_id"));
    await userEvent.click(await screen.findByRole("option", { name: "P01 / 缝纫工" }));

    await userEvent.click(screen.getByTestId("action-dialog-submit"));

    expect(await screen.findByRole("heading", { name: "登记考勤" })).toBeVisible();
    expect((screen.getByTestId("action-field-attendance_date") as HTMLInputElement).value).toBe("2026-05-01");
    expect((screen.getByTestId("action-field-remark") as HTMLTextAreaElement).value).toBe("五一加班考勤备注");
    expect(screen.getByTestId("action-field-employee_id")).toHaveTextContent("EMP-20260501-01 / 新入职小王");

    await userEvent.click(screen.getByTestId("action-dialog-submit"));
    await waitFor(() => expect(callsTo(calls, "/api/v1/hr/attendance-records").filter((c) => c.method === "POST")).toHaveLength(1));
    const attPost = callsTo(calls, "/api/v1/hr/attendance-records").find((c) => c.method === "POST")!;
    expect(parseJson(attPost.body)).toEqual({
      employee_id: "emp-new-1",
      attendance_date: "2026-05-01",
      work_start_time: "09:00",
      work_end_time: "18:00",
      attendance_type: "出勤",
      remark: "五一加班考勤备注",
    });

    const empPost = parseJson(callsTo(calls, "/api/v1/production/employees").find((c) => c.method === "POST")!.body);
    expect({ leakedRemarkIntoNewEmployee, sentEmployeeRemark: empPost.remark }).toEqual({
      leakedRemarkIntoNewEmployee: "",
      sentEmployeeRemark: undefined,
    });
  });

  it("逻辑删除员工选择器隔离：EmployeeDeleteDialog 承诺已删除员工「从员工列表和所有选择器里消失」，登记考勤/绩效下拉不得列出 deletedAt 非空的员工", async () => {
    const deletedEmp: Employee = {
      id: "emp-deleted-9",
      employeeNo: "E09",
      name: "已删赵六",
      employeeType: "workshop",
      employmentStatus: "active",
      deletedAt: "2026-10-01T00:00:00.000Z",
    };
    await openHr({
      employees: [...baseEmployees, deletedEmp],
      departments: baseDepartments,
      positions: basePositions,
    });

    await userEvent.click(screen.getByRole("button", { name: "登记考勤" }));
    await screen.findByRole("heading", { name: "登记考勤" });
    await userEvent.click(screen.getByTestId("action-field-employee_id"));

    expect(await screen.findByRole("option", { name: "E01 / 张三" })).toBeVisible();
    expect(screen.queryByRole("option", { name: "E09 / 已删赵六" })).toBeNull();
  });

  it("三层嵌套极限回填：登记绩效 -> 新建员工 -> 新建部门 -> 返回新建员工 -> 返回登记绩效", async () => {
    const newDept: OrganizationItem = { id: "dept-nested", code: "D77", name: "样品组", isActive: true };
    const newEmp: Employee = {
      id: "emp-nested",
      employeeNo: "E77",
      name: "三层回填员",
      employeeType: "workshop",
      employmentStatus: "active",
      department: { id: "dept-nested", name: "样品组" },
      position: { id: "pos-1", name: "缝纫工" },
    };

    const calls = await openHr(
      { employees: baseEmployees, departments: baseDepartments, positions: basePositions },
      (url, call) => {
        if (url === "/api/v1/production/departments" && call.method === "POST") return apiOk(newDept);
        if (url === "/api/v1/production/employees" && call.method === "POST") return apiOk(newEmp);
        if (url === "/api/v1/hr/performance-records" && call.method === "POST") return apiOk({ id: "perf-nested" });
        return undefined;
      },
    );

    await userEvent.click(screen.getByRole("button", { name: "登记绩效" }));
    await screen.findByRole("heading", { name: "登记绩效" });
    await userEvent.type(screen.getByTestId("action-field-period_start"), "2026-04-01");
    await userEvent.type(screen.getByTestId("action-field-period_end"), "2026-04-30");
    const scoreInput = screen.getByTestId("action-field-score");
    await userEvent.clear(scoreInput);
    await userEvent.type(scoreInput, "99");

    // 第 1 层 -> 第 2 层（新建员工）
    await userEvent.click(within(screen.getByTestId("action-dialog")).getByRole("button", { name: "新增类目" }));
    await screen.findByRole("heading", { name: "新建员工" });
    await userEvent.type(screen.getByTestId("action-field-name"), "三层回填员");

    // 第 2 层 -> 第 3 层（新建部门）
    const empAddBtns = within(screen.getByTestId("action-dialog")).getAllByRole("button", { name: "新增类目" });
    await userEvent.click(empAddBtns[0]);
    await screen.findByRole("heading", { name: "新建部门" });
    await userEvent.type(screen.getByTestId("action-field-code"), "D77");
    await userEvent.type(screen.getByTestId("action-field-name"), "样品组");
    await userEvent.click(screen.getByTestId("action-dialog-submit"));

    // 第 3 层 -> 回到第 2 层（新建员工）：姓名与新部门都在，且 returnTo 闭包不能丢！
    await screen.findByRole("heading", { name: "新建员工" });
    expect((screen.getByTestId("action-field-name") as HTMLInputElement).value).toBe("三层回填员");
    expect(screen.getByTestId("action-field-department_id")).toHaveTextContent("D77 / 样品组");
    await userEvent.click(screen.getByTestId("action-field-position_id"));
    await userEvent.click(await screen.findByRole("option", { name: "P01 / 缝纫工" }));
    await userEvent.click(screen.getByTestId("action-dialog-submit"));

    // 第 2 层 -> 回到第 1 层（登记绩效）：周期、评分全部保留，且新员工自动选中！
    await screen.findByRole("heading", { name: "登记绩效" });
    expect((screen.getByTestId("action-field-period_start") as HTMLInputElement).value).toBe("2026-04-01");
    expect((screen.getByTestId("action-field-period_end") as HTMLInputElement).value).toBe("2026-04-30");
    expect((screen.getByTestId("action-field-score") as HTMLInputElement).value).toBe("99");
    expect(screen.getByTestId("action-field-employee_id")).toHaveTextContent("E77 / 三层回填员");

    await userEvent.click(screen.getByTestId("action-dialog-submit"));
    await waitFor(() => expect(callsTo(calls, "/api/v1/hr/performance-records").filter((c) => c.method === "POST")).toHaveLength(1));
    const perfPost = callsTo(calls, "/api/v1/hr/performance-records").find((c) => c.method === "POST")!;
    expect(parseJson(perfPost.body)).toEqual({
      employee_id: "emp-nested",
      period_start: "2026-04-01",
      period_end: "2026-04-30",
      score: "99",
      grade: "A",
    });
  });

  it("新建员工 -> 已填姓名与身份证自动推导 -> 连续点新建部门与新建岗位 -> 返回员工弹窗保留全部已填字段且新部门/岗位自动选中", async () => {
    const newDept: OrganizationItem = { id: "dept-new", code: "D88", name: "研发部", isActive: true };
    const newPos: OrganizationItem = { id: "pos-new", code: "P88", name: "制版师", departmentId: "dept-new", isActive: true };

    const calls = await openHr(
      { employees: baseEmployees, departments: baseDepartments, positions: basePositions },
      (url, call) => {
        if (url === "/api/v1/production/departments" && call.method === "POST") return apiOk(newDept);
        if (url === "/api/v1/production/positions" && call.method === "POST") return apiOk(newPos);
        if (url === "/api/v1/production/employees" && call.method === "POST") {
          return apiOk({ id: "emp-88", employeeNo: "E88", name: "周七", employeeType: "workshop", employmentStatus: "active" });
        }
        return undefined;
      },
    );

    await userEvent.click(screen.getByRole("button", { name: "新建员工" }));
    const empDialog = await screen.findByTestId("action-dialog");

    await userEvent.type(screen.getByTestId("action-field-name"), "周七");
    await userEvent.type(screen.getByTestId("action-field-id_card_no"), "350430198405208106");
    expect((screen.getByTestId("action-field-birth_date") as HTMLInputElement).value).toBe("1984-05-20");
    expect(screen.getByTestId("action-field-gender")).toHaveTextContent("女");
    expect((screen.getByTestId("action-field-home_address") as HTMLInputElement).value).toBe("福建省三明市建宁县 ");
    await userEvent.type(screen.getByTestId("action-field-home_address"), "复兴路9号");

    const addButtons = within(empDialog).getAllByRole("button", { name: "新增类目" });
    await userEvent.click(addButtons[0]);

    expect(await screen.findByRole("heading", { name: "新建部门" })).toBeVisible();
    await userEvent.type(screen.getByTestId("action-field-code"), "D88");
    await userEvent.type(screen.getByTestId("action-field-name"), "研发部");
    await userEvent.click(screen.getByTestId("action-dialog-submit"));

    const returnedDialog1 = await screen.findByTestId("action-dialog");
    expect(within(returnedDialog1).getByRole("heading", { name: "新建员工" })).toBeVisible();
    expect((screen.getByTestId("action-field-name") as HTMLInputElement).value).toBe("周七");
    expect((screen.getByTestId("action-field-id_card_no") as HTMLInputElement).value).toBe("350430198405208106");
    expect((screen.getByTestId("action-field-birth_date") as HTMLInputElement).value).toBe("1984-05-20");
    expect(screen.getByTestId("action-field-gender")).toHaveTextContent("女");
    expect((screen.getByTestId("action-field-home_address") as HTMLInputElement).value).toBe("福建省三明市建宁县 复兴路9号");
    expect(screen.getByTestId("action-field-department_id")).toHaveTextContent("D88 / 研发部");

    const addButtons2 = within(returnedDialog1).getAllByRole("button", { name: "新增类目" });
    await userEvent.click(addButtons2[1]);

    expect(await screen.findByRole("heading", { name: "新建岗位" })).toBeVisible();
    await userEvent.click(screen.getByTestId("action-field-department_id"));
    await userEvent.click(await screen.findByRole("option", { name: "D88 / 研发部" }));
    await userEvent.type(screen.getByTestId("action-field-code"), "P88");
    await userEvent.type(screen.getByTestId("action-field-name"), "制版师");
    await userEvent.click(screen.getByTestId("action-dialog-submit"));

    const returnedDialog2 = await screen.findByTestId("action-dialog");
    expect(within(returnedDialog2).getByRole("heading", { name: "新建员工" })).toBeVisible();
    expect((screen.getByTestId("action-field-name") as HTMLInputElement).value).toBe("周七");
    expect((screen.getByTestId("action-field-id_card_no") as HTMLInputElement).value).toBe("350430198405208106");
    expect((screen.getByTestId("action-field-home_address") as HTMLInputElement).value).toBe("福建省三明市建宁县 复兴路9号");
    expect(screen.getByTestId("action-field-department_id")).toHaveTextContent("D88 / 研发部");
    expect(screen.getByTestId("action-field-position_id")).toHaveTextContent("P88 / 制版师");

    await userEvent.click(screen.getByTestId("action-dialog-submit"));
    await waitFor(() => expect(callsTo(calls, "/api/v1/production/employees").filter((c) => c.method === "POST")).toHaveLength(1));
    const empPost = callsTo(calls, "/api/v1/production/employees").find((c) => c.method === "POST")!;
    expect(parseJson(empPost.body)).toMatchObject({
      name: "周七",
      department_id: "dept-new",
      position_id: "pos-new",
      employee_type: "workshop",
      birth_date: "1984-05-20",
      gender: "女",
      id_card_no: "350430198405208106",
      home_address: "福建省三明市建宁县 复兴路9号",
    });
  });

  it("编辑员工清空可选字段发 null 而入职/离职日期清空不发 null，办理离职走 PATCH /leave，点员工类型新增类目提示固定枚举", async () => {
    const calls = await openHr(
      { employees: baseEmployees, departments: baseDepartments, positions: basePositions },
      (url, call) => {
        if (url === "/api/v1/production/employees/emp-1" && call.method === "PATCH") return apiOk(baseEmployees[0]);
        if (url === "/api/v1/production/employees/emp-1/leave" && call.method === "PATCH") return apiOk(baseEmployees[0]);
        return undefined;
      },
    );

    const row = panel("员工目录").getAllByTestId("data-table-row")[0];
    await userEvent.click(within(row).getByRole("button", { name: "编辑" }));
    const editDialog = await screen.findByTestId("action-dialog");

    // 点「员工类型」旁的「新增类目」 -> 提示固定为车间和非车间
    const addBtns = within(editDialog).getAllByRole("button", { name: "新增类目" });
    await userEvent.click(addBtns[2]);
    expect(screen.getByTestId("error-state")).toHaveTextContent("员工类型已固定为车间和非车间");

    // 清空入职日期、出生日期、手机号、备注
    await userEvent.clear(screen.getByTestId("action-field-hired_on"));
    await userEvent.clear(screen.getByTestId("action-field-birth_date"));
    await userEvent.clear(screen.getByTestId("action-field-phone"));
    await userEvent.clear(screen.getByTestId("action-field-remark"));
    await userEvent.click(screen.getByTestId("action-dialog-submit"));

    await waitFor(() => expect(callsTo(calls, "/api/v1/production/employees/emp-1").filter((c) => c.method === "PATCH")).toHaveLength(1));
    const patchBody = parseJson(callsTo(calls, "/api/v1/production/employees/emp-1").find((c) => c.method === "PATCH")!.body);
    // hired_on 与 left_on 留空是 undefined（JSON 序列化后键不存在，绝不能是 null！）
    expect("hired_on" in patchBody).toBe(false);
    expect("left_on" in patchBody).toBe(false);
    // 其余清空字段在 PATCH 中显式为 null
    expect(patchBody.birth_date).toBeNull();
    expect(patchBody.phone).toBeNull();
    expect(patchBody.remark).toBeNull();
    expect(patchBody.social_insurance).toBe(true);
    expect(patchBody.commercial_insurance).toBe(false);

    // 办理离职
    const refreshedRow = panel("员工目录").getAllByTestId("data-table-row")[0];
    await userEvent.click(within(refreshedRow).getByRole("button", { name: "离职" }));
    await screen.findByRole("heading", { name: "办理离职" });
    const leftInput = screen.getByTestId("action-field-left_on") as HTMLInputElement;
    await userEvent.clear(leftInput);
    await userEvent.type(leftInput, "2026-09-30");
    await userEvent.click(screen.getByTestId("action-dialog-submit"));

    await waitFor(() => expect(callsTo(calls, "/api/v1/production/employees/emp-1/leave")).toHaveLength(1));
    expect(parseJson(callsTo(calls, "/api/v1/production/employees/emp-1/leave")[0].body)).toEqual({
      left_on: "2026-09-30",
    });
  });

  it("批量导入 .xlsx 返回部分成功 + 错误行明细表 + autoNumbered + inferredEmployeeTypes + ignoredColumns + hints 时完整渲染并触发重拉；0 行成功时不重拉", async () => {
    let importResponse: Record<string, unknown> = {
      imported: 2,
      total: 3,
      successCount: 2,
      errorCount: 1,
      autoNumbered: 1,
      inferredEmployeeTypes: 1,
      ignoredColumns: ["身高", "鞋码"],
      hints: ["已自动识别第 2 行为表头，忽略末尾 1 行说明批注"],
      errors: [
        { row: 4, field: "身份证号码", reason: "第 18 位校验码不合法，请核对原件" },
      ],
    };

    const calls = await openHr(
      { employees: baseEmployees, departments: baseDepartments, positions: basePositions },
      (url, call) => {
        if (url === "/api/v1/production/employees/import" && call.method === "POST") {
          return apiOk(importResponse);
        }
        return undefined;
      },
    );

    const initialLoads = callsTo(calls, EP.employees).length;

    await userEvent.click(screen.getByRole("button", { name: "批量导入员工" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("批量导入员工")).toBeVisible();

    const fileInput = dialog.querySelector('input[type="file"]') as HTMLInputElement;
    const xlsxFile = new File(["dummy-xlsx"], "roster.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    await userEvent.upload(fileInput, xlsxFile);

    expect(await within(dialog).findByText("共 3 行：成功 2 行 / 错误 1 行")).toBeVisible();
    expect(within(dialog).getByText("其中 1 行工号由系统自动生成")).toBeVisible();
    expect(within(dialog).getByText("其中 1 行的员工类型按所属部门已有员工推断，请复核")).toBeVisible();
    expect(within(dialog).getByText("已自动识别第 2 行为表头，忽略末尾 1 行说明批注")).toBeVisible();
    expect(within(dialog).getByText("以下列不属于员工口径，已忽略：身高、鞋码")).toBeVisible();

    const errorRows = within(dialog).getAllByTestId("data-table-row");
    expect(errorRows).toHaveLength(1);
    const errorCells = within(errorRows[0]).getAllByRole("cell");
    expect(errorCells[0]).toHaveTextContent("4");
    expect(errorCells[0]).toHaveAttribute("title", "4");
    expect(errorCells[1]).toHaveTextContent("身份证号码");
    expect(errorCells[1]).toHaveAttribute("title", "身份证号码");
    expect(errorCells[2]).toHaveTextContent("第 18 位校验码不合法，请核对原件");
    expect(errorCells[2]).toHaveClass("cell-ellipsis");
    expect(errorCells[2]).toHaveAttribute("title", "第 18 位校验码不合法，请核对原件");

    await waitFor(() => expect(callsTo(calls, EP.employees).length).toBe(initialLoads + 1));
    expect(screen.getByRole("status", { hidden: true })).toHaveTextContent("成功导入 2 行，1 行未导入");

    // 再次上传一份 0 成功行文件：因为 FileInput 在 onChange 里清空了 value，同一文件名也可再次触发，且 imported=0 不重拉
    const loadsAfterFirstImport = callsTo(calls, EP.employees).length;
    importResponse = {
      imported: 0,
      total: 1,
      successCount: 0,
      errorCount: 1,
      errors: [{ row: 2, field: "姓名", reason: "姓名不能为空" }],
    };
    await userEvent.upload(fileInput, xlsxFile);
    expect(await within(dialog).findByText("共 1 行：成功 0 行 / 错误 1 行")).toBeVisible();
    expect(within(dialog).getByText("姓名不能为空")).toBeVisible();
    expect(callsTo(calls, EP.employees).length).toBe(loadsAfterFirstImport);
  });

  it("跨面板隔离与 accessorFn title/ellipsis：员工目录筛选到空态时，考勤与绩效表仍能把 employeeId 翻译成员工姓名且具备 hover title", async () => {
    await openHr({
      employees: baseEmployees,
      departments: baseDepartments,
      positions: basePositions,
      attendance: [
        { id: "att-1", employeeId: "emp-1", attendanceDate: "2026-02-10T00:00:00.000Z", attendanceType: "出勤", workStartTime: "09:00", workEndTime: "18:00" },
      ],
    });

    const empRow = panel("员工目录").getAllByTestId("data-table-row")[0];
    const empCells = within(empRow).getAllByRole("cell");
    expect(empCells[2]).toHaveClass("cell-ellipsis");
    expect(empCells[2]).toHaveAttribute("title", "生产部 / 缝纫工");
    const actionCell = empCells[empCells.length - 1];
    expect(actionCell).not.toHaveClass("cell-ellipsis");
    expect(actionCell).not.toHaveAttribute("title");

    await userEvent.type(screen.getByPlaceholderText("搜索工号或姓名"), "绝不存在的词");
    await waitFor(() => expect(panel("员工目录").queryAllByTestId("data-table-row")).toHaveLength(0));

    const attRow = panel("考勤与绩效").getAllByTestId("data-table-row")[0];
    const attCells = within(attRow).getAllByRole("cell");
    expect(attCells[1]).toHaveTextContent("张三");
    expect(attCells[1]).toHaveClass("cell-ellipsis");
    expect(attCells[1]).toHaveAttribute("title", "张三");
  });

  it("导出员工名单：正确透传当前筛选条件到 export.xlsx 查询参数", async () => {
    Object.assign(URL, {
      createObjectURL: vi.fn(() => "blob:mock-xlsx"),
      revokeObjectURL: vi.fn(),
    });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

    try {
      const calls = await openHr(
        { employees: baseEmployees, departments: baseDepartments, positions: basePositions },
        (url) => {
          if (url.startsWith("/api/v1/production/employees/export.xlsx?")) {
            return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
              status: 200,
              headers: {
                "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              },
            });
          }
          return undefined;
        },
      );

      await userEvent.type(screen.getByPlaceholderText("搜索工号或姓名"), "  张三  ");
      const combos = screen.getAllByRole("combobox");
      await userEvent.click(combos[0]);
      await userEvent.click(await screen.findByRole("option", { name: "在职" }));

      await userEvent.click(screen.getByRole("button", { name: "导出员工名单" }));

      await waitFor(() =>
        expect(calls.some((c) => c.url.startsWith("/api/v1/production/employees/export.xlsx?"))).toBe(true),
      );
      const exportCall = calls.find((c) => c.url.startsWith("/api/v1/production/employees/export.xlsx?"))!;
      const parsed = new URL(exportCall.url, "http://localhost");
      expect(parsed.searchParams.get("query")).toBe("张三");
      expect(parsed.searchParams.get("employment_status")).toBe("active");
      await waitFor(() => {
        expect(
          screen.getAllByRole("status").some((el) => el.textContent?.includes("员工名单已导出")),
        ).toBe(true);
      });
    } finally {
      Reflect.deleteProperty(URL, "createObjectURL");
      Reflect.deleteProperty(URL, "revokeObjectURL");
      clickSpy.mockRestore();
    }
  });
});
