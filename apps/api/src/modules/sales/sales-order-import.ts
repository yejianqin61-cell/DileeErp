/**
 * 销售单 Excel 补录纯函数解析器（无数据库或框架依赖，可独立单测）。
 * 18 个材料类目单一真源复用 MATERIAL_CATEGORY_LABELS。
 */

import {
  MATERIAL_CATEGORY_LABELS,
  materialCategoryLabel,
  type MaterialCategoryKey,
} from "./sales-material-labels";
import {
  addressOf,
  classifyLabel,
  collapse,
  FABRIC_LABELS,
  fabricKey,
  isBlank,
  isFooterText,
  labelKey,
  parseImportDate,
  parseQuantityCell,
  PROCESS_LABELS,
  readGrid,
  SALES_ORDER_IMPORT_MAX_DETAIL_ROWS,
  SALES_ORDER_IMPORT_MAX_ROWS,
  type CellRange,
  type ImportedDetailRow,
  type ImportedFact,
  type ImportedMaterialExtra,
  type ImportedUnknown,
  type Layout,
  type ParsedSalesOrder,
  type ParserState,
  type Segment,
} from "./sales-order-import-labels.helper";
import {
  assignField,
  collectUnrecognizedHeader,
  consumeDetailTables,
  consumedKey,
  fillMissingWarnings,
  findLayout,
  firstNonEmpty,
  noteOneOrderPerFile,
  readHeaderFields,
  recordFact,
  textAt,
} from "./sales-order-import-sections.helper";
import {
  MATERIAL_EXTRA_CONTENT_MAX_LENGTH,
  MATERIAL_EXTRA_LABEL_MAX_LENGTH,
  MATERIAL_EXTRA_LIMIT,
} from "./sales-orders.service";

void MATERIAL_CATEGORY_LABELS;

export {
  SALES_ORDER_IMPORT_MAX_DETAIL_ROWS,
  SALES_ORDER_IMPORT_MAX_ROWS,
  parseImportDate,
  parseQuantityCell,
};
export type {
  ImportedDetailRow,
  ImportedFact,
  ImportedMaterialExtra,
  ImportedUnknown,
  ParsedSalesOrder,
};

export function parseSalesOrderWorkbook(buffer: Buffer): ParsedSalesOrder {
  const grid = readGrid(buffer);
  const state: ParserState = {
    grid,
    fields: {},
    details: [],
    extras: [],
    recognized: [],
    unrecognized: [],
    warnings: [],
    consumed: new Set(),
  };
  const layout = findLayout(grid);
  if (layout) consumeDetailTables(state, layout);
  readHeaderFields(state, layout);
  if (layout) readBody(state, layout);
  collectUnrecognizedHeader(state, layout);
  noteOneOrderPerFile(state, layout);
  fillMissingWarnings(state);
  return {
    sheet_name: grid.sheetName,
    fields: state.fields,
    details: state.details,
    extras: state.extras,
    recognized: state.recognized,
    unrecognized: state.unrecognized,
    warnings: state.warnings,
  };
}

