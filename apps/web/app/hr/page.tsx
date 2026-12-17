"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { PageHeader } from "../../components/layout/app-shell";
import {
  ActionDialog,
  type ActionField,
} from "../../components/ui/action-dialog";
import { Button } from "../../components/ui/button";
import {
  ErrorState,
  LoadingState,
} from "../../components/feedback/states";
import {
  ApiClientError,
  apiGet,
  apiPatch,
  apiPost,
  apiRequest,
} from "../../lib/api-client";
import { deriveEmployeeFieldsFromIdCard } from "../../lib/id-card";
import { fetchCurrencyOptions } from "../../lib/currency-catalogue";
import { notifyError, notifySuccess } from "../../components/ui/toaster";
import {
  attendanceFormFields,
  DEFAULT_EMPLOYEE_TYPES,
  employeePayload,
  employeeRosterFields,
  filterEmployees,
  performanceFormFields,
  type BankRef,
  type Employee,
  type EmployeeFilters,
  type EmployeeImportResult,
  type Ledger,
  type OrganizationItem,
  type Payment,
  type RecordItem,
} from "../../lib/hr-roster";
import { EmployeeDirectoryPanel } from "../../components/hr/employee-directory-panel";
import { AttendancePerformancePanel } from "../../components/hr/attendance-performance-panel";
import {
  EmployeeDeleteDialog,
  EmployeeImportDialog,
} from "../../components/hr/hr-dialogs";

type DialogState = {
  title: string;
  fields: ActionField[];
  submit: (values: Record<string, string>) => void;
};

const messageOf = (cause: unknown, fallback: string) =>
  cause instanceof ApiClientError ? cause.message : fallback;

