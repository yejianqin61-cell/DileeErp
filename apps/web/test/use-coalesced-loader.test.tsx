import React, { useState } from "react";
import { describe, expect, it } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { useCoalescedLoader, useSingleFlightByKey } from "../lib/use-coalesced-loader";

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("useCoalescedLoader & useSingleFlightByKey 公共单飞合并状态机", () => {
  it("切标签页同时触发 visibilitychange + focus 时合并为单轮请求；后台静默超时保留已加载数据不掀桌", async () => {
    const gates: Array<{ scope: string; gate: Deferred<string> }> = [];
    let handle!: ReturnType<typeof useCoalescedLoader>;

    function Harness() {
      const [data, setData] = useState("empty");
      handle = useCoalescedLoader({
        fallbackErrorMessage: "加载失败兜底",
        fetcher: async (scope) => {
          const gate = deferred<string>();
          gates.push({ scope, gate });
          const val = await gate.promise;
          return () => setData(val);
        },
      });
      return (
        <div>
          <span data-testid="loading">{String(handle.loading)}</span>
          <span data-testid="error">{handle.error}</span>
          <span data-testid="data">{data}</span>
        </div>
      );
    }

    render(<Harness />);
    await act(async () => {
      void handle.load();
    });
    expect(gates).toHaveLength(1);
    expect(screen.getByTestId("loading")).toHaveTextContent("true");

    await act(async () => {
      gates[0].gate.resolve("rows-v1");
    });
    expect(screen.getByTestId("loading")).toHaveTextContent("false");
    expect(screen.getByTestId("data")).toHaveTextContent("rows-v1");

    // 同时触发 focus + visibilitychange 两次静默刷新 -> 仅产生 1 个在途请求，且不闪回 loading
    await act(async () => {
      void handle.load({ silent: true });
      void handle.load({ silent: true });
    });
    expect(gates).toHaveLength(2);
    expect(screen.getByTestId("loading")).toHaveTextContent("false");

    // 后台静默请求超时失败 -> 不得把已加载的 rows-v1 覆盖成错误态
    await act(async () => {
      gates[1].gate.reject(new Error("Request timed out"));
    });
    expect(screen.getByTestId("data")).toHaveTextContent("rows-v1");
    expect(screen.getByTestId("error")).toHaveTextContent("");
  });

  it("作用域（scopeKey）在途切换：自动丢弃旧作用域的迟到响应、不闪现空态，并立即衔接最新作用域", async () => {
    const gates: Array<{ scope: string; gate: Deferred<string> }> = [];
    let handle!: ReturnType<typeof useCoalescedLoader>;
    let setScope!: (next: string) => void;

    function Harness() {
      const [scope, _setScope] = useState("SO-1");
      setScope = _setScope;
      const [data, setData] = useState("none");
      handle = useCoalescedLoader({
        scopeKey: scope,
        fallbackErrorMessage: "加载失败",
        fetcher: async (roundScope) => {
          const gate = deferred<string>();
          gates.push({ scope: roundScope, gate });
          const val = await gate.promise;
          return () => setData(val);
        },
      });
      return (
        <div>
          <span data-testid="loading">{String(handle.loading)}</span>
          <span data-testid="data">{data}</span>
        </div>
      );
    }

    render(<Harness />);
    await act(async () => {
      void handle.load({ scopeKey: "SO-1" });
    });
    expect(gates).toHaveLength(1);
    expect(gates[0].scope).toBe("SO-1");

    // SO-1 尚未返回时，用户切换筛选到 SO-2
    await act(async () => {
      setScope("SO-2");
      void handle.load({ scopeKey: "SO-2" });
    });
    // 此时仍保持单飞（等第 1 轮落地后衔接第 2 轮），不并发堆积
    expect(gates).toHaveLength(1);

    // 旧的 SO-1 迟到返回 -> 其数据绝不能污染当前 SO-2 界面，且必须保持 loading=true 无缝进入 SO-2 请求
    await act(async () => {
      gates[0].gate.resolve("stale-SO-1-payload");
    });
    expect(screen.getByTestId("data")).toHaveTextContent("none");
    expect(screen.getByTestId("loading")).toHaveTextContent("true");
    expect(gates).toHaveLength(2);
    expect(gates[1].scope).toBe("SO-2");

    await act(async () => {
      gates[1].gate.resolve("fresh-SO-2-payload");
    });
    await waitFor(() => expect(screen.getByTestId("data")).toHaveTextContent("fresh-SO-2-payload"));
    expect(screen.getByTestId("loading")).toHaveTextContent("false");
  });

  it("[P1 回归] A 在途期间快速切换 A -> B -> A：立即恢复已加载 A 的非 loading 状态，且绝不发出幽灵 B 请求", async () => {
    const fetchedScopes: string[] = [];
    const gates: Array<{ scope: string; gate: Deferred<string> }> = [];
    let handle!: ReturnType<typeof useCoalescedLoader>;
    let setScope!: (next: string) => void;

    function Harness() {
      const [scope, _setScope] = useState("A");
      setScope = _setScope;
      const [data, setData] = useState("init");
      handle = useCoalescedLoader({
        scopeKey: scope,
        fallbackErrorMessage: "加载失败",
        fetcher: async (roundScope) => {
          fetchedScopes.push(roundScope);
          const gate = deferred<string>();
          gates.push({ scope: roundScope, gate });
          const val = await gate.promise;
          return () => setData(val);
        },
      });
      return (
        <div>
          <span data-testid="loading">{String(handle.loading)}</span>
          <span data-testid="data">{data}</span>
        </div>
      );
    }

    render(<Harness />);
    // 1) 首屏加载 A 完成
    await act(async () => {
      void handle.load({ scopeKey: "A" });
    });
    await act(async () => {
      gates[0].gate.resolve("data-A-1");
    });
    expect(screen.getByTestId("data")).toHaveTextContent("data-A-1");
    expect(screen.getByTestId("loading")).toHaveTextContent("false");

    // 2) A 有一轮在途静默刷新
    await act(async () => {
      void handle.load({ silent: true, scopeKey: "A" });
    });
    expect(gates).toHaveLength(2);

    // 3) 在途期间切到未加载过的 B -> loading 变为 true
    await act(async () => {
      setScope("B");
      void handle.load({ scopeKey: "B" });
    });
    expect(screen.getByTestId("loading")).toHaveTextContent("true");

    // 4) 在途 A 尚未结束前又立即切回已加载过的 A -> loading 必须立刻恢复 false，且撤销排队中的 B
    await act(async () => {
      setScope("A");
      void handle.load({ scopeKey: "A" });
    });
    expect(screen.getByTestId("loading")).toHaveTextContent("false");

    // 5) 在途 A 结项后：更新为 data-A-2，不得多发任何幽灵 B 请求，loading 恒为 false
    await act(async () => {
      gates[1].gate.resolve("data-A-2");
    });
    expect(fetchedScopes).toEqual(["A", "A"]);
    expect(screen.getByTestId("data")).toHaveTextContent("data-A-2");
    expect(screen.getByTestId("loading")).toHaveTextContent("false");
  });

  it("[P1-A & P2-B 回归] 非受控命令式 load({ scopeKey }) 不被内部重渲染清空；且旧作用域写操作迟到完成绝不反向劫持新作用域", async () => {
    // 1) P2-B：未传 params.scopeKey 时，命令式 load({ scopeKey: "order-1" }) 触发 setLoading(true) 重渲染后仍能正确提交
    let resolveImperative!: (val: string) => void;
    let impHandle!: ReturnType<typeof useCoalescedLoader>;

    function ImperativeHarness() {
      const [data, setData] = useState("empty");
      impHandle = useCoalescedLoader({
        initialLoading: false,
        fallbackErrorMessage: "加载失败",
        fetcher: async (roundScope) => {
          const val = await new Promise<string>((res) => {
            resolveImperative = res;
          });
          return () => setData(`${roundScope}:${val}`);
        },
      });
      return (
        <div>
          <span data-testid="imp-loading">{String(impHandle.loading)}</span>
          <span data-testid="imp-data">{data}</span>
        </div>
      );
    }

    const { unmount } = render(<ImperativeHarness />);
    await act(async () => {
      void impHandle.load({ scopeKey: "order-1" });
    });
    expect(screen.getByTestId("imp-loading")).toHaveTextContent("true");
    await act(async () => {
      resolveImperative("ok");
    });
    expect(screen.getByTestId("imp-data")).toHaveTextContent("order-1:ok");
    expect(screen.getByTestId("imp-loading")).toHaveTextContent("false");
    unmount();

    // 2) P1-A：用户已从 po-1 切换到 po-2 并加载完成，此时 po-1 的旧写操作回调调用 load({ silent: true, afterMutation: true, scopeKey: "po-1" }) 必须直接丢弃
    const fetched: string[] = [];
    let ctrlHandle!: ReturnType<typeof useCoalescedLoader>;

    function ControlledHarness({ scope }: { scope: string }) {
      const [data, setData] = useState("init");
      ctrlHandle = useCoalescedLoader({
        scopeKey: scope,
        fallbackErrorMessage: "加载失败",
        fetcher: async (roundScope) => {
          fetched.push(roundScope);
          return () => setData(`view:${roundScope}`);
        },
      });
      return <span data-testid="ctrl-data">{data}</span>;
    }

    const { rerender } = render(<ControlledHarness scope="po-1" />);
    await act(async () => {
      await ctrlHandle.load({ scopeKey: "po-1" });
    });
    expect(screen.getByTestId("ctrl-data")).toHaveTextContent("view:po-1");

    rerender(<ControlledHarness scope="po-2" />);
    await act(async () => {
      await ctrlHandle.load({ scopeKey: "po-2" });
    });
    expect(screen.getByTestId("ctrl-data")).toHaveTextContent("view:po-2");

    const countBeforeStaleCallback = fetched.length;
    await act(async () => {
      await ctrlHandle.load({ silent: true, afterMutation: true, scopeKey: "po-1" });
    });
    expect(fetched).toHaveLength(countBeforeStaleCallback);
    expect(screen.getByTestId("ctrl-data")).toHaveTextContent("view:po-2");
  });

  it("微任务级（offset=0..4）交错下 afterMutation 补拉零死区，且 useSingleFlightByKey 同键去重异键并行", async () => {
    for (let offset = 0; offset <= 4; offset += 1) {
      const gates: Array<Deferred<string>> = [];
      let handle!: ReturnType<typeof useCoalescedLoader>;
      let latest = "v0";

      function Harness() {
        const [val, setVal] = useState("v0");
        latest = val;
        handle = useCoalescedLoader({
          fallbackErrorMessage: "err",
          fetcher: async () => {
            const g = deferred<string>();
            gates.push(g);
            const res = await g.promise;
            return () => setVal(res);
          },
        });
        return <span>{val}</span>;
      }

      const { unmount } = render(<Harness />);
      await act(async () => {
        void handle.load();
      });
      await act(async () => {
        gates[0].resolve("v1");
      });
      expect(latest).toBe("v1");

      // 启动一轮静默刷新，并在其 resolve 后的第 offset 个微任务插入 afterMutation 补拉
      await act(async () => {
        void handle.load({ silent: true });
      });
      expect(gates).toHaveLength(2);

      let postMutationPromise!: Promise<void>;
      await act(async () => {
        gates[1].resolve("v2-stale");
        let chain = Promise.resolve();
        for (let i = 0; i < offset; i += 1) chain = chain.then(() => undefined);
        await chain.then(() => {
          postMutationPromise = handle.load({ silent: true, afterMutation: true });
        });
      });

      expect(gates).toHaveLength(3);
      await act(async () => {
        gates[2].resolve("v3-fresh");
        await postMutationPromise;
      });
      expect(latest).toBe("v3-fresh");
      unmount();
    }

    // 验证 useSingleFlightByKey：同键并发只跑 1 次，不同键互不阻塞
    const keyCalls: string[] = [];
    const keyGates = new Map<string, Deferred<void>>();
    let trigger!: (key: string) => Promise<void>;

    function KeyHarness() {
      trigger = useSingleFlightByKey(async (key: string) => {
        keyCalls.push(key);
        const g = deferred<void>();
        keyGates.set(key, g);
        await g.promise;
      });
      return null;
    }

    render(<KeyHarness />);
    const p1 = trigger("bom-1");
    const p2 = trigger("bom-1");
    const p3 = trigger("bom-2");
    expect(keyCalls).toEqual(["bom-1", "bom-2"]);
    keyGates.get("bom-1")!.resolve();
    keyGates.get("bom-2")!.resolve();
    await Promise.all([p1, p2, p3]);
  });
});
