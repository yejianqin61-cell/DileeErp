// T-0035：生产计量登记页的行为测试（真实渲染 + 真实点击 + 断言真实请求）。
//
// 钉住的是用户能在页面上完成的事：
//   1) 生产页入口可达、新页面根节点有 page-production-measurements；
//   2) 表单字段齐全（工人姓名 / 计量类型 / 规格型号 / 时长 / 数量 / 单价 / 备注）；
//   3) 计件/计时的条件必填在前端先拦住，不发请求；
//   4) 提交 body 的字段名与后端 DTO 一致，金额由后端算；
//   5) 列表把后端枚举翻译成「计件 / 计时」，并渲染规格型号、时长、数量、单价、金额、备注。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import ProductionMeasurementsPage from "../app/production/measurements/page";
import { Toaster } from "../components/ui/toaster";
import { apiErr, apiOk, callsTo, stubApi } from "./helpers/api-stub";

vi.mock("next/navigation", () => ({
  usePathname: () => "/production/measurements",
  useSearchParams: () => new URLSearchParams(""),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
}));

const EP = {
  employees: "/api/v1/production/employees",
  measurements: "/api/v1/production/measurements?page=1&page_size=1000",
  create: "/api/v1/production/measurements",
  update: "/api/v1/production/measurements/measurement-1",
} as const;

const employee = { id: "employee-1", employeeNo: "E001", name: "张三", employmentStatus: "active" };

function stubPage(measurements: unknown[] = [], extra?: (url: string, call: { method: string }) => Response | undefined) {
  return stubApi((url, call) => {
    const injected = extra?.(url, call);
    if (injected) return injected;
    if (url.endsWith(EP.employees)) return apiOk([employee]);
    if (url === EP.measurements) return apiOk(measurements);
    if (url === EP.create && call.method === "POST") return apiOk({ id: "measurement-1" });
    return apiErr(404, "NOT_FOUND", `未打桩的请求：${url}`);
  });
}

