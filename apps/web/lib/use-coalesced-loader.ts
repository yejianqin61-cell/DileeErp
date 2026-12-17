"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiClientError } from "./api-client";
import { notifyError } from "../components/ui/toaster";

export type CoalescedLoadOptions = {
  /** 后台静默刷新（如 focus / visibilitychange）：不切整页 loading，且首屏已加载后失败不覆盖既有数据。 */
  silent?: boolean;
  /** 写操作成功后的补拉：若当前已有旧请求在途，必须排队补跑一轮最新读取；静默补拉失败时弹 Toast 提醒。 */
  afterMutation?: boolean;
  /**
   * 显式指定本轮请求的作用域键。
   * - 普通切换/首屏加载（`afterMutation` 为空/false）：推进当前活跃作用域为该值；
   * - 写后补拉（`afterMutation: true`）：仅当当前活跃作用域仍等于该值时才刷新，若用户已切走则安全丢弃，绝不劫持新视图。
   */
  scopeKey?: string;
};

type UseCoalescedLoaderParams = {
  /** 受控作用域键（如筛选条件串、productionOrderId）；省略时为纯命令式作用域模式。 */
  scopeKey?: string;
  /** 请求失败时的中文兜底文案。 */
  fallbackErrorMessage: string;
  /** 初始 loading 状态（默认 true）。 */
  initialLoading?: boolean;
  /**
   * 执行异步取数，并可选返回「仅在当前组件未卸载且 roundScope 仍为最新作用域时才执行的 setState 提交闭包」。
   */
  fetcher: (roundScopeKey: string) => Promise<(() => void) | void>;
};

