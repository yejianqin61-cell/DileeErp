"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { PageHeader } from "../../../components/layout/app-shell";
import { ActionDialog, type ActionField } from "../../../components/ui/action-dialog";
import { Button } from "../../../components/ui/button";
import { DataTable } from "../../../components/data/data-table";
import { auditColumns, type AuditRow } from "../../../components/data/audit-columns";
import { EmptyState, ErrorState, LoadingState } from "../../../components/feedback/states";
import { ApiClientError, apiGet, apiPost } from "../../../lib/api-client";
import { notifySuccess } from "../../../components/ui/toaster";

type Employee = { id: string; employeeNo: string; name: string; employmentStatus: string };
type Measurement = AuditRow & {
  id: string;
  employee_id: string;
  employee_no: string;
  worker_name: string;
  measurement_type: "piece_rate" | "time_rate" | string;
  specification_model: string;
  measurement_date: string;
  duration_hours: string;
  quantity: string;
  unit_price: string;
  amount: string;
  remark: string;
};

const today = new Date().toISOString().slice(0, 10);
const typeLabel = (value: string) => value === "time_rate" ? "计时" : "计件";
const errorText = (cause: unknown) => cause instanceof ApiClientError ? cause.message : "操作失败";

/** 表单默认值只在本页创建；ActionDialog 的字段是运行时构造的，员工选项来自接口。 */
function createFields(employees: Employee[]): ActionField[] {
  return [
    { name: "employee_id", label: "工人姓名", type: "select", required: true, placeholder: "请选择工人", options: employees.map((employee) => ({ value: employee.id, label: `${employee.employeeNo} / ${employee.name}` })) },
    { name: "measurement_type", label: "计量类型", type: "select", required: true, defaultValue: "piece_rate", options: [{ value: "piece_rate", label: "计件" }, { value: "time_rate", label: "计时" }] },
    { name: "specification_model", label: "规格型号", type: "text", placeholder: "如 50×8K / 黑色" },
    { name: "measurement_date", label: "计量日期", type: "date", required: true, defaultValue: today },
    { name: "duration_hours", label: "时长（小时）", type: "number", placeholder: "计时必填，最多 4 位小数" },
    { name: "quantity", label: "数量", type: "number", placeholder: "计件必填，最多 4 位小数" },
    { name: "unit_price", label: "单价", type: "number", required: true, placeholder: "元 / 件 或 元 / 小时" },
    { name: "remark", label: "备注", type: "textarea", placeholder: "无法关联订单的原因、工序说明等" },
  ];
}

export default function ProductionMeasurementsPage() {
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [measurements, setMeasurements] = useState<Measurement[]>([]);
  const [dialog, setDialog] = useState<{ fields: ActionField[]; submit: (values: Record<string, string>) => Promise<void> } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  async function load() {
    setLoading(true);
    setError("");
    try {
      const [employeeResult, measurementResult] = await Promise.all([
        apiGet<Employee[]>("/production/employees"),
        apiGet<Measurement[]>("/production/measurements?page=1&page_size=1000"),
      ]);
      setEmployees(employeeResult.data.filter((employee) => employee.employmentStatus === "active"));
      setMeasurements(measurementResult.data);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);

  function openCreate() {
    setDialog({
      fields: createFields(employees),
      submit: async (values) => {
        const type = values.measurement_type;
        if (type === "piece_rate" && !(Number(values.quantity) > 0)) throw new Error("计件计量必须填写大于 0 的数量");
        if (type === "time_rate" && !(Number(values.duration_hours) > 0)) throw new Error("计时计量必须填写大于 0 的时长（小时）");
        if (!values.unit_price?.trim()) throw new Error("请填写单价");
        try {
          await apiPost("/production/measurements", {
            employee_id: values.employee_id,
            measurement_type: type,
            specification_model: values.specification_model?.trim() ?? "",
            measurement_date: values.measurement_date,
            duration_hours: values.duration_hours?.trim() ?? "",
            quantity: values.quantity?.trim() ?? "",
            unit_price: values.unit_price,
            remark: values.remark?.trim() ?? "",
          });
          notifySuccess("生产计量已登记");
          setDialog(null);
          await load();
        } catch (cause) {
          throw cause instanceof Error ? cause : new Error("登记失败");
        }
      },
    });
  }

  const columns = [
    { accessorKey: "measurement_date", header: "计量日期" },
    { accessorKey: "worker_name", header: "工人姓名" },
    { accessorKey: "measurement_type", header: "计量类型", cell: ({ row }: { row: { original: Measurement } }) => typeLabel(row.original.measurement_type) },
    { accessorKey: "specification_model", header: "规格型号" },
    { accessorKey: "duration_hours", header: "时长（小时）" },
    { accessorKey: "quantity", header: "数量" },
    { accessorKey: "unit_price", header: "单价" },
    { accessorKey: "amount", header: "金额" },
    { accessorKey: "remark", header: "备注" },
    // 全站统一的操作人两列（创建人 / 最后修改人，见 components/data/audit-columns.tsx）：
    // 这张表登记的是工人计量数据，出了差错要能追到是谁录的、谁改的。
    ...auditColumns<Measurement>(),
  ];

  return <div className="page-root" data-testid="page-production-measurements">
    <PageHeader title="生产计量" description="登记无法关联到具体订单的工人生产工序计量数据">
      <Button asChild variant="secondary"><Link href="/production">返回生产</Link></Button>
      <Button onClick={openCreate} disabled={loading} data-testid="production-measurement-create">新建生产计量</Button>
    </PageHeader>
    <ActionDialog open={Boolean(dialog)} onOpenChange={(open) => { if (!open) setDialog(null); }} title="新建生产计量" fields={dialog?.fields ?? []} submitLabel="登记" onSubmit={(values) => dialog?.submit(values)} />
    {error ? <section className="panel"><ErrorState message={error} onRetry={() => void load()} /></section> : loading ? <LoadingState /> : <section className="panel">
      <div className="panel-heading"><h2>未关联订单的生产计量</h2><span className="panel-note">共 {measurements.length} 条</span></div>
      <div className="panel-body">
        <DataTable columns={columns} data={measurements} empty={<EmptyState title="暂无生产计量登记" description="点击右上角「新建生产计量」登记无法归属到具体订单的工人计量。" />} />
      </div>
    </section>}
  </div>;
}
