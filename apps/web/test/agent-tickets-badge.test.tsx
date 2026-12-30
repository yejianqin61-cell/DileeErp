import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "../components/layout/app-shell";
import { apiErr, apiOk, callsTo, stubApi } from "./helpers/api-stub";

const route = vi.hoisted(() => ({ pathname: "/" }));
vi.mock("next/navigation", () => ({ usePathname: () => route.pathname }));
vi.mock("../lib/agent-cache-idb", () => ({
  openAgentCacheStore: () => ({
    get: vi.fn(),
    set: vi.fn(),
    delete: vi.fn(),
    clear: vi.fn(),
    keys: vi.fn().mockResolvedValue([]),
  }),
}));

const meWithAgent = (id: string, display_name: string) =>
  apiOk({
    id,
    display_name,
    username: id,
    role_keys: ["laoban"],
    surface_roles: ["laoban"],
    surface_scope: "full",
    surface_sections: ["dashboard", "business-query", "account"],
    module_keys: ["sales"],
  });

const meWithoutAgent = () =>
  apiOk({
    id: "u-hr",
    display_name: "人事",
    username: "hr",
    role_keys: ["renshi"],
    surface_roles: ["renshi"],
    surface_scope: "hr",
    surface_sections: ["hr", "account"],
    module_keys: ["hr"],
  });

beforeEach(() => {
  route.pathname = "/";
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("T11 迪礼顾问角标", () => {
  it.each([
    [0, null],
    [3, "3"],
    [120, "99+"],
  ])("用例 8: action_required=%i 时角标显示 %s", async (count, expected) => {
    stubApi((url) => {
      if (url.endsWith("/auth/me")) return meWithAgent("u-1", "甲");
      if (url.includes("/business-query/tickets/summary")) {
        return apiOk({
          action_required: count,
          worker: { online: true, last_seen_at: null, current_ticket_no: null, queue_length: 0 },
          enabled: true,
          can_create: true,
        });
      }
      return apiOk({});
    });

    render(<AppShell><div>内容</div></AppShell>);
    await screen.findByTestId("nav-link-agent");

    if (expected === null) {
      await waitFor(() => expect(screen.queryByTestId("agent-tickets-badge")).toBeNull());
    } else {
      const badge = await screen.findByTestId("agent-tickets-badge");
      expect(badge.textContent).toBe(expected);
    }
  });

  it("无 /agent 权限的用户不请求 summary", async () => {
    const calls = stubApi((url) => {
      if (url.endsWith("/auth/me")) return meWithoutAgent();
      return apiOk({});
    });

    render(<AppShell><div>内容</div></AppShell>);
    await screen.findByTestId("nav-link-account");
    expect(callsTo(calls, "/business-query/tickets/summary")).toHaveLength(0);
    expect(screen.queryByTestId("agent-tickets-badge")).toBeNull();
  });

  it("页面可见时每 60 秒轮询，失败静默保留旧值，切到新账号时不残留旧角标", async () => {
    vi.useFakeTimers();
    let user = "u-1";
    let failNext = false;
    stubApi((url) => {
      if (url.endsWith("/auth/me")) return meWithAgent(user, user);
      if (url.includes("/business-query/tickets/summary")) {
        if (failNext) return apiErr(500, "INTERNAL_ERROR", "fail");
        return apiOk({
          action_required: user === "u-1" ? 5 : 0,
          worker: { online: true, last_seen_at: null, current_ticket_no: null, queue_length: 0 },
          enabled: true,
          can_create: true,
        });
      }
      return apiOk({});
    });

    const view = render(<AppShell><div>内容</div></AppShell>);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(screen.getByTestId("agent-tickets-badge").textContent).toBe("5");

    failNext = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(screen.getByTestId("agent-tickets-badge").textContent).toBe("5");

    failNext = false;
    user = "u-2";
    route.pathname = "/account";
    view.rerender(<AppShell><div>内容</div></AppShell>);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(screen.queryByTestId("agent-tickets-badge")).toBeNull();
  });
});
