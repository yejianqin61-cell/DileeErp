import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  SalesOrderEditor,
  orderNoImpactText,
  savedOrderMessage,
} from "../components/sales/sales-order-editor";
import {
  appendRowImage,
  asText,
  buildCopiedOrderState,
  buildDetailOrderState,
  buildSalesOrderSavePayload,
  removeRowImageAt,
  replaceRowImageAt,
  rowImageOfSummary,
  validateSalesOrderBase,
  type DetailResponse,
  type OrderNoImpact,
} from "../lib/sales-order-editor-model";
import {
  MATERIAL_EXTRA_LIMIT,
  SPEC_MATERIAL_KEYS,
  SPEC_SCALAR_KEYS,
  emptyMaterialExtraRow,
  emptySpecDetailRow,
} from "../lib/sales-order-spec";
import type { SalesOrderImportResult } from "../lib/sales-order-import";

const routerPush = vi.fn();
const navState = vi.hoisted(() => ({ searchParams: new URLSearchParams() }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: routerPush, replace: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
  useSearchParams: () => navState.searchParams,
}));

const { uploadSalesOrderImageMock, uploadMaterialImageMock } = vi.hoisted(() => ({
  uploadSalesOrderImageMock: vi.fn(),
  uploadMaterialImageMock: vi.fn(),
}));

vi.mock("../lib/material-image", async () => {
  const actual = await vi.importActual<typeof import("../lib/material-image")>(
    "../lib/material-image",
  );
  return {
    ...actual,
    uploadSalesOrderImage: uploadSalesOrderImageMock,
    uploadMaterialImage: uploadMaterialImageMock,
  };
});

beforeEach(() => {
  routerPush.mockReset();
  navState.searchParams = new URLSearchParams();
  uploadSalesOrderImageMock.mockReset();
  uploadMaterialImageMock.mockReset();
});

