// MaterialSlipEditor（领料单 / 补料单全屏编辑页）的**真实行为**测试。
//
// 取代的遗留「源码正则」测试（那些文件用 readFileSync + 正则断言 JSX 的书写形式：
// 重构即误红、真实运行时缺陷一律漏过）：
//   - apps/web/lib/warehouse-issue-sheet.test.mjs
//     继承的断言意图：① 物料下拉必须来自**该生产单订单**的 BOM 明细而不是全部物料；
//                     ② 同一物料只能一行（都用完时禁用「添加行」、保存前先拦重复）；
//                     ③ 编辑已有草稿时锁定生产单；④ 补料单创建走 replenishments，提交给仓库统一走 /submit。
//   - apps/web/lib/auto-open-pages.test.mjs
//     继承的断言意图：⑤ 深链 ?movement_id= 时编辑页**直接**按 id 拉取草稿并回填（不依赖自动弹窗）；
//                     ⑥ 深链 ?production_order_id= 预选生产单。
// 未继承（属渲染/样式细节，或属于仓库列表页）：CSS 省略号断言、「仓库页两个新建入口」、
// 「列表页再建入口」「回退草稿」——它们不在本组件的职责内。
//
// 纪律：不 readFileSync、不正则匹配源码、不断言 className；只断言**渲染结果 + 网络调用**。
// 注意：globals: false，vitest API 必须显式 import（见 apps/web/vitest.config.mts）。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import type { StubbedCall } from "./helpers/api-stub";
import { apiErr, apiOk, callsTo, stubApi } from "./helpers/api-stub";
import { Toaster } from "../components/ui/toaster";
import { MaterialSlipEditor } from "../components/production/material-slip-editor";
import { SessionContext } from "../lib/session-context";
import type { SessionProfile } from "../lib/session";
import { formatBeijingDate } from "../lib/audit-time";

/** ?movement_id= / ?production_order_id= 的桩：每个用例的 beforeEach 会重置为空。 */
let mockSearchParams = new URLSearchParams();

vi.mock("next/navigation", () => ({
  useSearchParams: () => mockSearchParams,
  usePathname: () => "/production/material-issues/new",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
}));

// Link 在 jsdom 里没有 App Router 上下文；换成普通 <a>（Button asChild 会把 className 合进来）。
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href?: unknown; children?: ReactNode }) => (
    <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a>
  ),
}));

// ---------------------------------------------------------------- 测试数据

const orders = [
  // 可领料：厂内 + 生产中；bomId 两种写法（bom.id / bomId）都覆盖
  { id: "po-1", productionOrderNo: "MO-001", orderNo: "SO-001", executionMode: "in_house", status: "in_progress", bomId: "bom-1" },
  { id: "po-2", productionOrderNo: "MO-002", orderNo: "SO-002", executionMode: "in_house", status: "in_progress", bom: { id: "bom-2" } },
  // 不可领料：外协、以及厂内但非生产中
  { id: "po-3", productionOrderNo: "MO-003", orderNo: "SO-003", executionMode: "outsourced", status: "in_progress", bomId: "bom-3" },
  { id: "po-4", productionOrderNo: "MO-004", orderNo: "SO-004", executionMode: "in_house", status: "completed", bomId: "bom-4" },
];

const bomItemsByBomId: Record<string, unknown[]> = {
  "bom-1": [
    { materialId: "m-1", materialName: "面料A", model: "A-1", requiredQuantity: "10", unit: "米" },
    { materialId: "m-2", materialName: "面料B", model: null, specificationModel: "B-2", requiredQuantity: "4", unit: "张" },
  ],
  "bom-2": [{ materialId: "m-9", materialName: "里布C", model: null, specificationModel: null, requiredQuantity: "2", unit: "米" }],
};

const crossOrderItems = [{
  material_id: "m-other",
  material_code: "RM-OTHER",
  material_name: "伞布",
  specification_model: "58cm",
  color: "藏青",
  unit_id: "unit-other",
  unit_name: "码",
  supplier_id: "supplier-other",
  supplier_name: "供应商甲",
  source_production_order_id: "po-2",
  source_production_order_no: "MO-002",
  source_order_no: "SO-002",
  source_available_quantity: "6",
  inventory_quantity: "6",
}];

const rawBalances = [
  { material_id: "m-1", unit_name: "米", quantity: "30" },
  { material_id: "m-1", unit_name: "卷", quantity: "2" },
  { material_id: "m-2", unit_name: "张", quantity: "5" },
];

/**
 * issue-preview 的返回：索引与请求行一一对应。
 * `material_quantity / issued_quantity / current_quantity / remaining_quantity` 是与领料单打印件
 * 同名的四个数量，由后端按统一口径算好（已领不含本次、余下已减本次），前端只负责显示。
 */
