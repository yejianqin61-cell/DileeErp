export const TICKET_MODULES = [
  "sales",
  "procurement",
  "production",
  "warehouse",
  "finance",
  "hr",
  "qc",
  "home",
  "reports",
  "other",
] as const;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PROTOCOL_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:|\/\//;
const MAX_PAGE_PATH_LEN = 300;

export function isTicketIntakeEnabled(raw?: string): boolean {
  const value = raw !== undefined ? raw : process.env.AGENT_TICKETS_ENABLED;
  return value === "true";
}

export function normalizePagePath(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PAGE_PATH_LEN) return null;
  if (!trimmed.startsWith("/")) return null;
  if (trimmed.includes("\\")) return null;
  if (CONTROL_CHAR_RE.test(trimmed)) return null;
  if (trimmed.includes("//")) return null;
  if (PROTOCOL_RE.test(trimmed)) return null;
  return trimmed;
}

function buildBigrams(input: string): Map<string, number> {
  const normalized = input.toLowerCase().replace(/\s+/g, "");
  const counts = new Map<string, number>();
  if (normalized.length < 2) return counts;
  for (let i = 0; i < normalized.length - 1; i += 1) {
    const gram = normalized.slice(i, i + 2);
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  return counts;
}

export function diceCoefficient(a: string, b: string): number {
  const left = a.toLowerCase().replace(/\s+/g, "");
  const right = b.toLowerCase().replace(/\s+/g, "");
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (left.length < 2 || right.length < 2) return 0;
  const aGrams = buildBigrams(left);
  const bGrams = buildBigrams(right);
  let overlap = 0;
  let totalA = 0;
  let totalB = 0;
  for (const count of aGrams.values()) totalA += count;
  for (const count of bGrams.values()) totalB += count;
  for (const [gram, countA] of aGrams) {
    const countB = bGrams.get(gram);
    if (countB) overlap += Math.min(countA, countB);
  }
  return (2 * overlap) / (totalA + totalB);
}

export function formatTicketBrief(input: {
  goal: string;
  acceptance: readonly string[];
  open_questions?: readonly string[];
}): string {
  const acceptanceLines = input.acceptance.map((item) => `- ${item.trim()}`).join("\n");
  const openItems = (input.open_questions ?? []).map((item) => item.trim()).filter((item) => item.length > 0);
  const openLines = openItems.length > 0 ? openItems.map((item) => `- ${item}`).join("\n") : "无";
  return `目标：\n${input.goal.trim()}\n\n验收方法：\n${acceptanceLines}\n\n待确认：\n${openLines}`;
}
