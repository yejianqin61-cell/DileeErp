"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { DataTable } from "../data/data-table";
import { auditColumns } from "../data/audit-columns";
import { EmptyState } from "../feedback/states";
import {
  HR_COLUMN_WIDTH,
  type Employee,
  type RecordItem,
} from "../../lib/hr-roster";

type AttendancePerformancePanelProps = {
  employees: Employee[];
  attendance: RecordItem[];
  performance: RecordItem[];
};

export function AttendancePerformancePanel({
  employees,
  attendance,
  performance,
}: AttendancePerformancePanelProps) {
  const employeeName = (id: string) =>
    employees.find((item) => item.id === id)?.name ?? id;

  const recordColumns: ColumnDef<RecordItem>[] = [
    {
      id: "type",
      header: "类型",
      meta: { width: HR_COLUMN_WIDTH.recordType },
      accessorFn: (row) => (row.attendanceDate ? "考勤" : "绩效"),
    },
    {
      id: "employee",
      header: "员工",
      meta: { width: HR_COLUMN_WIDTH.recordEmployee },
      accessorFn: (row) => employeeName(row.employeeId),
    },
    {
      id: "period",
      header: "日期/周期",
      meta: { width: HR_COLUMN_WIDTH.recordPeriod },
      accessorFn: (row) =>
        row.attendanceDate
          ? `${row.attendanceDate.slice(0, 10)} ${row.workStartTime ?? "-"}-${row.workEndTime ?? "-"}`
          : `${row.periodStart?.slice(0, 10)} 至 ${row.periodEnd?.slice(0, 10)}`,
    },
    {
      id: "result",
      header: "结果",
      meta: { width: HR_COLUMN_WIDTH.recordResult },
      accessorFn: (row) =>
        row.attendanceType ?? `${row.grade ?? "-"} ${row.score ?? ""}`,
    },
    ...auditColumns<RecordItem>(),
  ];

  return (
    <section className="panel">
      <div className="panel-heading">
        <h2>考勤与绩效</h2>
      </div>
      <div className="panel-body">
        <DataTable
          columns={recordColumns}
          data={[...attendance, ...performance]}
          empty={<EmptyState title="暂无考勤或绩效记录" />}
        />
      </div>
    </section>
  );
}