function readBody(state: ParserState, layout: Layout): void {
  type LastMaterialSlot =
    | { target: "field"; key: string; row: number }
    | { target: "extra"; extraIndex: number; row: number };
  let lastMaterial: LastMaterialSlot | null = null;
  for (let row = layout.headerRow + 1; row < state.grid.cells.length; row += 1) {
    if (isRowConsumed(state, row)) continue;
    const rowText = collectRowLabels(state, row);
    if (/材料到货状态/.test(rowText)) break;
    const segments = splitSegments(state, row, layout);
    if (!segments.length) {
      const firstCol = firstContentCol(state, row);
      if (lastMaterial && row === lastMaterial.row + 1 && firstCol > 0) {
        const texts = collectValues(state, row, 0, layout.materialEnd);
        if (texts) {
          if (lastMaterial.target === "field") {
            appendField(state, lastMaterial.key, texts, { row, col: firstCol });
          } else {
            const extraRow = state.extras[lastMaterial.extraIndex];
            if (extraRow) {
              extraRow.content = `${extraRow.content} ${texts}`
                .trim()
                .slice(0, MATERIAL_EXTRA_CONTENT_MAX_LENGTH);
            }
          }
          lastMaterial.row = row;
        }
      }
      continue;
    }
    if (
      segments.length === 1 &&
      segments[0].segment.kind === "unknown" &&
      isBlank(textAt(state, row, layout.materialEnd))
    ) {
      const extraValues: string[] = [];
      for (let col = layout.materialEnd; col < state.grid.width; col += 1) {
        if (state.consumed.has(consumedKey(row, col))) continue;
        const text = textAt(state, row, col);
        if (isBlank(text) || classifyLabel(text) || isFooterText(text)) continue;
        extraValues.push(text);
        state.consumed.add(consumedKey(row, col));
      }
      if (extraValues.length) {
        segments[0].value = collapse([segments[0].value, ...extraValues].join(" "));
      }
    }
    for (const item of segments) {
      const { segment, value, target } = item;
      if (segment.kind === "mark") {
        const resolved = value || markValueBelow(state, row, segment.col);
        if (resolved) assignField(state, segment.key, segment.label, resolved, target, 2000);
        continue;
      }
      if (segment.kind === "fabric") {
        const cleaned = stripFabricUnit(value);
        if (cleaned) {
          assignField(state, segment.key, segment.label, cleaned, target, 30);
        } else if (value.trim()) {
          state.warnings.push(`「${segment.label}」原文「${value.trim()}」不是数值，未自动填入布量，请手工核对`);
        }
        continue;
      }
      if (segment.kind === "material") {
        const text = value || materialValueBelow(state, row, segment.col);
        if (!text) continue;
        if (!state.fields[segment.key]) {
          assignField(state, segment.key, segment.label, text, target, 1000);
          lastMaterial = { target: "field", key: segment.key, row };
        } else {
          const extraIndex = addExtra(state, segment.label, text, segment.key, target);
          if (extraIndex >= 0) lastMaterial = { target: "extra", extraIndex, row };
        }
        continue;
      }
      if (value) addExtra(state, truncateLabel(segment.label), value, null, target);
    }
  }
  readProcessLines(state, layout);
}

function isRowConsumed(state: ParserState, row: number): boolean {
  return (state.grid.cells[row] ?? []).every((_, col) => state.consumed.has(consumedKey(row, col)));
}

function collectRowLabels(state: ParserState, row: number): string {
  return (state.grid.cells[row] ?? [])
    .map((cell) => cell.text)
    .filter((text) => !isBlank(text))
    .join(" ");
}

function firstContentCol(state: ParserState, row: number): number {
  const line = state.grid.cells[row] ?? [];
  for (let col = 0; col < line.length; col += 1) {
    if (state.consumed.has(consumedKey(row, col))) continue;
    if (!isBlank(line[col].text)) return col;
  }
  return -1;
}

function isLabelStart(
  state: ParserState,
  row: number,
  col: number,
  open: Segment | null,
  segment: Segment,
): boolean {
  if (col === firstContentCol(state, row)) return true;
  if (!open) return true;
  if (segmentKey(open) !== segmentKey(segment)) return true;
  return hasContentRight(state, row, col);
}

function segmentKey(segment: Segment): string {
  return segment.kind === "unknown" ? "unknown" : `${segment.kind}:${segment.key}`;
}

function hasContentRight(state: ParserState, row: number, afterCol: number): boolean {
  for (let col = afterCol + 1; col < state.grid.width; col += 1) {
    if (state.consumed.has(consumedKey(row, col))) continue;
    if (!isBlank(textAt(state, row, col))) return true;
  }
  return false;
}