function renderPage() {
  return render(<><ProductionMeasurementsPage /><Toaster /></>);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("生产计量登记页", () => {
  it("渲染页面根节点、空态与「新建生产计量」入口", async () => {
    stubPage();
    renderPage();

    expect(await screen.findByTestId("page-production-measurements")).toBeVisible();
    expect(screen.getByTestId("empty-state")).toHaveTextContent("暂无生产计量登记");
    expect(screen.getByTestId("production-measurement-create")).toHaveTextContent("新建生产计量");
  });

  it("表单包含需求要求的字段，计件提交 body 与后端 DTO 同名", async () => {
    const calls = stubPage();
    renderPage();
    await screen.findByTestId("page-production-measurements");

    await userEvent.click(screen.getByTestId("production-measurement-create"));
    const dialog = await screen.findByTestId("action-dialog");
    for (const label of ["工人姓名", "计量类型", "规格型号", "时长（小时）", "数量", "单价", "备注"]) {
      expect(within(dialog).getByText(label)).toBeVisible();
    }

    // 工人姓名：只有 1 个选项时 ActionDialog 用普通 Select（超过 8 个才自动带搜索）。
    await userEvent.click(screen.getByTestId("action-field-employee_id"));
    await userEvent.click(await screen.findByRole("option", { name: "E001 / 张三" }));
    await userEvent.type(screen.getByTestId("action-field-specification_model"), "50×8K / 黑色");
    await userEvent.type(screen.getByTestId("action-field-quantity"), "12.5");
    await userEvent.type(screen.getByTestId("action-field-unit_price"), "2.4");
    await userEvent.type(screen.getByTestId("action-field-remark"), "无法关联订单的返工");
    await userEvent.click(screen.getByTestId("action-dialog-submit"));

    await waitFor(() => expect(callsTo(calls, EP.create).filter((call) => call.method === "POST")).toHaveLength(1));
    const post = callsTo(calls, EP.create).find((call) => call.method === "POST")!;
    expect(JSON.parse(String(post.body))).toEqual({
      employee_id: "employee-1",
      measurement_type: "piece_rate",
      specification_model: "50×8K / 黑色",
      measurement_date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      duration_hours: "",
      quantity: "12.5",
      unit_price: "2.4",
      remark: "无法关联订单的返工",
    });
    expect(await screen.findByTestId("toast-item")).toHaveTextContent("生产计量已登记");
  });

  it("计时必须填时长：不填时页面先拦住，不发 POST", async () => {
    const calls = stubPage();
    renderPage();
    await screen.findByTestId("page-production-measurements");

    await userEvent.click(screen.getByTestId("production-measurement-create"));
    await screen.findByTestId("action-dialog");
    await userEvent.click(screen.getByTestId("action-field-employee_id"));
    await userEvent.click(await screen.findByRole("option", { name: "E001 / 张三" }));
    await userEvent.click(screen.getByTestId("action-field-measurement_type"));
    await userEvent.click(await screen.findByRole("option", { name: "计时" }));
    await userEvent.type(screen.getByTestId("action-field-unit_price"), "20");
    await userEvent.click(screen.getByTestId("action-dialog-submit"));

    expect(await screen.findByTestId("action-dialog-error")).toHaveTextContent("计时计量必须填写大于 0 的时长（小时）");
    expect(callsTo(calls, EP.create).filter((call) => call.method === "POST")).toHaveLength(0);
  });

  it("计件必须填数量：不填时页面先拦住，不发 POST", async () => {
    const calls = stubPage();
    renderPage();
    await screen.findByTestId("page-production-measurements");

    await userEvent.click(screen.getByTestId("production-measurement-create"));
    await screen.findByTestId("action-dialog");
    await userEvent.click(screen.getByTestId("action-field-employee_id"));
    await userEvent.click(await screen.findByRole("option", { name: "E001 / 张三" }));
    await userEvent.type(screen.getByTestId("action-field-unit_price"), "2");
    await userEvent.click(screen.getByTestId("action-dialog-submit"));

    expect(await screen.findByTestId("action-dialog-error")).toHaveTextContent("计件计量必须填写大于 0 的数量");
    expect(callsTo(calls, EP.create).filter((call) => call.method === "POST")).toHaveLength(0);
  });

  it("列表把计量类型翻译成中文，并展示规格型号、时长、数量、单价、金额与备注", async () => {
    stubPage([{
      id: "measurement-1",
      employee_id: "employee-1",
      employee_no: "E001",
      worker_name: "张三",
      measurement_type: "time_rate",
      specification_model: "50×8K",
      measurement_date: "2026-11-27",
      duration_hours: "1.5",
      quantity: "0",
      unit_price: "20",
      amount: "30",
      remark: "无订单返工",
    }]);
    renderPage();

    const row = (await screen.findAllByTestId("data-table-row"))[0];
    expect(row).toHaveTextContent("2026-11-27");
    expect(row).toHaveTextContent("张三");
    expect(row).toHaveTextContent("计时");
    expect(row).toHaveTextContent("50×8K");
    expect(row).toHaveTextContent("1.5");
    expect(row).toHaveTextContent("20");
    expect(row).toHaveTextContent("30");
    expect(row).toHaveTextContent("无订单返工");
    expect(row).not.toHaveTextContent("time_rate");
  });
});

describe("生产计量登记页 · 更正与删除（T-0036 追加）", () => {
  const existing = {
    id: "measurement-1",
    employee_id: "employee-1",
    employee_no: "E001",
    worker_name: "张三",
    measurement_type: "piece_rate",
    specification_model: "50×8K",
    measurement_date: "2026-11-27",
    duration_hours: "",
    quantity: "2",
    unit_price: "2",
    amount: "4",
    remark: "原备注",
  };

  it("编辑：原值预填，提交 PATCH 到单条计量并带上更正原因", async () => {
    const calls = stubPage([existing], (url, call) => {
      if (url === EP.update && call.method === "PATCH") return apiOk({ id: "measurement-1" });
      return undefined;
    });
    renderPage();

    const row = (await screen.findAllByTestId("data-table-row"))[0];
    await userEvent.click(within(row).getByTestId("production-measurement-edit-measurement-1"));
    const dialog = await screen.findByTestId("action-dialog");
    expect(within(dialog).getByText("更正生产计量")).toBeVisible();
    expect(screen.getByTestId("action-field-quantity")).toHaveValue(2);
    expect(screen.getByTestId("action-field-unit_price")).toHaveValue(2);

    await userEvent.clear(screen.getByTestId("action-field-quantity"));
    await userEvent.type(screen.getByTestId("action-field-quantity"), "5");
    await userEvent.type(screen.getByTestId("action-field-reason"), "数量录错");
    await userEvent.click(screen.getByTestId("action-dialog-submit"));

    await waitFor(() => expect(callsTo(calls, EP.update).filter((call) => call.method === "PATCH")).toHaveLength(1));
    const patch = callsTo(calls, EP.update).find((call) => call.method === "PATCH")!;
    expect(JSON.parse(String(patch.body))).toMatchObject({
      employee_id: "employee-1",
      measurement_type: "piece_rate",
      measurement_date: "2026-11-27",
      quantity: "5",
      unit_price: "2",
      reason: "数量录错",
    });
    expect(await screen.findByTestId("toast-item")).toHaveTextContent("生产计量已更正");
  });

  it("工人已停用时，编辑弹窗仍显示并保留原工人，不会因下拉里没有而丢掉归属", async () => {
    const calls = stubPage([{ ...existing, employee_id: "employee-9", employee_no: "E999", worker_name: "王五" }], (url, call) => {
      if (url === EP.update && call.method === "PATCH") return apiOk({ id: "measurement-1" });
      return undefined;
    });
    renderPage();

    const row = (await screen.findAllByTestId("data-table-row"))[0];
    await userEvent.click(within(row).getByTestId("production-measurement-edit-measurement-1"));
    await screen.findByTestId("action-dialog");
    expect(screen.getByTestId("action-field-employee_id")).toHaveTextContent("E999 / 王五（已停用）");

    await userEvent.clear(screen.getByTestId("action-field-quantity"));
    await userEvent.type(screen.getByTestId("action-field-quantity"), "3");
    await userEvent.click(screen.getByTestId("action-dialog-submit"));

    await waitFor(() => expect(callsTo(calls, EP.update).filter((call) => call.method === "PATCH")).toHaveLength(1));
    const patch = callsTo(calls, EP.update).find((call) => call.method === "PATCH")!;
    expect(JSON.parse(String(patch.body))).toMatchObject({ employee_id: "employee-9", quantity: "3" });
  });

  it("删除：确认框说明是软删除，提交 DELETE 到单条计量并可带删除原因", async () => {
    const calls = stubPage([existing], (url, call) => {
      if (url === EP.update && call.method === "DELETE") return apiOk({ id: "measurement-1" });
      return undefined;
    });
    renderPage();

    const row = (await screen.findAllByTestId("data-table-row"))[0];
    await userEvent.click(within(row).getByTestId("production-measurement-delete-measurement-1"));
    const dialog = await screen.findByTestId("action-dialog");
    expect(within(dialog).getByText(/软删除/)).toBeVisible();
    await userEvent.type(screen.getByTestId("action-field-reason"), "重复录入");
    await userEvent.click(screen.getByTestId("action-dialog-submit"));

    await waitFor(() => expect(callsTo(calls, EP.update).filter((call) => call.method === "DELETE")).toHaveLength(1));
    const del = callsTo(calls, EP.update).find((call) => call.method === "DELETE")!;
    expect(JSON.parse(String(del.body))).toEqual({ reason: "重复录入" });
    expect(await screen.findByTestId("toast-item")).toHaveTextContent("生产计量已删除");
  });
});
