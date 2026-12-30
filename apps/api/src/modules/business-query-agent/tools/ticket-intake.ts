import { TICKET_MODULES, normalizePagePath } from "../../agent-tickets/ticket-intake-utils";

export const TICKET_ASK_LIMIT_RUNS = 2;
export const TICKET_MAX_ORIGINAL_TEXT = 5000;

export type TicketAskInput = {
  questions: string[];
};

export type TicketDraftInput = {
  title: string;
  goal: string;
  acceptance: string[];
  module: (typeof TICKET_MODULES)[number] | null;
  page_path: string | null;
  finance_related: boolean;
  open_questions: string[];
  quotes: string[];
};

export type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; message: string };

const ASK_KEYS = new Set(["operation", "questions"]);
const DRAFT_KEYS = new Set([
  "operation",
  "title",
  "goal",
  "acceptance",
  "module",
  "page_path",
  "finance_related",
  "open_questions",
  "quotes",
]);

function fail(code: string, message: string): { ok: false; code: string; message: string } {
  return { ok: false, code, message };
}

function validateStringArray(
  raw: unknown,
  key: string,
  minItems: number,
  maxItems: number,
  maxLen: number,
): ParseResult<string[]> {
  if (!Array.isArray(raw)) {
    return fail("TICKET_INTAKE_ARGUMENT_INVALID", `${key} 必须是数组`);
  }
  const items: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      return fail("TICKET_INTAKE_ARGUMENT_INVALID", `${key} 的每项必须是字符串`);
    }
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > maxLen) {
      return fail("TICKET_INTAKE_ARGUMENT_INVALID", `${key} 每项长度须为 1–${maxLen} 字`);
    }
    items.push(trimmed);
  }
  if (items.length < minItems || items.length > maxItems) {
    return fail("TICKET_INTAKE_ARGUMENT_INVALID", `${key} 条数须为 ${minItems}–${maxItems} 条`);
  }
  return { ok: true, value: items };
}

export function parseTicketAsk(args: Record<string, unknown> | undefined): ParseResult<TicketAskInput> {
  const raw = args ?? {};
  const unknown = Object.keys(raw).filter((key) => !ASK_KEYS.has(key));
  if (unknown.length > 0) {
    return fail("TICKET_INTAKE_ARGUMENT_INVALID", `不接受字段：${unknown.join("、")}`);
  }
  const questions = validateStringArray(raw.questions, "questions", 1, 3, 100);
  if (!questions.ok) return questions;
  return { ok: true, value: { questions: questions.value } };
}

export function parseTicketDraft(args: Record<string, unknown> | undefined): ParseResult<TicketDraftInput> {
  const raw = args ?? {};
  const unknown = Object.keys(raw).filter((key) => !DRAFT_KEYS.has(key));
  if (unknown.length > 0) {
    return fail("TICKET_INTAKE_ARGUMENT_INVALID", `不接受字段：${unknown.join("、")}`);
  }

  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!title || title.length > 60) {
    return fail("TICKET_INTAKE_ARGUMENT_INVALID", "title 必填且不超过 60 字");
  }

  const goal = typeof raw.goal === "string" ? raw.goal.trim() : "";
  if (!goal || goal.length > 1000) {
    return fail("TICKET_INTAKE_ARGUMENT_INVALID", "goal 必填且不超过 1000 字");
  }

  const acceptance = validateStringArray(raw.acceptance, "acceptance", 1, 5, 200);
  if (!acceptance.ok) return acceptance;

  let moduleValue: (typeof TICKET_MODULES)[number] | null = null;
  if (raw.module !== undefined && raw.module !== null && raw.module !== "") {
    if (typeof raw.module !== "string" || !(TICKET_MODULES as readonly string[]).includes(raw.module)) {
      return fail(
        "TICKET_INTAKE_ARGUMENT_INVALID",
        `module 取值不合法，可用：${TICKET_MODULES.join("、")}`,
      );
    }
    moduleValue = raw.module as (typeof TICKET_MODULES)[number];
  }

  const pagePath = raw.page_path === undefined || raw.page_path === null
    ? null
    : typeof raw.page_path === "string"
      ? normalizePagePath(raw.page_path)
      : null;

  if (raw.finance_related !== undefined && typeof raw.finance_related !== "boolean") {
    return fail("TICKET_INTAKE_ARGUMENT_INVALID", "finance_related 必须是布尔值");
  }
  const financeRelated = raw.finance_related === true;

  let openQuestions: string[] = [];
  if (raw.open_questions !== undefined) {
    const parsedOpen = validateStringArray(raw.open_questions, "open_questions", 0, 5, 200);
    if (!parsedOpen.ok) return parsedOpen;
    openQuestions = parsedOpen.value;
  }

  let quotes: string[] = [];
  if (raw.quotes !== undefined) {
    const parsedQuotes = validateStringArray(raw.quotes, "quotes", 0, 10, TICKET_MAX_ORIGINAL_TEXT);
    if (!parsedQuotes.ok) return parsedQuotes;
    quotes = parsedQuotes.value;
  }

  return {
    ok: true,
    value: {
      title,
      goal,
      acceptance: acceptance.value,
      module: moduleValue,
      page_path: pagePath,
      finance_related: financeRelated,
      open_questions: openQuestions,
      quotes,
    },
  };
}

export function assembleOriginalText(
  quotes: readonly string[],
  contextQuestions: readonly string[],
  currentQuestion: string,
): ParseResult<string> {
  const currentTrimmed = currentQuestion.trim();
  const sources = [...contextQuestions.map((q) => q.trim()), currentTrimmed].filter((q) => q.length > 0);
  const located: Array<{ sourceIndex: number; charIndex: number; text: string }> = [];

  for (const rawQuote of quotes) {
    const quote = rawQuote.trim();
    if (!quote) continue;
    let found = false;
    for (let i = 0; i < sources.length; i += 1) {
      const idx = sources[i].indexOf(quote);
      if (idx >= 0) {
        located.push({ sourceIndex: i, charIndex: idx, text: quote });
        found = true;
        break;
      }
    }
    if (!found) {
      return fail(
        "TICKET_QUOTE_INVALID",
        `quotes 中的引文「${quote.slice(0, 40)}」不是当前上下文内用户原话的连续子串，请逐字引用或移除该条`,
      );
    }
  }

  if (currentTrimmed) {
    located.push({ sourceIndex: sources.length - 1, charIndex: 0, text: currentTrimmed });
  }

  located.sort((a, b) => (a.sourceIndex !== b.sourceIndex ? a.sourceIndex - b.sourceIndex : a.charIndex - b.charIndex));

  const seen = new Set<string>();
  const parts: string[] = [];
  for (const item of located) {
    if (seen.has(item.text)) continue;
    seen.add(item.text);
    parts.push(item.text);
  }

  const combined = parts.join("\n");
  if (combined.length > TICKET_MAX_ORIGINAL_TEXT) {
    return fail("TICKET_INTAKE_ARGUMENT_INVALID", `原话总长超过 ${TICKET_MAX_ORIGINAL_TEXT} 字，请精简 quotes`);
  }
  return { ok: true, value: combined };
}
