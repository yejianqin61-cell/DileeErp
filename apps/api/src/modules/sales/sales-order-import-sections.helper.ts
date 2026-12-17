import {
  addressOf,
  classifyLabel,
  collapse,
  DETAIL_BARCODE_ALIASES,
  DETAIL_COLOR_ALIASES,
  DETAIL_NAME_ALIASES,
  DETAIL_QTY_ALIASES,
  FIELD_MAX,
  formatNumber,
  HEADER_FIELDS,
  isBlank,
  isFooterText,
  isHeaderLabelText,
  labelKey,
  parseImportDate,
  parseQuantityCell,
  SALES_ORDER_IMPORT_MAX_DETAIL_ROWS,
  splitDateAndRemark,
  type CellRange,
  type Grid,
  type HeaderHit,
  type ImportedDetailRow,
  type Layout,
  type ParserState,
} from "./sales-order-import-labels.helper";

export const textAt = (state: ParserState, row: number, col: number): string =>
  state.grid.cells[row]?.[col]?.text ?? "";
export const rawAt = (state: ParserState, row: number, col: number): unknown =>
  state.grid.cells[row]?.[col]?.raw;
export const consumedKey = (row: number, col: number): string => `${row}:${col}`;

export function findLayout(grid: Grid): Layout | null {
  for (let row = 0; row < grid.cells.length; row += 1) {
    const line = grid.cells[row];
    const materialCol = line.findIndex((cell) => labelKey(cell.text) === "材料");
    const processCol = line.findIndex((cell) => labelKey(cell.text).startsWith("工艺要求"));
    if (materialCol < 0 || processCol < 0) continue;
    const detailCol = line.findIndex((cell) => labelKey(cell.text) === "明细");
    const merge = detailCol >= 0 ? grid.merges.get(`${row}:${detailCol}`) : undefined;
    const materialEnd = merge ? merge.endCol + 1 : processCol;
    return { headerRow: row, materialEnd: Math.max(materialEnd, detailCol + 1, 1) };
  }
  return null;
}

export function recordFact(
  state: ParserState,
  field: string,
  label: string,
  value: string,
  target: CellRange,
): void {
  state.recognized.push({
    field,
    label,
    value,
    from: addressOf(target.row, target.col, state.grid),
  });
}

export function assignField(
  state: ParserState,
  field: string,
  label: string,
  value: string,
  target: CellRange,
  maxLength = 1000,
): void {
  const text = value.trim();
  if (!text || state.fields[field]) return;
  let final = text;
  if (text.length > maxLength) {
    final = text.slice(0, maxLength);
    state.warnings.push(`「${label}」原文超过 ${maxLength} 字，已截到上限，请核对`);
  }
  state.fields[field] = final;
  recordFact(state, field, label, final, target);
}

export type FoundCell = { text: string; target: CellRange };

export function firstNonEmpty(
  state: ParserState,
  row: number,
  col: number,
  stop: number,
  accept: (text: string) => boolean,
): FoundCell | null {
  for (let current = col; current < Math.min(stop, state.grid.width); current += 1) {
    if (state.consumed.has(consumedKey(row, current))) continue;
    const text = textAt(state, row, current);
    if (!isBlank(text) && accept(text)) return { text, target: { row, col: current } };
  }
  return null;
}

export function readHeaderFields(state: ParserState, layout: Layout | null): void {
  const lastRow = layout ? layout.headerRow - 1 : Math.min(state.grid.cells.length, 12) - 1;
  for (let row = 0; row <= lastRow; row += 1) {
    const hits = findHeaderLabels(state, row);
    for (const hit of hits) {
      const inline = inlineAfterLabel(textAt(state, row, hit.col), hit.alias);
      if (inline) {
        takeHeaderField(state, hit, inline, { row, col: hit.col });
        state.consumed.add(consumedKey(row, hit.col));
        continue;
      }
      const found = firstNonEmpty(
        state,
        row,
        hit.col + 1,
        nextLabelCol(hits, hit.col),
        (text) => !isHeaderLabelText(text),
      );
      if (found) {
        takeHeaderField(state, hit, found.text, found.target);
        state.consumed.add(consumedKey(found.target.row, found.target.col));
      }
    }
  }
}

