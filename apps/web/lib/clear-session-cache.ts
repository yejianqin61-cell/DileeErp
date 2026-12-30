import { browserSessionStore, clearPrivateData } from "../features/agent-chat/chat/drafts";
import { openAgentCacheStore } from "./agent-cache-idb";

export async function clearSessionCache(timeoutMs = 1000): Promise<void> {
  const cleared = clearPrivateData(openAgentCacheStore(), browserSessionStore());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([cleared, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
