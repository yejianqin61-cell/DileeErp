import type { Prisma } from "@prisma/client";
import type { SPEC_SCALAR_FIELDS } from "./sales-orders.service";

export const EXPORT_MATERIAL_SELECT = {
  id: true,
  materialCode: true,
  name: true,
  specificationModel: true,
  color: true,
  image: { select: { width: true, height: true, sha256: true } },
} as const;

export const EXPORT_ROW_IMAGE_SELECT = {
  id: true,
  width: true,
  height: true,
  byteSize: true,
  sha256: true,
} as const;

export const IMAGE_BOX = 130;
export const MAX_SELECTED_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_SELECTED_IMAGE_TOTAL = 12 * 1024 * 1024;

export const DETAIL_IMAGE_BOX = 56;
export const DETAIL_IMAGE_ROW_HEIGHT = 44;
export const DETAIL_IMAGE_COLUMN = 2;
export const DETAIL_IMAGE_STACK_GAP = 2;
export const IMAGE_SLOT_LIMIT = 3;

export type ExportSpecKey = (typeof SPEC_SCALAR_FIELDS)[number][0];

export type SelectedImageInput = { spec_key: string; buffer: Buffer };
export type ExportImageSource = "row" | "material";
export type ExportImageKind = "material" | "extra" | "detail";

export type ExportImageCandidate = {
  spec_key: string;
  base_key: string;
  image_slot: number;
  label: string;
  kind: ExportImageKind;
  material_id: string | null;
  material_code: string | null;
  material_name: string | null;
  has_image: boolean;
  image_version: string | null;
  image_source: ExportImageSource;
  image_id: string | null;
  image_url: string;
};

export type ProductionSheetImage = {
  label: string;
  buffer: Buffer;
  aspect: { width: number; height: number };
  image_slot: number;
  rank: number;
};

export type ProductionSheetDetailImage = {
  groupIndex: number;
  lineIndex: number;
  image_slot: number;
  rank: number;
  label: string;
  buffer: Buffer;
  aspect: { width: number; height: number };
};

export type ExportOrderImageSummary = {
  id: string;
  width: number;
  height: number;
  byteSize: number;
  sha256: string;
};

export type ExportOrder = {
  orderNo: string;
  itemNo: string | null;
  specDetailLabels?: Record<string, string> | null;
  orderDate: Date;
  deliveryDate: Date | null;
  productName: string;
  productSpec: string | null;
  quantity: Prisma.Decimal;
  unit: string;
  createdBy: string;
  customer: { name: string; countryRegion: string | null } | null;
  specDetails: Array<{
    id?: string;
    groupName: string;
    name: string;
    color: string | null;
    barcode: string | null;
    quantity: Prisma.Decimal | null;
    unit: string | null;
    image?: ExportOrderImageSummary | null;
    image2?: ExportOrderImageSummary | null;
    image3?: ExportOrderImageSummary | null;
  }>;
  materialRefs?: Array<{
    specKey: string;
    material: {
      id: string;
      materialCode: string;
      name: string;
      specificationModel: string | null;
      color: string | null;
      image: { width: number; height: number; sha256: string } | null;
    };
  }>;
  materialExtras?: Array<{
    id: string;
    label: string;
    content: string | null;
    sortOrder: number;
    specKey?: string | null;
    image?: ExportOrderImageSummary | null;
    image2?: ExportOrderImageSummary | null;
    image3?: ExportOrderImageSummary | null;
    material: {
      id: string;
      materialCode: string;
      name: string;
      specificationModel: string | null;
      color: string | null;
      image: { width: number; height: number; sha256: string } | null;
    } | null;
  }>;
  slotImages?: Array<{
    specKey: string;
    slotIndex?: number;
    image: ExportOrderImageSummary | null;
  }>;
};

export type ExportMaterial = NonNullable<ExportOrder["materialRefs"]>[number]["material"];
export type ExportMaterialExtraRow = NonNullable<ExportOrder["materialExtras"]>[number];
export type ExportOrderDetailRow = ExportOrder["specDetails"][number];
export type ExportImageAsset = { id: string | null; width: number; height: number; sha256: string };
export type ExportImageEntry = { image: ExportImageAsset; source: ExportImageSource };

export type ExportImagePosition = {
  base_key: string;
  label: string;
  kind: ExportImageKind;
  material: ExportMaterial | null;
  sheetLabel: string;
  images: ExportImageEntry[];
  groupIndex?: number;
  lineIndex?: number;
};

export type ExportImageRow = {
  base_key: string;
  spec_key: string;
  image_slot: number;
  rank: number;
  label: string;
  kind: ExportImageKind;
  material: ExportMaterial | null;
  image: ExportImageAsset;
  image_source: ExportImageSource;
  sheetLabel: string;
  groupIndex?: number;
  lineIndex?: number;
};

export type ProductionSheetDocument = {
  company: string;
  factory: string;
  orderNo: string;
  itemNo: string;
  customerName: string;
  orderDate: string;
  quantityText: string;
  productSpecText: string;
  region: string;
  completionText: string;
  attentionNote: string;
  materialLines: Array<{ label: string; value: string }>;
  processLines: Array<{ label: string; value: string }>;
  detailGroups: Array<{
    groupName: string;
    lines: Array<{
      name: string;
      color: string;
      barcode: string;
      quantity: string;
      unit: string;
    }>;
  }>;
  detailLabels: Record<string, string>;
  fabricUsage: Array<{ label: string; value: string }>;
  shippingMarkFront: string;
  shippingMarkSide: string;
  makerName: string;
  madeAt: string;
  quantityNotice: string | null;
};