function findHeaderLabels(state: ParserState, row: number): HeaderHit[] {
  const hits: HeaderHit[] = [];
  const seen = new Set<string>();
  (state.grid.cells[row] ?? []).forEach((cell, col) => {
    const key = labelKey(cell.text);
    if (!key) return;
    const candidates: Array<HeaderHit & { length: number }> = [];
    for (const [field, label, aliases] of HEADER_FIELDS) {
      for (const alias of aliases) {
        const aliasKey = labelKey(alias);
        if (!aliasKey || !key.startsWith(aliasKey)) continue;
        candidates.push({ key: field, label, alias, col, length: aliasKey.length });
      }
    }
    if (!candidates.length) return;
    candidates.sort((left, right) => right.length - left.length);
    const hit = candidates[0];
    if (seen.has(hit.key)) return;
    seen.add(hit.key);
    hits.push({ key: hit.key, label: hit.label, alias: hit.alias, col });
  });
  return hits;
}

function inlineAfterLabel(text: string, alias: string): string {
  const source = collapse(text);
  const aliasKey = labelKey(alias);
  if (!source || !labelKey(source).startsWith(aliasKey)) return "";
  let consumed = 0;
  let matched = 0;
  for (const char of source) {
    consumed += char.length;
    if (/[\s\u3000：:]/.test(char)) continue;
    matched += char.length;
    if (matched >= aliasKey.length) break;
  }
  return source.slice(consumed).replace(/^[\s：:]+/, "");
}

function nextLabelCol(hits: HeaderHit[], col: number): number {
  const next = hits
    .map((hit) => hit.col)
    .filter((value) => value > col)
    .sort((left, right) => left - right)[0];
  return next ?? Number.MAX_SAFE_INTEGER;
}