function formatLoadError(cause: unknown, fallback: string): string {
  if (cause instanceof ApiClientError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

/**
 * 通用单飞合并数据加载 Hook：
 * - 单一 `async while` 循环内联唯一 `await fetcherRef.current(roundScope)` 挂起点，消除 `.finally()` 微任务死区；
 * - 同时触发的 `visibilitychange + focus` 或高频连点自动合并为「最多 1 轮在途 + 1 轮尾随」；
 * - 严格区分受控 `params.scopeKey` 变更与内部 `loading/error` 重渲染，且拦截过期写操作闭包对新作用域的反向劫持；
 * - 首屏已加载成功后，后台静默刷新（`silent: true`）偶发超时/报错不再把整张表掀成整页 `<ErrorState>`。
 */
export function useCoalescedLoader({
  scopeKey: propScopeKey,
  fallbackErrorMessage,
  initialLoading = true,
  fetcher,
}: UseCoalescedLoaderParams) {
  const [loading, setLoading] = useState(initialLoading);
  const [error, setError] = useState("");

  const mountedRef = useRef(true);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  const fallbackMsgRef = useRef(fallbackErrorMessage);
  fallbackMsgRef.current = fallbackErrorMessage;

  const prevPropScopeRef = useRef<string | undefined>(propScopeKey);
  const latestScopeRef = useRef<string>(propScopeKey ?? "");
  if (propScopeKey !== undefined && propScopeKey !== prevPropScopeRef.current) {
    prevPropScopeRef.current = propScopeKey;
    latestScopeRef.current = propScopeKey;
  }

  const loadedScopesRef = useRef<Set<string>>(new Set());
  const activeLoadRef = useRef<{
    promise: Promise<void>;
    hasManualCaller: boolean;
    runningScopeKey: string;
  } | null>(null);
  const pendingReloadRef = useRef<{
    silent: boolean;
    afterMutation: boolean;
    scopeKey: string;
  } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback((options: CoalescedLoadOptions = {}): Promise<void> => {
    const isSilent = Boolean(options.silent);
    const afterMutation = Boolean(options.afterMutation);

    // 写操作完成后的异步回调若绑定了旧作用域（用户已在请求在途期间切到了新单/新筛选），
    // 绝不允许旧闭包把 latestScopeRef 劫持回旧作用域覆盖当前活跃界面。
    if (afterMutation && options.scopeKey !== undefined && options.scopeKey !== latestScopeRef.current) {
      return activeLoadRef.current?.promise ?? Promise.resolve();
    }

    const targetScope = options.scopeKey !== undefined ? options.scopeKey : latestScopeRef.current;
    latestScopeRef.current = targetScope;

    const active = activeLoadRef.current;
    if (active !== null) {
      const scopeChanged = targetScope !== active.runningScopeKey;
      const targetAlreadyLoaded = loadedScopesRef.current.has(targetScope);

      if (!isSilent && !scopeChanged) {
        active.hasManualCaller = true;
      }
      if (mountedRef.current) {
        if (!isSilent) {
          setError("");
          setLoading(!targetAlreadyLoaded);
        } else if (targetAlreadyLoaded) {
          setLoading(false);
        }
      }

      const prev = pendingReloadRef.current;
      const mustQueueMutation = Boolean(afterMutation || prev?.afterMutation);
      if (scopeChanged || mustQueueMutation) {
        pendingReloadRef.current = {
          silent: prev
            ? prev.silent && isSilent
            : isSilent && (scopeChanged ? true : !active.hasManualCaller),
          afterMutation: mustQueueMutation,
          scopeKey: targetScope,
        };
      } else if (prev !== null && prev.scopeKey !== targetScope) {
        pendingReloadRef.current = null;
      }
      return active.promise;
    }

    const entry = {
      promise: Promise.resolve(),
      hasManualCaller: !isSilent,
      runningScopeKey: targetScope,
    };

    const runner = (async () => {
      let current: { silent: boolean; afterMutation: boolean; scopeKey: string } | null = {
        silent: isSilent,
        afterMutation,
        scopeKey: targetScope,
      };
      try {
        while (current !== null && mountedRef.current) {
          const roundSilent = current.silent;
          const roundAfterMutation = current.afterMutation;
          const roundScope = latestScopeRef.current;
          entry.runningScopeKey = roundScope;
          entry.hasManualCaller = !roundSilent;

          if (!roundSilent && mountedRef.current) {
            setError("");
            setLoading(!loadedScopesRef.current.has(roundScope));
          }

          try {
            const commit = await fetcherRef.current(roundScope);
            if (!mountedRef.current) return;
            if (roundScope === latestScopeRef.current) {
              if (typeof commit === "function") commit();
              loadedScopesRef.current.add(roundScope);
              setError("");
            }
          } catch (cause) {
            if (!mountedRef.current) return;
            if (roundScope === latestScopeRef.current) {
              const msg = formatLoadError(cause, fallbackMsgRef.current);
              const hasLoadedForScope = loadedScopesRef.current.has(roundScope);
              if (!roundSilent || entry.hasManualCaller || !hasLoadedForScope) {
                setError(msg);
              } else if (roundAfterMutation) {
                notifyError(`操作已保存，但列表刷新失败（${msg}），可点「刷新」同步`);
              }
            }
          } finally {
            if (mountedRef.current && (pendingReloadRef.current === null || loadedScopesRef.current.has(latestScopeRef.current))) {
              setLoading(false);
            }
          }

          current = pendingReloadRef.current;
          pendingReloadRef.current = null;
        }
      } finally {
        activeLoadRef.current = null;
      }
    })();

    entry.promise = runner;
    activeLoadRef.current = entry;
    return runner;
  }, []);

  return { loading, setLoading, error, setError, loadedScopesRef, load };
}

/**
 * 轻量辅助查询的单飞去重器（用于详情抽屉的关联状态轮询，如 `refreshOrderStatus(bomId)`）：
 * 同一键（key）已有请求在途时直接复用同一 Promise，避免 `focus + visibilitychange` 并发打双份请求。
 */
export function useSingleFlightByKey<TArg extends string>(fn: (key: TArg) => Promise<void>) {
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const inflightRef = useRef<Map<TArg, Promise<void>>>(new Map());

  return useCallback((key: TArg): Promise<void> => {
    const existing = inflightRef.current.get(key);
    if (existing) return existing;
    const promise = (async () => {
      try {
        await fnRef.current(key);
      } finally {
        inflightRef.current.delete(key);
      }
    })();
    inflightRef.current.set(key, promise);
    return promise;
  }, []);
}