function splitSegments(
  state: ParserState,
  row: number,
  layout: Layout,
): Array<{ segment: Segment; value: string; target: CellRange }> {
  const segments: Array<{ segment: Segment; value: string; target: CellRange }> = [];
  let open: { segment: Segment; texts: string[]; target: CellRange } | null = null;
  const flush = () => {
    if (!open) return;
    const value = collapse(open.texts.join(" "));
    const fabricFromValue = /[（(]?\s*Y\s*\/?\s*DZ\s*[）)]?/i.test(value);
    if (fabricFromValue && open.segment.kind !== "fabric") {
      const fabric = FABRIC_LABELS.find(([, , aliases]) =>
        aliases.some((alias) => fabricKey(open!.segment.label) === labelKey(alias)),
      );
      if (fabric) {
        segments.push({
          segment: { kind: "fabric", key: fabric[0], label: fabric[1], col: open.target.col },
          value,
          target: open.target,
        });
        open = null;
        return;
      }
    }
    segments.push({ segment: open.segment, value, target: open.target });
    open = null;
  };
  for (let col = 0; col < state.grid.width; col += 1) {
    if (state.consumed.has(consumedKey(row, col))) continue;
    const text = textAt(state, row, col);
    if (isBlank(text)) continue;
    const segment = classifyLabel(text);
    if (segment && isLabelStart(state, row, col, open?.segment ?? null, segment)) {
      flush();
      segment.col = col;
      open = { segment, texts: [], target: { row, col } };
      continue;
    }
    if (isFooterText(text)) {
      flush();
      break;
    }
    if (/^注意/.test(labelKey(text))) {
      if (!state.fields.attention_note) {
        const value = text.replace(/^注意[:：]?\s*/, "").slice(0, 2000);
        state.fields.attention_note = value;
        recordFact(state, "attention_note", "注意事项", value, { row, col });
      }
      continue;
    }
    if (/^(布量|材料到货状态|相关图片|包装要求|备注)/.test(labelKey(text))) {
      flush();
      continue;
    }
    if (col < layout.materialEnd || open?.segment.kind === "mark") {
      if (open) {
        open.texts.push(text);
        if (open.segment.kind === "mark") state.consumed.add(consumedKey(row, col));
      } else {
        open = { segment: { kind: "unknown", label: text, col }, texts: [], target: { row, col } };
      }
    }
  }
  flush();
  return segments.filter((item) => item.segment.kind !== "unknown" || item.value !== "");
}

function collectValues(state: ParserState, row: number, from: number, to: number): string {
  const texts: string[] = [];
  for (let col = from; col < Math.min(to, state.grid.width); col += 1) {
    if (state.consumed.has(consumedKey(row, col))) continue;
    const text = textAt(state, row, col);
    if (!isBlank(text) && !classifyLabel(text) && !isFooterText(text)) texts.push(text);
  }
  return collapse(texts.join(" "));
}

function materialValueBelow(state: ParserState, row: number, col: number): string {
  const nextCol = nextLabelColInRow(state, row, col);
  const value = collectValues(state, row + 1, col, nextCol);
  if (value) {
    for (let cursor = col; cursor < nextCol; cursor += 1) {
      state.consumed.add(consumedKey(row + 1, cursor));
    }
  }
  return value;
}

function markValueBelow(state: ParserState, row: number, col: number): string {
  const nextCol = nextLabelColInRow(state, row, col);
  for (let cursor = col; cursor < Math.min(nextCol, state.grid.width); cursor += 1) {
    const text = textAt(state, row + 1, cursor);
    if (!isBlank(text)) {
      state.consumed.add(consumedKey(row + 1, cursor));
      return text;
    }
  }
  return "";
}

function nextLabelColInRow(state: ParserState, row: number, col: number): number {
  for (let cursor = col + 1; cursor < state.grid.width; cursor += 1) {
    if (classifyLabel(textAt(state, row, cursor))) return cursor;
  }
  return state.grid.width;
}

function stripFabricUnit(value: string): string {
  const stripped = collapse(value).replace(/[（(]?\s*Y\s*\/?\s*DZ\s*[）)]?/gi, "").trim();
  return /^\d+(?:\.\d+)?$/.test(stripped) ? stripped : "";
}

function truncateLabel(text: string): string {
  const clean = collapse(text);
  return clean.length > MATERIAL_EXTRA_LABEL_MAX_LENGTH
    ? clean.slice(0, MATERIAL_EXTRA_LABEL_MAX_LENGTH)
    : clean;
}

function appendField(state: ParserState, field: string, value: string, target: CellRange): void {
  const existing = state.fields[field];
  if (!existing) {
    assignField(state, field, materialCategoryLabel(field), value, target, 1000);
    return;
  }
  state.fields[field] = `${existing} ${value}`.trim().slice(0, 1000);
}

