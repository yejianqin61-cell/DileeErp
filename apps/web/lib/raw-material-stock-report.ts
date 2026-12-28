/**
 * 物料库存情况明细表的前端门面：列定义、行组装、筛选、导出路径与文件名统一来自 @dilee/shared，
 * 保证页面、接口与导出口径只维护一份。
 */
export {
  RAW_MATERIAL_STOCK_REPORT_CALIBER_NOTE,
  RAW_MATERIAL_STOCK_REPORT_COLUMNS,
  RAW_MATERIAL_STOCK_REPORT_DATA_PATH,
  RAW_MATERIAL_STOCK_REPORT_EXPORT_PATH,
  RAW_MATERIAL_STOCK_REPORT_SHEET_NAME,
  RAW_MATERIAL_STOCK_REPORT_TITLE,
  buildRawMaterialStockReportRows,
  filterRawMaterialStockReportRows,
  formatRawMaterialStockQuantity,
  rawMaterialStockReportDataUrl,
  rawMaterialStockReportExportUrl,
  rawMaterialStockReportFileName,
  rawMaterialStockReportFilterSummary,
  rawMaterialStockReportInfoText,
  rawMaterialStockReportMatches,
  rawMaterialStockReportQueryString,
  type RawMaterialStockReportBalance,
  type RawMaterialStockReportColumn,
  type RawMaterialStockReportFilter,
  type RawMaterialStockReportMaterial,
  type RawMaterialStockReportPending,
  type RawMaterialStockReportRow,
  type RawMaterialStockReportSources,
  type RawMaterialStockReportUnit,
} from "@dilee/shared";