const previewData = {
  lines: [
    // 配料 12、实际入库 12、已领 2、本次 1 → 余下 9；供应商档位结存来自 2026-11 的供应商分档功能
    { material_id: "m-1", material_code: "RM-001", model: "A-1", color: "米白", unit: "米", approved_usage: "12", bom_reference_quantity: "10", material_quantity: 12, actual_inbound_quantity: "12", issue_reference_quantity: 12, issued_quantity: 2, current_quantity: 1, current_stock_quantity: 9, remaining_quantity: 9, inventory_quantity: "30", available_before: "28", available_by_supplier: [{ supplier_id: null, supplier_name: null, quantity: "30" }], purchase_received_quantity: "12", purchase_outstanding_quantity: "6", cumulative_issued_before: "2", cumulative_issued_after: "3", production_outstanding_quantity: "10" },
    { material_id: "m-2", material_code: "RM-002", model: "B-2", color: "藏青", unit: "张", approved_usage: "4", bom_reference_quantity: "4", material_quantity: 4, actual_inbound_quantity: "4", issue_reference_quantity: 4, issued_quantity: 0, current_quantity: 1, current_stock_quantity: 3, remaining_quantity: 3, inventory_quantity: "5", available_before: "5", purchase_received_quantity: "4", purchase_outstanding_quantity: "0", cumulative_issued_before: "0", cumulative_issued_after: "1", production_outstanding_quantity: "4" },
    { material_id: "m-9", material_code: "RM-009", model: "C-9", color: "灰", unit: "米", approved_usage: "2", bom_reference_quantity: "2", material_quantity: 2, actual_inbound_quantity: "2", issue_reference_quantity: 2, issued_quantity: 0, current_quantity: 1, current_stock_quantity: 1, remaining_quantity: 1, inventory_quantity: "9", available_before: "9", purchase_received_quantity: "2", purchase_outstanding_quantity: "0", cumulative_issued_before: "0", cumulative_issued_after: "1", production_outstanding_quantity: "2" },
  ],
  warnings: [] as string[],
};

const draftMovement = {
  id: "mv-1",
  movementNo: "MI-2026-0007",
  documentType: "issue",
  status: "draft",
  productionOrderId: "po-2",
  noticeDate: "2026-02-02",
  reason: null as string | null,
  lines: [{ materialId: "m-9", quantity: "3", remark: "首批" }],
};

// ---------------------------------------------------------------- 桩与工具

type StubOptions = {
  ordersResponse?: () => Response | Promise<Response>;
  bom?: Record<string, unknown[]>;
  preview?: (call: StubbedCall) => Response | Promise<Response>;
  create?: (call: StubbedCall) => Response | Promise<Response>;
  movement?: () => Response | Promise<Response>;
  crossOrder?: () => Response | Promise<Response>;
};

/** 按路径分发 GET/POST/PATCH 的 fetch 桩；未登记的请求返回 404（避免静默通过）。 */
function stub(options: StubOptions = {}) {
  return stubApi((url, call) => {
    if (url.endsWith("/production/orders")) return options.ordersResponse ? options.ordersResponse() : apiOk(orders);
    if (url.endsWith("/inventory/raw-material-balances")) return apiOk(rawBalances);
    if (url.includes("/boms/")) {
      const bomId = url.slice(url.indexOf("/boms/") + "/boms/".length);
      return apiOk({ items: (options.bom ?? bomItemsByBomId)[bomId] ?? [] });
    }
    if (url.includes("/cross-order-stock")) return options.crossOrder ? options.crossOrder() : apiOk({ items: crossOrderItems });
    if (url.endsWith("/issue-preview")) return options.preview ? options.preview(call) : apiOk(previewData);
    if (url.endsWith("/post") || url.endsWith("/post-replenishment") || url.endsWith("/submit")) return apiOk({});
    if (call.method === "POST" && (url.endsWith("/production/material-movements") || url.endsWith("/production/material-movements/replenishments"))) {
      return options.create ? options.create(call) : apiOk({ id: "mv-new" });
    }
    if (call.method === "PATCH" && /\/production\/material-movements\/[^/]+$/.test(url)) return apiOk({ id: "mv-1" });
    if (call.method === "GET" && /\/production\/material-movements\/[^/]+$/.test(url)) return options.movement ? options.movement() : apiOk(null);
    return apiErr(404, "NOT_FOUND", `测试桩未登记的请求：${call.method} ${url}`);
  });
}

type PreviewBody = { production_order_id: string; reason?: string; lines: Array<{ material_id: string; quantity: string; remark?: string }> };

const bodiesTo = (calls: StubbedCall[], suffix: string): PreviewBody[] =>
  callsTo(calls, suffix).map((call) => JSON.parse(String(call.body)) as PreviewBody);

const lastBody = (calls: StubbedCall[], suffix: string): PreviewBody | undefined => bodiesTo(calls, suffix).at(-1);

/** 创建单据的请求（领料或补料）——提交请求不在此列。 */
const creates = (calls: StubbedCall[]) =>
  calls.filter((call) => call.method === "POST" && (call.url.endsWith("/production/material-movements") || call.url.endsWith("/production/material-movements/replenishments")));

/** 过账/提交请求（post / post-replenishment / submit）。 */
const posts = (calls: StubbedCall[]) =>
  calls.filter((call) => call.method === "POST" && (call.url.endsWith("/post") || call.url.endsWith("/post-replenishment") || call.url.endsWith("/submit")));

/** 把组件渲染到「已加载完成」；加载失败/被拦截的用例直接 render，不走这里。 */
async function renderSlip(documentType: "issue" | "replenishment" = "issue") {
  const view = render(<><Toaster /><MaterialSlipEditor documentType={documentType} /></>);
  await screen.findByTestId("material-slip-lines");
  return view;
}

/** 带仓库模块的会话档案：跨订单调料入口只对这类账号显示。 */
function warehouseProfile(): SessionProfile {
  return {
    id: "u-1", username: "operator", display_name: "操作员", role_keys: ["qita"], surface_roles: ["qita"],
    surface_scope: "general", surface_sections: ["production"], module_keys: ["production", "warehouse"],
  };
}

