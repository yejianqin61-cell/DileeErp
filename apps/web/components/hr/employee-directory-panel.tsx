"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { DataTable } from "../data/data-table";
import { auditColumns } from "../data/audit-columns";
import { EmptyState } from "../feedback/states";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { SearchableSelect } from "../ui/searchable-select";
import { displayStatus } from "../../lib/display-text";
import {
  contractCell,
  HR_COLUMN_WIDTH,
  isoDate,
  type Employee,
  type EmployeeFilters,
  type EmployeeTypeItem,
  type OrganizationItem,
} from "../../lib/hr-roster";

type EmployeeDirectoryPanelProps = {
  employees: Employee[];
  departments: OrganizationItem[];
  positions: OrganizationItem[];
  employeeTypes: EmployeeTypeItem[];
  filters: EmployeeFilters;
  onFiltersChange: (patch: Partial<EmployeeFilters>) => void;
  onEdit: (employee: Employee) => void;
  onLeave: (employee: Employee) => void;
  onDeleteRequest: (employee: Employee) => void;
  onRestore: (employee: Employee) => void;
};

export function EmployeeDirectoryPanel({
  employees,
  departments,
  positions,
  employeeTypes,
  filters,
  onFiltersChange,
  onEdit,
  onLeave,
  onDeleteRequest,
  onRestore,
}: EmployeeDirectoryPanelProps) {
  const employeeColumns: ColumnDef<Employee>[] = [
    { accessorKey: "employeeNo", header: "工号", meta: { width: HR_COLUMN_WIDTH.employeeNo } },
    { accessorKey: "name", header: "姓名", meta: { width: HR_COLUMN_WIDTH.employeeName } },
    {
      id: "org",
      header: "部门/职务",
      meta: { width: HR_COLUMN_WIDTH.employeeOrg },
      accessorFn: (row) => `${row.department?.name ?? "-"} / ${row.position?.name ?? "-"}`,
    },
    { id: "gender", header: "性别", meta: { width: HR_COLUMN_WIDTH.employeeGender }, accessorFn: (row) => row.gender ?? "-" },
    {
      id: "birthDate",
      header: "出生日期",
      meta: { width: HR_COLUMN_WIDTH.employeeBirthDate },
      accessorFn: (row) => isoDate(row.birthDate) || "-",
    },
    {
      id: "age",
      header: "年龄",
      meta: { width: HR_COLUMN_WIDTH.employeeAge },
      accessorFn: (row) => (row.age === null || row.age === undefined ? "-" : String(row.age)),
    },
    { id: "education", header: "学历", meta: { width: HR_COLUMN_WIDTH.employeeEducation }, accessorFn: (row) => row.education ?? "-" },
    {
      id: "hiredOn",
      header: "入职日期",
      meta: { width: HR_COLUMN_WIDTH.employeeHiredOn },
      accessorFn: (row) => isoDate(row.hiredOn) || "-",
    },
    {
      id: "tenure",
      header: "工龄",
      meta: { width: HR_COLUMN_WIDTH.employeeTenure },
      accessorFn: (row) => (row.tenureYears === null || row.tenureYears === undefined ? "-" : String(row.tenureYears)),
    },
    { id: "phone", header: "联系方式", meta: { width: HR_COLUMN_WIDTH.employeePhone }, accessorFn: (row) => row.phone ?? "-" },
    {
      id: "contract",
      header: "合同情况",
      meta: { width: HR_COLUMN_WIDTH.employeeContract },
      accessorFn: (row) => contractCell(row.contractSituation),
    },
    { accessorKey: "employeeType", header: "类型", meta: { width: HR_COLUMN_WIDTH.employeeType } },
    {
      id: "status",
      header: "状态",
      meta: { width: HR_COLUMN_WIDTH.employeeStatus },
      accessorFn: (row) => (row.deletedAt ? "已删除" : displayStatus(row.employmentStatus)),
    },
    {
      id: "leftOn",
      header: "离职日期",
      meta: { width: HR_COLUMN_WIDTH.employeeLeftOn },
      accessorFn: (row) => isoDate(row.leftOn) || "-",
    },
    ...auditColumns<Employee>(),
    {
      id: "actions",
      header: "操作",
      meta: { width: HR_COLUMN_WIDTH.employeeActions },
      cell: ({ row }) => (
        <div className="action-row">
          {row.original.deletedAt ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => onRestore(row.original)}
            >
              恢复
            </Button>
          ) : (
            <>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => onEdit(row.original)}
              >
                编辑
              </Button>
              {row.original.employmentStatus === "active" && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => onLeave(row.original)}
                >
                  离职
                </Button>
              )}
              <Button
                size="sm"
                variant="destructive"
                onClick={() => onDeleteRequest(row.original)}
              >
                删除
              </Button>
            </>
          )}
        </div>
      ),
    },
  ];

  return (
    <section className="panel">
      <div className="panel-heading">
        <h2>员工目录</h2>
      </div>
      <div className="panel-body">
        <div className="filter-bar">
          <Input
            value={filters.query}
            onChange={(event) => onFiltersChange({ query: event.target.value })}
            placeholder="搜索工号或姓名"
          />
          <Select
            value={filters.status || "all"}
            onValueChange={(value) => onFiltersChange({ status: value === "all" ? "" : value })}
          >
            <SelectTrigger>
              <SelectValue placeholder="员工状态" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部状态</SelectItem>
              <SelectItem value="active">在职</SelectItem>
              <SelectItem value="left">离职</SelectItem>
              <SelectItem value="inactive">停用</SelectItem>
              <SelectItem value="deleted">已删除</SelectItem>
            </SelectContent>
          </Select>
          <SearchableSelect
            value={filters.departmentId || "all"}
            options={[
              { value: "all", label: "全部部门" },
              ...departments
                .filter((item) => item.isActive)
                .map((item) => ({ value: item.id, label: item.name ?? item.id })),
            ]}
            placeholder="部门"
            label="部门"
            searchPlaceholder="搜索部门名称"
            noResultsText="没有匹配的部门"
            onChange={(value) => onFiltersChange({ departmentId: value === "all" ? "" : value })}
          />
          <SearchableSelect
            value={filters.positionId || "all"}
            options={[
              { value: "all", label: "全部岗位" },
              ...positions
                .filter((item) => item.isActive)
                .map((item) => ({ value: item.id, label: item.name ?? item.id })),
            ]}
            placeholder="岗位"
            label="岗位"
            searchPlaceholder="搜索岗位名称"
            noResultsText="没有匹配的岗位"
            onChange={(value) => onFiltersChange({ positionId: value === "all" ? "" : value })}
          />
          <Select
            value={filters.employeeType || "all"}
            onValueChange={(value) => onFiltersChange({ employeeType: value === "all" ? "" : value })}
          >
            <SelectTrigger>
              <SelectValue placeholder="员工类型" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部类型</SelectItem>
              {employeeTypes.map((item) => (
                <SelectItem key={item.key} value={item.key}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select
            value={filters.birthday || "all"}
            onValueChange={(value) => onFiltersChange({ birthday: value === "all" ? "" : value })}
          >
            <SelectTrigger>
              <SelectValue placeholder="生日" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部生日</SelectItem>
              <SelectItem value="this_month">本月生日</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <DataTable
          columns={employeeColumns}
          data={employees}
          empty={<EmptyState title="暂无匹配员工" />}
        />
      </div>
    </section>
  );
}
