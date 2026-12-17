import * as ExcelJS from "exceljs";
import { columnSpanWidth, rowHeightFor, type RowHeightBlock } from "../../platform/excel/row-height";
import {
  detailImageBoxFor,
  detailImageStackOffset,
  detailImageStackRowHeight,
  imageBoxFor,
} from "./sales-order-export-images.helper";
import {
  DETAIL_IMAGE_COLUMN,
  DETAIL_IMAGE_STACK_GAP,
  type ProductionSheetDetailImage,
  type ProductionSheetDocument,
  type ProductionSheetImage,
} from "./sales-order-export.types";

const LAST_COLUMN = 10;
const COLUMN_WIDTHS = [16, 14, 10, 12, 14, 10, 8, 10, 10, 10];
const IMAGES_PER_ROW = 5;
const IMAGE_COLUMNS = 2;
const IMAGE_BAND_ROWS = 7;

const TITLE_FONT = { name: "宋体", size: 16, bold: true } as const;
const HEADER_FONT = { name: "宋体", size: 11, bold: true } as const;
const WARNING_FONT = { name: "宋体", size: 11, color: { argb: "FFB00020" } } as const;

function columnLetter(index: number): string {
  return String.fromCharCode(65 + index);
}

function blockWidth(from: string, to: string): number {
  const index = (letter: string) => letter.toUpperCase().charCodeAt(0) - 64;
  return columnSpanWidth(COLUMN_WIDTHS, index(from), index(to));
}

function autoHeight(sheet: ExcelJS.Worksheet, row: number, blocks: readonly RowHeightBlock[]) {
  sheet.getRow(row).height = rowHeightFor(blocks);
}

function block(
  sheet: ExcelJS.Worksheet,
  row: number,
  from: string,
  to: string,
  value: string,
): RowHeightBlock {
  sheet.mergeCells(`${from}${row}:${to}${row}`);
  const cell = sheet.getCell(`${from}${row}`);
  cell.value = value;
  cell.alignment = { vertical: "middle", wrapText: true };
  return { text: value, width: blockWidth(from, to) };
}

function pairs(
  sheet: ExcelJS.Worksheet,
  row: number,
  entries: Array<[[string, string], number]>,
): RowHeightBlock[] {
  const blocks: RowHeightBlock[] = [];
  let column = 1;
  for (const [[label, value], span] of entries) {
    sheet.getCell(row, column).value = label;
    sheet.getCell(row, column).font = HEADER_FONT;
    column += 1;
    const width = span === 0 ? LAST_COLUMN - column + 1 : span;
    if (width > 1) sheet.mergeCells(row, column, row, column + width - 1);
    sheet.getCell(row, column).value = value;
    sheet.getCell(row, column).alignment = { vertical: "middle", wrapText: true };
    blocks.push({ text: value, width: columnSpanWidth(COLUMN_WIDTHS, column, column + width - 1) });
    column += width;
  }
  return blocks;
}

function addImageArea(
  workbook: ExcelJS.Workbook,
  sheet: ExcelJS.Worksheet,
  startRow: number,
  images: readonly ProductionSheetImage[],
) {
  let row = startRow;
  autoHeight(sheet, row, [
    block(
      sheet,
      row,
      "A",
      "J",
      `图片区：本单材料参考图（${images.length} 张，可自行拖拽到上面的对应位置）`,
    ),
  ]);
  sheet.getCell(`A${row}`).font = HEADER_FONT;
  row += 1;

  for (let offset = 0; offset < images.length; offset += IMAGES_PER_ROW) {
    const band = images.slice(offset, offset + IMAGES_PER_ROW);
    band.forEach((image, index) => {
      const box = imageBoxFor(image.aspect);
      const id = workbook.addImage({
        buffer: image.buffer as unknown as ExcelJS.Buffer,
        extension: "jpeg",
      });
      sheet.addImage(id, {
        tl: { col: index * IMAGE_COLUMNS + 0.1, row: row - 1 + 0.1 },
        ext: { width: box.width, height: box.height },
      });
    });
    for (let line = 0; line < IMAGE_BAND_ROWS; line += 1) sheet.getRow(row + line).height = 20;
    const labelRow = row + IMAGE_BAND_ROWS;
    const labelBlocks = band.map((image, index) => {
      const from = columnLetter(index * IMAGE_COLUMNS);
      const to = columnLetter(index * IMAGE_COLUMNS + IMAGE_COLUMNS - 1);
      return block(sheet, labelRow, from, to, `${offset + index + 1}. ${image.label}`);
    });
    autoHeight(sheet, labelRow, labelBlocks);
    row = labelRow + 1;
  }
}

