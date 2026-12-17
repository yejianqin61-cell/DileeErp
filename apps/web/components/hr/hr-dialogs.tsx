"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { DataTable } from "../data/data-table";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import { FileInput } from "../ui/file-input";
import {
  HR_COLUMN_WIDTH,
  type Employee,
  type EmployeeImportError,
  type EmployeeImportResult,
} from "../../lib/hr-roster";

const IMPORT_ERROR_COLUMNS: ColumnDef<EmployeeImportError>[] = [
  { accessorKey: "row", header: "行号", meta: { width: HR_COLUMN_WIDTH.errorRowNo } },
  { accessorKey: "field", header: "字段", meta: { width: HR_COLUMN_WIDTH.errorField } },
  { accessorKey: "reason", header: "原因", meta: { width: HR_COLUMN_WIDTH.errorReason } },
];

type EmployeeImportDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  importResult: EmployeeImportResult | null;
  onSelectFile: (file: File | undefined) => void;
};

export function EmployeeImportDialog({
  open,
  onOpenChange,
  importResult,
  onSelectFile,
}: EmployeeImportDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="hr-import-dialog">
        <DialogHeader>
          <DialogTitle>批量导入员工</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <p>
            请使用模板填写员工信息。系统按表头名识别列（列顺序可以调整），先逐行校验格式，通过校验的行会直接导入，出错的行在下方逐条列出，不会因为个别错误整批丢弃。工号留空时按 EMP-当天日期-序号 自动生成。手动维护的花名册（首行是标题、末尾有说明批注）也能直接上传。
          </p>
          <FileInput
            accept=".xlsx"
            onChange={(event) => {
              onSelectFile(event.target.files?.[0]);
              event.currentTarget.value = "";
            }}
          />
          {importResult && (
            <div className="panel-body">
              <p>
                共 {importResult.total} 行：成功 {importResult.successCount} 行 / 错误 {importResult.errorCount} 行
              </p>
              {Boolean(importResult.autoNumbered) && (
                <p>其中 {importResult.autoNumbered} 行工号由系统自动生成</p>
              )}
              {Boolean(importResult.inferredEmployeeTypes) && (
                <p>其中 {importResult.inferredEmployeeTypes} 行的员工类型按所属部门已有员工推断，请复核</p>
              )}
              {(importResult.hints ?? []).map((hint) => (
                <p key={hint} className="panel-note">
                  {hint}
                </p>
              ))}
              {Boolean(importResult.ignoredColumns?.length) && (
                <p>以下列不属于员工口径，已忽略：{importResult.ignoredColumns?.join("、")}</p>
              )}
              {importResult.errors.length > 0 && (
                <DataTable
                  columns={IMPORT_ERROR_COLUMNS}
                  data={importResult.errors}
                  empty={null}
                />
              )}
            </div>
          )}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

type EmployeeDeleteDialogProps = {
  target: Employee | null;
  onCancel: () => void;
  onConfirm: (employee: Employee) => void;
};

export function EmployeeDeleteDialog({
  target,
  onCancel,
  onConfirm,
}: EmployeeDeleteDialogProps) {
  return (
    <Dialog
      open={Boolean(target)}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogContent className="hr-delete-dialog">
        <DialogHeader>
          <DialogTitle>删除员工</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription>
            确认把「{target?.employeeNo} {target?.name}
            」从员工列表移除？这是逻辑删除：他会从员工列表和所有选择器里消失，但历史生产日报、考勤、绩效和工资台账全部保留；在「已删除」筛选里点「恢复」即可还原。
          </DialogDescription>
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" onClick={onCancel}>
            取消
          </Button>
          <Button
            variant="destructive"
            onClick={() => {
              if (target) onConfirm(target);
            }}
          >
            确认删除
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