async function renderSlipWithWarehouse() {
  const view = render(<SessionContext.Provider value={warehouseProfile()}><Toaster /><MaterialSlipEditor documentType="issue" /></SessionContext.Provider>);
  await screen.findByTestId("material-slip-lines");
  return view;
}

/** 按表头文字取某列所有数据行的可见文本（表头由组件自己渲染，不依赖列序号常量）。 */
function columnValues(headerName: string): string[] {
  const panel = screen.getByTestId("material-slip-lines");
  const headers = Array.from(panel.querySelectorAll("thead th")).map((node) => (node.textContent ?? "").trim());
  const columnIndex = headers.indexOf(headerName);
  if (columnIndex < 0) throw new Error(`表头缺少「${headerName}」列，实际列：${headers.join(" | ")}`);
  return Array.from(panel.querySelectorAll("tbody tr"))
    .filter((row) => row.querySelectorAll("td").length > 1)
    .map((row) => (row.querySelectorAll("td")[columnIndex]?.textContent ?? "").trim());
}

const quantityInput = (index: number) => screen.getByTestId(`material-slip-line-quantity-${index}`);
const deleteButtons = () => screen.getAllByRole("button", { name: "删除行" });
/**
 * SearchableSelect 的 testid 落在**根 div** 上（见 components/ui/searchable-select.tsx 的注释），
 * 点根 div 不会展开 —— 要展开得点里面的触发器 button。2026-11-13 生产单与原料两个下拉
 * 从 Radix Select 换成 SearchableSelect（用户要求数据型下拉都能搜），用例的点击方式随之调整。
 */
const orderSelect = () => screen.getByTestId("material-slip-order-select");
const orderTrigger = () => orderSelect().querySelector("button") as HTMLElement;
const lineMaterialSelect = (index: number) => screen.getByTestId(`material-slip-line-material-${index}`);
const lineMaterialTrigger = (index: number) => lineMaterialSelect(index).querySelector("button") as HTMLElement;