export async function renderProductionSheetWorkbook(
  doc: ProductionSheetDocument,
  images: readonly ProductionSheetImage[] = [],
  detailImages: readonly ProductionSheetDetailImage[] = [],
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const safeSheetName = (
    (doc.orderNo || "")
      .replace(/[\\/*?:[\]]/g, " ")
      .replace(/^'+|'+$/g, "")
      .trim() || "工艺单"
  ).slice(0, 28);
  const sheet = workbook.addWorksheet(safeSheetName, {
    pageSetup: {
      paperSize: 9,
      orientation: "portrait",
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
      horizontalCentered: true,
      margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 },
    },
  });
  sheet.columns = COLUMN_WIDTHS.map((width) => ({ width }));
  sheet.headerFooter = { oddFooter: "&C第 &P 页 / 共 &N 页" };

  let row = 1;
  sheet.mergeCells(`A${row}:J${row}`);
  const titleCell = sheet.getCell(`A${row}`);
  titleCell.value = doc.company;
  titleCell.font = TITLE_FONT;
  titleCell.alignment = { horizontal: "center", vertical: "middle" };
  sheet.getRow(row).height = 26;
  row += 1;

  autoHeight(
    sheet,
    row,
    pairs(sheet, row, [
      [["工　厂", doc.factory], 1],
      [["客户单号", doc.orderNo], 2],
      [["客户代码", doc.customerName], 2],
      [["下单日期", doc.orderDate], 0],
    ]),
  );
  row += 1;
  autoHeight(
    sheet,
    row,
    pairs(sheet, row, [
      [["数　量", doc.quantityText], 2],
      [["品名规格", doc.productSpecText], 4],
      [["地区", doc.region], 0],
    ]),
  );
  row += 1;

  const completionPairs: Array<[[string, string], number]> = [[["完工日期", doc.completionText], 2]];
  if (doc.itemNo) completionPairs.push([["货　号", doc.itemNo], 0]);
  autoHeight(sheet, row, pairs(sheet, row, completionPairs));
  row += 1;

  if (doc.attentionNote) {
    autoHeight(sheet, row, [block(sheet, row, "A", "J", `注意：${doc.attentionNote}`)]);
    row += 1;
  }

  sheet.getCell(`A${row}`).value = "材料";
  block(sheet, row, "B", "F", "明　细");
  block(sheet, row, "G", "J", "工艺要求");
  for (const column of ["A", "B", "G"]) sheet.getCell(`${column}${row}`).font = HEADER_FONT;
  row += 1;
  for (
    let index = 0;
    index < Math.max(doc.materialLines.length, doc.processLines.length);
    index += 1
  ) {
    const material = doc.materialLines[index];
    const blocks: RowHeightBlock[] = [];
    if (material) {
      sheet.getCell(`A${row}`).value = material.label;
      sheet.getCell(`A${row}`).font = HEADER_FONT;
      blocks.push(block(sheet, row, "B", "F", material.value));
    }
    const process = doc.processLines[index];
    if (process) {
      blocks.push(block(sheet, row, "G", "J", `${index + 1}.${process.label}：${process.value}`));
    }
    autoHeight(sheet, row, blocks);
    row += 1;
  }

  const detailImageAt = new Map<string, ProductionSheetDetailImage[]>();
  for (const image of detailImages) {
    const key = `${image.groupIndex}:${image.lineIndex}`;
    detailImageAt.set(key, [...(detailImageAt.get(key) ?? []), image]);
  }
  for (const list of detailImageAt.values()) {
    list.sort((left, right) => left.image_slot - right.image_slot);
  }

  for (let groupIndex = 0; groupIndex < doc.detailGroups.length; groupIndex += 1) {
    const group = doc.detailGroups[groupIndex];
    const groupImageCount = group.lines.reduce(
      (count, _line, lineIndex) =>
        count + (detailImageAt.get(`${groupIndex}:${lineIndex}`)?.length ?? 0),
      0,
    );
    const banner = groupImageCount
      ? `${doc.orderNo} ${group.groupName}（共 ${groupImageCount} 张图，印在下方「图片」列）`
      : `${doc.orderNo} ${group.groupName}`;
    autoHeight(sheet, row, [block(sheet, row, "A", "J", banner)]);
    sheet.getCell(`A${row}`).font = HEADER_FONT;
    row += 1;
    const headers: Array<[string, string]> = [
      ["A", doc.detailLabels.name],
      ["C", "图片"],
      ["D", doc.detailLabels.color],
      ["E", doc.detailLabels.barcode],
      ["F", doc.detailLabels.quantity],
      ["G", doc.detailLabels.unit],
    ];
    sheet.mergeCells(`A${row}:B${row}`);
    for (const [column, label] of headers) {
      sheet.getCell(`${column}${row}`).value = label;
      sheet.getCell(`${column}${row}`).font = HEADER_FONT;
    }
    row += 1;
    for (let lineIndex = 0; lineIndex < group.lines.length; lineIndex += 1) {
      const line = group.lines[lineIndex];
      sheet.mergeCells(`A${row}:B${row}`);
      sheet.getCell(`A${row}`).value = line.name;
      sheet.getCell(`D${row}`).value = line.color;
      sheet.getCell(`E${row}`).value = line.barcode;
      sheet.getCell(`F${row}`).value = line.quantity === "" ? null : Number(line.quantity);
      sheet.getCell(`G${row}`).value = line.unit;
      sheet.getCell(`A${row}`).alignment = { vertical: "middle", wrapText: true };
      autoHeight(sheet, row, [{ text: line.name, width: columnSpanWidth(COLUMN_WIDTHS, 1, 2) }]);
      const lineImages = detailImageAt.get(`${groupIndex}:${lineIndex}`) ?? [];
      if (lineImages.length) {
        const boxes = lineImages.map((image) => detailImageBoxFor(image.aspect));
        const rowHeight = Math.max(
          sheet.getRow(row).height ?? 0,
          detailImageStackRowHeight(boxes.map((box) => box.height)),
        );
        sheet.getRow(row).height = rowHeight;
        let topPx = 0;
        for (const [index, image] of lineImages.entries()) {
          const box = boxes[index];
          const imageId = workbook.addImage({
            buffer: image.buffer as unknown as ExcelJS.Buffer,
            extension: "jpeg",
          });
          sheet.addImage(imageId, {
            tl: {
              col: DETAIL_IMAGE_COLUMN + 0.05,
              row: row - 1 + detailImageStackOffset(topPx, rowHeight),
            },
            ext: { width: box.width, height: box.height },
          });
          topPx += box.height + DETAIL_IMAGE_STACK_GAP;
        }
      }
      row += 1;
    }
  }

  if (doc.shippingMarkFront || doc.shippingMarkSide) {
    sheet.getCell(`A${row}`).value = "正　唛";
    sheet.getCell(`A${row}`).font = HEADER_FONT;
    const front = block(sheet, row, "B", "E", doc.shippingMarkFront);
    sheet.getCell(`F${row}`).value = "侧　唛";
    sheet.getCell(`F${row}`).font = HEADER_FONT;
    const side = block(sheet, row, "G", "J", doc.shippingMarkSide);
    autoHeight(sheet, row, [front, side]);
    row += 1;
  }
  for (const usage of doc.fabricUsage) {
    sheet.getCell(`A${row}`).value = usage.label;
    autoHeight(sheet, row, [block(sheet, row, "B", "E", `${usage.value}（Y/DZ)`)]);
    row += 1;
  }

  autoHeight(sheet, row, [
    block(
      sheet,
      row,
      "A",
      "J",
      `制单：${doc.makerName}　　审核：　　制表时间：${doc.madeAt}（北京时间）`,
    ),
  ]);
  row += 1;
  if (doc.quantityNotice) {
    autoHeight(sheet, row, [block(sheet, row, "A", "J", `核对提示：${doc.quantityNotice}`)]);
    sheet.getCell(`A${row}`).font = WARNING_FONT;
    row += 1;
  }

  if (images.length) addImageArea(workbook, sheet, row + 1, images);

  const data = await workbook.xlsx.writeBuffer();
  return Buffer.from(data);
}
