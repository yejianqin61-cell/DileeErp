/**
 * 跨仓库调拨的前端契约门面：仓库名称、目标仓选项、数量边界与明细摘要统一来自 @dilee/shared，
 * 与后端 warehouse-transfer.domain.ts 共用同一份实现。
 */
export {
  WAREHOUSE_TRANSFER_MAX_LINES,
  WAREHOUSE_TRANSFER_PURPOSE,
  WAREHOUSE_TRANSFER_PURPOSE_LABEL,
  WAREHOUSE_TRANSFER_SOURCE,
  WAREHOUSE_TRANSFER_SOURCE_LABEL,
  WAREHOUSE_TRANSFER_TARGET_CODES,
  WAREHOUSE_TRANSFER_TARGET_OPTIONS,
  WAREHOUSE_TRANSFER_WAREHOUSE_OPTIONS,
  isPositiveTransferQuantity,
  isTransferQuantityWithinAvailable,
  isWarehouseTransferTarget,
  transferLineSummary,
  warehouseTransferQuantityOf,
  warehouseTransferTargetLabel,
  warehouseTransferWarehouseLabel,
  type WarehouseTransferTargetOption,
} from "@dilee/shared";

/** 单张调拨单的 Excel 导出地址（完整 `/api/v1` 前缀，交给 downloadFile）。 */
export function warehouseTransferExportPath(id: string): string {
  return `/api/v1/warehouse-transfers/${encodeURIComponent(id)}/export.xlsx`;
}

/** 导出兜底文件名，与后端 Content-Disposition 保持同一口径。 */
export function warehouseTransferExportFileName(transferNo: string): string {
  return `迪礼ERP-跨仓调拨单-${transferNo || "调拨单"}.xlsx`;
}
