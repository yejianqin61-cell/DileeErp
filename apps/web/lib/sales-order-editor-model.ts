import type { AuditRow } from "../components/data/audit-columns";
import { apiErrorText } from "./api-error-text";
import type { MaterialImageSummary } from "./material-image";
import {
  emptySpecDetailRow,
  materialExtrasFromOrder,
  materialRefsFromOrder,
  ROW_IMAGE_LIMIT,
  rowImagesFrom,
  slotImagesFromOrder,
  SPEC_DETAIL_COLUMNS,
  SPEC_FABRIC_FIELDS,
  SPEC_HEADER_FIELDS,
  SPEC_MATERIAL_FIELDS,
  SPEC_MATERIAL_KEYS,
  SPEC_PROCESS_FIELDS,
  SPEC_SCALAR_KEYS,
  specDetailLabelsFromOrder,
  specFromOrder,
  specPayload,
  type MaterialExtraRow,
  type MaterialRefState,
  type RowImageMeta,
  type RowImages,
  type SlotImages,
  type SpecDetailRow,
} from "./sales-order-spec";

export type Customer = {
  id: string;
  customerCode?: string;
  name: string;
  isActive?: boolean;
  currency?: string | null;
  contacts?: Array<{
    id: string;
    name: string;
    phone?: string | null;
    isDefault?: boolean;
  }>;
};

export type Unit = { id: string; name: string };

export type DetailResponse = AuditRow &
  Record<string, unknown> & {
    id: string;
    orderNo: string;
    status: string;
    customer?: { id: string };
    contact?: { id: string } | null;
    specDetails?: Array<Record<string, unknown>>;
    materialRefs?: Array<Record<string, unknown>>;
    slotImages?: Array<Record<string, unknown>>;
  };

export type OrderNoImpactTarget = { key: string; label: string; count: number };

export type OrderNoImpact = {
  sales_order_id: string;
  current_order_no: string;
  next_order_no: string;
  changed: boolean;
  conflict: {
    order_no: string;
    order_id: string;
    status: string;
    deleted: boolean;
    message: string;
  } | null;
  reason_required: boolean;
  targets: OrderNoImpactTarget[];
  total: number;
  version_snapshots: number;
  reorder_references: number;
};

export type SavedOrder = {
  id: string;
  orderNo: string;
  order_no_changed?: boolean;
  previous_order_no?: string | null;
  released_empty_boms?: Array<{ bom_id?: string; version?: number }>;
};

export type ReorderPreview = {
  source_order_no: string;
  source_order_id: string;
  item_no: string;
  customer_id?: string | null;
  contact_id?: string | null;
  copy: Record<string, unknown>;
  must_fill: string[];
  warnings: string[];
};

export type CopySnapshot = {
  source_order_no: string;
  source_order_id: string;
  source_status?: string;
  customer_id?: string | null;
  contact_id?: string | null;
  copy: Record<string, unknown>;
  must_fill: string[];
  dropped?: { material_refs?: string[]; material_extras?: string[] };
  warnings?: string[];
};

export function savedOrderMessage(saved: SavedOrder, editing: boolean): string {
  if (saved.order_no_changed) return `订单号已改为 ${saved.orderNo}（下游单据已同步）`;
  const released = saved.released_empty_boms?.length ?? 0;
  const base = editing ? "销售单已保存" : `销售单已创建（${saved.orderNo}）`;
  if (!released) return base;
  return `${base}（已自动清理 ${released} 张未填内容的空 BOM：它们没有明细，也没有被采购或生产用过）`;
}

export function orderNoImpactText(impact: OrderNoImpact): string {
  const head = impact.changed
    ? `订单号 ${impact.current_order_no} → ${impact.next_order_no}`
    : `订单号未变（${impact.current_order_no}）`;
  if (impact.conflict) return `${head}。${impact.conflict.message}`;
  const extra = [
    impact.version_snapshots ? `历史版本快照 ${impact.version_snapshots} 条` : "",
    impact.reorder_references ? `别的销售单上的返单来源 ${impact.reorder_references} 条` : "",
  ].filter(Boolean);
  if (!impact.total && !extra.length) {
    return `${head}。这一单还没有下游单据，改号只改销售单本身。`;
  }
  const detail = impact.targets.map((row) => `${row.label} ${row.count}`).join("、");
  const downstream = impact.total
    ? `将同步更新 ${impact.targets.length} 类下游单据共 ${impact.total} 条（${detail}）`
    : "没有下游单据";
  return `${head}。${downstream}${extra.length ? `，另有${extra.join("、")}` : ""}。改完旧单号只留在审计里。`;
}