describe("Adversarial Probe 1: sales-order-editor-model 纯函数契约与边界", () => {
  it("savedOrderMessage & orderNoImpactText 优先级与边界组合", () => {
    expect(
      savedOrderMessage(
        {
          id: "1",
          orderNo: "SO-NEW",
          order_no_changed: true,
          released_empty_boms: [{ bom_id: "b1", version: 1 }],
        },
        true,
      ),
    ).toBe("订单号已改为 SO-NEW（下游单据已同步）");

    expect(
      savedOrderMessage(
        { id: "1", orderNo: "SO-1", released_empty_boms: [{ bom_id: "b1" }, { bom_id: "b2" }] },
        false,
      ),
    ).toBe(
      "销售单已创建（SO-1）（已自动清理 2 张未填内容的空 BOM：它们没有明细，也没有被采购或生产用过）",
    );

    const baseImpact: OrderNoImpact = {
      sales_order_id: "so-1",
      current_order_no: "SO-1",
      next_order_no: "SO-1",
      changed: false,
      conflict: null,
      reason_required: true,
      targets: [],
      total: 0,
      version_snapshots: 0,
      reorder_references: 0,
    };
    expect(orderNoImpactText(baseImpact)).toBe(
      "订单号未变（SO-1）。这一单还没有下游单据，改号只改销售单本身。",
    );
    expect(
      orderNoImpactText({
        ...baseImpact,
        changed: true,
        next_order_no: "SO-2",
        version_snapshots: 3,
      }),
    ).toBe(
      "订单号 SO-1 → SO-2。没有下游单据，另有历史版本快照 3 条。改完旧单号只留在审计里。",
    );
  });

  it("buildCopiedOrderState：返单/复制清空必填四格并剔除派生金额三兄弟，Excel 补录保留必填四格但仍剔除金额三兄弟", () => {
    const rawCopy = {
      order_no: "DL260001",
      order_date: "2026-06-01",
      quantity: "1000",
      delivery_date: "2026-07-01",
      product_name: "三折伞",
      unit: "支",
      currency: "USD",
      unit_price: "2.5",
      total_amount: "2500",
      receivable_amount: "2500",
      local_currency_amount: "18000",
      rib_spec: "碳纤骨",
      extension_data: null,
      spec_details: "not-an-array",
    };

    const copied = buildCopiedOrderState({
      customer_id: "c-1",
      contact_id: null,
      item_no: "ITEM-TOP",
      copy: rawCopy,
    });
    expect(copied.base.order_no).toBe("");
    expect(copied.base.order_date).toBe("");
    expect(copied.base.quantity).toBe("");
    expect(copied.base.delivery_date).toBe("");
    expect(copied.base.item_no).toBe("ITEM-TOP");
    expect("total_amount" in copied.base).toBe(false);
    expect("receivable_amount" in copied.base).toBe(false);
    expect("local_currency_amount" in copied.base).toBe(false);
    expect(copied.details).toEqual([emptySpecDetailRow()]);
    expect(copied.copiedExtensionData).toBeUndefined();

    const importedState = buildCopiedOrderState(
      {
        customer_id: "c-1",
        copy: { ...rawCopy, item_no: "ITEM-COPY", extension_data: { tag: "v1" } },
      },
      { fillOrderFields: true },
    );
    expect(importedState.base.order_no).toBe("DL260001");
    expect(importedState.base.order_date).toBe("2026-06-01");
    expect(importedState.base.quantity).toBe("1000");
    expect(importedState.base.delivery_date).toBe("2026-07-01");
    expect(importedState.base.item_no).toBe("ITEM-COPY");
    expect("total_amount" in importedState.base).toBe(false);
    expect(importedState.copiedExtensionData).toEqual({ tag: "v1" });
  });

  it("buildDetailOrderState：数值 0 不丢、ISO 日期截断 10 位、空明细兜底 1 空行", () => {
    const order = {
      id: "so-1",
      orderNo: "DL260088",
      status: "",
      customer: { id: "cust-9" },
      contact: null,
      orderDate: "2026-10-05T14:22:00.000Z",
      deliveryDate: null,
      productName: "直杆伞",
      quantity: 0,
      unit: "支",
      currency: "CNY",
      unitPrice: 0,
      totalAmount: 0,
      taxRate: 0,
      settlementUnitPrice: null,
      receivableAmount: "0.0000",
      localCurrencyAmount: undefined,
      itemNo: null,
      ribSpec: "玻纤骨",
      specDetails: [],
    } as unknown as DetailResponse;

    const state = buildDetailOrderState(order);
    expect(asText(0)).toBe("0");
    expect(state.base.unit_price).toBe("0");
    expect(state.base.total_amount).toBe("0");
    expect(state.base.tax_rate).toBe("0");
    expect(state.base.settlement_unit_price).toBe("");
    expect(state.base.order_date).toBe("2026-10-05");
    expect(state.base.delivery_date).toBe("");
    expect(state.spec.rib_spec).toBe("玻纤骨");
    expect(state.details).toEqual([emptySpecDetailRow()]);
    expect(state.savedOrderNo).toBe("DL260088");
  });

  it("validateSalesOrderBase & buildSalesOrderSavePayload：空串删除 vs 37 标量空串保留 vs item_no 转 null vs 四模式载荷隔离", () => {
    expect(validateSalesOrderBase({ order_no: "   " })).toBe("订单号必填");
    expect(validateSalesOrderBase({ order_no: "SO-1", customer_id: "" })).toBe("请选择客户");

    const emptyRefs = Object.fromEntries(SPEC_MATERIAL_KEYS.map((k) => [k, null]));
    const emptySlots = Object.fromEntries(SPEC_MATERIAL_KEYS.map((k) => [k, []]));

    const baseWithEmptyOptionals: Record<string, string> = {
      order_no: "SO-100",
      customer_id: "c-1",
      contact_id: "",
      product_name: "测试伞",
      product_spec: "",
      quantity: "100",
      unit: "支",
      currency: "USD",
      order_date: "2026-11-01",
      delivery_date: "",
      unit_price: "",
      total_amount: "",
      item_no: "   ",
      rib_spec: "",
    };

    const createCopyPayload = buildSalesOrderSavePayload({
      base: baseWithEmptyOptionals,
      spec: {},
      details: [emptySpecDetailRow()],
      refs: emptyRefs,
      detailLabelOverrides: {},
      extras: [],
      slotImages: emptySlots,
      editing: false,
      savedOrderNo: "",
      reason: "",
      reorderSource: null,
      copySource: { order_no: "SO-OLD" },
      copiedExtensionData: { custom_flag: true },
    });

    expect("contact_id" in createCopyPayload).toBe(false);
    expect("delivery_date" in createCopyPayload).toBe(false);
    expect("unit_price" in createCopyPayload).toBe(false);
    expect(createCopyPayload.item_no).toBeNull();
    expect("reorder_from_order_no" in createCopyPayload).toBe(false);
    expect(createCopyPayload.extension_data).toEqual({ custom_flag: true });
    for (const key of SPEC_SCALAR_KEYS) {
      expect(key in createCopyPayload, `细化标量 ${key} 必须保留在载荷中`).toBe(true);
      expect(createCopyPayload[key]).toBe("");
    }

    const editUnchangedOrderNo = buildSalesOrderSavePayload({
      base: { ...baseWithEmptyOptionals, item_no: "H-01" },
      spec: { rib_spec: "钢骨" },
      details: [emptySpecDetailRow()],
      refs: emptyRefs,
      detailLabelOverrides: {},
      extras: [],
      slotImages: emptySlots,
      editing: true,
      savedOrderNo: "SO-100",
      orderNo: "SO-100",
      reason: "  修改规格  ",
      reorderSource: { order_no: "SHOULD_NOT_LEAK" },
      copySource: { order_no: "SHOULD_NOT_LEAK" },
      copiedExtensionData: { leak: true },
    });
    expect("customer_id" in editUnchangedOrderNo).toBe(false);
    expect("order_no" in editUnchangedOrderNo).toBe(false);
    expect("reorder_from_order_no" in editUnchangedOrderNo).toBe(false);
    expect("extension_data" in editUnchangedOrderNo).toBe(false);
    expect(editUnchangedOrderNo.reason).toBe("修改规格");
    expect(editUnchangedOrderNo.item_no).toBe("H-01");
  });

  it("行图数组操作：append 去重与上限 3、remove 顺移、replaceRowImageAt 同 id 去重不变量", () => {
    const img = (id: string) =>
      rowImageOfSummary({
        id,
        width: 100,
        height: 100,
        byteSize: 500,
        sha256: `sha-${id}`,
        updatedAt: "2026-11-05T00:00:00.000Z",
      });

    let list = appendRowImage([], img("1"));
    list = appendRowImage(list, img("1"));
    expect(list.map((x) => x.id)).toEqual(["1"]);

    list = appendRowImage(list, img("2"));
    list = appendRowImage(list, img("3"));
    list = appendRowImage(list, img("4"));
    expect(list.map((x) => x.id)).toEqual(["1", "2", "3"]);

    const removed = removeRowImageAt(list, 1);
    expect(removed.map((x) => x.id)).toEqual(["1", "3"]);

    const replacedDup = replaceRowImageAt(list, 1, img("1"));
    const uniqueIds = new Set(replacedDup.map((x) => x.id));
    expect(uniqueIds.size, "RowImages 内不应出现重复图片 id").toBe(replacedDup.length);
  });
});

