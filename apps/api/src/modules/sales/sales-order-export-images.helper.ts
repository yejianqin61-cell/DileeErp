import { UnprocessableEntityException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { beijingDate } from "../../platform/time/beijing-time";
import { isMaterialCategoryKey, MATERIAL_CATEGORY_LABELS } from "./sales-material-labels";
import {
  DETAIL_IMAGE_BOX,
  DETAIL_IMAGE_ROW_HEIGHT,
  DETAIL_IMAGE_STACK_GAP,
  IMAGE_BOX,
  IMAGE_SLOT_LIMIT,
  MAX_SELECTED_IMAGE_BYTES,
  MAX_SELECTED_IMAGE_TOTAL,
  type ExportImageAsset,
  type ExportImageCandidate,
  type ExportImageEntry,
  type ExportImageKind,
  type ExportImagePosition,
  type ExportImageRow,
  type ExportMaterial,
  type ExportMaterialExtraRow,
  type ExportOrder,
  type ExportOrderDetailRow,
  type ExportOrderImageSummary,
  type ExportSpecKey,
  type ProductionSheetDetailImage,
  type ProductionSheetDocument,
  type ProductionSheetImage,
  type SelectedImageInput,
} from "./sales-order-export.types";
import { specScalarRow } from "./sales-orders.service";

export function materialExtraRefKey(extraId: string): string {
  return `extra:${extraId}`;
}

export function detailImageRefKey(detailId: string): string {
  return `detail:${detailId}`;
}

export function imageRefKey(baseKey: string, imageSlot: number): string {
  return imageSlot === 0 ? baseKey : `${baseKey}#${imageSlot + 1}`;
}

export function parseImageRefKey(specKey: string): { base_key: string; image_slot: number } {
  const match = /^(.*)#([23])$/.exec(specKey);
  if (!match) return { base_key: specKey, image_slot: 0 };
  return { base_key: match[1], image_slot: Number(match[2]) - 1 };
}

export function materialRefText(material: {
  materialCode?: string | null;
  name?: string | null;
  specificationModel?: string | null;
  color?: string | null;
}): string {
  return [material.materialCode, material.name, material.specificationModel, material.color]
    .map((part) => (part ?? "").trim())
    .filter(Boolean)
    .join(" ");
}

function materialNameOf(material: {
  name?: string | null;
  specificationModel?: string | null;
  color?: string | null;
}): string {
  return [material.name, material.specificationModel, material.color]
    .map((part) => (part ?? "").trim())
    .filter(Boolean)
    .join(" ");
}

function extraContent(extra: ExportMaterialExtraRow, index: number): string {
  return (
    (extra.content ?? "").trim() ||
    materialRefText(extra.material ?? {}) ||
    `第 ${index + 1} 款`
  );
}

function scaleToBox(
  aspect: { width: number; height: number },
  box: number,
): { width: number; height: number } {
  if (
    !Number.isFinite(aspect.width) ||
    !Number.isFinite(aspect.height) ||
    aspect.width <= 0 ||
    aspect.height <= 0
  ) {
    return { width: box, height: box };
  }
  const longest = Math.max(aspect.width, aspect.height);
  const scale = Math.min(1, box / longest);
  return {
    width: Math.max(1, Math.round(aspect.width * scale)),
    height: Math.max(1, Math.round(aspect.height * scale)),
  };
}

export function imageBoxFor(aspect: { width: number; height: number }): {
  width: number;
  height: number;
} {
  return scaleToBox(aspect, IMAGE_BOX);
}

export function detailImageBoxFor(aspect: { width: number; height: number }): {
  width: number;
  height: number;
} {
  return scaleToBox(aspect, DETAIL_IMAGE_BOX);
}

export function detailImageStackHeight(heights: readonly number[]): number {
  const valid = heights.filter((height) => Number.isFinite(height) && height > 0);
  if (!valid.length) return 0;
  return (
    valid.reduce((sum, height) => sum + height, 0) +
    DETAIL_IMAGE_STACK_GAP * (valid.length - 1)
  );
}

export function detailImageStackRowHeight(heights: readonly number[]): number {
  const pixels = detailImageStackHeight(heights);
  return Math.max(DETAIL_IMAGE_ROW_HEIGHT, Math.ceil((pixels * 3) / 4));
}

export function detailImageStackOffset(topPx: number, rowHeightPoints: number): number {
  if (
    !Number.isFinite(topPx) ||
    topPx <= 0 ||
    !Number.isFinite(rowHeightPoints) ||
    rowHeightPoints <= 0
  ) {
    return 0;
  }
  return (topPx * 9525) / (rowHeightPoints * 10000);
}

export function specDetailLabelsOf(order: Record<string, unknown>): Record<string, unknown> | null {
  const fromRequestKey = order.spec_detail_labels;
  const raw =
    fromRequestKey === undefined || fromRequestKey === null
      ? order.specDetailLabels
      : fromRequestKey;
  return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
}

export function dotDate(value: Date | string | null | undefined): string {
  if (!value) return "";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const [year, month, day] = beijingDate(date).split("-");
  return `${year}.${Number(month)}.${Number(day)}`;
}

export function trimDecimal(value: string): string {
  let text = value.trim();
  if (!text) return "";
  if (/[eE]/.test(text)) {
    try {
      const dec = new Prisma.Decimal(text);
      if (dec.isFinite()) text = dec.toFixed();
    } catch {
      return text;
    }
  }
  return text.includes(".") ? text.replace(/\.?0+$/, "") : text;
}

function hasDetailQuantity(value: unknown): value is Prisma.Decimal | string | number {
  return value !== null && value !== undefined && String(value).trim() !== "";
}

export function groupDetailsWithPositions(lines: ExportOrder["specDetails"]): {
  groups: ProductionSheetDocument["detailGroups"];
  lineIds: Array<Array<string | null>>;
} {
  const groups: ProductionSheetDocument["detailGroups"] = [];
  const lineIds: Array<Array<string | null>> = [];
  for (const line of lines) {
    let groupIndex = groups.findIndex((item) => item.groupName === line.groupName);
    if (groupIndex < 0) {
      groupIndex = groups.length;
      groups.push({ groupName: line.groupName, lines: [] });
      lineIds.push([]);
    }
    groups[groupIndex].lines.push({
      name: line.name,
      color: line.color ?? "",
      barcode: line.barcode ?? "",
      quantity: !hasDetailQuantity(line.quantity) ? "" : trimDecimal(line.quantity.toString()),
      unit: line.unit ?? "",
    });
    lineIds[groupIndex].push(line.id ?? null);
  }
  return { groups, lineIds };
}

export function groupDetails(
  lines: ExportOrder["specDetails"],
): ProductionSheetDocument["detailGroups"] {
  return groupDetailsWithPositions(lines).groups;
}

export function quantityNotice(order: ExportOrder): string | null {
  const lines = order.specDetails.filter((line) => hasDetailQuantity(line.quantity));
  if (!lines.length) return null;
  const total = lines.reduce((sum, line) => sum.plus(line.quantity ?? 0), new Prisma.Decimal(0));
  return total.eq(order.quantity)
    ? null
    : `明细数量合计 ${trimDecimal(total.toFixed())} 与单头数量 ${trimDecimal(new Prisma.Decimal(order.quantity).toFixed())} ${order.unit} 不一致，请核对`;
}

function materialImageOf(material: ExportMaterial | null): ExportImageAsset | null {
  if (!material?.image) return null;
  return {
    id: null,
    width: material.image.width,
    height: material.image.height,
    sha256: material.image.sha256,
  };
}

function liveRowImage(image: ExportOrderImageSummary | null | undefined): ExportImageAsset | null {
  if (!image) return null;
  return { id: image.id, width: image.width, height: image.height, sha256: image.sha256 };
}

function liveRowImages(
  images: ReadonlyArray<ExportOrderImageSummary | null | undefined>,
): ExportImageAsset[] {
  const assets: ExportImageAsset[] = [];
  for (const image of images) {
    const asset = liveRowImage(image);
    if (asset) assets.push(asset);
    if (assets.length >= IMAGE_SLOT_LIMIT) break;
  }
  return assets;
}

function exportImageUrl(row: ExportImageRow, orderId: string): string {
  if (row.image_source === "row" && row.image.id) {
    return `/api/v1/sales-orders/${orderId}/images/${row.image.id}?v=${encodeURIComponent(row.image.sha256)}`;
  }
  return `/api/v1/materials/${row.material?.id ?? ""}/image?v=${encodeURIComponent(row.image.sha256)}`;
}

function checkSelectedImage(buffer: Buffer, specKey: string): Buffer {
  if (!buffer?.length) {
    throw invalidImage(specKey, "图片内容为空，请重新勾选后再导出");
  }
  if (buffer.length > MAX_SELECTED_IMAGE_BYTES) {
    throw invalidImage(
      specKey,
      `单张图片超过 ${MAX_SELECTED_IMAGE_BYTES / 1024 / 1024}MB，请重新导出`,
    );
  }
  if (
    buffer.length < 4 ||
    buffer[0] !== 0xff ||
    buffer[1] !== 0xd8 ||
    buffer[2] !== 0xff ||
    buffer[3] === 0x00 ||
    buffer[3] === 0xd8 ||
    buffer[3] === 0xd9
  ) {
    throw invalidImage(
      specKey,
      "图片不是 JPEG（Excel 需要 JPEG/PNG 才能显示，WebP 在 Excel 里是红叉），请重新导出",
    );
  }
  return buffer;
}

function invalidImage(specKey: string, message: string) {
  return new UnprocessableEntityException({
    code: "PRODUCTION_SHEET_IMAGE_INVALID",
    message,
    details: [{ spec_key: specKey }],
  });
}

function unsupportedImage(
  position: Pick<ExportImagePosition, "label" | "kind"> | undefined,
  specKey: string,
): UnprocessableEntityException {
  const label = position?.label ?? specKey;
  const message =
    position?.kind === "detail"
      ? `「${label}」这一行没有可导出的图片：请先在销售单编辑页给该明细行上传图片`
      : position?.kind === "extra"
        ? `「${label}」这一行没有可导出的图片：请先在销售单编辑页给该行上传图片，或给它引用的物料上传图片`
        : `「${label}」这一格没有可导出的物料图片：请先在【采购 → 物料清单】给它引用的物料上传图片`;
  return new UnprocessableEntityException({
    code: "PRODUCTION_SHEET_IMAGE_UNSUPPORTED",
    message,
    details: [{ spec_key: specKey }],
  });
}

export function buildExportImagePositions(order: ExportOrder): ExportImagePosition[] {
  const positions: ExportImagePosition[] = [];
  const spec = specScalarRow(order as unknown as Record<string, unknown>);
  const specText = (key: string): string => (spec[key as ExportSpecKey] ?? "").trim();
  const materialByKey = new Map<string, ExportMaterial>(
    (order.materialRefs ?? []).map((ref) => [ref.specKey, ref.material]),
  );

  const slotRowsByKey = new Map<
    string,
    Array<{ slotIndex: number; image: ExportOrderImageSummary | null }>
  >();
  for (const slot of order.slotImages ?? []) {
    slotRowsByKey.set(slot.specKey, [
      ...(slotRowsByKey.get(slot.specKey) ?? []),
      { slotIndex: slot.slotIndex ?? 0, image: slot.image },
    ]);
  }
  const ownSlotImages = (specKey: string): ExportImageAsset[] =>
    liveRowImages(
      (slotRowsByKey.get(specKey) ?? [])
        .sort((left, right) => left.slotIndex - right.slotIndex)
        .map((row) => row.image),
    );

  const extrasByCategory = new Map<string, ExportMaterialExtraRow[]>();
  const freeExtras: ExportMaterialExtraRow[] = [];
  for (const extra of order.materialExtras ?? []) {
    const specKey = (extra.specKey ?? "").trim();
    if (specKey && isMaterialCategoryKey(specKey)) {
      extrasByCategory.set(specKey, [...(extrasByCategory.get(specKey) ?? []), extra]);
      continue;
    }
    freeExtras.push(extra);
  }

  const makePosition = (input: {
    base_key: string;
    label: string;
    kind: ExportImageKind;
    material: ExportMaterial | null;
    ownImages: ExportImageAsset[];
    materialImage: ExportImageAsset | null;
    content: string;
    groupIndex?: number;
    lineIndex?: number;
  }): ExportImagePosition => {
    const detail = input.material ? materialNameOf(input.material) : "";
    const content = input.content.trim();
    const sheetLabel = input.material
      ? `${input.label}：${input.material.materialCode}${detail ? ` ${detail}` : ""}`
      : content
        ? `${input.label}：${content}`
        : input.label;
    const images: ExportImageEntry[] = input.ownImages.length
      ? input.ownImages.map((image) => ({ image, source: "row" as const }))
      : input.materialImage
        ? [{ image: input.materialImage, source: "material" as const }]
        : [];
    return {
      base_key: input.base_key,
      label: input.label,
      kind: input.kind,
      material: input.material,
      sheetLabel,
      images,
      groupIndex: input.groupIndex,
      lineIndex: input.lineIndex,
    };
  };

  for (const [key, label] of MATERIAL_CATEGORY_LABELS as ReadonlyArray<readonly [string, string]>) {
    const material = materialByKey.get(key) ?? null;
    positions.push(
      makePosition({
        base_key: key,
        label,
        kind: "material",
        material,
        ownImages: ownSlotImages(key),
        materialImage: materialImageOf(material),
        content: specText(key),
      }),
    );
    for (const [index, extra] of (extrasByCategory.get(key) ?? []).entries()) {
      positions.push(
        makePosition({
          base_key: materialExtraRefKey(extra.id),
          label: (extra.label ?? "").trim() || label,
          kind: "extra",
          material: extra.material ?? null,
          ownImages: liveRowImages([extra.image, extra.image2, extra.image3]),
          materialImage: materialImageOf(extra.material ?? null),
          content: extraContent(extra, index),
        }),
      );
    }
  }
  for (const [index, extra] of freeExtras.entries()) {
    positions.push(
      makePosition({
        base_key: materialExtraRefKey(extra.id),
        label: (extra.label ?? "").trim() || "其它",
        kind: "extra",
        material: extra.material ?? null,
        ownImages: liveRowImages([extra.image, extra.image2, extra.image3]),
        materialImage: materialImageOf(extra.material ?? null),
        content: extraContent(extra, index),
      }),
    );
  }

  const detailPath = groupDetailsWithPositions(order.specDetails ?? []);
  const detailById = new Map<string, ExportOrderDetailRow>();
  for (const line of order.specDetails ?? []) {
    if (line.id) detailById.set(line.id, line);
  }
  for (let groupIndex = 0; groupIndex < detailPath.groups.length; groupIndex += 1) {
    const group = detailPath.groups[groupIndex];
    for (let lineIndex = 0; lineIndex < group.lines.length; lineIndex += 1) {
      const id = detailPath.lineIds[groupIndex]?.[lineIndex] ?? null;
      if (!id) continue;
      const line = detailById.get(id);
      positions.push(
        makePosition({
          base_key: detailImageRefKey(id),
          label: `${group.groupName}：${group.lines[lineIndex].name}`,
          kind: "detail",
          material: null,
          ownImages: liveRowImages([line?.image, line?.image2, line?.image3]),
          materialImage: null,
          content: "",
          groupIndex,
          lineIndex,
        }),
      );
    }
  }
  return positions;
}

function imageRowOf(
  position: ExportImagePosition,
  entry: ExportImageEntry,
  imageSlot: number,
  rank: number,
): ExportImageRow {
  const imageNumber = imageSlot + 1;
  return {
    base_key: position.base_key,
    spec_key: imageSlot === 0 ? position.base_key : `${position.base_key}#${imageNumber}`,
    image_slot: imageSlot,
    rank,
    label: imageSlot === 0 ? position.label : `${position.label}（第 ${imageNumber} 张）`,
    kind: position.kind,
    material: position.material,
    image: entry.image,
    image_source: entry.source,
    sheetLabel:
      imageSlot === 0 ? position.sheetLabel : `${position.sheetLabel}（第 ${imageNumber} 张）`,
    groupIndex: position.groupIndex,
    lineIndex: position.lineIndex,
  };
}

export function buildExportImageRows(order: ExportOrder): ExportImageRow[] {
  const rows: ExportImageRow[] = [];
  for (const position of buildExportImagePositions(order)) {
    position.images.forEach((entry, imageSlot) =>
      rows.push(imageRowOf(position, entry, imageSlot, rows.length)),
    );
  }
  return rows;
}

export function toExportImageCandidate(row: ExportImageRow, orderId: string): ExportImageCandidate {
  return {
    spec_key: row.spec_key,
    base_key: row.base_key,
    image_slot: row.image_slot,
    label: row.label,
    kind: row.kind,
    material_id: row.material?.id ?? null,
    material_code: row.material?.materialCode ?? null,
    material_name: row.material ? materialNameOf(row.material) : null,
    has_image: true,
    image_version: row.image.sha256,
    image_source: row.image_source,
    image_id: row.image_source === "row" ? row.image.id : null,
    image_url: exportImageUrl(row, orderId),
  };
}

export function resolveSelectedExportImages(
  order: ExportOrder,
  selected: ReadonlyArray<SelectedImageInput>,
): {
  sheetImages: ProductionSheetImage[];
  detailImages: ProductionSheetDetailImage[];
} {
  const positions = new Map(
    buildExportImagePositions(order).map((position) => [position.base_key, position]),
  );
  const rows = new Map(buildExportImageRows(order).map((row) => [row.spec_key, row]));
  const sheetImages: ProductionSheetImage[] = [];
  const detailImages: ProductionSheetDetailImage[] = [];
  const seenKeys = new Set<string>();
  let total = 0;
  for (const item of selected) {
    const row = rows.get(item.spec_key);
    if (!row) {
      throw unsupportedImage(positions.get(parseImageRefKey(item.spec_key).base_key), item.spec_key);
    }
    const buffer = checkSelectedImage(item.buffer, item.spec_key);
    if (seenKeys.has(item.spec_key)) continue;
    seenKeys.add(item.spec_key);
    total += buffer.length;
    if (total > MAX_SELECTED_IMAGE_TOTAL) {
      throw invalidImage(
        item.spec_key,
        `本次勾选的图片合计超过 ${MAX_SELECTED_IMAGE_TOTAL / 1024 / 1024}MB：请少勾几张，或换更小的图`,
      );
    }
    const aspect = { width: row.image.width, height: row.image.height };
    if (row.kind === "detail" && row.groupIndex !== undefined && row.lineIndex !== undefined) {
      detailImages.push({
        groupIndex: row.groupIndex,
        lineIndex: row.lineIndex,
        image_slot: row.image_slot,
        rank: row.rank,
        label: row.label,
        buffer,
        aspect,
      });
      continue;
    }
    sheetImages.push({
      label: row.sheetLabel,
      image_slot: row.image_slot,
      rank: row.rank,
      buffer,
      aspect,
    });
  }
  const byRank = (left: { rank: number }, right: { rank: number }) => left.rank - right.rank;
  return { sheetImages: sheetImages.sort(byRank), detailImages: detailImages.sort(byRank) };
}
