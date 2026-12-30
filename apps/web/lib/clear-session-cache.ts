import { browserSessionStore, clearPrivateData } from "../features/agent-chat/chat/drafts";
import { openAgentCacheStore } from "./agent-cache-idb";

export async function clearSessionCache(timeoutMs = 1000): Promise<void> {
  const cleared = clearPrivateData(openAgentCacheStore(), browserSessionStore());
  await Promise.race([cleared, new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
}
