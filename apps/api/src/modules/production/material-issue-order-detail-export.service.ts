import { Injectable } from "@nestjs/common";
import * as ExcelJS from "exceljs";
import { rowHeightFor, type RowHeightBlock } from "../../platform/excel/row-height";
import { beijingDateTime, beijingStamp } from "../../platform/time/beijing-time";
import type { MaterialIssueOrderDetailFilter, MaterialIssueOrderDetailRow } from "./material-issue-order-detail.domain";
import { MaterialIssueOrderDetailService } from "./material-issue-order-detail.service";

const SHEET_NAME = "领料补料明细";

/**
 * 十一列：与页面表头同序同名。数量列在 Excel 里写数值，用户可以直接求和/排序。
 */
const COLUMNS: ReadonlyArray<{
  header: string;
  width: number;
  numeric?: boolean;
  align: "left" | "center" | "right";
  wrap?: boolean;
}> = [
  { header: "订单号", width: 14, align: "left" },
  { header: "物料名称", width: 30, align: "left", wrap: true },
  { header: "颜色", width: 10, align: "left" },
  { header: "单位", width: 8, align: "center" },
  { header: "采购数量", width: 12, align: "right", numeric: true },
  { header: "采购入库量", width: 12, align: "right", numeric: true },
  { header: "采购未入库量", width: 14, align: "right", numeric: true },
  { header: "生产领用日期", width: 14, align: "center" },
  { header: "领用数量", width: 12, align: "right", numeric: true },
  { header: "领用合计数量", width: 14, align: "right", numeric: true },
  { header: "库存量", width: 12, align: "right", numeric: true }
];

const SHEET_WIDTHS: readonly number[] = COLUMNS.map((column) => column.width);
const SHEET_WIDTH = SHEET_WIDTHS.reduce((total, width) => total + width, 0);
const LAST_COLUMN_LETTER = String.fromCharCode("A".charCodeAt(0) + COLUMNS.length - 1);

const TITLE_ROW = 1;
const INFO_ROW = 2;
const TABLE_HEADER_ROW = 3;
const FIRST_DATA_ROW = TABLE_HEADER_ROW + 1;

const TITLE_FONT = { name: "宋体", size: 16, bold: true } as const;
const HEADER_FONT = { name: "宋体", size: 11, bold: true } as const;
const BODY_FONT = { name: "宋体", size: 11 } as const;
const THIN_BORDER: Partial<ExcelJS.Borders> = { top: { style: "thin" }, left: { style: "thin" }, bottom: { style: "thin" }, right: { style: "thin" } };

const CALIBER_NOTE = [
  "口径说明：",
  "① 采购数量按该订单已下单的采购明细统计（草稿、已取消不计）；采购入库量只算已过账原料入库（草稿、已冲销不计）；采购未入库量＝采购数量−采购入库量，负数为超收。",
  "② 领用数量＝当天该订单同物料同颜色的领料＋补料合计；领用合计数量＝该订单同物料同颜色在全部生产领用日期上的领料＋补料累计合计（每一行都显示同一个合计，不是截至当天的滚动累计）。退料、报废、冲销不计入领用。",
  "③ 库存量＝该物料＋单位在原料仓与报废仓的当前结存，是查询时点的物料级结存，不按订单拆账；同一物料出现在多张订单时每行是同一个数。"
].join("\n");

const toCellNumber = (text: string): number => {
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : 0;
};

const infoText = (rowCount: number, filters: { order_no: string | null }, generatedAt: Date): string => {
  const orderNoText = filters.order_no ? `订单号包含「${filters.order_no}」` : "未指定订单号";
  return `筛选条件：${orderNoText}　生成时间：${beijingDateTime(generatedAt, { seconds: true })}　共 ${rowCount} 行`;
};

