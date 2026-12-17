export const PAYMENT_NATURES = [
  { key: "deposit", label: "定金" },
  { key: "balance", label: "货款" },
  { key: "final", label: "尾款" },
  { key: "other", label: "其他" },
] as const;

export type PaymentNatureKey = (typeof PAYMENT_NATURES)[number]["key"];

/** 全部合法取值，供 DTO / 服务层做白名单校验。 */
export const PAYMENT_NATURE_KEYS: readonly string[] = PAYMENT_NATURES.map((item) => item.key);

/** DTO 接受的取值：四个 key 加上空串（清空语义）。 */
export const PAYMENT_NATURE_FORM_KEYS: readonly string[] = [...PAYMENT_NATURE_KEYS, ""];

/** Radix Select 不接受空串 value：前端用哨兵值表示「不标注」。 */
export const PAYMENT_NATURE_EMPTY = "__no_payment_nature__";

export function isPaymentNature(value: unknown): value is PaymentNatureKey {
  return typeof value === "string" && PAYMENT_NATURE_KEYS.includes(value);
}

export function paymentNatureOptions() {
  return PAYMENT_NATURES.map((item) => ({ value: item.key, label: item.label }));
}

export function paymentNatureLabel(value: string | null | undefined): string | null {
  if (!value) return null;
  return PAYMENT_NATURES.find((item) => item.key === value)?.label ?? null;
}
