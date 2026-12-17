import { describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IncomingInspectionsPanel } from "../components/qc/incoming-inspections-panel";
import { Toaster } from "../components/ui/toaster";
import { apiErr, apiOk } from "./helpers/api-stub";

function makeInspection(index: number) {
  return {
    id: `insp-${index}`,
    orderNo: `SO-${index}`,
    purchase_order_no: `PO-${index}`,
    material_name: `面料-${index}`,
    status: "accepted",
    qcResult: "all_inbound" as const,
    batchSequence: 1,
    inspectedQuantity: "100",
    acceptedQuantity: "100",
    conditionalQuantity: "0",
    rejectedQuantity: "0",
    downstream_exists: false,
    purchaseReceipt: { id: `r-${index}`, receiptNo: `RC-${index}`, quantity: "100" },
  };
}

describe("来料质检高并发防风暴与弹窗/静默刷新容错（2026-12-14 线上 HTTP 499 故障回归）", () => {
  it("挂载即请求 ?view=qc 瘦身接口，且切窗同时触发 visibilitychange + focus 时合并为单轮请求", async () => {
    const requestedUrls: string[] = [];
    const refreshResolvers: Array<() => void> = [];
    let initialPhase = true;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (!initialPhase) {
        await new Promise<void>((resolve) => {
          refreshResolvers.push(resolve);
        });
      }
      if (url.includes("/incoming-inspections")) return apiOk([makeInspection(1)]);
      return apiOk([]);
    });

    render(<><IncomingInspectionsPanel /><Toaster /></>);
    expect(await screen.findByText("面料-1")).toBeVisible();

    expect(requestedUrls.slice(0, 4)).toEqual([
      "/api/v1/purchase-orders?view=qc",
      "/api/v1/incoming-inspections?view=qc",
      "/api/v1/raw-material-inbounds?view=qc",
      "/api/v1/raw-material-inbound-notices?view=qc",
    ]);

    initialPhase = false;
    requestedUrls.length = 0;

    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
    });

    await waitFor(() => expect(requestedUrls.length).toBe(4));
    expect(requestedUrls).toHaveLength(4);
    await act(async () => {
      while (refreshResolvers.length > 0) {
        refreshResolvers.shift()?.();
      }
    });
  });

  it("连续点击多行「通知入库」（15:29:20 员工连点复现）：同行按钮一直锁定至刷新完成，跨行并发刷新合并为 <=2 轮", async () => {
    const inspections = [1, 2, 3, 4, 5, 6].map(makeInspection);
    let getInspectionCount = 0;
    const postNoticePayloads: Array<{ inspection_id: string }> = [];
    const pendingPostResolvers: Array<() => void> = [];
    const pendingRefreshResolvers: Array<() => void> = [];
    let afterMount = false;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && url.endsWith("/raw-material-inbound-notices")) {
        postNoticePayloads.push(JSON.parse(String(init?.body ?? "{}")));
        await new Promise<void>((resolve) => pendingPostResolvers.push(resolve));
        return apiOk({ id: `n-${postNoticePayloads.length}` });
      }
      if (url.includes("/incoming-inspections")) {
        getInspectionCount += 1;
        if (afterMount) {
          await new Promise<void>((resolve) => pendingRefreshResolvers.push(resolve));
        }
        return apiOk(inspections);
      }
      return apiOk([]);
    });

    render(<><IncomingInspectionsPanel /><Toaster /></>);
    expect(await screen.findByText("面料-6")).toBeVisible();
    expect(getInspectionCount).toBe(1);

    afterMount = true;
    // 1. 同一行快速双击：正在提交时按钮禁用，只发 1 次 POST
    await userEvent.click(screen.getAllByRole("button", { name: "通知入库" })[0]!);
    expect(screen.getAllByRole("button", { name: "通知入库" })[0]).toBeDisabled();
    await userEvent.click(screen.getAllByRole("button", { name: "通知入库" })[0]!);
    expect(postNoticePayloads).toHaveLength(1);

    // 2. 连续点击其余 5 行「通知入库」
    for (let i = 1; i < 6; i += 1) {
      await userEvent.click(screen.getAllByRole("button", { name: "通知入库" })[i]!);
    }
    expect(postNoticePayloads).toHaveLength(6);

    // POST 全部返回，但背景 load() 仍在下载：行按钮必须继续保持 disabled（[P2-1] 防旧快照二次点击）
    await act(async () => {
      while (pendingPostResolvers.length > 0) {
        pendingPostResolvers.shift()?.();
      }
    });
    await waitFor(() => expect(getInspectionCount).toBe(2));
    expect(screen.getAllByRole("button", { name: "通知入库" })[0]).toBeDisabled();

    // 放行在途刷新（及尾随补拉）
    await act(async () => {
      while (pendingRefreshResolvers.length > 0) {
        pendingRefreshResolvers.shift()?.();
      }
    });
    await waitFor(() => expect(getInspectionCount).toBeLessThanOrEqual(3));
    await act(async () => {
      while (pendingRefreshResolvers.length > 0) {
        pendingRefreshResolvers.shift()?.();
      }
    });
    expect(getInspectionCount).toBeLessThanOrEqual(3);
  });

  it("表格已加载后：静默刷新在途期间点「刷新」直接复用不闪回 LoadingState；静默超时保留原表格，主动刷新超时展示告警", async () => {
    let shouldTimeout = false;
    let timeoutCalls = 0;
    const silentResolvers: Array<() => void> = [];
    let holdNextGet = false;
    let getRounds = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/incoming-inspections")) getRounds += 1;
      if (holdNextGet) {
        await new Promise<void>((resolve) => silentResolvers.push(resolve));
      }
      if (shouldTimeout) {
        timeoutCalls += 1;
        throw new DOMException("The operation timed out.", "TimeoutError");
      }
      if (url.includes("/incoming-inspections")) return apiOk([makeInspection(1)]);
      return apiOk([]);
    });

    render(<><IncomingInspectionsPanel /><Toaster /></>);
    expect(await screen.findByText("面料-1")).toBeVisible();
    expect(getRounds).toBe(1);

    // 1. [P2-2] 静默刷新在途时用户点击「刷新」：复用在途请求（不额外多发第 2 轮），且不卸载现有表格
    holdNextGet = true;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(silentResolvers.length).toBe(4));
    await userEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(screen.getByText("面料-1")).toBeVisible();

    holdNextGet = false;
    await act(async () => {
      while (silentResolvers.length > 0) silentResolvers.shift()?.();
    });
    expect(getRounds).toBe(2);

    // 2. [P3-2] 后台切窗触发 silent 刷新超时：确定性等待 4 个请求全部抛错后，表格仍可见且无全幅 alert
    shouldTimeout = true;
    timeoutCalls = 0;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(timeoutCalls).toBe(4));
    expect(screen.getByText("面料-1")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();

    // 3. 用户主动点击「刷新」按钮超时：必须明确展示「请求超时，请重试」告警
    await userEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("请求超时，请重试");
  });

  it("[P2-2 Probe 1 & 2] 在途静默刷新期间点「刷新 / 重新加载」：失败不吞错，首屏失败后复用在途成功响应不卡死 LoadingState", async () => {
    const gateResolvers: Array<() => void> = [];
    let holdGet = false;
    let shouldFail = true;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (holdGet) {
        await new Promise<void>((resolve) => gateResolvers.push(resolve));
      }
      if (shouldFail) {
        throw new DOMException("The operation timed out.", "TimeoutError");
      }
      if (url.includes("/incoming-inspections")) return apiOk([makeInspection(1)]);
      return apiOk([]);
    });

    // Probe 2：首屏加载超时失败 -> 窗口 focus 触发在途 silent 请求 -> 用户点「重新加载」 -> 在途请求成功返回，必须正常退出 LoadingState 渲染出数据
    render(<><IncomingInspectionsPanel /><Toaster /></>);
    expect(await screen.findByRole("alert")).toHaveTextContent("请求超时，请重试");

    holdGet = true;
    shouldFail = false;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(gateResolvers.length).toBe(4));

    await userEvent.click(screen.getByTestId("error-state-retry"));
    expect(screen.getByTestId("loading-state")).toBeVisible();

    holdGet = false;
    await act(async () => {
      while (gateResolvers.length > 0) gateResolvers.shift()?.();
    });

    expect(await screen.findByText("面料-1")).toBeVisible();
    expect(screen.queryByTestId("loading-state")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();

    // Probe 1：已加载表格 -> focus 触发在途 silent 请求 -> 用户点「刷新」升级为手动调用 -> 在途请求超时失败，必须弹出告警不得吞错
    holdGet = true;
    shouldFail = true;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(gateResolvers.length).toBe(4));

    await userEvent.click(screen.getByRole("button", { name: "刷新" }));
    holdGet = false;
    await act(async () => {
      while (gateResolvers.length > 0) gateResolvers.shift()?.();
    });

    expect(await screen.findByRole("alert")).toHaveTextContent("请求超时，请重试");
  });

  it("[P1] 登记/编辑/部分入库弹窗接通异步提交锁与弹窗内错误保留：防止慢网重复提交把超收数量翻倍，且校验或 422 失败不关窗丢输入", async () => {
    const createPostResolvers: Array<() => void> = [];
    const createBodies: unknown[] = [];
    let failEditWith422 = true;

    const po = {
      id: "po-1",
      purchaseOrderNo: "PO-1",
      orderNo: "SO-1",
      status: "partially_arrived",
      items: [
        {
          id: "poi-1",
          quantity: "1500",
          material: { materialCode: "M-1", name: "精梳棉" },
          unit: { name: "码" },
          receipts: [{ id: "r-1", receiptNo: "RC-1", quantity: "1500", status: "received", batchSequence: 1 }],
        },
      ],
    };
    const existingInsp = {
      ...makeInspection(1),
      inspectedQuantity: "100",
      acceptedQuantity: "100",
      purchaseReceipt: { id: "r-other", receiptNo: "RC-2", quantity: "100" },
    };
    const ackNotice = {
      id: "n-1",
      noticeNo: "RIN-1",
      incomingInspectionId: "insp-1",
      status: "acknowledged",
      notifiedQuantity: "100",
    };

    const refreshHoldResolvers: Array<() => void> = [];
    let holdPostCreateRefresh = false;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && url.endsWith("/incoming-inspections")) {
        createBodies.push(JSON.parse(String(init?.body ?? "{}")));
        await new Promise<void>((resolve) => {
          createPostResolvers.push(resolve);
        });
        return apiOk({ id: "insp-created" });
      }
      if (method === "PATCH" && url.endsWith("/incoming-inspections/insp-1")) {
        if (failEditWith422) {
          return apiErr(422, "INSPECTION_DOWNSTREAM_EXISTS", "已有原料入库事实的质检批次不可修改");
        }
        return apiOk({ id: "insp-1" });
      }
      if (holdPostCreateRefresh) {
        await new Promise<void>((resolve) => refreshHoldResolvers.push(resolve));
      }
      if (url.includes("/purchase-orders")) return apiOk([po]);
      if (url.includes("/incoming-inspections")) return apiOk([existingInsp]);
      if (url.includes("/raw-material-inbound-notices")) return apiOk([ackNotice]);
      return apiOk([]);
    });

    render(<><IncomingInspectionsPanel receiptId="r-1" /><Toaster /></>);

    // 1. 深链弹窗提交慢网请求期间：弹窗保持打开且按钮禁用显示「提交中…」，杜绝重复点击造成 1500 -> 3000 翻倍
    const createDialog = await screen.findByTestId("action-dialog");
    const submitBtn = within(createDialog).getByTestId("action-dialog-submit");
    await userEvent.click(submitBtn);
    await waitFor(() => expect(createBodies).toHaveLength(1));
    expect(screen.getByTestId("action-dialog")).toBeVisible();
    expect(within(createDialog).getByTestId("action-dialog-submit")).toBeDisabled();
    expect(within(createDialog).getByTestId("action-dialog-submit")).toHaveTextContent("提交中…");

    // 即使 POST 刚返回、背景列表刷新还在路上，r-1 仍被 receipt:r-1 锁住，再次点「登记来料质检」不会把 r-1 放回可选下拉
    holdPostCreateRefresh = true;
    await act(async () => {
      while (createPostResolvers.length > 0) createPostResolvers.shift()?.();
    });
    await waitFor(() => expect(screen.queryByTestId("action-dialog")).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "登记来料质检" }));
    expect(screen.queryByTestId("action-dialog")).toBeNull();
    expect(screen.getByTestId("qc-hint")).toHaveTextContent("所有到货批次都已送检完毕");

    holdPostCreateRefresh = false;
    await act(async () => {
      while (refreshHoldResolvers.length > 0) refreshHoldResolvers.shift()?.();
    });

    // 2. 编辑弹窗遇后端 422：弹窗不关闭、不丢长文本更正原因、错误显示在弹窗内而非把背后整页顶成 ErrorState
    await userEvent.click(screen.getByRole("button", { name: "编辑" }));
    const editDialog = await screen.findByTestId("action-dialog");
    const reasonField = within(editDialog).getByTestId("action-field-reason");
    await userEvent.type(reasonField, "现场复盘核对实收差额说明");
    await userEvent.click(within(editDialog).getByTestId("action-dialog-submit"));
    expect(await within(editDialog).findByTestId("action-dialog-error")).toHaveTextContent("已有原料入库事实的质检批次不可修改");
    expect(within(editDialog).getByTestId("action-field-reason")).toHaveValue("现场复盘核对实收差额说明");
    failEditWith422 = false;
    await userEvent.click(within(editDialog).getByTestId("action-dialog-cancel"));

    // 3. 部分入库弹窗数量超上限：原地显示在弹窗内并保留已填的结算单价/总价/差异原因，绝不直接关窗清空
    await userEvent.click(screen.getByRole("button", { name: "部分入库" }));
    const partialDialog = await screen.findByTestId("action-dialog");
    const qtyField = within(partialDialog).getByTestId("action-field-quantity");
    await userEvent.clear(qtyField);
    await userEvent.type(qtyField, "999");
    await userEvent.type(within(partialDialog).getByTestId("action-field-settlement_unit_price"), "12.5");
    await userEvent.type(within(partialDialog).getByTestId("action-field-settlement_total_amount"), "1250");
    await userEvent.type(within(partialDialog).getByTestId("action-field-settlement_amount_reason"), "合同阶梯单价调整");
    await userEvent.click(within(partialDialog).getByTestId("action-dialog-submit"));

    expect(await within(partialDialog).findByTestId("action-dialog-error")).toHaveTextContent("入库数量不能超过剩余可入数量 100");
    expect(within(partialDialog).getByTestId("action-field-settlement_amount_reason")).toHaveValue("合同阶梯单价调整");
  });

  it("[P2-3] 微任务级（offset=0..4）交错：在途 GET 与写操作 POST 相差任意微任务返回时绝不丢弃写后补拉", async () => {
    for (let offset = 0; offset <= 4; offset += 1) {
      let noticeCreated = false;
      let noticeGetsAfterCreate = 0;
      const inFlightGetResolvers: Array<() => void> = [];
      const postResolvers: Array<() => void> = [];
      let holdGets = false;

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "POST" && url.endsWith("/raw-material-inbound-notices")) {
          await new Promise<void>((resolve) => postResolvers.push(resolve));
          noticeCreated = true;
          return apiOk({ id: "n-1" });
        }
        if (holdGets) {
          await new Promise<void>((resolve) => inFlightGetResolvers.push(resolve));
        }
        if (url.includes("/incoming-inspections")) return apiOk([makeInspection(1)]);
        if (url.includes("/raw-material-inbound-notices")) {
          if (noticeCreated) {
            noticeGetsAfterCreate += 1;
            return apiOk([{ id: "n-1", noticeNo: "RIN-1", incomingInspectionId: "insp-1", status: "pending", notifiedQuantity: "100" }]);
          }
          return apiOk([]);
        }
        return apiOk([]);
      });

      const view = render(<><IncomingInspectionsPanel /><Toaster /></>);
      expect(await screen.findByText("面料-1")).toBeVisible();

      holdGets = true;
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(() => expect(inFlightGetResolvers.length).toBe(4));

      await userEvent.click(screen.getByRole("button", { name: "通知入库" }));
      await waitFor(() => expect(postResolvers.length).toBe(1));

      // 放行在途的 4 个 GET，然后精确延迟 offset 个微任务再放行写操作 POST
      holdGets = false;
      await act(async () => {
        while (inFlightGetResolvers.length > 0) inFlightGetResolvers.shift()?.();
        for (let k = 0; k < offset; k += 1) {
          await Promise.resolve();
        }
        while (postResolvers.length > 0) postResolvers.shift()?.();
      });

      await waitFor(() => expect(noticeGetsAfterCreate).toBeGreaterThanOrEqual(1));
      expect(await screen.findByText(/RIN-1/)).toBeVisible();
      view.unmount();
    }
  });
});