/** 文件名里不能出现路径分隔符等字符；订单号是用户输入，不能原样拼进文件名。 */
const safeFilePart = (value: string): string => value.replace(/[\\/:*?"<>|]/g, "_");

@Injectable()
export class MaterialIssueOrderDetailExportService {
  constructor(private readonly details: MaterialIssueOrderDetailService) {}

  /** 生成 xlsx；取数与屏幕接口同一份结果，空结果也生成带表头的文件（不报错）。 */
  async exportWorkbook(filter: MaterialIssueOrderDetailFilter = {}): Promise<{ buffer: Buffer; fileName: string; rowCount: number }> {
    const result = await this.details.build(filter);
    const workbook = new ExcelJS.Workbook();
    this.addSheet(workbook, result.rows, result.filters, result.generatedAt);
    const data = await workbook.xlsx.writeBuffer();
    const orderPart = result.filters.order_no ? `-${safeFilePart(result.filters.order_no)}` : "";
    return {
      buffer: Buffer.from(data),
      fileName: `迪礼ERP-领料补料明细${orderPart}-${beijingStamp(result.generatedAt)}.xlsx`,
      rowCount: result.rows.length
    };
  }

  private addSheet(workbook: ExcelJS.Workbook, rows: MaterialIssueOrderDetailRow[], filters: { order_no: string | null }, generatedAt: Date): ExcelJS.Worksheet {
    const sheet = workbook.addWorksheet(SHEET_NAME, {
      pageSetup: {
        paperSize: 9,
        orientation: "landscape",
        fitToPage: true,
        fitToWidth: 1,
        fitToHeight: 0,
        horizontalCentered: true,
        margins: { left: 0.3, right: 0.3, top: 0.4, bottom: 0.4, header: 0.2, footer: 0.2 }
      }
    });
    sheet.columns = COLUMNS.map((column) => ({ width: column.width }));

    sheet.mergeCells(`A${TITLE_ROW}:${LAST_COLUMN_LETTER}${TITLE_ROW}`);
    const titleCell = sheet.getCell(`A${TITLE_ROW}`);
    titleCell.value = "迪礼ERP　领料单 / 补料单明细";
    titleCell.font = TITLE_FONT;
    titleCell.alignment = { horizontal: "center", vertical: "middle" };
    sheet.getRow(TITLE_ROW).height = 30;

    this.fullWidthLine(sheet, INFO_ROW, infoText(rows.length, filters, generatedAt));

    const headerRow = sheet.getRow(TABLE_HEADER_ROW);
    COLUMNS.forEach((column, index) => {
      const cell = headerRow.getCell(index + 1);
      cell.value = column.header;
      cell.font = HEADER_FONT;
      cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
      cell.border = THIN_BORDER;
    });
    headerRow.height = 22;

    rows.forEach((row, index) => {
      const excelRow = sheet.getRow(FIRST_DATA_ROW + index);
      const cells: Array<string | number> = [
        row.order_no,
        row.material_name,
        row.color,
        row.unit,
        toCellNumber(row.purchase_quantity),
        toCellNumber(row.inbound_quantity),
        toCellNumber(row.pending_inbound_quantity),
        row.production_issue_date,
        toCellNumber(row.issue_quantity),
        toCellNumber(row.issue_total_quantity),
        toCellNumber(row.stock_quantity)
      ];
      cells.forEach((value, columnIndex) => {
        const column = COLUMNS[columnIndex];
        const cell = excelRow.getCell(columnIndex + 1);
        cell.value = value;
        cell.font = BODY_FONT;
        cell.alignment = { horizontal: column.align, vertical: "middle", wrapText: Boolean(column.wrap) };
        cell.border = THIN_BORDER;
        if (column.numeric) cell.numFmt = "0.####";
      });
      const blocks: RowHeightBlock[] = [0, 1, 2, 3].map((columnIndex) => ({
        text: String(cells[columnIndex] ?? ""),
        width: SHEET_WIDTHS[columnIndex]
      }));
      excelRow.height = rowHeightFor(blocks);
    });

    const noteRowNumber = FIRST_DATA_ROW + rows.length;
    this.fullWidthLine(sheet, noteRowNumber, CALIBER_NOTE);
    return sheet;
  }

  private fullWidthLine(sheet: ExcelJS.Worksheet, rowNumber: number, text: string) {
    sheet.mergeCells(`A${rowNumber}:${LAST_COLUMN_LETTER}${rowNumber}`);
    const cell = sheet.getCell(`A${rowNumber}`);
    cell.value = text;
    cell.font = BODY_FONT;
    cell.alignment = { horizontal: "left", vertical: "middle", wrapText: true };
    cell.border = { bottom: { style: "thin" } };
    sheet.getRow(rowNumber).height = rowHeightFor([{ text, width: SHEET_WIDTH }]);
  }
}
