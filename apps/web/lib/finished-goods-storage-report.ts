/**
 * 成品储存情况的前端门面：列定义、接口路径、导出文件名与数量格式统一来自 @dilee/shared，
 * 保证页面、接口与导出口径只维护一份。
 */
export {
  FINISHED_GOODS_STORAGE_CALIBER_NOTE,
  FINISHED_GOODS_STORAGE_COLUMNS,
  FINISHED_GOODS_STORAGE_DATA_PATH,
  FINISHED_GOODS_STORAGE_EXPORT_PATH,
  FINISHED_GOODS_STORAGE_SHEET_NAME,
  FINISHED_GOODS_STORAGE_TITLE,
  finishedGoodsStorageDataUrl,
  finishedGoodsStorageExportUrl,
  finishedGoodsStorageFileName,
  finishedGoodsStorageFilterSummary,
  finishedGoodsStorageInfoText,
  finishedGoodsStorageQueryString,
  formatFinishedGoodsStorageQuantity,
  type FinishedGoodsStorageColumn,
  type FinishedGoodsStorageFilter,
  type FinishedGoodsStorageMeta,
  type FinishedGoodsStorageRow,
} from "@dilee/shared";