function addExtra(
  state: ParserState,
  label: string,
  content: string,
  specKey: MaterialCategoryKey | null,
  target: CellRange,
): number {
  if (state.extras.length >= MATERIAL_EXTRA_LIMIT) {
    state.warnings.push(
      `材料明细超过 ${MATERIAL_EXTRA_LIMIT} 行，多出的行没带过来（请在表单里手工补）`,
    );
    return -1;
  }
  let text = collapse(content);
  if (!text) return -1;
  if (text.length > MATERIAL_EXTRA_CONTENT_MAX_LENGTH) {
    text = text.slice(0, MATERIAL_EXTRA_CONTENT_MAX_LENGTH);
    state.warnings.push(
      `「${label}」的内容超过 ${MATERIAL_EXTRA_CONTENT_MAX_LENGTH} 字，已截到上限`,
    );
  }
  const finalLabel = specKey ? materialCategoryLabel(specKey) : label;
  const nextIndex = state.extras.length;
  state.extras.push({
    label: finalLabel,
    content: text,
    spec_key: specKey,
    sort_order: nextIndex,
  });
  recordFact(
    state,
    specKey ?? "material_extra",
    specKey ? `${finalLabel}（再加一款）` : `其它：${label}`,
    text,
    target,
  );
  return nextIndex;
}

function readProcessLines(state: ParserState, layout: Layout): void {
  for (let row = layout.headerRow + 1; row < state.grid.cells.length; row += 1) {
    if (isRowConsumed(state, row)) continue;
    for (let col = layout.materialEnd; col < state.grid.width; col += 1) {
      if (state.consumed.has(consumedKey(row, col))) continue;
      const text = textAt(state, row, col);
      if (isBlank(text) || classifyLabel(text) || isFooterText(text)) continue;
      const target = { row, col };
      const numbered = /^\s*\d+\s*[.、．)）：:]\s*/.test(text)
        ? text.replace(/^\s*\d+\s*[.、．)）：:]\s*/, "")
        : text;
      const split = /^([^：:]{1,20})[：:]\s*(.*)$/.exec(numbered);
      const labelPart = split ? split[1] : numbered;
      const matched = matchProcessLabel(labelPart) ?? matchProcessLabel(numbered);
      if (!matched) {
        state.unrecognized.push({
          where: addressOf(row, col, state.grid),
          text: collapse(text).slice(0, 200),
        });
        continue;
      }
      let value = split ? split[2] : "";
      if (!value) {
        const right = firstNonEmpty(
          state,
          row,
          col + 1,
          state.grid.width,
          (candidate) => !classifyLabel(candidate) && !isFooterText(candidate),
        );
        if (right) {
          value = right.text;
          state.consumed.add(consumedKey(right.target.row, right.target.col));
        }
      }
      if (!value && !split) {
        const key = labelKey(numbered);
        const aliasKey = labelKey(matched.alias);
        value = key.startsWith(aliasKey)
          ? collapse(numbered).slice(matched.alias.length).trim()
          : collapse(numbered);
      }
      if (!value) {
        state.unrecognized.push({
          where: addressOf(row, col, state.grid),
          text: collapse(text).slice(0, 200),
        });
        continue;
      }
      const existing = state.fields[matched.key];
      if (!existing) {
        state.fields[matched.key] = value.slice(0, 1000);
        recordFact(state, matched.key, matched.label, value.slice(0, 1000), target);
      } else if (!existing.includes(value)) {
        state.fields[matched.key] = `${existing}；${value}`.slice(0, 1000);
        recordFact(state, matched.key, matched.label, value.slice(0, 1000), target);
      }
    }
  }
}

function matchProcessLabel(text: string): { key: string; label: string; alias: string } | null {
  const key = labelKey(text);
  if (!key) return null;
  for (const [, , aliases] of PROCESS_LABELS) {
    const alias = aliases.find((item) => key === labelKey(item));
    if (alias) {
      const found = PROCESS_LABELS.find(([, , list]) => list.includes(alias))!;
      return { key: found[0], label: found[1], alias };
    }
  }
  for (const [, , aliases] of PROCESS_LABELS) {
    const alias = aliases.find((item) => key.startsWith(labelKey(item)));
    if (alias) {
      const found = PROCESS_LABELS.find(([, , list]) => list.includes(alias))!;
      return { key: found[0], label: found[1], alias };
    }
  }
  for (const [, , aliases] of PROCESS_LABELS) {
    const alias = aliases.find((item) => key.includes(labelKey(item)));
    if (alias) {
      const found = PROCESS_LABELS.find(([, , list]) => list.includes(alias))!;
      return { key: found[0], label: found[1], alias };
    }
  }
  return null;
}
