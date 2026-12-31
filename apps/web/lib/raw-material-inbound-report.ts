/**
 * 原料入库单明细表的前端门面：列定义、行组装、筛选、导出路径与文件名统一来自 @dilee/shared，
 * 保证页面、接口与导出口径只维护一份。
 */
export {
  RAW_MATERIAL_INBOUND_REPORT_CALIBER_NOTE,
  RAW_MATERIAL_INBOUND_REPORT_COLUMNS,
  RAW_MATERIAL_INBOUND_REPORT_DATA_PATH,
  RAW_MATERIAL_INBOUND_REPORT_EXPORT_PATH,
  RAW_MATERIAL_INBOUND_REPORT_SHEET_NAME,
  RAW_MATERIAL_INBOUND_REPORT_TITLE,
  buildRawMaterialInboundReportRows,
  filterRawMaterialInboundReportRows,
  formatRawMaterialInboundReportQuantity,
  rawMaterialInboundReportDataUrl,
  rawMaterialInboundReportExportUrl,
  rawMaterialInboundReportFileName,
  rawMaterialInboundReportFilterSummary,
  rawMaterialInboundReportInfoText,
  rawMaterialInboundReportMatches,
  rawMaterialInboundReportQueryString,
  type RawMaterialInboundReportColumn,
  type RawMaterialInboundReportFilter,
  type RawMaterialInboundReportRow,
  type RawMaterialInboundReportSource,
} from "@dilee/shared";
