import { lookupRegion, type ChinaRegion } from "./china-region";

const ID_CARD_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const ID_CARD_CHECK_CODES = "10X98765432";

export type IdCardIdentity = {
  /** 出生日期 YYYY-MM-DD */
  birthDate: string;
  gender: "男" | "女";
  /** 前 6 位解析出的省 / 市 / 区县（老代码按当时的名称，查不到的那一级为空串） */
  region: ChinaRegion;
  /** = region.label，方便直接当地址前缀用 */
  addressPrefix: string;
};

export type IdCardResult = { ok: true; value: IdCardIdentity } | { ok: false; reason: string };

/** 只认 18 位（含 X）与 15 位老号；其它一律当「还没填完/填错了」。 */
export function parseIdCard(value: string | null | undefined): IdCardResult {
  const text = String(value ?? "").replace(/\s+/g, "").toUpperCase();
  if (!text) return { ok: false, reason: "为空" };
  if (/^\d{17}[\dX]$/.test(text)) {
    const expected = ID_CARD_CHECK_CODES[ID_CARD_WEIGHTS.reduce((sum, weight, index) => sum + weight * Number(text[index]), 0) % 11];
    if (expected !== text[17]) return { ok: false, reason: "校验位不匹配，请核对号码" };
    const birthDate = formatDate(text.slice(6, 10), text.slice(10, 12), text.slice(12, 14));
    if (!birthDate) return { ok: false, reason: "出生日期段无法解析" };
    return { ok: true, value: identity(birthDate, Number(text[16]) % 2 === 1 ? "男" : "女", text.slice(0, 6)) };
  }
  if (/^\d{15}$/.test(text)) {
    const birthDate = formatDate(`19${text.slice(6, 8)}`, text.slice(8, 10), text.slice(10, 12));
    if (!birthDate) return { ok: false, reason: "出生日期段无法解析" };
    return { ok: true, value: identity(birthDate, Number(text[14]) % 2 === 1 ? "男" : "女", text.slice(0, 6)) };
  }
  return { ok: false, reason: "必须为 18 位（或 15 位）身份证号" };
}

function identity(birthDate: string, gender: "男" | "女", regionCode: string): IdCardIdentity {
  const region = lookupRegion(regionCode);
  return { birthDate, gender, region, addressPrefix: region.label };
}

function formatDate(year: string, month: string, day: string): string {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (y < 1900 || y > 9999 || m < 1 || m > 12 || d < 1 || d > 31) return "";
  const date = new Date(Date.UTC(y, m - 1, d));
  if (Number.isNaN(date.getTime()) || date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return "";
  return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
}

export function deriveEmployeeFieldsFromIdCard(
  idCard: string | null | undefined,
  current: { birth_date?: string; gender?: string; home_address?: string },
): Record<string, string> {
  const parsed = parseIdCard(idCard);
  if (!parsed.ok) return {};
  const patch: Record<string, string> = {
    birth_date: parsed.value.birthDate,
    gender: parsed.value.gender,
  };
  const nextAddress = swapRegionPrefix(current.home_address ?? "", parsed.value.addressPrefix);
  if (nextAddress !== (current.home_address ?? "")) patch.home_address = nextAddress;
  return patch;
}

const REGION_SUFFIX = /(省|市|区|县|旗|盟|地区|自治州|自治县|自治区|林区|特区|群岛)$/;

function findRegionHead(address: string): string {
  const chinese = /^[\u4e00-\u9fa5]+/.exec(address)?.[0] ?? "";
  for (let end = chinese.length; end >= 2; end -= 1) {
    const candidate = chinese.slice(0, end);
    if (REGION_SUFFIX.test(candidate)) return candidate;
  }
  return "";
}

function swapRegionPrefix(address: string, nextPrefix: string): string {
  if (!nextPrefix) return address;
  const trimmed = address.trim();
  if (!trimmed) return `${nextPrefix} `;
  if (trimmed.startsWith(nextPrefix)) return address;
  const head = findRegionHead(trimmed);
  if (!head) return address;
  const rest = trimmed.slice(head.length).replace(/^\s+/, "");
  return rest ? `${nextPrefix} ${rest}` : `${nextPrefix} `;
}

export { lookupRegion, type ChinaRegion };