describe("Adversarial Probe 2: SalesOrderEditor 跨组件边界与模式切换状态污染攻击", () => {
  const activeCustomer = {
    id: "customer-1",
    customerCode: "C001",
    name: "常规客户",
    isActive: true,
    currency: "USD",
    contacts: [],
  };

  function installFetch(
    routes: Record<string, () => { ok?: boolean; status?: number; body: unknown }>,
  ) {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      const method = (init.method ?? "GET").toUpperCase();
      const parsedBody = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body: parsedBody });
      for (const [pattern, responder] of Object.entries(routes)) {
        if (url.includes(pattern)) {
          const res = responder();
          return {
            ok: res.ok ?? true,
            status: res.status ?? 200,
            json: async () => res.body,
          };
        }
      }
      if (url.includes("/customers")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [activeCustomer], meta: {} }),
        };
      }
      if (url.includes("/units")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [{ id: "u-1", name: "支" }], meta: {} }),
        };
      }
      if (url.includes("/dictionaries/currency/items")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [{ key: "USD", label: "美元" }] }),
        };
      }
      if (url.includes("/sales-orders/item-nos")) {
        return { ok: true, status: 200, json: async () => ({ data: [], meta: {} }) };
      }
      if (url.includes("/materials")) {
        return { ok: true, status: 200, json: async () => ({ data: [], meta: {} }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: { id: "saved-1", orderNo: "SO-SAVED" }, meta: {} }),
      };
    });
    return calls;
  }

  it("Excel 补录：匹配到的客户不在前 1000 条候选里时自动补进下拉候选并可正常提交", async () => {
    const imported: SalesOrderImportResult = {
      file_name: "tail-customer.xlsx",
      sheet_name: "Sheet1",
      status: "ok",
      customer_id: "customer-1005",
      customer: {
        id: "customer-1005",
        name: "第1005号远端客户",
        customer_code: "C1005",
        currency: "USD",
        matched_by: "客户编码",
      },
      customer_raw: "C1005",
      copy: {
        order_no: "DL269999",
        order_date: "2026-11-11",
        quantity: "500",
        unit: "支",
        currency: "USD",
        product_name: "高尔夫伞",
      },
      must_fill: [],
      issues: [],
      warnings: [],
      recognized: [],
      unrecognized: [],
      summary: { recognized: 6, detail_rows: 0, extra_rows: 0, fills: 6, missing: [] },
    };

    const calls = installFetch({});
    render(<SalesOrderEditor imported={imported} />);

    await waitFor(() =>
      expect(screen.getByTestId("sales-base-customer_id")).toHaveTextContent(
        "C1005 / 第1005号远端客户",
      ),
    );
    await userEvent.click(screen.getByTestId("sales-order-save"));
    await waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    const post = calls.find((c) => c.method === "POST")!;
    expect((post.body as Record<string, unknown>).customer_id).toBe("customer-1005");
  });

  it("refreshMaterialImage 跨区联动：同一无图物料被多个固定格与追加行同时引用时，一次同步写图立即刷新全页所有引用", async () => {
    const matNoImg = {
      id: "m-shared",
      materialCode: "MAT-S",
      name: "通用黑胶布",
      specificationModel: "190T",
      color: "黑",
      image: null,
      isActive: true,
    };
    uploadSalesOrderImageMock.mockResolvedValue({
      id: "row-img-1",
      width: 400,
      height: 400,
      byteSize: 1024,
      sha256: "sha-row-1",
      updatedAt: "2026-11-05T00:00:00.000Z",
    });
    uploadMaterialImageMock.mockResolvedValue({
      sha256: "sha-mat-synced",
      updatedAt: "2026-11-05T01:00:00.000Z",
    });

    installFetch({
      "/materials": () => ({ body: { data: [matNoImg], meta: {} } }),
      "/sales-orders/order-1": () => ({
        body: {
          data: {
            id: "order-1",
            orderNo: "DL260500",
            status: "draft",
            orderDate: "2026-11-05T00:00:00.000Z",
            productName: "联动测试伞",
            quantity: "100",
            unit: "支",
            currency: "USD",
            customer: { id: "customer-1" },
            contact: null,
            materialRefs: [
              { specKey: "canopy_spec", material: matNoImg },
              { specKey: "rib_spec", material: matNoImg },
            ],
            materialExtras: [
              {
                id: "e-1",
                label: "胶袋",
                content: "OPP袋",
                specKey: null,
                material: matNoImg,
                sortOrder: 0,
              },
            ],
            specDetails: [],
          },
          meta: {},
        },
      }),
    });

    render(<SalesOrderEditor orderId="order-1" />);
    await waitFor(() =>
      expect(screen.getByTestId("sales-material-ref-no-image-canopy_spec")).toBeTruthy(),
    );
    expect(screen.getByTestId("sales-material-ref-no-image-rib_spec")).toBeTruthy();
    expect(screen.getByTestId("sales-material-extra-no-image-0")).toBeTruthy();

    const file = new File([new Uint8Array([1, 2, 3])], "canopy.png", { type: "image/png" });
    fireEvent.change(screen.getByTestId("sales-material-image-canopy_spec-input"), {
      target: { files: [file] },
    });
    await screen.findByTestId("action-dialog");
    await userEvent.click(screen.getByTestId("action-dialog-submit"));
    await waitFor(() => expect(uploadMaterialImageMock).toHaveBeenCalledTimes(1));

    await waitFor(() =>
      expect(screen.queryByTestId("sales-material-ref-no-image-rib_spec")).toBeNull(),
    );
    expect(screen.queryByTestId("sales-material-extra-no-image-0")).toBeNull();
    expect(screen.getByTestId("sales-material-image-rib_spec-fallback")).toBeTruthy();
    expect(screen.getByTestId("sales-material-extra-image-0-fallback")).toBeTruthy();
  });

  it("已确认销售单编辑 + 细分明细保底空行：未改号时强制填修改原因，改号时弹窗填写原因直接通过；删除唯一非空明细退回 1 空行并禁用删除", async () => {
    const calls = installFetch({
      "/order-no-impact": () => ({
        body: {
          data: {
            sales_order_id: "order-confirmed",
            current_order_no: "DL260900",
            next_order_no: "DL260900-A",
            changed: true,
            conflict: null,
            reason_required: true,
            targets: [],
            total: 0,
            version_snapshots: 0,
            reorder_references: 0,
          },
          meta: {},
        },
      }),
      "/sales-orders/order-confirmed": () => ({
        body: {
          data: {
            id: "order-confirmed",
            orderNo: "DL260900",
            status: "confirmed",
            orderDate: "2026-11-05T00:00:00.000Z",
            productName: "已确认伞",
            quantity: "100",
            unit: "支",
            currency: "USD",
            customer: { id: "customer-1" },
            contact: null,
            specDetails: [
              { groupName: "伞布", name: "款A", color: "黑", barcode: "", quantity: "100", unit: "支" },
            ],
          },
          meta: {},
        },
      }),
    });

    render(<SalesOrderEditor orderId="order-confirmed" />);
    await waitFor(() => expect(screen.getByTestId("sales-change-reason")).toBeTruthy());

    // 唯一非空明细可删，删完退回 1 空行且按钮变 disabled
    const removeBtn = screen.getByTestId("sales-detail-remove-0");
    expect(removeBtn).not.toBeDisabled();
    await userEvent.click(removeBtn);
    expect(screen.getByTestId("sales-detail-0-name")).toHaveValue("");
    expect(screen.getByTestId("sales-detail-remove-0")).toBeDisabled();

    // 未填原因直接保存 → 被拒
    await userEvent.click(screen.getByTestId("sales-order-save"));
    expect(await screen.findByText("已确认销售单修改必须填写原因")).toBeTruthy();
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);

    // 改号 + 页面底部原因留空 → 先弹改号确认框，弹窗内填原因即可一次性 PATCH 成功
    fireEvent.change(screen.getByTestId("sales-base-order_no"), {
      target: { value: "DL260900-A" },
    });
    await userEvent.click(screen.getByTestId("sales-order-save"));
    await screen.findByTestId("action-dialog");
    fireEvent.change(screen.getByTestId("action-field-reason"), {
      target: { value: "客户合同号修订" },
    });
    await userEvent.click(screen.getByTestId("action-dialog-submit"));

    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    const patch = calls.find((c) => c.method === "PATCH")!.body as Record<string, unknown>;
    expect(patch.order_no).toBe("DL260900-A");
    expect(patch.reason).toBe("客户合同号修订");
    expect(patch.spec_details).toEqual([]);
  });

  it("对抗攻击 A：SPA 路由参数从 ?reorder_from_order_no 切到 ?copy_from_id 时，绝不能残留返单来源或污染复制保存载荷", async () => {
    navState.searchParams = new URLSearchParams({ reorder_from_order_no: "DL260001-1" });
    const calls = installFetch({
      "/sales-orders/reorder-preview": () => ({
        body: {
          data: {
            source_order_no: "DL260001-1",
            source_order_id: "reorder-src-id",
            item_no: "H-REORDER",
            customer_id: "customer-1",
            contact_id: null,
            copy: { product_name: "返单伞", unit: "支", currency: "USD" },
            must_fill: ["order_no", "order_date", "quantity", "delivery_date"],
            warnings: [],
          },
          meta: {},
        },
      }),
      "/copy-snapshot": () => ({
        body: {
          data: {
            source_order_no: "DL260099-9",
            source_order_id: "copy-src-id",
            customer_id: "customer-1",
            contact_id: null,
            copy: {
              product_name: "复制伞",
              unit: "支",
              currency: "USD",
              extension_data: { from_copy: true },
              slot_images: [
                {
                  spec_key: "canopy_spec",
                  image_ids: ["img-copy-1"],
                  images: [
                    {
                      id: "img-copy-1",
                      width: 200,
                      height: 200,
                      byteSize: 500,
                      sha256: "sha-c1",
                    },
                  ],
                },
              ],
            },
            must_fill: ["order_no", "order_date", "quantity", "delivery_date"],
          },
          meta: {},
        },
      }),
    });

    const { rerender } = render(<SalesOrderEditor />);
    await screen.findByTestId("reorder-source-banner");

    navState.searchParams = new URLSearchParams({ copy_from_id: "copy-src-id" });
    rerender(<SalesOrderEditor />);

    await screen.findByTestId("copy-source-banner");
    await waitFor(() => expect(screen.getByTestId("sales-base-product_name")).toHaveValue("复制伞"));

    fireEvent.change(screen.getByTestId("sales-base-order_no"), { target: { value: "DL260800" } });
    fireEvent.change(screen.getByTestId("sales-base-order_date"), {
      target: { value: "2026-12-01" },
    });
    fireEvent.change(screen.getByTestId("sales-base-quantity"), { target: { value: "300" } });
    await userEvent.click(screen.getByTestId("sales-order-save"));

    await waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    const postBody = calls.find((c) => c.method === "POST")!.body as Record<string, unknown>;

    // 同时验证三项破坏后果：双横幅、错图源、复制载荷泄漏 reorder_from_order_no 且丢失 extension_data
    expect(screen.queryByTestId("reorder-source-banner")).toBeNull();
    expect(screen.getByTestId("sales-material-image-canopy_spec-thumb-0")).toHaveAttribute(
      "src",
      "/api/v1/sales-orders/copy-src-id/images/img-copy-1?v=sha-c1",
    );
    expect("reorder_from_order_no" in postBody).toBe(false);
    expect(postBody.extension_data).toEqual({ from_copy: true });
  });

  it("对抗攻击 B：SPA 路由参数从成功返单切到失败返单单号时，必须阻断渲染表单（不能暴露上一单的旧表单）", async () => {
    navState.searchParams = new URLSearchParams({ reorder_from_order_no: "GOOD-1" });
    installFetch({
      "order_no=GOOD-1": () => ({
        body: {
          data: {
            source_order_no: "GOOD-1",
            source_order_id: "src-good",
            item_no: "H-1",
            customer_id: "customer-1",
            contact_id: null,
            copy: { product_name: "上一张单", unit: "支", currency: "USD", rib_spec: "旧伞骨" },
            must_fill: ["order_no", "order_date", "quantity", "delivery_date"],
            warnings: [],
          },
          meta: {},
        },
      }),
      "order_no=BAD-2": () => ({
        ok: false,
        status: 404,
        body: { error: { code: "NOT_FOUND", message: "返单来源 BAD-2 不存在", details: [] } },
      }),
    });

    const { rerender } = render(<SalesOrderEditor />);
    await screen.findByTestId("reorder-source-banner");
    expect(screen.getByTestId("sales-spec-rib_spec")).toHaveValue("旧伞骨");

    navState.searchParams = new URLSearchParams({ reorder_from_order_no: "BAD-2" });
    rerender(<SalesOrderEditor />);

    await screen.findByText(/返单来源 BAD-2 不存在/);
    expect(screen.queryByTestId("sales-spec-rib_spec")).toBeNull();
  });

  it("对抗攻击 C：URL 同时携带 reorder_from_order_no 与 copy_from_id 时不应陷入永久假失败页", async () => {
    navState.searchParams = new URLSearchParams({
      reorder_from_order_no: "DL260001-1",
      copy_from_id: "also-present",
    });
    installFetch({
      "/sales-orders/reorder-preview": () => ({
        body: {
          data: {
            source_order_no: "DL260001-1",
            source_order_id: "src-1",
            item_no: "H-1",
            customer_id: "customer-1",
            contact_id: null,
            copy: { product_name: "返单优先伞", unit: "支", currency: "USD" },
            must_fill: ["order_no", "order_date", "quantity", "delivery_date"],
            warnings: [],
          },
          meta: {},
        },
      }),
    });

    render(<SalesOrderEditor />);
    expect(await screen.findByTestId("reorder-source-banner")).toBeTruthy();
    expect(screen.queryByText("复制来源加载失败")).toBeNull();
  });

  it("对抗攻击 D：SPA 路由参数从 ?reorder_from_order_no 切回无参 /sales/orders/new 普通新建时，必须清空来源与预填状态", async () => {
    navState.searchParams = new URLSearchParams({ reorder_from_order_no: "DL260001-1" });
    installFetch({
      "/sales-orders/reorder-preview": () => ({
        body: {
          data: {
            source_order_no: "DL260001-1",
            source_order_id: "src-1",
            item_no: "H-1",
            customer_id: "customer-1",
            contact_id: null,
            copy: { product_name: "返单遗留产品", unit: "支", currency: "USD", rib_spec: "遗留伞骨" },
            must_fill: ["order_no", "order_date", "quantity", "delivery_date"],
            warnings: [],
          },
          meta: {},
        },
      }),
    });

    const { rerender } = render(<SalesOrderEditor />);
    await screen.findByTestId("reorder-source-banner");
    expect(screen.getByTestId("sales-base-product_name")).toHaveValue("返单遗留产品");

    navState.searchParams = new URLSearchParams();
    rerender(<SalesOrderEditor />);

    await screen.findByText("材料明细");
    expect(screen.queryByTestId("reorder-source-banner")).toBeNull();
    expect(screen.getByTestId("sales-base-product_name")).toHaveValue("");
    expect(screen.getByTestId("sales-spec-rib_spec")).toHaveValue("");
  });

  it("对抗攻击 E：材料明细达到 19 行时同一事件批内连点「其它 → 加一行」两次不得突破 MATERIAL_EXTRA_LIMIT (20)", async () => {
    const nineteenExtras = Array.from({ length: MATERIAL_EXTRA_LIMIT - 1 }, (_, i) => ({
      ...emptyMaterialExtraRow(),
      label: `辅料${i + 1}`,
      content: `规格${i + 1}`,
    }));
    installFetch({
      "/sales-orders/order-limit": () => ({
        body: {
          data: {
            id: "order-limit",
            orderNo: "DL260999",
            status: "draft",
            orderDate: "2026-11-05T00:00:00.000Z",
            productName: "上限测试伞",
            quantity: "100",
            unit: "支",
            currency: "USD",
            customer: { id: "customer-1" },
            contact: null,
            materialExtras: nineteenExtras,
            specDetails: [],
          },
          meta: {},
        },
      }),
    });

    render(<SalesOrderEditor orderId="order-limit" />);
    await waitFor(() => expect(screen.getByTestId("sales-material-extra-row-18")).toBeTruthy());

    const addFreeBtn = screen.getByTestId("sales-material-extra-add");
    // 同一同步批次连续触发两次点击（模拟快速双击）：addExtraForCategory 有函数式上限守卫，onAddFreeExtra 也必须守住 20 行上限
    fireEvent.click(addFreeBtn);
    fireEvent.click(addFreeBtn);

    await waitFor(() => expect(screen.getByTestId("sales-material-extra-limit")).toBeTruthy());
    expect(screen.queryByTestId("sales-material-extra-row-20")).toBeNull();
  });
});
