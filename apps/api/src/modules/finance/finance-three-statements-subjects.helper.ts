/**
 * 财务三大报表 —— 科目归集键、资金科目判定与行匹配原语（纯函数）。
 *
 * 从 `finance-three-statements.ts` 拆出，承接：
 *   1. BigInt 金额格式化（`formatStatementValue`）；
 *   2. 裸名资金科目与 `分类/名称` 规范键归一化（`splitSubjectKey` / `isFundSubject` / `normalizeSubjectKey`）；
 *   3. R3-2 科目主键归集键 `@id:<uuid>` 与 `SubjectRefs` 索引解析；
 *   4. 成本类两拨科目（存货 vs 营业成本）及 `named` / `prefixed` / `anyOf` / `only` 匹配器。
 */

import { accountingSubjectKey } from "./accounting-subject-catalog";
import { formatUnits } from "./money";
import { FUND_SUBJECT_CASH } from "./voucher.domain";

/**
 * 金额（整数 1e-4）→ 十进制字符串；`null` 原样返回（段落行与手填行）。
 */
export function formatStatementValue(value: bigint | null | undefined): string | null {
  return value === null || value === undefined ? null : formatUnits(value);
}

/** 科目键：`分类/名称`（`accounting-subject-catalog.ts` 的唯一标识口径）。 */
export function splitSubjectKey(subjectKey: string): { category: string; name: string } {
  const at = subjectKey.indexOf("/");
  return at < 0 ? { category: "", name: subjectKey } : { category: subjectKey.slice(0, at), name: subjectKey.slice(at + 1) };
}

/**
 * 资金类科目的**裸名**：`voucher.domain.ts` 的 `FUND_SUBJECT_BANK / FUND_SUBJECT_CASH`。
 */
export const FUND_SUBJECT_NAMES = ["银行存款", "库存现金"] as const;

/** 归集键的 id 前缀：`@id:<uuid>`。分类名是中文、不会以 `@` 开头，所以与「分类/名称」键永不碰撞。 */
export const SUBJECT_ID_KEY_PREFIX = "@id:";

/** 科目键 → 分类/名称（id 键靠 `SubjectRefs` 解析；label 键直接拆）。 */
export type SubjectRef = { category: string; name: string };
/** 报表取数时由上层查库得到的「归集键 → 分类/名称」索引（只装 id 键与需要兜底的 label 键）。 */
export type SubjectRefs = ReadonlyMap<string, SubjectRef>;

/** 凭证上的科目键 → 科目表里的规范键（裸名的资金科目补上「资产类/」）。 */
export function normalizeSubjectKey(subjectKey: string): string {
  const { category, name } = splitSubjectKey(subjectKey);
  if (category === "" && (FUND_SUBJECT_NAMES as readonly string[]).includes(name)) return accountingSubjectKey("资产类", name);
  return subjectKey;
}

/** 科目 id → 归集键。 */
export function subjectIdKeyOf(subjectId: string): string {
  return `${SUBJECT_ID_KEY_PREFIX}${subjectId}`;
}

/** 归集键是不是 id 键（id 键无法靠字符串拆出分类/名称）。 */
export function isSubjectIdKey(subjectKey: string): boolean {
  return subjectKey.startsWith(SUBJECT_ID_KEY_PREFIX);
}

/** 归集键里的科目主键；文本键返回 `null`（文本键没有身份，只能走名字回退）。 */
export function subjectIdOfKey(subjectKey: string): string | null {
  return isSubjectIdKey(subjectKey) ? subjectKey.slice(SUBJECT_ID_KEY_PREFIX.length) : null;
}

/**
 * 一条分录 → 归集键：**`subject_id` 优先，空才回退 label**。
 */
export function subjectKeyOfLine(line: { subjectKey: string; subjectId?: string | null }): string {
  const subjectId = line.subjectId?.trim();
  return subjectId ? subjectIdKeyOf(subjectId) : normalizeSubjectKey(line.subjectKey);
}

/** 归集键 → (分类,名称)；id 键在索引里找不到时返回 null（宁可不归行，也不猜一个科目）。 */
export function subjectRefOfKey(subjectKey: string, refs?: SubjectRefs): SubjectRef | null {
  const known = refs?.get(subjectKey);
  if (known) return known;
  if (isSubjectIdKey(subjectKey)) return null;
  return splitSubjectKey(subjectKey);
}

/** 归集键的展示文案：能解析就写成「分类/名称」，解析不到（缺索引的 id 键）就原样返回。 */
export function subjectLabelOfKey(subjectKey: string, refs?: SubjectRefs): string {
  const ref = subjectRefOfKey(subjectKey, refs);
  return ref ? accountingSubjectKey(ref.category, ref.name) : subjectKey;
}

export function isFundSubject(subjectKey: string, refs?: SubjectRefs): boolean {
  const ref = subjectRefOfKey(normalizeSubjectKey(subjectKey), refs);
  if (!ref) return false;
  const { category, name } = ref;
  if (category !== "资产类" && category !== "") return false;
  // 只对「库存现金」用前缀（如「库存现金（备用金）」）、不对「银行存款」用前缀（历史业务科目如「银行存款 中国银行（美元）」）。
  return (FUND_SUBJECT_NAMES as readonly string[]).includes(name) || name.startsWith(FUND_SUBJECT_CASH);
}

/** 科目匹配器：报表行的 `match` 用它声明「这一行收哪些科目」。 */
export type SubjectMatch = (category: string, name: string) => boolean;

/** 名字是这几个之一。 */
export const named = (...names: string[]): SubjectMatch => (_c: string, n: string) => names.includes(n);
/** 名字以这些前缀开头（财务的明细科目靠前缀分层：`销售费 运费` / `应交税费-进项税`）。 */
export const prefixed = (...prefixes: string[]): SubjectMatch => (_c: string, n: string) => prefixes.some((prefix) => n.startsWith(prefix));
export const anyOf = (...tests: SubjectMatch[]): SubjectMatch => (c, n) => tests.some((test) => test(c, n));
/** 某个分类下 + 若干条件。 */
export const only = (category: string, ...tests: SubjectMatch[]): SubjectMatch => (c, n) => c === category && anyOf(...tests)(c, n);

/**
 * 在制品性质的成本类科目 → 期末余额进**存货**（准则：生产成本 / 制造费用期末是在产品）。
 */
export const INVENTORY_COST_SUBJECT_NAMES: readonly string[] = [
  "生产成本", "基本生产成本", "辅助生产成本", "制造费用", "劳务成本", "机械作业", "工程施工",
];

/**
 * 当期费用性质的成本类科目 → **营业成本**。
 */
export const PERIOD_COST_SUBJECT_NAMES: readonly string[] = [
  "临时工资", "加工费", "水电费", "房租费", "生产用品", "机台维修费", "顺丰快递",
  "货拉拉 物流费", "印刷费", "研发支出", "工资支付",
];

/** 存货性质的资产类科目名（与成本类那拨一起进「存货」行）。 */
export const INVENTORY_ASSET_SUBJECT_NAMES: readonly string[] = [
  "材料采购", "在途物资", "原材料", "材料成本差异", "库存商品", "发出商品", "商品进销差价",
  "委托加工物资", "半成品", "周转材料", "消耗性生物资产",
];
