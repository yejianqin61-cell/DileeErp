import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  clearPrivateData: vi.fn(() => Promise.resolve()),
}));

vi.mock("../lib/agent-cache-idb", () => ({
  openAgentCacheStore: () => null,
}));

vi.mock("../features/agent-chat/chat/drafts", () => ({
  browserSessionStore: () => null,
  clearPrivateData: mocks.clearPrivateData,
}));

import { clearSessionCache } from "../lib/clear-session-cache";

describe("clearSessionCache", () => {
  afterEach(() => {
    vi.useRealTimers();
    mocks.clearPrivateData.mockReset();
    mocks.clearPrivateData.mockResolvedValue(undefined);
  });

  it("清理完成后清除超时定时器", async () => {
    vi.useFakeTimers();
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");

    await clearSessionCache(1000);

    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    clearSpy.mockRestore();
  });
});
