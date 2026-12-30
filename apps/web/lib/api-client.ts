export type ApiSuccess<T> = { data: T; meta: Record<string, unknown> };
export type ApiFailure = { error: { code: string; message: string; details: unknown[] }; meta?: Record<string, unknown> };

export class ApiClientError extends Error {
  // 不用构造函数参数属性（constructor(public readonly code...)）：那种写法无法被 Node 的
  // strip-only 类型擦除解析，会导致 lib/**/*.test.mjs 无法直接 import 本模块做单测。
  readonly code: string;
  readonly details: unknown[];
  readonly status?: number;
  constructor(code: string, message: string, details: unknown[] = [], status?: number) {
    super(message);
    this.code = code;
    this.details = details;
    this.status = status;
  }
}

/**
 * 查询类请求的超时（2026-11-30 从 10 秒提到 30 秒）。
 *
 * 为什么改：用户反馈「来料质检一直请求失败」。查下来不是连接池——部署完成后
 * `incoming-inspections` 全是 200、耗时 500ms 级。真正的原因是**部署构建期间**
 * （`next build` 在 2 核机器上要跑 40 分钟，CPU 被打满）接口会慢到 10–30 秒，
 * 而前端 GET 的超时是 10 秒 —— 一超时就抛 `TimeoutError`，页面上就是「加载失败」。
 *
 * 10 秒对**正常**状态够用（业务接口通常 100–800ms），但它离「可接受的慢」太近：
 * 一次性拉 1000 条销售单这类重查询实测能到 17–21 秒。超时设在这些真实耗时之下，
 * 等于用户一忙就报错。
 *
 * 30 秒的取舍：比最慢的已知重查询（~21 秒）留出余量，又不至于让一个真挂死的请求
 * 把整页卡住到用户放弃。更重要的是**超时要给出正确的错误**而不是一个笼统的失败
 * （见下面的 catch：转成 REQUEST_TIMEOUT 并提示「可重试」）。
 */
export const API_GET_TIMEOUT_MS = 30_000;

export async function apiGet<T>(path: string, options: { timeoutMs?: number } = {}): Promise<ApiSuccess<T>> {
  let response: Response;
  try {
    response = await fetch(`/api/v1${path}`, {
      credentials: "include",
      cache: "no-store",
      signal: AbortSignal.timeout(options.timeoutMs ?? API_GET_TIMEOUT_MS),
    });
  } catch (cause) {
    // 超时必须翻译成「可以重试的请求超时」，而不是让它以 DOMException 冒到界面上
    // —— 之前这里没有 catch，调用方的 messageOf() 认不出它，只能显示一句笼统的
    // 「XX 数据加载失败」，用户完全不知道是超时、更不知道重试可能就好。
    if (cause instanceof DOMException && (cause.name === "TimeoutError" || cause.name === "AbortError")) {
      throw new ApiClientError("REQUEST_TIMEOUT", "请求超时，请重试");
    }
    throw cause;
  }
  const body = await response.json().catch(() => null) as ApiSuccess<T> | ApiFailure | null;
  if (!body) throw new ApiClientError(response.status === 401 ? "UNAUTHENTICATED" : "REQUEST_ERROR", `请求失败（HTTP ${response.status}）`, [], response.status);
  if (!response.ok || "error" in body) { const failure = body as ApiFailure; throw new ApiClientError(failure.error.code, failure.error.message, failure.error.details, response.status); }
  return body as ApiSuccess<T>;
}

export async function apiRequest<T>(path: string, options: RequestInit = {}): Promise<ApiSuccess<T>> {
  // 变更类请求必须有超时：一旦请求悬挂，ActionDialog 的 submitting 会永远为真，
  // 关闭按钮（X、遮罩、Esc）都被 onOpenChange 的 submitting 门禁挡住，弹窗再也关不掉。
  // 导出等长任务不走这里（各自用 fetch），所以 60 秒对提交类操作足够宽裕。
  const method = (options.method ?? "GET").toUpperCase();
  const signal = options.signal ?? (method === "GET" ? undefined : AbortSignal.timeout(60000));
  let response: Response;
  try {
    response = await fetch(`/api/v1${path}`, { ...options, signal, credentials: "include", cache: "no-store", headers: { "content-type": "application/json", ...(options.headers ?? {}) } });
  } catch (cause) {
    if (cause instanceof DOMException && (cause.name === "TimeoutError" || cause.name === "AbortError")) throw new ApiClientError("REQUEST_TIMEOUT", "请求超时，请重试");
    throw cause;
  }
  const body = await response.json().catch(() => ({})) as ApiSuccess<T> | ApiFailure;
  if (!response.ok || "error" in body) { const failure = body as ApiFailure; throw new ApiClientError(failure.error?.code ?? "REQUEST_ERROR", failure.error?.message ?? "请求失败", failure.error?.details ?? [], response.status); }
  return body as ApiSuccess<T>;
}
export const apiPost = <T>(path: string, body?: unknown) => apiRequest<T>(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
export const apiPatch = <T>(path: string, body: unknown) => apiRequest<T>(path, { method: "PATCH", body: JSON.stringify(body) });
/**
 * DELETE 也能带 body（Express 的 body-parser 对所有方法都解析，后端就是 `@Body() { reason }`）。
 *
 * 为什么不用查询串传删除原因：原因会出现在访问日志、浏览器历史与 Referer 里，
 * 而它恰恰是「谁把哪条数删了、为什么」这类只该留在审计与单据备注里的信息。
 */
export const apiDelete = <T>(path: string, body?: unknown) => apiRequest<T>(path, { method: "DELETE", body: body === undefined ? undefined : JSON.stringify(body) });