export const BASE_FIELDS: ReadonlyArray<{
  key: string;
  label: string;
  type?: "textarea" | "date" | "number";
  required?: boolean;
  hint?: string;
}> = [
  {
    key: "order_no",
    label: "订单号",
    required: true,
    hint: "改这里会同步改下游全部单据（采购/生产/入库/应收应付…），保存前会先给你看影响面",
  },
  { key: "external_contract_no", label: "外部合同号" },
  { key: "customer_po_no", label: "客户 PO 号" },
  { key: "product_name", label: "产品名称", required: true },
  { key: "product_spec", label: "产品规格", type: "textarea" },
  { key: "quantity", label: "数量", type: "number", required: true },
  { key: "order_date", label: "下单日期", type: "date", required: true },
  { key: "delivery_date", label: "交货日期", type: "date" },
  { key: "unit_price", label: "单价", type: "number" },
  { key: "total_amount", label: "总金额", type: "number" },
  { key: "tax_rate", label: "税率", type: "number" },
  { key: "settlement_unit_price", label: "结算币价", type: "number" },
  { key: "receivable_amount", label: "应收金额", type: "number" },
  { key: "local_currency_amount", label: "本币金额", type: "number" },
];

export const SETTLEMENT_METHODS: ReadonlyArray<readonly [string, string]> = [
  ["", "（不填）"],
  ["tt", "T/T 电汇"],
  ["letter_of_credit", "信用证"],
  ["cash", "现金"],
  ["monthly", "月结"],
  ["other", "其他"],
];

export const MUST_FILL_FIELDS: ReadonlySet<string> = new Set([
  "order_no",
  "order_date",
  "quantity",
  "delivery_date",
]);

export const FIELD_LABELS: Record<string, string> = {
  ...Object.fromEntries(BASE_FIELDS.map((field) => [field.key, field.label])),
  ...Object.fromEntries(SPEC_HEADER_FIELDS),
  ...Object.fromEntries(SPEC_FABRIC_FIELDS),
  ...Object.fromEntries(SPEC_MATERIAL_FIELDS),
  ...Object.fromEntries(SPEC_PROCESS_FIELDS),
  ...Object.fromEntries(SPEC_DETAIL_COLUMNS),
  spec_details: "细分明细",
  customer_id: "客户",
  contact_id: "联系人",
  settlement_method: "结算方式",
  order_date: "下单日期",
  delivery_date: "交货日期",
  unit: "单位",
  currency: "币种",
  item_no: "货号",
};

export const salesOrderErrorOf = (cause: unknown, fallback: string) =>
  apiErrorText(cause, fallback, FIELD_LABELS);

export function asText(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value);
}

export function rowImageOfSummary(summary: MaterialImageSummary): RowImageMeta {
  return {
    id: summary.id,
    width: summary.width,
    height: summary.height,
    sha256: summary.sha256,
    byteSize: summary.byteSize,
  };
}

export function appendRowImage(images: RowImages, image: RowImageMeta): RowImages {
  if (images.some((item) => item.id === image.id)) return images;
  return [...images, image].slice(0, ROW_IMAGE_LIMIT);
}

export function replaceRowImageAt(
  images: RowImages,
  index: number,
  image: RowImageMeta,
): RowImages {
  if (images.some((item, at) => at !== index && item.id === image.id)) return images;
  return images.map((item, at) => (at === index ? image : item));
}

export function removeRowImageAt(images: RowImages, index: number): RowImages {
  return images.filter((_item, at) => at !== index);
}

export function buildEmptyOrderState(today = new Date().toISOString().slice(0, 10)) {
  return {
    base: {
      order_date: today,
      quantity: "1",
    } as Record<string, string>,
    spec: {} as Record<string, string>,
    details: [emptySpecDetailRow()],
    refs: Object.fromEntries(SPEC_MATERIAL_KEYS.map((key) => [key, null])) as MaterialRefState,
    slotImages: Object.fromEntries(SPEC_MATERIAL_KEYS.map((key) => [key, []])) as SlotImages,
    extras: [] as MaterialExtraRow[],
    detailLabelOverrides: {} as Record<string, string>,
  };
}

export function buildCopiedOrderState(
  payload: {
    customer_id?: string | null;
    contact_id?: string | null;
    item_no?: string | null;
    copy?: Record<string, unknown>;
  },
  options: { fillOrderFields?: boolean } = {},
) {
  const copy = (payload.copy ?? {}) as Record<string, unknown>;
  const text = (value: unknown) => (value === null || value === undefined ? "" : String(value));
  const detailRows = Array.isArray(copy.spec_details)
    ? (copy.spec_details as Array<Record<string, unknown>>).map((row) => ({
        group_name: text(row.group_name),
        name: text(row.name),
        color: text(row.color),
        barcode: text(row.barcode),
        quantity: text(row.quantity),
        unit: text(row.unit),
        images: rowImagesFrom(row),
      }))
    : [];
  return {
    base: {
      order_no: options.fillOrderFields ? text(copy.order_no) : "",
      order_date: options.fillOrderFields ? text(copy.order_date) : "",
      quantity: options.fillOrderFields ? text(copy.quantity) : "",
      delivery_date: options.fillOrderFields ? text(copy.delivery_date) : "",
      customer_id: text(payload.customer_id),
      contact_id: text(payload.contact_id),
      product_name: text(copy.product_name),
      product_spec: text(copy.product_spec),
      unit: text(copy.unit),
      currency: text(copy.currency),
      customer_po_no: text(copy.customer_po_no),
      external_contract_no: text(copy.external_contract_no),
      unit_price: text(copy.unit_price),
      settlement_unit_price: text(copy.settlement_unit_price),
      tax_rate: text(copy.tax_rate),
      settlement_method: text(copy.settlement_method),
      item_no: text(copy.item_no ?? payload.item_no),
    },
    spec: specFromOrder(copy),
    details: detailRows.length ? detailRows : [emptySpecDetailRow()],
    refs: materialRefsFromOrder({ material_refs: copy.material_refs }),
    slotImages: slotImagesFromOrder(copy),
    extras: materialExtrasFromOrder(copy),
    detailLabelOverrides: specDetailLabelsFromOrder(copy),
    copiedExtensionData:
      (copy.extension_data as Record<string, unknown> | undefined) ?? undefined,
  };
}

