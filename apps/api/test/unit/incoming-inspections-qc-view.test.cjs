"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { PurchaseOrdersService } = require("../../dist/modules/procurement/purchase-orders.service");
const { IncomingInspectionsService } = require("../../dist/modules/procurement/incoming-inspections.service");
const { RawMaterialInboundsService } = require("../../dist/modules/procurement/raw-material-inbounds.service");
const { RawMaterialInboundNoticesService } = require("../../dist/modules/procurement/raw-material-inbound-notices.service");

const bloatedSnapshot = {
  supplier_snapshot: {
    id: "sup-1",
    supplierCode: "SUP-001",
    name: "测试纺织辅料供应商",
    contactName: "联系人A",
    phone: "13800000000",
    address: "长地址字段".repeat(80),
  },
  material_snapshot: {
    id: "mat-1",
    materialCode: "MAT-001",
    name: "40S精梳棉",
    specificationModel: "规格参数".repeat(80),
  },
};

test("来料质检瘦身视图（view=qc）：4 个列表接口剔除重快照与无关嵌套，体积缩减 >80% 且保留面板所需全部字段，默认视图保持原样", async () => {
  const poRowWithReceipt = {
    id: "po-1",
    purchaseOrderNo: "PO-001",
    orderNo: "SO-001",
    status: "partially_arrived",
    currency: "CNY",
    extensionData: bloatedSnapshot,
    supplier: bloatedSnapshot.supplier_snapshot,
    salesOrder: { deletedAt: null },
    items: [
      {
        id: "poi-1",
        quantity: "1500",
        unitPrice: "12.50",
        extensionData: bloatedSnapshot,
        material: { id: "mat-1", materialCode: "MAT-001", name: "40S精梳棉", specificationModel: "重字段".repeat(60) },
        unit: { id: "u-1", name: "米" },
        supplier: bloatedSnapshot.supplier_snapshot,
        receipts: [
          {
            id: "rc-1",
            receiptNo: "RC-001",
            quantity: "1500",
            status: "received",
            remark: "备注".repeat(80),
            extensionData: { batch_sequence: 2, warehouse_code: "TA", extra: "冗余".repeat(80) },
          },
        ],
      },
    ],
  };

  let lastPoArgs = null;
  const poPrisma = {
    purchaseOrder: {
      findMany: async (args) => {
        lastPoArgs = args;
        if (args.select) {
          return [
            {
              id: "po-1",
              purchaseOrderNo: "PO-001",
              orderNo: "SO-001",
              status: "partially_arrived",
              extensionData: { arrival_closed: false },
              items: [
                {
                  id: "poi-1",
                  quantity: "1500",
                  material: { materialCode: "MAT-001", name: "40S精梳棉" },
                  unit: { name: "米" },
                  receipts: [
                    {
                      id: "rc-1",
                      receiptNo: "RC-001",
                      quantity: "1500",
                      status: "received",
                      extensionData: { batch_sequence: 2 },
                    },
                  ],
                },
              ],
            },
          ];
        }
        return [poRowWithReceipt];
      },
    },
  };
  const poService = new PurchaseOrdersService(poPrisma, {});
  const fullPo = await poService.list();
  const qcPo = await poService.list(undefined, "qc");

  assert.ok(lastPoArgs.select, "purchase-orders?view=qc 必须使用窄 select 而非全量 include");
  assert.equal(qcPo[0].purchaseOrderNo, "PO-001");
  assert.equal(qcPo[0].items[0].material.name, "40S精梳棉");
  assert.equal(qcPo[0].items[0].unit.name, "米");
  assert.equal(qcPo[0].items[0].receipts[0].batchSequence, 2);
  assert.equal(qcPo[0].extensionData, undefined, "view=qc 不得把采购单 extensionData 大快照下发前端");
  assert.equal(qcPo[0].items[0].receipts[0].extensionData, undefined, "view=qc 不得把到货行 extensionData 原样下发");
  assert.ok(JSON.stringify(qcPo).length < JSON.stringify(fullPo).length * 0.2, "purchase-orders?view=qc 体积应缩减 80% 以上");

  // 2. IncomingInspectionsService.list(orderNo, "qc")
  let lastInspArgs = null;
  const inspPrisma = {
    incomingInspection: {
      findMany: async (args) => {
        lastInspArgs = args;
        return [
          {
            id: "insp-1",
            orderNo: "SO-001",
            status: "accepted",
            qcResult: "all_inbound",
            inspectedQuantity: "1500",
            acceptedQuantity: "1500",
            conditionalQuantity: "0",
            rejectedQuantity: "0",
            createdAt: new Date("2026-12-14T00:00:00.000Z"),
            updatedAt: new Date("2026-12-14T01:00:00.000Z"),
            createdBy: "u-1",
            updatedBy: "u-1",
            extensionData: { batch_sequence: 2, huge: "冗余".repeat(120) },
            rawMaterialInbounds: [],
            purchaseReceipt: {
              id: "rc-1",
              receiptNo: "RC-001",
              quantity: "1500",
              extensionData: { batch_sequence: 2, huge: "冗余".repeat(120) },
              rawMaterialInbounds: [{ id: "ib-1" }],
              purchaseOrder: { purchaseOrderNo: "PO-001" },
              purchaseOrderItem: args.select
                ? { material: { name: "40S精梳棉" } }
                : { ...poRowWithReceipt.items[0] },
            },
          },
        ];
      },
    },
  };
  const inspService = new IncomingInspectionsService(inspPrisma, {});
  const fullInsp = await inspService.list();
  const qcInsp = await inspService.list(undefined, "qc");

  assert.ok(lastInspArgs.select, "incoming-inspections?view=qc 必须使用窄 select 避免拉取 purchaseOrderItem 整行快照");
  assert.equal(qcInsp[0].purchase_order_no, "PO-001");
  assert.equal(qcInsp[0].material_name, "40S精梳棉");
  assert.equal(qcInsp[0].downstream_exists, true);
  assert.equal(qcInsp[0].batchSequence, 2);
  assert.equal(qcInsp[0].purchaseReceipt.id, "rc-1");
  assert.equal(qcInsp[0].purchaseReceipt.quantity, "1500");
  assert.equal(qcInsp[0].extensionData, undefined);
  assert.ok(JSON.stringify(qcInsp).length < JSON.stringify(fullInsp).length * 0.25);

  // 3. RawMaterialInboundsService.list(orderNo, "qc")
  let lastIbArgs = null;
  const ibPrisma = {
    rawMaterialInbound: {
      findMany: async (args) => {
        lastIbArgs = args;
        if (args.select) {
          return [{ id: "ib-1", inboundNo: "RM-001", quantity: "500", status: "posted", incomingInspectionId: "insp-1" }];
        }
        return [];
      },
    },
  };
  const ibService = new RawMaterialInboundsService(ibPrisma, {}, {});
  const qcIb = await ibService.list(undefined, "qc");
  assert.ok(lastIbArgs.select && !lastIbArgs.include, "raw-material-inbounds?view=qc 必须零联表纯 select");
  assert.deepEqual(qcIb[0], { id: "ib-1", inboundNo: "RM-001", quantity: "500", status: "posted", incomingInspectionId: "insp-1" });

  // 4. RawMaterialInboundNoticesService.list(status, orderNo, "qc")
  let lastNoticeArgs = null;
  const noticePrisma = {
    rawMaterialInboundNotice: {
      findMany: async (args) => {
        lastNoticeArgs = args;
        if (args.select) {
          return [{ id: "n-1", noticeNo: "RIN-001", incomingInspectionId: "insp-1", status: "acknowledged", notifiedQuantity: "1500" }];
        }
        return [];
      },
    },
  };
  const noticeService = new RawMaterialInboundNoticesService(noticePrisma, {}, {});
  const qcNotices = await noticeService.list(undefined, undefined, "qc");
  assert.ok(lastNoticeArgs.select && !lastNoticeArgs.include, "raw-material-inbound-notices?view=qc 必须零联表纯 select");
  assert.deepEqual(qcNotices[0], { id: "n-1", noticeNo: "RIN-001", incomingInspectionId: "insp-1", status: "acknowledged", notifiedQuantity: "1500" });
});
