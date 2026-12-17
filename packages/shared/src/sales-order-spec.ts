/** 表头补充字段（模板表头与注意事项）。 */
export const SPEC_HEADER_FIELDS = [
  ["factory", "工厂"],
  ["completion_remark", "完工日期备注"],
  ["attention_note", "注意事项"],
  ["shipping_mark_front", "正唛"],
  ["shipping_mark_side", "侧唛"],
] as const;

/** 布量（模板「伞面/伞带/木耳/天布/布套（Y/DZ)」）。 */
export const SPEC_FABRIC_FIELDS = [
  ["fabric_usage_canopy", "伞面"],
  ["fabric_usage_strap", "伞带"],
  ["fabric_usage_wood_ear", "木耳"],
  ["fabric_usage_top", "天布"],
  ["fabric_usage_bag", "布套"],
] as const;

/** 材料明细 18 个固定类目的 键 → 中文名（顺序 = 工艺单印刷顺序）。 */
export const MATERIAL_CATEGORY_LABELS = [
  ["rib_spec", "伞骨（孔对孔）"],
  ["canopy_spec", "伞布规格"],
  ["handle_spec", "伞头"],
  ["handle_strap_spec", "伞头带"],
  ["tail_spec", "伞尾、笠"],
  ["runner_spec", "伞束、珠"],
  ["strap_spec", "伞带"],
  ["strap_fastener_spec", "伞带粘扣"],
  ["inner_label_spec", "内标"],
  ["woven_label_spec", "织标"],
  ["hang_tag_spec", "吊牌"],
  ["opp_spec", "OPP"],
  ["bag_spec", "布套"],
  ["packaging_spec", "包装明细"],
  ["top_fabric_spec", "天布"],
  ["wood_ear_spec", "木耳"],
  ["keychain_spec", "钥匙扣"],
  ["printing_spec", "印刷"],
] as const;

export const SPEC_MATERIAL_FIELDS: ReadonlyArray<readonly [string, string]> = MATERIAL_CATEGORY_LABELS;
export type MaterialCategoryKey = (typeof MATERIAL_CATEGORY_LABELS)[number][0];

const LABEL_BY_KEY = new Map<string, string>(MATERIAL_CATEGORY_LABELS.map(([key, label]) => [key, label]));

export const isMaterialCategoryKey = (key: string): key is MaterialCategoryKey => LABEL_BY_KEY.has(key);
export const materialCategoryLabel = (key: string): string => LABEL_BY_KEY.get(key) ?? key;
export const MATERIAL_CATEGORY_KEYS: readonly MaterialCategoryKey[] = MATERIAL_CATEGORY_LABELS.map(([key]) => key);

/** 工艺要求（两样本并集 9 项）。 */
export const SPEC_PROCESS_FIELDS = [
  ["sample_requirement", "样品要求"],
  ["cutting_requirement", "裁布要求"],
  ["edge_requirement", "拉边要求"],
  ["joining_requirement", "合片要求"],
  ["top_stitch_requirement", "打顶要求"],
  ["sewing_requirement", "缝伞要求"],
  ["strap_requirement", "伞带要求"],
  ["hang_tag_note", "吊牌位置"],
  ["qc_requirement", "质检报告"],
] as const;

/** 下单口径细化的 37 个固定字段映射：请求键（snake_case）→ Prisma 列（camelCase）。 */
export const SPEC_SCALAR_FIELDS = [
  ["factory", "factory"],
  ["completion_remark", "completionRemark"],
  ["attention_note", "attentionNote"],
  ["shipping_mark_front", "shippingMarkFront"],
  ["shipping_mark_side", "shippingMarkSide"],
  ["fabric_usage_canopy", "fabricUsageCanopy"],
  ["fabric_usage_strap", "fabricUsageStrap"],
  ["fabric_usage_wood_ear", "fabricUsageWoodEar"],
  ["fabric_usage_top", "fabricUsageTop"],
  ["fabric_usage_bag", "fabricUsageBag"],
  ["rib_spec", "ribSpec"],
  ["canopy_spec", "canopySpec"],
  ["handle_spec", "handleSpec"],
  ["handle_strap_spec", "handleStrapSpec"],
  ["tail_spec", "tailSpec"],
  ["runner_spec", "runnerSpec"],
  ["strap_spec", "strapSpec"],
  ["strap_fastener_spec", "strapFastenerSpec"],
  ["inner_label_spec", "innerLabelSpec"],
  ["woven_label_spec", "wovenLabelSpec"],
  ["hang_tag_spec", "hangTagSpec"],
  ["opp_spec", "oppSpec"],
  ["bag_spec", "bagSpec"],
  ["packaging_spec", "packagingSpec"],
  ["top_fabric_spec", "topFabricSpec"],
  ["wood_ear_spec", "woodEarSpec"],
  ["keychain_spec", "keychainSpec"],
  ["printing_spec", "printingSpec"],
  ["sample_requirement", "sampleRequirement"],
  ["cutting_requirement", "cuttingRequirement"],
  ["edge_requirement", "edgeRequirement"],
  ["joining_requirement", "joiningRequirement"],
  ["top_stitch_requirement", "topStitchRequirement"],
  ["sewing_requirement", "sewingRequirement"],
  ["strap_requirement", "strapRequirement"],
  ["hang_tag_note", "hangTagNote"],
  ["qc_requirement", "qcRequirement"],
] as const;

export type SpecScalarKey = (typeof SPEC_SCALAR_FIELDS)[number][0];

export const SPEC_SCALAR_KEYS: readonly string[] = SPEC_SCALAR_FIELDS.map(([key]) => key);
export const SPEC_MATERIAL_KEYS = MATERIAL_CATEGORY_KEYS;

/** 细分明细 6 个列键与默认中文名。 */
export const SPEC_DETAIL_LABELS = [
  ["group_name", "分组名"],
  ["name", "品番/品名"],
  ["color", "颜色/配色"],
  ["barcode", "条码"],
  ["quantity", "数量"],
  ["unit", "单位"],
] as const;

export type SpecDetailLabelKey = (typeof SPEC_DETAIL_LABELS)[number][0];
export const SPEC_DETAIL_LABEL_MAX_LENGTH = 20;
export const SPEC_DETAIL_LABEL_KEYS: readonly string[] = SPEC_DETAIL_LABELS.map(([key]) => key);
export const DEFAULT_SPEC_DETAIL_LABELS: Readonly<Record<string, string>> = Object.fromEntries(SPEC_DETAIL_LABELS);