export function buildDetailOrderState(order: DetailResponse) {
  const rows = (order.specDetails ?? []).map((row) => ({
    group_name: String(row.groupName ?? ""),
    name: String(row.name ?? ""),
    color: String(row.color ?? ""),
    barcode: String(row.barcode ?? ""),
    quantity: asText(row.quantity),
    unit: String(row.unit ?? ""),
    images: rowImagesFrom(row),
  }));
  return {
    base: {
      order_no: String(order.orderNo ?? ""),
      customer_id: String(order.customer?.id ?? ""),
      contact_id: String(order.contact?.id ?? ""),
      external_contract_no: String(order.externalContractNo ?? ""),
      customer_po_no: String(order.customerPoNo ?? ""),
      product_name: String(order.productName ?? ""),
      product_spec: String(order.productSpec ?? ""),
      quantity: String(order.quantity ?? ""),
      unit: String(order.unit ?? ""),
      order_date: String(order.orderDate ?? "").slice(0, 10),
      delivery_date: String(order.deliveryDate ?? "").slice(0, 10),
      currency: String(order.currency ?? ""),
      unit_price: asText(order.unitPrice),
      total_amount: asText(order.totalAmount),
      tax_rate: asText(order.taxRate),
      settlement_unit_price: asText(order.settlementUnitPrice),
      receivable_amount: asText(order.receivableAmount),
      settlement_method: String(order.settlementMethod ?? ""),
      local_currency_amount: asText(order.localCurrencyAmount),
      item_no: String(order.itemNo ?? ""),
    },
    spec: specFromOrder(order),
    refs: materialRefsFromOrder(order),
    slotImages: slotImagesFromOrder(order),
    extras: materialExtrasFromOrder(order),
    detailLabelOverrides: specDetailLabelsFromOrder(order),
    details: rows.length ? rows : [emptySpecDetailRow()],
    status: String(order.status ?? "draft"),
    savedOrderNo: String(order.orderNo ?? ""),
  };
}

export function validateSalesOrderBase(base: Record<string, string>): string | null {
  if (!base.order_no?.trim()) return "订单号必填";
  if (!base.customer_id) return "请选择客户";
  if (!base.product_name?.trim()) return "产品名称必填";
  if (!base.quantity?.trim()) return "数量必填";
  if (!base.unit?.trim()) return "请选择单位";
  if (!base.currency?.trim()) return "请选择币种";
  if (!base.order_date?.trim()) return "下单日期必填";
  return null;
}

export function buildSalesOrderSavePayload(params: {
  base: Record<string, string>;
  spec: Record<string, string>;
  details: SpecDetailRow[];
  refs: MaterialRefState;
  detailLabelOverrides: Record<string, string>;
  extras: MaterialExtraRow[];
  slotImages: SlotImages;
  editing: boolean;
  savedOrderNo: string;
  orderNo?: string;
  reason: string;
  submitReason?: string;
  reorderSource: { order_no: string } | null;
  copySource: { order_no: string } | null;
  copiedExtensionData: Record<string, unknown> | undefined;
}): Record<string, unknown> {
  const {
    base,
    spec,
    details,
    refs,
    detailLabelOverrides,
    extras,
    slotImages,
    editing,
    savedOrderNo,
    orderNo,
    reason,
    submitReason,
    reorderSource,
    copySource,
    copiedExtensionData,
  } = params;
  const payload: Record<string, unknown> = {
    ...base,
    ...specPayload(spec, details, refs, detailLabelOverrides, extras, slotImages),
  };
  for (const key of Object.keys(base)) {
    if (base[key] === "" && !SPEC_SCALAR_KEYS.includes(key)) delete payload[key];
  }
  payload.item_no = (base.item_no ?? "").trim() || null;
  if (editing) {
    delete payload.customer_id;
    const renaming = orderNo !== undefined && orderNo !== savedOrderNo;
    if (renaming) payload.order_no = orderNo;
    else delete payload.order_no;
    payload.reason = (submitReason ?? reason).trim() || undefined;
  } else if (reorderSource) {
    payload.reorder_from_order_no = reorderSource.order_no;
  } else if (copySource) {
    if (copiedExtensionData !== undefined) payload.extension_data = copiedExtensionData;
  }
  return payload;
}
