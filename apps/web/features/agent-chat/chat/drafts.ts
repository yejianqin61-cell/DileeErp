import type { CacheAccessLevel, CacheStore } from "../../../lib/agent-cache";

type SessionStore = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

export type DraftContext = { userId: string; level: CacheAccessLevel; store: CacheStore; session: SessionStore | null };

const PREFIX = "drafts:";
const TICKET_DRAFT_PREFIX = "dilee:ticket-draft:";
const KEPT_PREFIX = "branches:";

const keyOf = (userId: string, sessionId: string | null) => `${PREFIX}${userId}:${sessionId ?? "new"}`;
const draftVersions = new Map<string, number>();
const keyQueues = new Map<string, Promise<unknown>>();
let clearEpoch = 0;

function enqueueKey<T>(key: string, task: () => Promise<T>): Promise<T> {
  const prev = keyQueues.get(key) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(task);
  const tail = run.catch(() => undefined);
  keyQueues.set(key, tail);
  void tail.finally(() => {
    if (keyQueues.get(key) === tail) {
      keyQueues.delete(key);
    }
  });
  return run;
}

export function getDraftVersion(context: DraftContext, sessionId: string | null): number {
  return draftVersions.get(keyOf(context.userId, sessionId)) ?? 0;
}

function bumpDraftVersion(key: string): void {
  draftVersions.set(key, (draftVersions.get(key) ?? 0) + 1);
}

export function browserSessionStore(): SessionStore | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

export async function loadDraft(context: DraftContext, sessionId: string | null): Promise<string> {
  const key = keyOf(context.userId, sessionId);
  return enqueueKey(key, async () => {
    try {
      const value = context.level === "full" ? context.session?.getItem(key) : await context.store.get(key);
      return typeof value === "string" ? value : "";
    } catch {
      return "";
    }
  });
}

export async function saveDraft(context: DraftContext, sessionId: string | null, text: string): Promise<void> {
  const key = keyOf(context.userId, sessionId);
  const epoch = clearEpoch;
  bumpDraftVersion(key);
  return enqueueKey(key, async () => {
    if (epoch !== clearEpoch) return;
    try {
      if (context.level === "full") {
        if (text) context.session?.setItem(key, text);
        else context.session?.removeItem(key);
      } else if (text) await context.store.set(key, text);
      else await context.store.delete(key);
    } catch {
      return;
    }
  });
}

function removeDrafts(session: SessionStore): void {
  try {
    const keys = Array.from({ length: session.length }, (_, index) => session.key(index));
    for (const key of keys) {
      if (key?.startsWith(PREFIX) || key?.startsWith(TICKET_DRAFT_PREFIX)) {
        session.removeItem(key);
      }
    }
  } catch {
    return;
  }
}

export async function clearPrivateData(store: CacheStore | null, session: SessionStore | null): Promise<void> {
  clearEpoch += 1;
  draftVersions.clear();
  const pending = [...keyQueues.values()];
  if (pending.length > 0) {
    await Promise.allSettled(pending);
  }
  if (session) removeDrafts(session);
  if (!store) return;
  try {
    const keys = await store.keys();
    await Promise.all(keys.filter((key) => !key.startsWith(KEPT_PREFIX)).map((key) => store.delete(key)));
  } catch {
    return;
  }
}
