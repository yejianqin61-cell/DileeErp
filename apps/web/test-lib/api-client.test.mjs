// api-client 变更类请求的超时保证。
//
// 背景：ActionDialog 在 submitting 期间拒绝关闭（onOpenChange 门禁）。若变更请求没有超时，
// 一次悬挂的 POST 会让弹窗永久关不掉 —— 这正是“关闭按钮点了没反应”的另一种成因。
import test from "node:test";
import assert from "node:assert/strict";
import { ApiClientError, apiGet, apiRequest, API_GET_TIMEOUT_MS } from "../lib/api-client.ts";

function stubFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return () => { globalThis.fetch = original; };
}

test("POST/PATCH 请求带上超时信号", async () => {
  const calls = [];
  const restore = stubFetch(async (url, options) => { calls.push({ url, options }); return new Response(JSON.stringify({ data: {}, meta: {} }), { status: 200, headers: { "content-type": "application/json" } }); });
  try {
    await apiRequest("/units", { method: "POST", body: "{}" });
    await apiRequest("/units/1", { method: "PATCH", body: "{}" });
    assert.equal(calls.length, 2);
    assert.ok(calls[0].options.signal, "POST 必须带超时信号");
    assert.ok(calls[1].options.signal, "PATCH 必须带超时信号");
  } finally { restore(); }
});

test("GET 不额外注入超时信号（apiGet 自带），且调用方传入的信号优先", async () => {
  const calls = [];
  const restore = stubFetch(async (url, options) => { calls.push({ url, options }); return new Response(JSON.stringify({ data: {}, meta: {} }), { status: 200, headers: { "content-type": "application/json" } }); });
  try {
    await apiRequest("/units");
    assert.equal(calls[0].options.signal, undefined);
    const controller = new AbortController();
    await apiRequest("/units/1", { method: "DELETE", signal: controller.signal });
    assert.equal(calls[1].options.signal, controller.signal, "调用方信号不应被覆盖");
  } finally { restore(); }
});

test("超时被转换为可读的 ApiClientError（而不是裸 DOMException）", async () => {
  const restore = stubFetch(async () => { throw new DOMException("The operation timed out", "TimeoutError"); });
  try {
    await assert.rejects(() => apiRequest("/units", { method: "POST", body: "{}" }), (error) => error instanceof ApiClientError && error.code === "REQUEST_TIMEOUT");
  } finally { restore(); }
});

test("其它网络错误原样抛出，不被误报为超时", async () => {
  const failure = new TypeError("Failed to fetch");
  const restore = stubFetch(async () => { throw failure; });
  try {
    await assert.rejects(() => apiRequest("/units", { method: "POST", body: "{}" }), (error) => error === failure);
  } finally { restore(); }
});

// ── apiGet 的超时（2026-11-30「来料质检一直请求失败」）──────────────────────
// 排查结论：不是连接池满（17/100，1 个 active），而是部署构建期间（next build 在 2 核
// 机器上跑 40 分钟把 CPU 打满）接口慢到 10–30 秒，而 apiGet 的超时写死 10 秒；
// 更要紧的是它**没有 catch**，超时以裸 DOMException 冒到界面，调用方的 messageOf()
// 认不出，只能显示一句笼统的「XX 加载失败」—— 用户既不知道是超时，也不知道能重试。

test("GET 请求带超时信号，且默认不再卡在 10 秒", async () => {
  const calls = [];
  const restore = stubFetch(async (url, options) => { calls.push({ url, options }); return new Response(JSON.stringify({ data: {}, meta: {} }), { status: 200 }); });
  try {
    await apiGet("/incoming-inspections");
    assert.ok(calls[0].options.signal, "GET 必须带超时信号");
    assert.equal(API_GET_TIMEOUT_MS, 30_000, "10 秒会被 1000 条销售单这类重查询打穿（实测 17–21 秒）");
  } finally { restore(); }
});

test("GET 超时被翻译成可重试的 ApiClientError，而不是裸 DOMException", async () => {
  const restore = stubFetch(async () => { throw new DOMException("The operation timed out", "TimeoutError"); });
  try {
    await assert.rejects(
      () => apiGet("/incoming-inspections"),
      (error) => error instanceof ApiClientError && error.code === "REQUEST_TIMEOUT" && /重试/.test(error.message),
      "超时必须给出「请求超时，请重试」，否则界面只能说一句笼统的加载失败",
    );
  } finally { restore(); }
});

test("GET 支持按需放宽超时（重查询页面可以传更大的值）", async () => {
  const calls = [];
  const restore = stubFetch(async (url, options) => { calls.push({ url, options }); return new Response(JSON.stringify({ data: {}, meta: {} }), { status: 200 }); });
  try {
    await apiGet("/sales-orders?page_size=1000", { timeoutMs: 60_000 });
    assert.ok(calls[0].options.signal, "自定义超时同样要带信号");
  } finally { restore(); }
});

test("GET 的其它网络错误原样抛出，不被误报为超时", async () => {
  const failure = new TypeError("Failed to fetch");
  const restore = stubFetch(async () => { throw failure; });
  try {
    await assert.rejects(() => apiGet("/units"), (error) => error === failure);
  } finally { restore(); }
});