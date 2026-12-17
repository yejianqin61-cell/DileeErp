"use client";

import Link from "next/link";
import type { ColumnDef } from "@tanstack/react-table";
import { DataTable } from "../data/data-table";
import { LoadingState } from "../feedback/states";
import { Button } from "../ui/button";
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from "../ui/dialog";
import { FileInput } from "../ui/file-input";
import {
  PAYABLE_COLUMN_WIDTH,
  type OtherPayableImportResult,
} from "../../lib/finance-payable";

const IMPORT_ERROR_COLUMNS: ColumnDef<OtherPayableImportResult["errors"][number]>[] = [
  { accessorKey: "row", header: "行号", meta: { width: PAYABLE_COLUMN_WIDTH.importErrorRow } },
  {
    accessorKey: "field",
    header: "字段",
    meta: { width: PAYABLE_COLUMN_WIDTH.importErrorField },
    accessorFn: (row) => row.field ?? "-",
    cell: ({ row }) => row.original.field ?? "-",
  },
  { accessorKey: "reason", header: "原因", meta: { width: PAYABLE_COLUMN_WIDTH.importErrorReason } },
];

type OtherPayableImportDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  importing: boolean;
  importResult: OtherPayableImportResult | null;
  onDownloadTemplate: () => void;
  onSelectFile: (file: File | undefined) => void;
};

export function OtherPayableImportDialog({
  open,
  onOpenChange,
  importing,
  importResult,
  onDownloadTemplate,
  onSelectFile,
}: OtherPayableImportDialogProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onOpenChange(false);
      }}
    >
      <DialogContent data-testid="payable-import-dialog">
        <DialogHeader>
          <DialogTitle>批量导入其他应付</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <div className="action-row">
            <Button
              size="sm"
              variant="secondary"
              data-testid="payable-import-template"
              onClick={onDownloadTemplate}
            >
              下载模板
            </Button>
            <FileInput
              accept=".xlsx,.xls"
              data-testid="payable-import-file"
              disabled={importing}
              onChange={(event) => {
                onSelectFile(event.target.files?.[0]);
                event.currentTarget.value = "";
              }}
            />
          </div>
          {importing && <LoadingState label="正在导入" />}
          {importResult && (
            <div className="panel-body" data-testid="payable-import-result">
              <p>
                共 {importResult.total} 行：成功 {importResult.successCount} 行 / 错误{" "}
                {importResult.errorCount} 行
              </p>
              {importResult.missingColumns.length > 0 && (
                <p className="status-error">缺少必需列：{importResult.missingColumns.join("、")}</p>
              )}
              {importResult.ignoredColumns.length > 0 && (
                <p>以下列不属于其他应付口径，已忽略：{importResult.ignoredColumns.join("、")}</p>
              )}
              {importResult.ignoredTrailingRows > 0 && (
                <p>表尾 {importResult.ignoredTrailingRows} 行未识别为数据，已跳过</p>
              )}
              {importResult.createdSuppliers.length > 0 && (
                <p data-testid="payable-import-suppliers">
                  新增供应商：
                  {importResult.createdSuppliers
                    .map((item) => `${item.name}（${item.supplierCode}，${item.rows} 条）`)
                    .join("、")}
                </p>
              )}
              {importResult.hints.map((hint) => (
                <p key={hint} className="panel-note">
                  {hint}
                </p>
              ))}
              {importResult.errors.length > 0 && (
                <DataTable columns={IMPORT_ERROR_COLUMNS} data={importResult.errors} empty={null} />
              )}
              {importResult.imported > 0 && (
                <div className="action-row">
                  <Button size="sm" variant="secondary" asChild>
                    <Link href="/finance/payable?tab=reconciliations">去应付对账 →</Link>
                  </Button>
                  <Button size="sm" onClick={() => onOpenChange(false)}>
                    完成
                  </Button>
                </div>
              )}
            </div>
          )}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