export default function HrPage() {
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [departments, setDepartments] = useState<OrganizationItem[]>([]);
  const [positions, setPositions] = useState<OrganizationItem[]>([]);
  const [attendance, setAttendance] = useState<RecordItem[]>([]);
  const [performance, setPerformance] = useState<RecordItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [categoryDialog, setCategoryDialog] = useState<DialogState | null>(null);
  const [filters, setFilters] = useState<EmployeeFilters>({
    query: "",
    status: "",
    departmentId: "",
    positionId: "",
    employeeType: "",
    birthday: "",
  });
  const [importOpen, setImportOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Employee | null>(null);
  const [importResult, setImportResult] = useState<EmployeeImportResult | null>(null);

  useEffect(() => {
    void fetchCurrencyOptions();
    void apiGet<BankRef[]>("/finance/banks").catch(() => undefined);
  }, []);

  async function load() {
    setLoading(true);
    setError("");
    try {
      const [e, d, po, a, p, ledgers, payments] = await Promise.all([
        apiGet<Employee[]>("/production/employees?include_deleted=true"),
        apiGet<OrganizationItem[]>("/production/departments"),
        apiGet<OrganizationItem[]>("/production/positions"),
        apiGet<RecordItem[]>("/hr/attendance-records"),
        apiGet<RecordItem[]>("/hr/performance-records"),
        apiGet<Ledger[]>("/hr/payroll-ledgers"),
        apiGet<Payment[]>("/hr/salary-payments"),
      ]);
      void ledgers;
      void payments;
      setEmployees(e.data);
      setDepartments(d.data);
      setPositions(po.data);
      setAttendance(a.data);
      setPerformance(p.data);
    } catch (cause) {
      setError(messageOf(cause, "人事数据加载失败"));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function action(path: string, body?: unknown, success = "操作已完成") {
    setError("");
    try {
      await apiPost(path, body);
      notifySuccess(success);
      await load();
    } catch (cause) {
      notifyError(messageOf(cause, "操作失败"));
    }
  }

  async function runPatch(path: string, body: unknown, success: string) {
    setError("");
    try {
      await apiPatch(path, body);
      notifySuccess(success);
      await load();
    } catch (cause) {
      notifyError(messageOf(cause, "操作失败"));
    }
  }

  async function removeEmployee(employee: Employee) {
    setError("");
    try {
      await apiRequest(`/production/employees/${employee.id}`, { method: "DELETE" });
      notifySuccess(`已移除员工「${employee.name}」，可在「已删除」里恢复`);
      await load();
    } catch (cause) {
      notifyError(messageOf(cause, "删除员工失败"));
    }
  }

  async function restoreEmployee(employee: Employee) {
    setError("");
    try {
      await apiPost(`/production/employees/${employee.id}/restore`);
      notifySuccess(`员工「${employee.name}」已恢复`);
      await load();
    } catch (cause) {
      notifyError(messageOf(cause, "恢复员工失败"));
    }
  }

  async function exportEmployees() {
    setError("");
    try {
      const params = new URLSearchParams();
      if (filters.query.trim()) params.set("query", filters.query.trim());
      if (filters.status) params.set("employment_status", filters.status);
      if (filters.departmentId) params.set("department_id", filters.departmentId);
      if (filters.positionId) params.set("position_id", filters.positionId);
      if (filters.employeeType) params.set("employee_type", filters.employeeType);
      const response = await fetch(
        `/api/v1/production/employees/export.xlsx?${params}`,
        { credentials: "include", cache: "no-store" },
      );
      if (!response.ok) throw new Error(`导出失败（HTTP ${response.status}）`);
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `迪礼ERP-员工名单-${new Date().toISOString().slice(0, 10)}.xlsx`;
      anchor.click();
      URL.revokeObjectURL(url);
      setMessage("员工名单已导出");
    } catch (cause) {
      notifyError(messageOf(cause, "员工名单导出失败"));
    }
  }

  async function downloadImportTemplate() {
    const response = await fetch("/api/v1/production/employees/import-template.xlsx", {
      credentials: "include",
      cache: "no-store",
    });
    if (!response.ok) {
      setError("模板下载失败");
      return;
    }
    const url = URL.createObjectURL(await response.blob());
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "迪礼ERP-员工导入模板.xlsx";
    anchor.click();
    URL.revokeObjectURL(url);
  }

  async function importEmployees(file: File | undefined) {
    if (!file) return;
    setError("");
    setImportResult(null);
    const form = new FormData();
    form.append("file", file);
    try {
      const response = await fetch("/api/v1/production/employees/import", {
        method: "POST",
        credentials: "include",
        body: form,
      });
      const body = await response.json();
      if (!response.ok || body.error) {
        throw new ApiClientError(
          body.error?.code ?? "IMPORT_FAILED",
          body.error?.message ?? "导入失败",
          body.error?.details ?? [],
        );
      }
      setImportResult(body.data);
      if (body.data.imported > 0) {
        setMessage(
          `成功导入 ${body.data.imported} 行${body.data.errorCount ? `，${body.data.errorCount} 行未导入` : ""}`,
        );
        await load();
      }
    } catch (cause) {
      notifyError(messageOf(cause, "员工导入失败"));
    }
  }

  const employeeOptions = useMemo(
    () =>
      employees
        .filter((item) => !item.deletedAt)
        .map((item) => ({
          value: item.id,
          label: `${item.employeeNo} / ${item.name}`,
        })),
    [employees],
  );

  function snapshotDialogFields(values?: Record<string, string>) {
    if (!values || !dialog) return;
    setDialog({
      ...dialog,
      fields: dialog.fields.map((field) => ({
        ...field,
        defaultValue: values[field.name] ?? field.defaultValue,
      })),
    });
  }

  function openDepartment(values?: Record<string, string>) {
    snapshotDialogFields(values);
    setCategoryDialog({
      title: "新建部门",
      fields: [
        { name: "code", label: "部门编码", required: true },
        { name: "name", label: "部门名称", required: true },
        { name: "remark", label: "备注", type: "textarea" },
      ],
      submit: async (v) => {
        try {
          const result = await apiPost<OrganizationItem>(
            "/production/departments",
            { ...v, remark: v.remark || undefined },
          );
          setDepartments((items) => [
            ...items.filter((item) => item.id !== result.data.id),
            result.data,
          ]);
          setDialog((current) =>
            current
              ? {
                  ...current,
                  fields: current.fields.map((field) =>
                    field.name === "department_id"
                      ? {
                          ...field,
                          defaultValue: result.data.id,
                          options: [
                            ...(field.options ?? []),
                            {
                              value: result.data.id,
                              label: `${result.data.code} / ${result.data.name}`,
                            },
                          ],
                        }
                      : field,
                  ),
                }
              : current,
          );
          setCategoryDialog(null);
          setMessage("部门已创建");
        } catch (cause) {
          notifyError(messageOf(cause, "部门创建失败"));
        }
      },
    });
  }

  function openPosition(values?: Record<string, string>) {
    snapshotDialogFields(values);
    setCategoryDialog({
      title: "新建岗位",
      fields: [
        {
          name: "department_id",
          label: "所属部门",
          type: "select",
          required: true,
          options: departments
            .filter((item) => item.isActive)
            .map((item) => ({
              value: item.id,
              label: `${item.code} / ${item.name}`,
            })),
        },
        { name: "code", label: "岗位编码", required: true },
        { name: "name", label: "岗位名称", required: true },
        { name: "remark", label: "备注", type: "textarea" },
      ],
      submit: async (v) => {
        try {
          const result = await apiPost<OrganizationItem>(
            "/production/positions",
            { ...v, remark: v.remark || undefined },
          );
          setPositions((items) => [
            ...items.filter((item) => item.id !== result.data.id),
            result.data,
          ]);
          setDialog((current) =>
            current
              ? {
                  ...current,
                  fields: current.fields.map((field) =>
                    field.name === "position_id"
                      ? {
                          ...field,
                          defaultValue: result.data.id,
                          options: [
                            ...(field.options ?? []),
                            {
                              value: result.data.id,
                              label: `${result.data.code} / ${result.data.name}`,
                            },
                          ],
                        }
                      : field,
                  ),
                }
              : current,
          );
          setCategoryDialog(null);
          setMessage("岗位已创建");
        } catch (cause) {
          notifyError(messageOf(cause, "岗位创建失败"));
        }
      },
    });
  }

  function createEmployee(returnTo?: {
    dialog: DialogState;
    values: Record<string, string>;
  }) {
    setDialog({
      title: "新建员工",
      fields: employeeRosterFields(undefined, departments, positions, DEFAULT_EMPLOYEE_TYPES),
      submit: async (v) => {
        try {
          const result = await apiPost<Employee>(
            "/production/employees",
            employeePayload(v, "create"),
          );
          setEmployees((items) => [
            ...items.filter((item) => item.id !== result.data.id),
            result.data,
          ]);
          setMessage("员工已创建");
          if (returnTo) {
            setDialog({
              ...returnTo.dialog,
              fields: returnTo.dialog.fields.map((field) =>
                field.name === "employee_id"
                  ? {
                      ...field,
                      defaultValue: result.data.id,
                      options: [
                        ...(field.options ?? []),
                        {
                          value: result.data.id,
                          label: `${result.data.employeeNo} / ${result.data.name}`,
                        },
                      ],
                    }
                  : field,
              ),
            });
          } else {
            setDialog(null);
          }
          await load();
        } catch (cause) {
          notifyError(messageOf(cause, "员工创建失败"));
        }
      },
    });
  }

  function editEmployee(employee: Employee) {
    setDialog({
      title: "编辑员工",
      fields: employeeRosterFields(employee, departments, positions, DEFAULT_EMPLOYEE_TYPES),
      submit: (v) =>
        void runPatch(
          `/production/employees/${employee.id}`,
          employeePayload(v, "edit"),
          "员工信息已更新",
        ),
    });
  }

  function leaveEmployee(employee: Employee) {
    setDialog({
      title: "办理离职",
      fields: [
        {
          name: "left_on",
          label: "离职日期",
          type: "date",
          required: true,
          defaultValue: new Date().toISOString().slice(0, 10),
        },
      ],
      submit: (v) =>
        void runPatch(
          `/production/employees/${employee.id}/leave`,
          { left_on: v.left_on },
          "员工已办理离职",
        ),
    });
  }

  function createAttendance() {
    setDialog({
      title: "登记考勤",
      fields: attendanceFormFields(employeeOptions, new Date().toISOString().slice(0, 10)),
      submit: (v) =>
        void action(
          "/hr/attendance-records",
          {
            employee_id: v.employee_id,
            attendance_date: v.attendance_date,
            work_start_time: v.work_start_time,
            work_end_time: v.work_end_time,
            attendance_type: v.attendance_type,
            remark: v.remark || undefined,
          },
          "考勤已登记",
        ),
    });
  }

  function createPerformance() {
    setDialog({
      title: "登记绩效",
      fields: performanceFormFields(employeeOptions),
      submit: (v) =>
        void action(
          "/hr/performance-records",
          {
            employee_id: v.employee_id,
            period_start: v.period_start,
            period_end: v.period_end,
            score: v.score,
            grade: v.grade,
          },
          "绩效已登记",
        ),
    });
  }

  const filteredEmployees = useMemo(
    () => filterEmployees(employees, filters),
    [employees, filters],
  );

  if (categoryDialog) {
    return (
      <ActionDialog
        open
        title={categoryDialog.title}
        fields={categoryDialog.fields}
        onOpenChange={(open) => {
          if (!open) setCategoryDialog(null);
        }}
        onSubmit={(values) => {
          void categoryDialog.submit(values);
        }}
      />
    );
  }

  if (loading) {
    return (
      <>
        <PageHeader title="人事" />
        <LoadingState />
      </>
    );
  }

  return (
    <div className="page-root" data-testid="page-hr">
      <PageHeader title="人事">
        <div className="page-actions">
          <Button onClick={() => createEmployee()}>新建员工</Button>
          <Button variant="secondary" onClick={createAttendance}>
            登记考勤
          </Button>
          <Button variant="secondary" onClick={createPerformance}>
            登记绩效
          </Button>
          <Button variant="secondary" onClick={() => void exportEmployees()}>
            导出员工名单
          </Button>
          <Button variant="secondary" onClick={() => void downloadImportTemplate()}>
            下载导入模板
          </Button>
          <Button
            variant="secondary"
            onClick={() => {
              setImportResult(null);
              setImportOpen(true);
            }}
          >
            批量导入员工
          </Button>
          <Link className="button button-secondary" href="/hr/departments">
            部门池
          </Link>
          <Link className="button button-secondary" href="/hr/positions">
            岗位池
          </Link>
        </div>
      </PageHeader>

      <EmployeeImportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        importResult={importResult}
        onSelectFile={(file) => void importEmployees(file)}
      />

      <EmployeeDeleteDialog
        target={deleteTarget}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={(target) => {
          setDeleteTarget(null);
          void removeEmployee(target);
        }}
      />

      <ActionDialog
        key={dialog?.title ?? "closed"}
        open={Boolean(dialog)}
        onOpenChange={(open) => {
          if (!open) setDialog(null);
        }}
        title={dialog?.title ?? "操作"}
        fields={dialog?.fields ?? []}
        deriveValues={(changedField, values) =>
          changedField === "id_card_no"
            ? deriveEmployeeFieldsFromIdCard(values.id_card_no, values)
            : {}
        }
        onAddCategory={(field, values) => {
          if (field.name === "department_id") openDepartment(values);
          else if (field.name === "position_id") openPosition(values);
          else if (field.name === "employee_type")
            setError("员工类型已固定为车间和非车间");
          else if (field.name === "employee_id" && dialog) {
            createEmployee({
              dialog: {
                ...dialog,
                fields: dialog.fields.map((item) => ({
                  ...item,
                  defaultValue: values[item.name] ?? item.defaultValue,
                })),
              },
              values,
            });
          } else setError("请在生产基础资料中维护");
        }}
        onSubmit={(values) => {
          dialog?.submit(values);
          setDialog(null);
        }}
      />

      {message && (
        <section className="panel panel-body status-success" role="status">
          {message}
        </section>
      )}
      {error && (
        <section className="panel">
          <ErrorState message={error} onRetry={() => void load()} />
        </section>
      )}

      <EmployeeDirectoryPanel
        employees={filteredEmployees}
        departments={departments}
        positions={positions}
        employeeTypes={DEFAULT_EMPLOYEE_TYPES}
        filters={filters}
        onFiltersChange={(patch) =>
          setFilters((current) => ({ ...current, ...patch }))
        }
        onEdit={editEmployee}
        onLeave={leaveEmployee}
        onDeleteRequest={setDeleteTarget}
        onRestore={(employee) => void restoreEmployee(employee)}
      />

      <AttendancePerformancePanel
        employees={employees}
        attendance={attendance}
        performance={performance}
      />
    </div>
  );
}