function takeHeaderField(
  state: ParserState,
  hit: HeaderHit,
  value: string,
  target: CellRange,
): void {
  if (hit.key === "order_date") {
    const date = parseImportDate(rawAt(state, target.row, target.col), value);
    if (date) assignField(state, "order_date", hit.label, date, target, 10);
    return;
  }
  if (hit.key === "delivery_date") {
    const { date, remark } = splitDateAndRemark(value, rawAt(state, target.row, target.col));
    if (date) {
      assignField(state, "delivery_date", hit.label, date, target, 10);
      if (remark) {
        assignField(state, "completion_remark", "完工备注", remark, target, FIELD_MAX.completion_remark);
      }
    }
    return;
  }
  if (hit.key === "quantity") {
    const { quantity, unit } = parseQuantityCell(value);
    if (quantity) assignField(state, "quantity", hit.label, quantity, target, 30);
    if (unit) assignField(state, "unit", "单位", unit, target, 30);
    return;
  }
  if (hit.key === "customer_code") {
    const raw = value.trim();
    if (raw && !state.fields.customer_code) {
      state.fields.customer_code = raw;
      recordFact(state, "customer_code", "客户（待匹配）", raw, target);
    }
    return;
  }
  if (hit.key === "region") {
    const raw = value.trim();
    if (raw && !state.fields.region) {
      state.fields.region = raw;
      recordFact(state, "region", "地区（仅用于核对客户）", raw, target);
    }
    return;
  }
  if (hit.key === "currency") {
    const cleaned = value.replace(/[（(].*$/, "").trim();
    assignField(state, hit.key, hit.label, cleaned, target, FIELD_MAX.currency);
    return;
  }
  assignField(state, hit.key, hit.label, value, target, FIELD_MAX[hit.key] ?? 1000);
}

type DetailBlock = {
  nameCol: number;
  colorCol: number;
  barcodeCol: number;
  qtyCol: number;
  unitCol: number;
  unitFromHeader: string;
};
type DetailTable = { headerRow: number; blocks: DetailBlock[] };
type DetailLineCell = {
  name: string;
  color: string;
  barcode: string;
  quantity: string;
  unit: string;
};

export function consumeDetailTables(state: ParserState, layout: Layout): void {
  const consumedRows = new Set<number>();
  let truncatedByCap = false;
  for (let row = layout.headerRow + 1; row < state.grid.cells.length; row += 1) {
    if (consumedRows.has(row)) continue;
    const table = detectDetailTable(state, row);
    if (!table) continue;
    const rows: ImportedDetailRow[] = [];
    let lastRow = row;
    for (let cursor = row + 1; cursor < state.grid.cells.length; cursor += 1) {
      if (isTerminatorRow(state, table, cursor)) break;
      const line = readDetailLine(state, table, cursor);
      if (line.every((cell) => isBlank(cell.quantity))) break;
      const empty = line.every((cell) => isBlank(cell.name) && isBlank(cell.quantity));
      if (empty) break;
      lastRow = cursor;
      for (const [index, cell] of line.entries()) {
        if (isBlank(cell.name) && isBlank(cell.quantity)) continue;
        if (state.details.length + rows.length >= SALES_ORDER_IMPORT_MAX_DETAIL_ROWS) {
          truncatedByCap = true;
          break;
        }
        rows.push({
          group_name: "",
          name: cell.name,
          color: cell.color,
          barcode: cell.barcode,
          quantity: cell.quantity,
          unit: cell.unit || table.blocks[index].unitFromHeader,
          sort_order: state.details.length + rows.length,
        });
      }
    }
    if (!rows.length && !truncatedByCap) continue;
    const groupName = groupNameOf(state, table.headerRow);
    for (const line of rows) line.group_name = groupName;
    for (let cursor = row; cursor <= lastRow; cursor += 1) {
      consumedRows.add(cursor);
      for (let col = 0; col < state.grid.width; col += 1) {
        state.consumed.add(consumedKey(cursor, col));
      }
    }
    const bannerRow = row - 1;
    if (
      bannerRow > layout.headerRow &&
      !consumedRows.has(bannerRow) &&
      isBannerRow(state, table, bannerRow)
    ) {
      consumedRows.add(bannerRow);
      for (let col = 0; col < state.grid.width; col += 1) {
        state.consumed.add(consumedKey(bannerRow, col));
      }
    }
    if (rows.length) {
      state.details.push(...rows);
      state.warnings.push(`读到细分明细 ${rows.length} 行（分组「${groupName}」），请核对品名与数量`);
    }
  }
  if (truncatedByCap) {
    state.warnings.push(
      `细分明细合计超过 ${SALES_ORDER_IMPORT_MAX_DETAIL_ROWS} 行上限，超出部分已截断，请在表单里核对补录`,
    );
  }
}

function isQtyHeader(text: string): boolean {
  const key = labelKey(text);
  if (!key || key.length > 12) return false;
  return DETAIL_QTY_ALIASES.some((alias) => key.includes(labelKey(alias)));
}

function qtyHeaderUnit(text: string): string {
  const match = /[\/／]\s*([^\s/／]+)\s*$/.exec(collapse(text));
  return match ? match[1] : "";
}

function columnMatching(
  state: ParserState,
  row: number,
  aliases: readonly string[],
  from: number,
  to: number,
): number {
  for (let col = Math.max(0, from); col < Math.min(to, state.grid.width); col += 1) {
    const key = labelKey(textAt(state, row, col));
    if (!key) continue;
    if (aliases.some((alias) => key.includes(labelKey(alias)))) return col;
  }
  return -1;
}

function detectDetailTable(state: ParserState, row: number): DetailTable | null {
  const qtyCols: number[] = [];
  for (let col = 0; col < state.grid.width; col += 1) {
    if (isQtyHeader(textAt(state, row, col))) qtyCols.push(col);
  }
  if (!qtyCols.length) return null;
  const candidateBlocks: Array<{ nameCol: number; qtyCol: number }> = [];
  for (let index = 0; index < qtyCols.length; index += 1) {
    const qtyCol = qtyCols[index];
    const prevQtyCol = index > 0 ? qtyCols[index - 1] + 1 : 0;
    const nameCandidates: number[] = [];
    for (let col = prevQtyCol; col < qtyCol; col += 1) {
      const key = labelKey(textAt(state, row, col));
      if (!key || key.length > 40) continue;
      if (DETAIL_NAME_ALIASES.some((alias) => key.includes(labelKey(alias)))) {
        nameCandidates.push(col);
      }
    }
    const near = nameCandidates.filter((col) => qtyCol - col <= 12);
    if (!near.length) continue;
    candidateBlocks.push({ nameCol: Math.max(...near), qtyCol });
  }
  const blocks: DetailBlock[] = candidateBlocks.map(({ nameCol, qtyCol }, index) => {
    const nextStartCol = candidateBlocks[index + 1]?.nameCol ?? state.grid.width;
    const colorCol = columnMatching(state, row, DETAIL_COLOR_ALIASES, nameCol + 1, qtyCol);
    const barcodeCol = columnMatching(state, row, DETAIL_BARCODE_ALIASES, nameCol + 1, qtyCol);
    const unitCol = columnMatching(state, row, ["单位"], qtyCol + 1, nextStartCol);
    return {
      nameCol,
      colorCol,
      barcodeCol,
      qtyCol,
      unitCol,
      unitFromHeader: qtyHeaderUnit(textAt(state, row, qtyCol)),
    };
  });
  return blocks.length ? { headerRow: row, blocks } : null;
}

function isTerminatorRow(state: ParserState, table: DetailTable, row: number): boolean {
  return table.blocks.some((block) => classifyLabel(textAt(state, row, block.nameCol)) !== null);
}

function readDetailLine(state: ParserState, table: DetailTable, row: number): DetailLineCell[] {
  return table.blocks.map((block) => {
    const name = textAt(state, row, block.nameCol);
    const color = block.colorCol >= 0 ? textAt(state, row, block.colorCol) : "";
    const barcode = block.barcodeCol >= 0 ? textAt(state, row, block.barcodeCol) : "";
    const { quantity, unit } = parseQuantityCell(textAt(state, row, block.qtyCol));
    const unitCell = block.unitCol >= 0 ? textAt(state, row, block.unitCol) : "";
    return {
      name: name.slice(0, 200),
      color: color.slice(0, 100),
      barcode: barcode.slice(0, 100),
      quantity,
      unit: (unit || unitCell).slice(0, 30),
    };
  });
}

function isBannerRow(state: ParserState, table: DetailTable, row: number): boolean {
  const firstCol = Math.min(...table.blocks.map((block) => block.nameCol));
  const texts: string[] = [];
  for (let col = 0; col < state.grid.width; col += 1) {
    const text = textAt(state, row, col);
    if (!isBlank(text)) texts.push(text);
  }
  if (texts.length !== 1) return false;
  if (firstCol > 0 && !isBlank(textAt(state, row, firstCol - 1))) return false;
  return (
    classifyLabel(texts[0]) === null &&
    !isHeaderLabelText(texts[0]) &&
    !isFooterText(texts[0])
  );
}

function groupNameOf(state: ParserState, headerRow: number): string {
  const candidates: string[] = [];
  for (const row of [headerRow, headerRow - 1, headerRow - 2]) {
    if (row < 0) continue;
    for (let col = 0; col < state.grid.width; col += 1) {
      const text = textAt(state, row, col);
      if (!isBlank(text)) candidates.push(text);
    }
  }
  for (const candidate of candidates) {
    if (!candidate.includes("明细")) continue;
    const cleaned = cleanGroupName(candidate, state.fields.order_no ?? "");
    if (cleaned.length >= 2 && cleaned.length <= 20) return cleaned;
  }
  const headerText = Array.from({ length: state.grid.width }, (_, col) =>
    textAt(state, headerRow, col),
  ).join(" ");
  if (headerText.includes("伞头")) return "伞头明细";
  if (headerText.includes("伞布")) return "伞布明细";
  return "明细";
}

function cleanGroupName(text: string, orderNo: string): string {
  let name = collapse(text);
  if (orderNo && name.toLowerCase().startsWith(orderNo.toLowerCase())) {
    name = name.slice(orderNo.length).trim();
  }
  name = name.replace(/^[A-Za-z]{1,5}\d[\w\-]*\s*/, "").trim();
  name = name.replace(/[（(][^（）()]*[）)]/g, " ").trim();
  return collapse(name);
}

export function collectUnrecognizedHeader(state: ParserState, layout: Layout | null): void {
  const lastRow = layout ? layout.headerRow - 1 : Math.min(state.grid.cells.length, 12) - 1;
  for (let row = 1; row <= lastRow; row += 1) {
    for (let col = 0; col < state.grid.width; col += 1) {
      if (state.consumed.has(consumedKey(row, col))) continue;
      const text = textAt(state, row, col);
      if (isBlank(text)) continue;
      if (isHeaderLabelText(text) || isFooterText(text)) continue;
      const key = labelKey(text);
      if (/^注意/.test(key) || /^厦\s*门/.test(collapse(text))) continue;
      const clean = collapse(text);
      if (clean.length > 80) continue;
      state.unrecognized.push({ where: addressOf(row, col, state.grid), text: clean.slice(0, 200) });
    }
  }
  if (state.unrecognized.length > 40) {
    const overflow = state.unrecognized.length - 40;
    state.unrecognized = state.unrecognized.slice(0, 40);
    state.warnings.push(`另有 ${overflow} 处内容没认出来（见原文件），请按需在表单里手工补`);
  }
}

export function noteOneOrderPerFile(state: ParserState, layout: Layout | null): void {
  if (state.grid.otherSheets.length) {
    state.warnings.push(
      `这个文件还有 ${state.grid.otherSheets.length} 张有内容的表（${state.grid.otherSheets.slice(0, 5).join("、")}），只读了第一张「${state.grid.sheetName}」—— 补录一份文件按一张单处理，其余请另存成单张再传`,
    );
  }
  const lastRow = layout ? layout.headerRow - 1 : Math.min(state.grid.cells.length, 12) - 1;
  const aliases = HEADER_FIELDS.find(([key]) => key === "order_no")![2].map((alias) =>
    labelKey(alias),
  );
  const positions: string[] = [];
  for (let row = 0; row <= lastRow; row += 1) {
    for (let col = 0; col < state.grid.width; col += 1) {
      const key = labelKey(textAt(state, row, col));
      if (!key) continue;
      if (aliases.some((alias) => key.startsWith(alias))) {
        positions.push(addressOf(row, col, state.grid));
      }
    }
  }
  if (positions.length > 1) {
    state.warnings.push(
      `表头里出现了 ${positions.length} 处「单号」字样（${positions.slice(0, 5).join("、")}），只取了第一处「${state.fields.order_no ?? "（空）"}」—— 如果这其实是多张单，请拆成一份一张再传`,
    );
  }
}

export function fillMissingWarnings(state: ParserState): void {
  if (!state.fields.order_no) {
    state.warnings.push("没读到「客户单号」，订单号请手工填（系统里不能重号）");
  }
  if (!state.fields.order_date) state.warnings.push("没读到「下单日期」，请手工填");
  if (!state.fields.product_name) state.warnings.push("没读到「品名规格」，请手工填");
  if (!state.fields.quantity) state.warnings.push("没读到「数量」，请手工填");
  if (!state.fields.unit) state.warnings.push("数量那一格没带单位，单位请在表单里选");
  if (!state.details.length) {
    state.warnings.push("没读到「细分明细」（伞布/伞头的花色与数量表），如有请手工补");
  }
  const detailTotal = state.details.reduce((sum, row) => sum + (Number(row.quantity) || 0), 0);
  const quantity = Number(state.fields.quantity ?? "");
  if (
    state.details.length &&
    Number.isFinite(quantity) &&
    quantity > 0 &&
    Math.abs(detailTotal - quantity) > 0.001
  ) {
    state.warnings.push(
      `细分明细合计 ${formatNumber(detailTotal)} 与标题数量 ${formatNumber(quantity)} 不一致，请核对`,
    );
  }
}
