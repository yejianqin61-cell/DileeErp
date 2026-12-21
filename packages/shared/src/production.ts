/**
 * 生产单执行方式与内置生产地点：API 与 Web 共用同一份清单。
 *
 * 执行方式新值 `outsourced_production`（外发生产）在业务上与 `outsourced`（外加工）
 * 同属外发：必须搭配外加工点，不进入厂内日报/员工日报，成品走外加工交接链路。
 */
export const PRODUCTION_EXECUTION_MODES = [
  { value: "in_house", label: "厂内生产", shortLabel: "厂内" },
  { value: "outsourced", label: "外加工", shortLabel: "外加工" },
  { value: "outsourced_production", label: "外发生产", shortLabel: "外发生产" },
] as const;

export type ProductionExecutionMode = (typeof PRODUCTION_EXECUTION_MODES)[number]["value"];

export const PRODUCTION_EXECUTION_MODE_VALUES = PRODUCTION_EXECUTION_MODES.map((item) => item.value) as ProductionExecutionMode[];

const EXECUTION_MODE_BY_VALUE = new Map<string, (typeof PRODUCTION_EXECUTION_MODES)[number]>(
  PRODUCTION_EXECUTION_MODES.map((item) => [item.value, item]),
);

export function isValidProductionExecutionMode(value: string): value is ProductionExecutionMode {
  return EXECUTION_MODE_BY_VALUE.has(value);
}

/** 仅用于展示：未知值原样返回，避免历史脏数据在界面上变成空白。 */
export function productionExecutionModeLabel(value: string): string {
  return EXECUTION_MODE_BY_VALUE.get(value)?.label ?? value;
}

/** 仅用于列表等窄列：本厂 / 外加工 / 外发生产。 */
export function productionExecutionModeShortLabel(value: string): string {
  return EXECUTION_MODE_BY_VALUE.get(value)?.shortLabel ?? value;
}

export function isOutsourcedExecutionMode(value: string): boolean {
  return value === "outsourced" || value === "outsourced_production";
}

/** 执行方式要求的执行地点类型。 */
export function productionLocationTypeForExecutionMode(mode: string): "workshop" | "outsource_site" | null {
  if (mode === "in_house") return "workshop";
  if (isOutsourcedExecutionMode(mode)) return "outsource_site";
  return null;
}

export type ProductionLocationType = "workshop" | "outsource_site";

export type ProductionLocationLike = {
  id: string;
  name: string;
  locationType: ProductionLocationType;
  isActive: boolean;
};

/**
 * 内置生产地点：已有生产库不会自动长出这两行（仓库不允许新增 migration / Agent 不写生产库），
 * 因此前端下拉按名称合并它们兜底，后端在建单引用固定 ID 时再按需补建对应主数据行。
 */
export const BUILT_IN_PRODUCTION_LOCATIONS: ReadonlyArray<ProductionLocationLike> = [
  { id: "8f3c1e70-5a4b-4c2d-9e6f-1a2b3c4d5e01", name: "大田", locationType: "outsource_site", isActive: true },
  { id: "8f3c1e70-5a4b-4c2d-9e6f-1a2b3c4d5e02", name: "晋江", locationType: "outsource_site", isActive: true },
];

export function builtInProductionLocation(id: string): ProductionLocationLike | undefined {
  return BUILT_IN_PRODUCTION_LOCATIONS.find((item) => item.id === id);
}

/**
 * 启用地点下拉：保留接口返回的启用项（含原有顺序），仅在缺少同名启用项时追加内置地点。
 * 若库里同名地点被停用或删除，不再用内置项强行补回，避免绕过停用控制。
 */
export function activeProductionLocations<T extends ProductionLocationLike>(locations: readonly T[]): Array<T | ProductionLocationLike> {
  const active = locations.filter((item) => item.isActive);
  const knownNames = new Set(locations.map((item) => item.name.trim()));
  const merged: Array<T | ProductionLocationLike> = [...active];
  for (const builtIn of BUILT_IN_PRODUCTION_LOCATIONS) {
    if (!knownNames.has(builtIn.name)) {
      merged.push(builtIn);
      knownNames.add(builtIn.name);
    }
  }
  return merged;
}

/** 工序员工日报颜色字段：可选、沿用物料主数据的颜色文本，长度上限与 materials.color 一致。 */
export const DAILY_REPORT_COLOR_MAX_LENGTH = 100;

export function normalizeDailyReportColor(value: string | null | undefined): string | null {
  const text = String(value ?? "").trim();
  return text ? text : null;
}

/**
 * 从物料列表提取可选颜色：去空、去重、按码位升序，保证同一份物料数据在 API 与 Web 得到相同选项顺序。
 */
export function materialColorOptions(materials: ReadonlyArray<{ color?: string | null }>): string[] {
  const colors = new Set<string>();
  for (const material of materials) {
    const color = normalizeDailyReportColor(material?.color);
    if (color) colors.add(color);
  }
  return [...colors].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}
