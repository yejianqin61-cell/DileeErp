import * as ExcelJS from "exceljs";
import { Prisma } from "@prisma/client";
import { beijingDate, beijingDateTime, salesOrderSettlementMethodLabel, salesOrderStatusLabel } from "@dilee/shared";

/** 销售单基本信息导出的一行（只包含单头字段，不展开工艺明细）。 */
export type SalesOrderListExportRow = {
  orderNo: string;
  itemNo: string | null;
  customerName: string;
  customerPoNo: string | null;
  externalContractNo: string | null;
  orderDate: Date | string | null;
  productName: string;
  productSpec: string | null;
  quantity: Prisma.Decimal | string | number | null;
  unit: string;
  deliveryDate: Date | string | null;
  currency: string;
  unitPrice: Prisma.Decimal | string | number | null;
  totalAmount: Prisma.Decimal | string | number | null;
  taxRate: Prisma.Decimal | string | number | null;
  settlementMethod: string | null;
  settlementUnitPrice: Prisma.Decimal | string | number | null;
  receivableAmount: Prisma.Decimal | string | number | null;
  localCurrencyAmount: Prisma.Decimal | string | number | null;
  status: string;
  createdByName: string | null;
  createdAt: Date | string | null;
  updatedByName: string | null;
  updatedAt: Date | string | null;
};

type ColumnKind = "text" | "quantity" | "amount" | "rate";

type ExportColumn = {
  header: string;
  width: number;
  kind: ColumnKind;
  align: "left" | "center" | "right";
  value: (row: SalesOrderListExportRow) => string | number | null;
};

const decimalNumber = (value: Prisma.Decimal | string | number | null | undefined): number | null => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
};

const textOrEmpty = (value: string | null | undefined): string => (value ?? "").trim();

/**
 * 列清单与列序是导出文件的唯一真源；表头与宽度集中在这里，
 * 避免单元格取值与表头各写一份导致错列。
 */
export const SALES_ORDER_LIST_EXPORT_COLUMNS: ReadonlyArray<ExportColumn> = [
  { header: "订单号", width: 18, kind: "text", align: "left", value: (row) => row.orderNo },
  { header: "货号", width: 16, kind: "text", align: "left", value: (row) => textOrEmpty(row.itemNo) },
  { header: "客户", width: 24, kind: "text", align: "left", value: (row) => row.customerName },
  { header: "客户PO号", width: 18, kind: "text", align: "left", value: (row) => textOrEmpty(row.customerPoNo) },
  { header: "外部合同号", width: 18, kind: "text", align: "left", value: (row) => textOrEmpty(row.externalContractNo) },
  { header: "下单日期", width: 12, kind: "text", align: "center", value: (row) => beijingDate(row.orderDate) },
  { header: "产品名称", width: 28, kind: "text", align: "left", value: (row) => row.productName },
  { header: "产品规格", width: 24, kind: "text", align: "left", value: (row) => textOrEmpty(row.productSpec) },
  { header: "数量", width: 12, kind: "quantity", align: "right", value: (row) => decimalNumber(row.quantity) },
  { header: "单位", width: 8, kind: "text", align: "center", value: (row) => row.unit },
  { header: "交货日期", width: 12, kind: "text", align: "center", value: (row) => beijingDate(row.deliveryDate) },
  { header: "币种", width: 8, kind: "text", align: "center", value: (row) => row.currency },
  { header: "单价", width: 12, kind: "amount", align: "right", value: (row) => decimalNumber(row.unitPrice) },
  { header: "总金额", width: 14, kind: "amount", align: "right", value: (row) => decimalNumber(row.totalAmount) },
  { header: "税率", width: 10, kind: "rate", align: "right", value: (row) => decimalNumber(row.taxRate) },
  { header: "结算方式", width: 14, kind: "text", align: "left", value: (row) => salesOrderSettlementMethodLabel(row.settlementMethod) },
  { header: "结算币价", width: 12, kind: "amount", align: "right", value: (row) => decimalNumber(row.settlementUnitPrice) },
  { header: "应收金额", width: 14, kind: "amount", align: "right", value: (row) => decimalNumber(row.receivableAmount) },
  { header: "本币金额", width: 14, kind: "amount", align: "right", value: (row) => decimalNumber(row.localCurrencyAmount) },
  { header: "状态", width: 10, kind: "text", align: "center", value: (row) => salesOrderStatusLabel(row.status) },
  { header: "创建人", width: 12, kind: "text", align: "left", value: (row) => textOrEmpty(row.createdByName) },
  { header: "创建时间", width: 18, kind: "text", align: "center", value: (row) => beijingDateTime(row.createdAt) },
  { header: "最后修改人", width: 12, kind: "text", align: "left", value: (row) => textOrEmpty(row.updatedByName) },
  { header: "最后修改时间", width: 18, kind: "text", align: "center", value: (row) => beijingDateTime(row.updatedAt) },
];

const HEADER_FONT = { name: "宋体", size: 11, bold: true } as const;
const BODY_FONT = { name: "宋体", size: 11 } as const;
const THIN_BORDER: Partial<ExcelJS.Borders> = {
  top: { style: "thin" },
  left: { style: "thin" },
  bottom: { style: "thin" },
  right: { style: "thin" },
};

const NUM_FMT: Record<Exclude<ColumnKind, "text">, string> = {
  quantity: "0.####",
  amount: "0.00",
  rate: "0.####",
};

/** 把销售单基本信息行渲染成单工作表 xlsx。 */
export async function renderSalesOrderListWorkbook(rows: readonly SalesOrderListExportRow[]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("销售单", {
    views: [{ state: "frozen", ySplit: 1 }],
    pageSetup: { paperSize: 9, orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  sheet.columns = SALES_ORDER_LIST_EXPORT_COLUMNS.map((column) => ({ width: column.width }));

  const header = sheet.getRow(1);
  SALES_ORDER_LIST_EXPORT_COLUMNS.forEach((column, index) => {
    const cell = header.getCell(index + 1);
    cell.value = column.header;
    cell.font = HEADER_FONT;
    cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
    cell.border = THIN_BORDER;
  });
  header.height = 22;
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: SALES_ORDER_LIST_EXPORT_COLUMNS.length } };

  rows.forEach((row, rowIndex) => {
    const excelRow = sheet.getRow(rowIndex + 2);
    SALES_ORDER_LIST_EXPORT_COLUMNS.forEach((column, columnIndex) => {
      const cell = excelRow.getCell(columnIndex + 1);
      const value = column.value(row);
      cell.value = value === null || value === undefined ? null : value;
      cell.font = BODY_FONT;
      cell.alignment = { horizontal: column.align, vertical: "middle", wrapText: column.kind === "text" && column.align === "left" };
      cell.border = THIN_BORDER;
      if (column.kind !== "text" && typeof value === "number") cell.numFmt = NUM_FMT[column.kind];
    });
  });

  const data = await workbook.xlsx.writeBuffer();
  return Buffer.from(data);
}
