import { Injectable } from "@nestjs/common";
import * as ExcelJS from "exceljs";
import {
  RAW_MATERIAL_INBOUND_REPORT_CALIBER_NOTE,
  RAW_MATERIAL_INBOUND_REPORT_COLUMNS,
  RAW_MATERIAL_INBOUND_REPORT_SHEET_NAME,
  RAW_MATERIAL_INBOUND_REPORT_TITLE,
  rawMaterialInboundReportFileName,
  rawMaterialInboundReportInfoText,
  type RawMaterialInboundReportFilter,
  type RawMaterialInboundReportRow,
} from "@dilee/shared";
import { rowHeightFor, type RowHeightBlock } from "../excel/row-height";
import {
  RawMaterialInboundReportService,
  type RawMaterialInboundReportResult,
} from "./raw-material-inbound-report.service";

const COLUMN_WIDTHS = [16, 18, 18, 18, 12, 20, 16, 10, 8, 12, 14, 12, 12];
const SHEET_WIDTH = COLUMN_WIDTHS.reduce((sum, width) => sum + width, 0);
const LAST_COLUMN_LETTER = String.fromCharCode("A".charCodeAt(0) + RAW_MATERIAL_INBOUND_REPORT_COLUMNS.length - 1);
const TITLE_ROW = 1;
const INFO_ROW = 2;
const TABLE_HEADER_ROW = 3;
const FIRST_DATA_ROW = TABLE_HEADER_ROW + 1;

const TITLE_FONT = { name: "宋体", size: 16, bold: true } as const;
const HEADER_FONT = { name: "宋体", size: 11, bold: true } as const;
const BODY_FONT = { name: "宋体", size: 11 } as const;
const THIN_BORDER: Partial<ExcelJS.Borders> = { top: { style: "thin" }, left: { style: "thin" }, bottom: { style: "thin" }, right: { style: "thin" } };

const toCellNumber = (text: string | null | undefined): number => {
  const parsed = Number(text ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};

@Injectable()
export class RawMaterialInboundReportExportService {
  constructor(private readonly report: RawMaterialInboundReportService) {}

  async exportWorkbook(filter: RawMaterialInboundReportFilter = {}): Promise<{ buffer: Buffer; fileName: string; rowCount: number }> {
    const result = await this.report.build(filter);
    const workbook = new ExcelJS.Workbook();
    this.addSheet(workbook, result.rows, result, result.generatedAt);
    const data = await workbook.xlsx.writeBuffer();
    return {
      buffer: Buffer.from(data),
      fileName: rawMaterialInboundReportFileName(result.filters, result.generatedAt),
      rowCount: result.rows.length,
    };
  }

  private addSheet(
    workbook: ExcelJS.Workbook,
    rows: RawMaterialInboundReportRow[],
    result: RawMaterialInboundReportResult,
    generatedAt: Date,
  ): ExcelJS.Worksheet {
    const sheet = workbook.addWorksheet(RAW_MATERIAL_INBOUND_REPORT_SHEET_NAME, {
      pageSetup: {
        paperSize: 9,
        orientation: "landscape",
        fitToPage: true,
        fitToWidth: 1,
        fitToHeight: 0,
        horizontalCentered: true,
        margins: { left: 0.3, right: 0.3, top: 0.4, bottom: 0.4, header: 0.2, footer: 0.2 },
      },
    });
    sheet.columns = COLUMN_WIDTHS.map((width) => ({ width }));

    sheet.mergeCells(`A${TITLE_ROW}:${LAST_COLUMN_LETTER}${TITLE_ROW}`);
    const titleCell = sheet.getCell(`A${TITLE_ROW}`);
    titleCell.value = RAW_MATERIAL_INBOUND_REPORT_TITLE;
    titleCell.font = TITLE_FONT;
    titleCell.alignment = { horizontal: "center", vertical: "middle" };
    sheet.getRow(TITLE_ROW).height = 30;

    this.fullWidthLine(sheet, INFO_ROW, rawMaterialInboundReportInfoText(result.filters, rows.length, generatedAt));

    const headerRow = sheet.getRow(TABLE_HEADER_ROW);
    RAW_MATERIAL_INBOUND_REPORT_COLUMNS.forEach((column, index) => {
      const cell = headerRow.getCell(index + 1);
      cell.value = column.label;
      cell.font = HEADER_FONT;
      cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
      cell.border = THIN_BORDER;
    });
    headerRow.height = 22;

    rows.forEach((row, index) => {
      const excelRow = sheet.getRow(FIRST_DATA_ROW + index);
      const cells = RAW_MATERIAL_INBOUND_REPORT_COLUMNS.map((column) =>
        column.numeric ? toCellNumber(row[column.key]) : row[column.key]);
      cells.forEach((value, columnIndex) => {
        const column = RAW_MATERIAL_INBOUND_REPORT_COLUMNS[columnIndex];
        const cell = excelRow.getCell(columnIndex + 1);
        cell.value = value;
        cell.font = BODY_FONT;
        cell.alignment = { horizontal: column.numeric ? "right" : "left", vertical: "middle", wrapText: !column.numeric };
        cell.border = THIN_BORDER;
        if (column.numeric) cell.numFmt = "0.####";
      });
      const blocks: RowHeightBlock[] = RAW_MATERIAL_INBOUND_REPORT_COLUMNS.map((column, columnIndex) => ({
        text: column.numeric ? "" : String(cells[columnIndex] ?? ""),
        width: COLUMN_WIDTHS[columnIndex] ?? 12,
      }));
      excelRow.height = rowHeightFor(blocks);
    });

    const noteRowNumber = FIRST_DATA_ROW + rows.length;
    this.fullWidthLine(sheet, noteRowNumber, RAW_MATERIAL_INBOUND_REPORT_CALIBER_NOTE);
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