/** 可手动控制的 Promise：把组件稳定停在 busy 状态上做断言。 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

beforeEach(() => {
  mockSearchParams = new URLSearchParams();
});

// ---------------------------------------------------------------- 用例

describe("MaterialSlipEditor 领料单：加载与 BOM 数据流", () => {
  it("加载中先显示 LoadingState，加载完成后渲染明细表", async () => {
    stub();
    render(<><Toaster /><MaterialSlipEditor documentType="issue" /></>);

    expect(screen.getByTestId("loading-state")).toBeVisible();

    expect(await screen.findByTestId("material-slip-lines")).toBeVisible();
  });

  it("按生产单订单的 BOM 加载物料：第一行默认选中 BOM 首个物料，并立即请求预览", async () => {
    const calls = stub();
    await renderSlip();

    // 订单 / 原料余额 各读一次；BOM 只读当前生产单那一份（继承自遗留用例①）
    expect(callsTo(calls, "/production/orders")).toHaveLength(1);
    expect(callsTo(calls, "/inventory/raw-material-balances")).toHaveLength(1);
    expect(callsTo(calls, "/boms/bom-1")).toHaveLength(1);
    expect(callsTo(calls, "/boms/bom-2")).toHaveLength(0);
    // 不得再走「全部物料」接口（遗留用例①的核心：选项只能来自 BOM）
    expect(calls.some((call) => call.url.endsWith("/materials"))).toBe(false);

    await waitFor(() => {
      expect(lastBody(calls, "/issue-preview")).toEqual({ production_order_id: "po-1", lines: [{ material_id: "m-1", quantity: "1" }] });
    });

    expect(quantityInput(0)).toHaveValue(1);
    expect(deleteButtons()).toHaveLength(1);
  });

  it("预估列渲染与领料单打印件同名的配料/实际入库/已领/本次/余下数量，且供应商列仍在", async () => {
    stub();
    await renderSlip();

    await waitFor(() => expect(columnValues("配料数量")).toEqual(["12"]));
    expect(columnValues("物料代码")).toEqual(["RM-001"]);
    expect(columnValues("型号")).toEqual(["A-1"]);
    expect(columnValues("颜色")).toEqual(["米白"]);
    expect(columnValues("单位")).toEqual(["米"]);
    // 供应商分档（2026-11 main）与「实际入库数量」口径（f3a4f09）合并后必须在同一张表里同时可见。
    expect(columnValues("供应商")).toEqual(["未指定"]);
    // 已领数量不含本单、余下数量已减本单：12 − 2 − 1 = 9
    expect(columnValues("已领数量")).toEqual(["2"]);
    expect(columnValues("余下数量")).toEqual(["9"]);
    // 当前库存量 = 实际入库 12 − 已领 2 − 本次 1 = 9（按单据口径，不是全局结存 30）
    expect(columnValues("当前库存量")).toEqual(["9"]);
    expect(columnValues("实际入库数量")).toEqual(["12"]);
    expect(columnValues("采购未入库数量")).toEqual(["6"]);
  });

  it("改本次领料量后重算预估：余下数量取后端返回值（前端不自己算，避免与打印件两套口径）", async () => {
    // 桩按请求里的数量算：余下 = 配料 12 − 已领 2 − 本次，模拟后端口径。
    stub({ preview: (call) => {
      const body = JSON.parse(String(call.body)) as { lines: Array<{ quantity: string }> };
      return apiOk({ lines: body.lines.map((line) => ({ ...previewData.lines[0], current_quantity: Number(line.quantity), current_stock_quantity: 12 - 2 - Number(line.quantity), remaining_quantity: 12 - 2 - Number(line.quantity) })) });
    } });
    await renderSlip();
    await waitFor(() => expect(columnValues("余下数量")).toEqual(["9"]));

    await userEvent.clear(quantityInput(0));
    await userEvent.type(quantityInput(0), "15");

    // 超领时余下为负：与打印件一样显示负数，不能被抹成 0。
    await waitFor(() => expect(columnValues("余下数量")).toEqual(["-5"]));
  });

  it("生产单下拉只列出「厂内生产中」的订单（外协/已完工不出现）", async () => {
    stub();
    await renderSlip();

    await userEvent.click(orderTrigger());

    const options = await screen.findAllByRole("option");
    expect(options.map((option) => (option.textContent ?? "").trim())).toEqual(["MO-001 / SO-001", "MO-002 / SO-002"]);
  });

  it("切换生产单：重新加载该订单的 BOM，并用新生产单重算预览", async () => {
    const calls = stub();
    await renderSlip();

    await userEvent.click(orderTrigger());
    await userEvent.click(await screen.findByRole("option", { name: /MO-002/ }));

    await waitFor(() => expect(callsTo(calls, "/boms/bom-2")).toHaveLength(1));
    // 回归点：换单后预览必须带新单号、新 BOM 的首个物料，不能拿旧单算（源码注释里专门说明过）
    await waitFor(() => {
      expect(lastBody(calls, "/issue-preview")).toEqual({ production_order_id: "po-2", lines: [{ material_id: "m-9", quantity: "1" }] });
    });
    expect(quantityInput(0)).toHaveValue(1);
  });

  it("预览接口返回 warnings 时在页面上显示警告", async () => {
    stub({ preview: () => apiOk({ lines: previewData.lines, warnings: ["面料A 库存不足，请先补货"] }) });
    await renderSlip();

    expect(await screen.findByText("面料A 库存不足，请先补货")).toBeVisible();
  });

  it("预览接口失败时不整页报错：明细列回落到「-」，行仍可编辑", async () => {
    stub({ preview: () => apiErr(500, "INTERNAL", "预览失败") });
    await renderSlip();

    await waitFor(() => expect(columnValues("配料数量")).toEqual(["-"]));
    expect(columnValues("当前库存量")).toEqual(["-"]);
    expect(quantityInput(0)).toBeEnabled();
    expect(screen.queryByTestId("error-state")).toBeNull();
  });

  it("BOM 没有明细时给出提示，且无法保存（校验拦下、不发写请求）", async () => {
    const calls = stub({ bom: { "bom-1": [] } });
    await renderSlip();

    expect(screen.getByText("该生产单订单的 BOM 没有明细，无法选择物料：请先在订单 BOM 里维护用料。")).toBeVisible();

    // 占位项必须与原 Radix 版本一样「只能看、不能选」：选中它会得到不存在的物料。
    await userEvent.click(lineMaterialTrigger(0));
    const placeholder = await screen.findByRole("option", { name: "该生产单订单的 BOM 表没有明细" });
    expect(placeholder).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(placeholder);
    // 禁用项不会让弹层关闭，也不会改写当前值。
    expect(screen.getByTestId("searchable-select-search")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    expect(lineMaterialTrigger(0)).toHaveTextContent("选择原料");

    await userEvent.click(screen.getByTestId("material-slip-save-draft"));

    expect(await screen.findByRole("alert")).toHaveTextContent("每一行都必须选择物料并填写大于 0 的数量");
    expect(creates(calls)).toHaveLength(0);
  });
});

describe("MaterialSlipEditor 领料单：行增删与数量输入", () => {
  it("添加行：自动选中还没用过的物料，并把两行一起送入预览", async () => {
    const calls = stub();
    await renderSlip();

    await userEvent.click(screen.getByTestId("material-slip-add-line"));

    expect(deleteButtons()).toHaveLength(2);
    expect(quantityInput(1)).toHaveValue(1);
    await waitFor(() => {
      expect(lastBody(calls, "/issue-preview")).toEqual({
        production_order_id: "po-1",
        lines: [{ material_id: "m-1", quantity: "1" }, { material_id: "m-2", quantity: "1" }],
      });
    });
  });

  it("BOM 里的物料都占用后「添加行」禁用（同一物料只能一行，继承自遗留用例②）", async () => {
    stub();
    await renderSlip();

    expect(screen.getByTestId("material-slip-add-line")).toBeEnabled();

    await userEvent.click(screen.getByTestId("material-slip-add-line"));

    expect(screen.getByTestId("material-slip-add-line")).toBeDisabled();
    expect(deleteButtons()).toHaveLength(2);
  });

  it("行内物料下拉只提供该生产单 BOM 的物料，选择后按新物料重算预览", async () => {
    const calls = stub();
    await renderSlip();

    await userEvent.click(lineMaterialTrigger(0));

    const options = await screen.findAllByRole("option");
    expect(options.map((option) => (option.textContent ?? "").trim())).toEqual(["面料A / A-1 / 需 10米", "面料B / B-2 / 需 4张"]);

    await userEvent.click(screen.getByRole("option", { name: /面料B/ }));

    await waitFor(() => {
      expect(lastBody(calls, "/issue-preview")).toEqual({ production_order_id: "po-1", lines: [{ material_id: "m-2", quantity: "1" }] });
    });
  });

  it("行内物料下拉的弹层挂到 body：表格单元格的 overflow:hidden / 横向滚动容器不会把它裁掉", async () => {
    stub();
    await renderSlip();

    await userEvent.click(lineMaterialTrigger(0));

    const popover = document.querySelector(".ui-searchable-select-popover") as HTMLElement | null;
    expect(popover).not.toBeNull();
    // 关键：弹层不再是表格单元格的子节点，且用 fixed 脱离所有 overflow 裁切盒。
    expect(popover?.parentElement).toBe(document.body);
    expect(popover?.closest("table")).toBeNull();
    expect(popover?.style.position).toBe("fixed");

    // portal 之后选项仍可正常点击并回填到行里。
    await userEvent.click(await screen.findByRole("option", { name: /面料B/ }));
    expect(lineMaterialTrigger(0)).toHaveTextContent("面料B");
  });

  it("删除行：行从表格消失；删掉最后一行回到空态且不再请求预览", async () => {
    const calls = stub();
    await renderSlip();

    await userEvent.click(screen.getByTestId("material-slip-add-line"));
    await userEvent.click(deleteButtons()[0]);

    expect(deleteButtons()).toHaveLength(1);
    await waitFor(() => {
      expect(lastBody(calls, "/issue-preview")).toEqual({ production_order_id: "po-1", lines: [{ material_id: "m-2", quantity: "1" }] });
    });

    const previewCountBefore = callsTo(calls, "/issue-preview").length;
    await userEvent.click(deleteButtons()[0]);

    expect(await screen.findByTestId("empty-state")).toHaveTextContent("还没有明细");
    expect(screen.queryAllByRole("button", { name: "删除行" })).toHaveLength(0);
    // 空明细不产生新请求（refreshPreview 提前返回）
    expect(callsTo(calls, "/issue-preview")).toHaveLength(previewCountBefore);
  });

  it("数量输入驱动重新预览，并原样进入保存请求", async () => {
    const calls = stub();
    await renderSlip();

    const input = quantityInput(0);
    await userEvent.clear(input);
    await userEvent.type(input, "2.5");

    await waitFor(() => {
      expect(lastBody(calls, "/issue-preview")).toEqual({ production_order_id: "po-1", lines: [{ material_id: "m-1", quantity: "2.5" }] });
    });

    await userEvent.type(screen.getByPlaceholderText("可选"), "首批");
    await userEvent.click(screen.getByTestId("material-slip-save-draft"));

    await waitFor(() => expect(creates(calls)).toHaveLength(1));
    expect(JSON.parse(String(creates(calls)[0].body))).toEqual({
      production_order_id: "po-1",
      notice_date: formatBeijingDate(new Date()),
      lines: [{ material_id: "m-1", quantity: "2.5", remark: "首批" }],
    });
  });

  it("数量为 0 时保存被拦下：提示每一行都要大于 0，且不发任何写请求", async () => {
    const calls = stub();
    await renderSlip();

    const input = quantityInput(0);
    await userEvent.clear(input);
    await userEvent.type(input, "0");
    await userEvent.click(screen.getByTestId("material-slip-save-draft"));

    expect(await screen.findByRole("alert")).toHaveTextContent("每一行都必须选择物料并填写大于 0 的数量");
    expect(creates(calls)).toHaveLength(0);
    expect(posts(calls)).toHaveLength(0);
  });

  it("手动把两行选成同一物料：保存被拦下且不发写请求", async () => {
    const calls = stub();
    await renderSlip();

    await userEvent.click(screen.getByTestId("material-slip-add-line"));
    await userEvent.click(lineMaterialTrigger(1));
    await userEvent.click(await screen.findByRole("option", { name: /面料A/ }));

    // KNOWN_GAP（非崩溃性缺陷）：行内下拉**没有**把已用物料禁用/去掉，
    // 因此重复行能被构造出来 —— 只靠「添加行」默认值与保存前 validate() 兜底。
    // 责任文件：apps/web/components/production/material-slip-editor.tsx:267（SelectContent 无条件列出全部 BOM 物料）。
    await waitFor(() => {
      expect(lastBody(calls, "/issue-preview")?.lines).toEqual([
        { material_id: "m-1", quantity: "1" },
        { material_id: "m-1", quantity: "1" },
      ]);
    });

    // 但保存前必须被拦下（遗留用例②的行为契约）
    await userEvent.click(screen.getByTestId("material-slip-save-draft"));

    expect(await screen.findByRole("alert")).toHaveTextContent("同一物料 + 单位 + 供应商 + 来源订单只能有一行：请合并数量后再保存");
    expect(creates(calls)).toHaveLength(0);
  });
});

describe("MaterialSlipEditor 领料单：保存草稿与保存并提交仓库", () => {
  it("保存草稿：POST 创建领料单草稿，不触发提交", async () => {
    const calls = stub();
    await renderSlip();

    await userEvent.click(screen.getByTestId("material-slip-save-draft"));

    await waitFor(() => expect(creates(calls)).toHaveLength(1));
    expect(creates(calls)[0].url).toBe("/api/v1/production/material-movements");
    expect(creates(calls)[0].method).toBe("POST");
    expect(JSON.parse(String(creates(calls)[0].body))).toEqual({
      production_order_id: "po-1",
      notice_date: formatBeijingDate(new Date()),
      lines: [{ material_id: "m-1", quantity: "1" }],
    });
    expect(posts(calls)).toHaveLength(0);
    expect(await screen.findByTestId("toast-item")).toHaveTextContent("领料单草稿已创建");
  });

  it("新建领料单默认通知日期为当天（北京时间），可修改并随保存提交", async () => {
    const calls = stub();
    await renderSlip();

    const dateInput = screen.getByTestId("material-slip-notice-date");
    expect(dateInput).toHaveValue(formatBeijingDate(new Date()));
    await userEvent.clear(dateInput);
    await userEvent.type(dateInput, "2026-03-05");
    await userEvent.click(screen.getByTestId("material-slip-save-draft"));

    await waitFor(() => expect(creates(calls)).toHaveLength(1));
    expect(JSON.parse(String(creates(calls)[0].body)).notice_date).toBe("2026-03-05");
  });

  it("编辑草稿时回显已保存的通知日期，并随 PATCH 一起保存", async () => {
    mockSearchParams = new URLSearchParams("movement_id=mv-1");
    const calls = stub({ movement: () => apiOk(draftMovement) });
    await renderSlip();

    const dateInput = screen.getByTestId("material-slip-notice-date");
    expect(dateInput).toHaveValue("2026-02-02");
    await userEvent.clear(dateInput);
    await userEvent.type(dateInput, "2026-02-09");
    await userEvent.click(screen.getByTestId("material-slip-save-draft"));

    await waitFor(() => expect(callsTo(calls, "/production/material-movements/mv-1").some((call) => call.method === "PATCH")).toBe(true));
    const patch = callsTo(calls, "/production/material-movements/mv-1").find((call) => call.method === "PATCH")!;
    expect(JSON.parse(String(patch.body)).notice_date).toBe("2026-02-09");
  });

  it("保存并提交仓库：先创建、再提交给仓库；提交不带幂等键（库存由仓库确认出库时才扣）", async () => {
    const calls = stub();
    await renderSlip();

    await userEvent.click(screen.getByTestId("material-slip-submit"));

    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(creates(calls)).toHaveLength(1);
    // 顺序：创建必须先于提交（提交用的是创建返回的 id）
    expect(calls.indexOf(creates(calls)[0])).toBeLessThan(calls.indexOf(posts(calls)[0]));
    expect(posts(calls)[0].url).toBe("/api/v1/production/material-movements/mv-new/submit");
    // 提交只改状态、不写库存事实，所以没有幂等键
    expect(JSON.parse(String(posts(calls)[0].body))).toEqual({});
    expect(await screen.findByTestId("toast-item")).toHaveTextContent("领料单已保存并提交仓库");
  });

  it("保存中：两个按钮都禁用并改文案，连点不会发出第二次创建请求", async () => {
    const gate = deferred<Response>();
    const calls = stub({ create: () => gate.promise });
    await renderSlip();

    await userEvent.click(screen.getByTestId("material-slip-save-draft"));

    const busyDraft = await screen.findByTestId("material-slip-save-draft");
    expect(busyDraft).toBeDisabled();
    expect(busyDraft).toHaveTextContent("保存中...");
    expect(screen.getByTestId("material-slip-submit")).toBeDisabled();

    // 连点：禁用态下不得再触发 save()
    await userEvent.click(busyDraft);
    await userEvent.click(screen.getByTestId("material-slip-submit"));
    expect(creates(calls)).toHaveLength(1);

    gate.resolve(apiOk({ id: "mv-new" }));

    // 失败/成功后必须回到可点状态，否则用户无法重试
    await waitFor(() => expect(screen.getByTestId("material-slip-save-draft")).toBeEnabled());
    expect(posts(calls)).toHaveLength(0);
  });

  it("保存失败：显示错误 toast，按钮恢复可点且不跳转", async () => {
    const calls = stub({ create: () => apiErr(422, "VALIDATION_ERROR", "用料数量超出现有库存") });
    await renderSlip();

    await userEvent.click(screen.getByTestId("material-slip-save-draft"));

    expect(await screen.findByTestId("toast-item")).toHaveTextContent("用料数量超出现有库存");
    await waitFor(() => expect(screen.getByTestId("material-slip-save-draft")).toBeEnabled());
    expect(posts(calls)).toHaveLength(0);
  });

  it("未选生产单时保存被拦下（BOM 为空 → 行无物料也算未选择）", async () => {
    const calls = stub();
    await renderSlip();

    // 把唯一一行的物料清空：先选一个物料再改回占位是不可能的（Radix 无空选项），
    // 因此这里用「删除全部行」制造空明细来验证「请至少添加一行物料」分支。
    await userEvent.click(deleteButtons()[0]);
    await userEvent.click(screen.getByTestId("material-slip-save-draft"));

    expect(await screen.findByRole("alert")).toHaveTextContent("请至少添加一行物料");
    expect(creates(calls)).toHaveLength(0);
  });
});

describe("MaterialSlipEditor 领料单：深链与草稿编辑", () => {
  it("?production_order_id= 预选该生产单并加载它的 BOM（继承自遗留用例⑥）", async () => {
    mockSearchParams = new URLSearchParams("production_order_id=po-2");
    const calls = stub();
    await renderSlip();

    await waitFor(() => expect(lastBody(calls, "/issue-preview")?.production_order_id).toBe("po-2"));
    expect(callsTo(calls, "/boms/bom-2")).toHaveLength(1);
    expect(callsTo(calls, "/boms/bom-1")).toHaveLength(0);
  });

  it("?production_order_id= 指向不可领料的生产单：整页只显示原因，绝不悄悄换成别的生产单", async () => {
    mockSearchParams = new URLSearchParams("production_order_id=po-3");
    const calls = stub();
    render(<><Toaster /><MaterialSlipEditor documentType="issue" /></>);

    expect(await screen.findByTestId("error-state")).toHaveTextContent("该生产单不是「生产中」的厂内生产单，不能领料");
    // 不能回退到 po-1/po-2 去算预览或选物料
    expect(callsTo(calls, "/issue-preview")).toHaveLength(0);
    expect(calls.some((call) => call.url.includes("/boms/"))).toBe(false);
    expect(screen.queryByTestId("material-slip-lines")).toBeNull();
    expect(screen.queryByTestId("material-slip-save-draft")).toBeNull();
  });

  it("?movement_id= 按 id 拉取草稿并回填（标题/行/备注/生产单锁定）（继承自遗留用例⑤）", async () => {
    mockSearchParams = new URLSearchParams("movement_id=mv-1");
    const calls = stub({ movement: () => apiOk(draftMovement) });
    await renderSlip();

    expect(callsTo(calls, "/production/material-movements/mv-1")).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("新建领料单（继续编辑 MI-2026-0007）");

    // 草稿挂在 po-2 上：BOM 必须按草稿的生产单加载，行按草稿回填
    expect(callsTo(calls, "/boms/bom-2")).toHaveLength(1);
    expect(quantityInput(0)).toHaveValue(3);
    expect(screen.getByPlaceholderText("可选")).toHaveValue("首批");
    await waitFor(() => {
      expect(lastBody(calls, "/issue-preview")).toEqual({ production_order_id: "po-2", lines: [{ material_id: "m-9", quantity: "3", remark: "首批" }] });
    });

    // 编辑态锁定生产单（PATCH 不支持换单，继承自遗留用例③）
    expect(orderTrigger()).toBeDisabled();
    expect(screen.getByText(/该草稿已绑定当前生产单/)).toBeVisible();
  });

  it("编辑草稿后保存走 PATCH 更新原单，不新建第二张单", async () => {
    mockSearchParams = new URLSearchParams("movement_id=mv-1");
    const calls = stub({ movement: () => apiOk(draftMovement) });
    await renderSlip();

    await userEvent.click(screen.getByTestId("material-slip-save-draft"));

    await waitFor(() => expect(callsTo(calls, "/production/material-movements/mv-1").some((call) => call.method === "PATCH")).toBe(true));
    const patch = callsTo(calls, "/production/material-movements/mv-1").find((call) => call.method === "PATCH")!;
    expect(JSON.parse(String(patch.body))).toEqual({
      production_order_id: "po-2",
      notice_date: "2026-02-02",
      lines: [{ material_id: "m-9", quantity: "3", remark: "首批" }],
    });
    expect(creates(calls)).toHaveLength(0);
    expect(await screen.findByTestId("toast-item")).toHaveTextContent("草稿已保存");
  });

  it("草稿已过账：整页只显示原因，不渲染可编辑表单", async () => {
    mockSearchParams = new URLSearchParams("movement_id=mv-1");
    stub({ movement: () => apiOk({ ...draftMovement, status: "posted" }) });
    render(<><Toaster /><MaterialSlipEditor documentType="issue" /></>);

    expect(await screen.findByTestId("error-state")).toHaveTextContent("只有草稿单据可以在这里编辑");
    expect(screen.queryByTestId("material-slip-lines")).toBeNull();
    expect(screen.queryByTestId("material-slip-submit")).toBeNull();
  });

  it("把补料单草稿从领料编辑页打开：提示类型不一致，不渲染表单", async () => {
    mockSearchParams = new URLSearchParams("movement_id=mv-1");
    stub({ movement: () => apiOk({ ...draftMovement, documentType: "replenishment" }) });
    render(<><Toaster /><MaterialSlipEditor documentType="issue" /></>);

    expect(await screen.findByTestId("error-state")).toHaveTextContent("该单据类型与当前页面不一致（replenishment）");
    expect(screen.queryByTestId("material-slip-lines")).toBeNull();
  });
});

describe("MaterialSlipEditor 补料单", () => {
  it("补料单不请求 issue-preview，库存按原料余额展示，且列集合与领料单不同", async () => {
    const calls = stub();
    await renderSlip("replenishment");

    expect(callsTo(calls, "/issue-preview")).toHaveLength(0);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("新建补料单");
    expect(screen.getByRole("columnheader", { name: "补领数量" })).toBeVisible();
    expect(screen.queryByRole("columnheader", { name: "实际入库数量" })).toBeNull();
    // 补料单打印件只有「补领数量」：已领 / 余下（以及采购两列）都不该出现。
    expect(screen.queryByRole("columnheader", { name: "已领数量" })).toBeNull();
    expect(screen.queryByRole("columnheader", { name: "余下数量" })).toBeNull();
    // 同一物料的多条余额合并展示（m-1：30 米 + 2 卷）
    expect(columnValues("当前库存量")).toEqual(["30 米、2 卷"]);
    // 单位与配料数量两列仍在，但补料单没有预览数据时回落为「-」
    expect(columnValues("单位")).toEqual(["米"]);
    expect(columnValues("配料数量")).toEqual(["-"]);
  });

  it("补料没填原因时保存被拦下，填了才发创建请求（补料接口）", async () => {
    const calls = stub();
    await renderSlip("replenishment");

    await userEvent.click(screen.getByTestId("material-slip-save-draft"));
    expect(await screen.findByRole("alert")).toHaveTextContent("补料必须填写补料原因（坏片/生产失误等）");
    expect(creates(calls)).toHaveLength(0);

    await userEvent.type(screen.getByPlaceholderText("例如：伞布原始坏片"), "坏片补料");
    await userEvent.click(screen.getByTestId("material-slip-save-draft"));

    await waitFor(() => expect(creates(calls)).toHaveLength(1));
    expect(creates(calls)[0].url).toBe("/api/v1/production/material-movements/replenishments");
    expect(JSON.parse(String(creates(calls)[0].body))).toEqual({
      production_order_id: "po-1",
      notice_date: formatBeijingDate(new Date()),
      reason: "坏片补料",
      lines: [{ material_id: "m-1", quantity: "1" }],
    });
  });

  it("补料单保存并提交：创建走 replenishments，提交同样走 /submit（与领料单同一条提交接口）", async () => {
    const calls = stub();
    await renderSlip("replenishment");

    await userEvent.type(screen.getByPlaceholderText("例如：伞布原始坏片"), "坏片补料");
    await userEvent.click(screen.getByTestId("material-slip-submit"));

    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(creates(calls)[0].url).toBe("/api/v1/production/material-movements/replenishments");
    expect(posts(calls)[0].url).toBe("/api/v1/production/material-movements/mv-new/submit");
    expect(JSON.parse(String(posts(calls)[0].body))).toEqual({});
    expect(await screen.findByTestId("toast-item")).toHaveTextContent("补料单已保存并提交仓库");
  });
});

describe("MaterialSlipEditor：加载失败与新建入口", () => {
  it("生产单加载失败：显示错误态与「重新加载」，不渲染表单", async () => {
    stub({ ordersResponse: () => apiErr(500, "INTERNAL", "生产单加载失败") });
    render(<><Toaster /><MaterialSlipEditor documentType="issue" /></>);

    expect(await screen.findByTestId("error-state")).toHaveTextContent("生产单加载失败");
    expect(screen.getByTestId("error-state-retry")).toBeVisible();
    expect(screen.queryByTestId("material-slip-lines")).toBeNull();
  });

  it("页面标题与两个返回入口指向单据列表 / 仓库", async () => {
    stub();
    await renderSlip();

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("新建领料单");
    expect(screen.getByRole("link", { name: "返回单据列表" })).toHaveAttribute("href", "/production/material-issues");
    expect(screen.getByRole("link", { name: "返回仓库" })).toHaveAttribute("href", "/warehouse");
  });
});

// ---------------------------------------------------------------- 跨订单调料（T-0026）

describe("MaterialSlipEditor 领料单：跨订单调料", () => {
  it("有仓库权限：按物料名称检索其他生产订单库存，添加后预览带来源订单与单位", async () => {
    const calls = stub();
    await renderSlipWithWarehouse();

    expect(screen.getByTestId("cross-order-material-picker")).toBeVisible();
    await userEvent.type(screen.getByTestId("cross-order-keyword"), "伞布");
    await userEvent.click(screen.getByTestId("cross-order-search"));

    await waitFor(() => expect(calls.some((call) => call.url.includes("/cross-order-stock"))).toBe(true));
    const search = calls.find((call) => call.url.includes("/cross-order-stock"));
    expect(search?.url).toContain("production_order_id=po-1");
    expect(search?.url).toContain("keyword=%E4%BC%9E%E5%B8%83");

    // 第一条候选默认选中，改数量后加入明细。
    await waitFor(() => expect(screen.getByTestId("cross-order-material-select")).toBeVisible());
    await userEvent.clear(screen.getByTestId("cross-order-quantity"));
    await userEvent.type(screen.getByTestId("cross-order-quantity"), "4");
    await userEvent.click(screen.getByTestId("cross-order-add-line"));

    await waitFor(() => expect(columnValues("来源订单")).toContain("MO-002 / SO-002"));
    const preview = lastBody(calls, "/issue-preview");
    expect(preview?.lines.at(-1)).toEqual({ material_id: "m-other", quantity: "4", supplier_id: "supplier-other", unit_id: "unit-other", source_production_order_id: "po-2" });
  });

  it("超过来源订单可用库存：预览被后端拒绝时页面直接提示，不能静默清空", async () => {
    stub({ preview: () => apiErr(422, "CROSS_ORDER_SOURCE_INSUFFICIENT", "来源生产单 MO-002（SO-002）该物料可用 6码，本次领用 99码 超出可用量") });
    await renderSlipWithWarehouse();

    await userEvent.type(screen.getByTestId("cross-order-keyword"), "伞布");
    await userEvent.click(screen.getByTestId("cross-order-search"));
    await waitFor(() => expect(screen.getByTestId("cross-order-material-select")).toBeVisible());
    await userEvent.clear(screen.getByTestId("cross-order-quantity"));
    await userEvent.type(screen.getByTestId("cross-order-quantity"), "99");
    await userEvent.click(screen.getByTestId("cross-order-add-line"));

    expect(await screen.findByRole("alert")).toHaveTextContent("超出可用量");
  });

  it("没有仓库模块权限：不显示入口，并说明需要仓库权限（后端仍会拒绝伪造请求）", async () => {
    stub();
    await renderSlip();
    expect(screen.queryByTestId("cross-order-material-picker")).toBeNull();
    expect(screen.getByTestId("cross-order-permission-note")).toHaveTextContent("需要仓库模块权限");
  });
});
