// 后端销售「工艺单导出 + 历史 Excel 补录导入」独立对抗性测试套件（Adversarial QA）。
//
// 可直接合入 `apps/api/test/unit/sales-export-import-adversarial.test.cjs` 运行，
// 也可在仓库根目录下由 `node --test <path>` 独立运行（自动定位 `apps/api` 编译产物，不依赖外部未追踪路径）。
const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const API_ROOT = fs.existsSync(path.join(__dirname, "..", "..", "dist", "modules", "sales"))
  ? path.join(__dirname, "..", "..")
  : path.resolve(process.cwd(), "apps", "api");

const WORKSPACE_NODE_MODULES = path.resolve(API_ROOT, "..", "..", "node_modules");
if (!module.paths.includes(WORKSPACE_NODE_MODULES)) {
  module.paths.unshift(WORKSPACE_NODE_MODULES);
}

const { Prisma } = require("@prisma/client");
const ExcelJS = require("exceljs");
const XLSX = require("xlsx");
const { ValidationPipe } = require("@nestjs/common");

const exportModule = require(path.join(API_ROOT, "dist/modules/sales/sales-order-export.service.js"));
const exportTypesModule = require(path.join(API_ROOT, "dist/modules/sales/sales-order-export.types.js"));
const importModule = require(path.join(API_ROOT, "dist/modules/sales/sales-order-import.js"));
const importLabelsModule = require(path.join(API_ROOT, "dist/modules/sales/sales-order-import-labels.helper.js"));
const importServiceModule = require(path.join(API_ROOT, "dist/modules/sales/sales-order-import.service.js"));
const { SalesOrderDto } = require(path.join(API_ROOT, "dist/modules/sales/sales-orders.controller.js"));

const {
  SalesOrderExportService,
  DETAIL_IMAGE_BOX,
  DETAIL_IMAGE_ROW_HEIGHT,
  DETAIL_IMAGE_STACK_GAP,
  IMAGE_SLOT_LIMIT,
  detailImageBoxFor,
  detailImageRefKey,
  detailImageStackHeight,
  detailImageStackOffset,
  detailImageStackRowHeight,
  dotDate,
  imageBoxFor,
  imageRefKey,
  materialExtraRefKey,
  materialRefText,
  parseImageRefKey,
  specDetailLabelsOf,
  trimDecimal,
} = exportModule;

const {
  SALES_ORDER_IMPORT_MAX_ROWS,
  SALES_ORDER_IMPORT_MAX_DETAIL_ROWS,
  parseSalesOrderWorkbook,
  parseImportDate,
  parseQuantityCell,
} = importModule;

const { splitDateAndRemark } = importLabelsModule;
const { SalesOrderImportService } = importServiceModule;

const USER_ID = "00000000-0000-0000-0000-0000000000aa";
const ORDER_ID = "33333333-3333-4333-8333-333333333333";
const MATERIAL_A = "11111111-1111-4111-8111-111111111111";
const DETAIL_1 = "e1111111-1111-4111-8111-111111111111";
const EXTRA_1 = "f1111111-1111-4111-8111-111111111111";

/** 构造带 SOI (FF D8) + APP0 (FF E0) + EOI (FF D9) 的最小合规 JPEG 缓冲。 */
function validJpeg(size = 64) {
  const header = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
  const eoi = Buffer.from([0xff, 0xd9]);
  const bodyLen = Math.max(0, size - header.length - eoi.length);
  return Buffer.concat([header, Buffer.alloc(bodyLen, 0x41), eoi]);
}

function makeWorkbookBuffer(sheetName, rows, merges = []) {
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  if (merges.length) {
    sheet["!merges"] = merges.map(([sr, sc, er, ec]) => ({
      s: { r: sr, c: sc },
      e: { r: er, c: ec },
    }));
  }
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, sheetName);
  return XLSX.write(book, { type: "buffer", bookType: "xlsx" });
}

function makeExportService(order, actorMap = new Map([[USER_ID, "张三"]])) {
  return new SalesOrderExportService(
    { salesOrder: { findFirst: async () => order } },
    { namesOf: async () => actorMap },
  );
}

function baseExportOrder(overrides = {}) {
  return {
    id: ORDER_ID,
    orderNo: "DL260888",
    itemNo: null,
    orderDate: new Date("2026-06-18T00:00:00.000Z"),
    deliveryDate: new Date("2026-07-30T00:00:00.000Z"),
    productName: "50cm*5K 三折手开碳纤维伞",
    productSpec: null,
    quantity: new Prisma.Decimal("100"),
    unit: "支",
    createdBy: USER_ID,
    customer: { name: "家百纳", countryRegion: "日本" },
    specDetails: [
      {
        id: DETAIL_1,
        groupName: "伞布明细",
        name: "花色A",
        color: "PK",
        barcode: null,
        quantity: new Prisma.Decimal("100"),
        unit: "支",
        image: { id: "img-d1", width: 100, height: 100, byteSize: 1024, sha256: "sha-d1" },
      },
    ],
    materialRefs: [
      {
        specKey: "canopy_spec",
        material: {
          id: MATERIAL_A,
          materialCode: "MAT-1",
          name: "伞布",
          specificationModel: "190T",
          color: "黑",
          image: { width: 400, height: 300, sha256: "sha-mat-1" },
        },
      },
    ],
    materialExtras: [
      {
        id: EXTRA_1,
        label: "弹簧",
        content: "5cm不锈钢",
        sortOrder: 0,
        specKey: null,
        image: { id: "img-e1", width: 200, height: 200, byteSize: 1024, sha256: "sha-e1" },
        material: null,
      },
    ],
    slotImages: [],
    ...overrides,
  };
}

// ============================================================================
// 1. 重构等价性与公开符号导出契约 / 源码守卫
// ============================================================================

test("[契约 1.1] sales-order-export.service.ts 保留基线全部 18 个运行时导出符号与公开方法签名", () => {
  const expectedExports = [
    "SalesOrderExportService",
    "DETAIL_IMAGE_BOX",
    "DETAIL_IMAGE_ROW_HEIGHT",
    "DETAIL_IMAGE_STACK_GAP",
    "IMAGE_SLOT_LIMIT",
    "detailImageBoxFor",
    "detailImageRefKey",
    "detailImageStackHeight",
    "detailImageStackOffset",
    "detailImageStackRowHeight",
    "dotDate",
    "imageBoxFor",
    "imageRefKey",
    "materialExtraRefKey",
    "materialRefText",
    "parseImageRefKey",
    "specDetailLabelsOf",
    "trimDecimal",
  ];
  for (const key of expectedExports) {
    assert.ok(key in exportModule, `缺少公开导出符号: ${key}`);
    assert.notEqual(exportModule[key], undefined, `导出符号为 undefined: ${key}`);
  }
  assert.equal(SalesOrderExportService.MATERIAL_LABELS.length, 18);
  assert.equal(SalesOrderExportService.PROCESS_LABELS.length, 9);
  assert.equal(SalesOrderExportService.FABRIC_LABELS.length, 5);
  const instance = makeExportService(baseExportOrder());
  for (const method of ["document", "exportOrder", "exportOrderWithImages", "exportImageCandidates"]) {
    assert.equal(typeof instance[method], "function", `SalesOrderExportService.${method} 必须是方法`);
  }
});

test("[契约 1.2] sales-order-import.ts 保留全部 5 个运行时导出且拆解后的三个解析模块均不含数据库/框架依赖", () => {
  for (const key of [
    "SALES_ORDER_IMPORT_MAX_ROWS",
    "SALES_ORDER_IMPORT_MAX_DETAIL_ROWS",
    "parseImportDate",
    "parseQuantityCell",
    "parseSalesOrderWorkbook",
  ]) {
    assert.ok(key in importModule, `sales-order-import 缺少公开导出符号: ${key}`);
  }
  assert.equal(SALES_ORDER_IMPORT_MAX_ROWS, 400);
  assert.equal(SALES_ORDER_IMPORT_MAX_DETAIL_ROWS, 200);

  const importFiles = [
    "sales-order-import.ts",
    "sales-order-import-labels.helper.ts",
    "sales-order-import-sections.helper.ts",
  ];
  const mainSource = fs.readFileSync(path.join(API_ROOT, "src/modules/sales/sales-order-import.ts"), "utf8");
  assert.match(mainSource, /MATERIAL_CATEGORY_LABELS/, "主体解析文件必须显式引用 MATERIAL_CATEGORY_LABELS");

  for (const file of importFiles) {
    const src = fs.readFileSync(path.join(API_ROOT, "src/modules/sales", file), "utf8");
    assert.equal(
      /prisma|AuditService|@nestjs|\bribSpec\b|"伞骨（孔对孔）"\s*:\s*"rib_spec"/.test(src),
      false,
      `${file} 违反纯解析器源码守卫`,
    );
  }
});

// ============================================================================
// 2. 工艺单导出边界与图片安全
// ============================================================================

test("[导出 2.1] EXPORT_MATERIAL_SELECT 与 EXPORT_ROW_IMAGE_SELECT 绝不拉取二进制 data 字段", () => {
  assert.equal("data" in exportTypesModule.EXPORT_ROW_IMAGE_SELECT, false);
  assert.equal("data" in exportTypesModule.EXPORT_MATERIAL_SELECT, false);
  assert.equal("data" in exportTypesModule.EXPORT_MATERIAL_SELECT.image.select, false);
});

test("[导出 2.2] 非法图片键（#0/#1/#4/空 id/跨单伪造 id/原型键 __proto__/constructor）全部拦截为 422 PRODUCTION_SHEET_IMAGE_UNSUPPORTED", async () => {
  const service = makeExportService(baseExportOrder());
  const badKeys = [
    "canopy_spec#0",
    "canopy_spec#1",
    "canopy_spec#4",
    "detail:",
    "extra:",
    "#2",
    "detail:99999999-9999-4999-8999-999999999999",
    "extra:99999999-9999-4999-8999-999999999999",
    `${detailImageRefKey(DETAIL_1)}#0`,
    `${detailImageRefKey(DETAIL_1)}#1`,
    `${detailImageRefKey(DETAIL_1)}#2`,
    `${detailImageRefKey(DETAIL_1)}#4`,
    "__proto__",
    "constructor",
    "toString",
  ];
  for (const badKey of badKeys) {
    await assert.rejects(
      () => service.exportOrderWithImages(ORDER_ID, [{ spec_key: badKey, buffer: validJpeg() }]),
      (err) => {
        const res = err.getResponse?.();
        return res?.code === "PRODUCTION_SHEET_IMAGE_UNSUPPORTED" && res?.details?.[0]?.spec_key === badKey;
      },
      `非法 spec_key "${badKey}" 应当被 422 PRODUCTION_SHEET_IMAGE_UNSUPPORTED 拒绝`,
    );
  }
});

test("[导出 2.3] 并发导出与乱序 multipart 提交：各请求互不串扰且输出严格按印刷顺序排列", async () => {
  const manyExtras = Array.from({ length: 7 }, (_, i) => ({
    id: `f0000000-0000-4000-8000-00000000000${i}`,
    label: `辅料${i}`,
    content: `内容${i}`,
    sortOrder: i,
    specKey: null,
    image: { id: `img-${i}`, width: 100 + i * 10, height: 100, byteSize: 1024, sha256: `sha-${i}` },
    material: null,
  }));
  const service = makeExportService(baseExportOrder({ materialExtras: manyExtras }));

  // 空/1-2字节/PNG/WebP、单张 >2MB、总计 >12MB 均拦截
  for (const badBuf of [
    Buffer.alloc(0),
    Buffer.from([0xff]),
    Buffer.from([0xff, 0xd8]),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from("RIFF....WEBP"),
    validJpeg(2 * 1024 * 1024 + 1),
  ]) {
    await assert.rejects(
      () => service.exportOrderWithImages(ORDER_ID, [{ spec_key: "canopy_spec", buffer: badBuf }]),
      (err) => err.getResponse?.()?.code === "PRODUCTION_SHEET_IMAGE_INVALID",
    );
  }

  const chunk18M = validJpeg(Math.floor(1.8 * 1024 * 1024));
  await assert.rejects(
    () =>
      service.exportOrderWithImages(
        ORDER_ID,
        manyExtras.map((e) => ({ spec_key: materialExtraRefKey(e.id), buffer: chunk18M })),
      ),
    (err) =>
      err.getResponse?.()?.code === "PRODUCTION_SHEET_IMAGE_INVALID" &&
      err.getResponse?.()?.message.includes("12MB"),
  );

  // 并发倒序提交 4 次导出，每次结果顺序必须恒为印刷顺序
  const reversed = [...manyExtras].reverse().map((e) => ({ spec_key: materialExtraRefKey(e.id), buffer: validJpeg() }));
  const outputs = await Promise.all(Array.from({ length: 4 }, () => service.exportOrderWithImages(ORDER_ID, reversed)));
  for (const out of outputs) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(out.buffer);
    const texts = [];
    wb.worksheets[0].eachRow((row) => texts.push(row.values.join(" ")));
    assert.ok(texts.some((t) => t.includes("1. 辅料0：内容0") && t.includes("5. 辅料4：内容4")));
    assert.ok(texts.some((t) => t.includes("6. 辅料5：内容5") && t.includes("7. 辅料6：内容6")));
  }
});

test("[导出 2.4 - 缺陷] 重复提交相同 spec_key（如同一 detail:<id> 传 4 次）必须去重或 422 拒绝，绝不允许单明细行嵌入超过 IMAGE_SLOT_LIMIT(3) 张图", async () => {
  const service = makeExportService(baseExportOrder());
  const duplicated = [
    { spec_key: detailImageRefKey(DETAIL_1), buffer: validJpeg() },
    { spec_key: detailImageRefKey(DETAIL_1), buffer: validJpeg() },
    { spec_key: detailImageRefKey(DETAIL_1), buffer: validJpeg() },
    { spec_key: detailImageRefKey(DETAIL_1), buffer: validJpeg() },
  ];
  let rejected = false;
  let buffer = null;
  try {
    const out = await service.exportOrderWithImages(ORDER_ID, duplicated);
    buffer = out.buffer;
  } catch (err) {
    const code = err.getResponse?.()?.code;
    assert.ok(
      code === "PRODUCTION_SHEET_IMAGE_INVALID" || code === "PRODUCTION_SHEET_IMAGE_UNSUPPORTED",
      `若抛错则应为 422 图片校验错误码，实际: ${code}`,
    );
    rejected = true;
  }
  if (!rejected) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    const images = wb.worksheets[0].getImages();
    assert.equal(
      images.length,
      1,
      `DETAIL_1 只有 1 张图，重复传 4 次相同 spec_key 后工作表竟嵌入了 ${images.length} 张重复图片（突破单行 3 张上限）`,
    );
  }
});

test("[导出 2.5 - 缺陷] 仅含 3 字节裸魔数 [0xFF, 0xD8, 0xFF] 的残缺缓冲不是合法 JPEG，必须被 checkSelectedImage 拒绝", async () => {
  const service = makeExportService(baseExportOrder());
  await assert.rejects(
    () => service.exportOrderWithImages(ORDER_ID, [{ spec_key: "canopy_spec", buffer: Buffer.from([0xff, 0xd8, 0xff]) }]),
    (err) => err.getResponse?.()?.code === "PRODUCTION_SHEET_IMAGE_INVALID",
    "仅 3 字节 [FF D8 FF] 不是合法 JPEG，不能放行写入 xlsx",
  );
});

test("[导出 2.6 - 缺陷] 底部图片区同排混有长规格标签与短标签时，标签行高必须取整排最大值，不能被最后一张短标签覆盖回 20 磅", async () => {
  const order = baseExportOrder({
    ribSpec: "超长伞骨双碳纤顺杆中棒配特制防风玻纤支骨规格说明".repeat(4),
    innerLabelSpec: "无",
    slotImages: [
      { specKey: "rib_spec", slotIndex: 0, image: { id: "s1", width: 200, height: 200, byteSize: 100, sha256: "s1" } },
      { specKey: "inner_label_spec", slotIndex: 0, image: { id: "s2", width: 200, height: 200, byteSize: 100, sha256: "s2" } },
    ],
  });
  const service = makeExportService(order);

  const solo = await service.exportOrderWithImages(ORDER_ID, [{ spec_key: "rib_spec", buffer: validJpeg() }]);
  const wbSolo = new ExcelJS.Workbook();
  await wbSolo.xlsx.load(solo.buffer);
  let soloLabelHeight = 0;
  wbSolo.worksheets[0].eachRow((row) => {
    if (String(row.getCell(1).value ?? "").startsWith("1. 伞骨")) soloLabelHeight = row.height;
  });

  const pair = await service.exportOrderWithImages(ORDER_ID, [
    { spec_key: "rib_spec", buffer: validJpeg() },
    { spec_key: "inner_label_spec", buffer: validJpeg() },
  ]);
  const wbPair = new ExcelJS.Workbook();
  await wbPair.xlsx.load(pair.buffer);
  let pairLabelHeight = 0;
  wbPair.worksheets[0].eachRow((row) => {
    if (String(row.getCell(1).value ?? "").startsWith("1. 伞骨")) pairLabelHeight = row.height;
  });

  assert.ok(soloLabelHeight > 60, `单张长标签行高应大于 60pt，实际 ${soloLabelHeight}`);
  assert.equal(
    pairLabelHeight,
    soloLabelHeight,
    `同排第 2 张短标签不应把第 1 张长标签所在行的高度从 ${soloLabelHeight}pt 拍扁为 ${pairLabelHeight}pt`,
  );
});

test("[导出 2.7 - 缺陷] 合法业务单号含 Excel 工作表名禁用字符（/ : * ? \\ [ ]）时导出不得崩溃抛 500", async () => {
  for (const trickyOrderNo of ["DL26/001-A", "PO:32366-1", "DL26[B级]*1", "////"]) {
    const service = makeExportService(baseExportOrder({ orderNo: trickyOrderNo }));
    const { buffer, orderNo } = await service.exportOrder(ORDER_ID);
    assert.equal(orderNo, trickyOrderNo);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    assert.equal(wb.worksheets.length, 1);
    assert.ok(wb.worksheets[0].name.length >= 1 && wb.worksheets[0].name.length <= 31);
  }
});

test("[导出 2.8 - 缺陷] 明细图几何与行高纯函数：在单边 <=0、NaN、负 topPx 下返回值必须始终有限且不越界", () => {
  assert.deepEqual(detailImageBoxFor({ width: 100000, height: 1 }), { width: 56, height: 1 });
  assert.deepEqual(detailImageBoxFor({ width: 1, height: 100000 }), { width: 1, height: 56 });

  for (const badAspect of [
    { width: 0, height: 0 },
    { width: 100, height: 0 },
    { width: 0, height: 100 },
    { width: 100, height: -50 },
    { width: -50, height: 100 },
    { width: Number.NaN, height: 100 },
    { width: 100, height: Number.POSITIVE_INFINITY },
  ]) {
    assert.deepEqual(
      detailImageBoxFor(badAspect),
      { width: DETAIL_IMAGE_BOX, height: DETAIL_IMAGE_BOX },
      `损坏尺寸 ${JSON.stringify(badAspect)} 应回退方图`,
    );
  }

  const rowHeightWithNaN = detailImageStackRowHeight([56, Number.NaN]);
  assert.ok(
    Number.isFinite(rowHeightWithNaN) && rowHeightWithNaN >= DETAIL_IMAGE_ROW_HEIGHT,
    `detailImageStackRowHeight([56, NaN]) 不能为 NaN，实际: ${rowHeightWithNaN}`,
  );
  assert.equal(detailImageStackOffset(-20, 44), 0, "负 topPx 不能产出负偏移跨到上一行");
  assert.equal(detailImageStackOffset(Number.NaN, 44), 0, "NaN topPx 不能产出 NaN 偏移");
});

test("[导出 2.9] 老订单 camelCase/snake_case 混杂与 specDetailLabels 原型污染键（__proto__/constructor）安全防护", () => {
  const protoPayload = JSON.parse('{"__proto__":{"polluted":"yes"},"constructor":"bad","name":"自定义品名","color":123}');
  const mixedOrder = baseExportOrder({
    ribSpec: "Prisma列伞骨",
    rib_spec: "快照键伞骨优先",
    specDetailLabels: protoPayload,
  });
  const doc = makeExportService(mixedOrder).document(mixedOrder, "张三");
  assert.equal(({}).polluted, undefined);
  assert.equal(doc.detailLabels.name, "自定义品名");
  assert.equal(doc.detailLabels.color, "颜色/配色");
  assert.equal(doc.materialLines[0].value, "快照键伞骨优先");
});

test("[导出 2.10 - 缺陷] trimDecimal 对科学计数法 Decimal 字符串不能误裁指数尾部 0，且快照态明细行 quantity: undefined 不抛 TypeError", () => {
  assert.notEqual(
    trimDecimal(new Prisma.Decimal("1.5e30").toString()),
    "1.5e+3",
    "1.5e+30 绝不能被裁成 1.5e+3",
  );
  assert.notEqual(
    trimDecimal(new Prisma.Decimal("1.5e-10").toString()),
    "1.5e-1",
    "1.5e-10 绝不能被裁成 1.5e-1",
  );

  const snapshotDetailOrder = baseExportOrder({
    specDetails: [{ groupName: "伞布明细", name: "无数量款", color: "BK", barcode: null, quantity: undefined, unit: "支" }],
  });
  const snapDoc = makeExportService(snapshotDetailOrder).document(snapshotDetailOrder, "张三");
  assert.equal(snapDoc.detailGroups[0].lines[0].quantity, "");
  assert.equal(snapDoc.quantityNotice, null);
});

// ============================================================================
// 3. Excel 补录解析器攻击面
// ============================================================================

test("[导入 3.1] 日期解析基线防御：真闰年放行、平年 2.29 / 2.30 与 Excel 1900 假闰年序列号 60 / 极值序列号均拒绝", () => {
  assert.equal(parseImportDate("", "2024.2.29"), "2024-02-29");
  assert.equal(parseImportDate("", "2026.2.29"), "");
  assert.equal(parseImportDate("", "26.2.30进仓"), "");
  assert.equal(parseImportDate(60, ""), "");
  assert.equal(parseImportDate(-10, ""), "");
  assert.equal(parseImportDate(999999, ""), "");
  assert.equal(parseImportDate(46191.875, ""), "2026-06-18");
});

test("[导入 3.2 - 缺陷] 前导零美式斜杠日期（06/12/2026、06/25/2026）不得篡改年份或丢失，零点时间戳不污染完工备注", () => {
  assert.equal(parseImportDate("", "06/12/2026"), "2026-06-12");
  assert.equal(parseImportDate("", "06/25/2026"), "2026-06-25");
  assert.deepEqual(splitDateAndRemark("06/12/2026进仓", ""), { date: "2026-06-12", remark: "进仓" });
  assert.deepEqual(splitDateAndRemark("2026-07-30 00:00:00", ""), { date: "2026-07-30", remark: "" });
});

test("[导入 3.3 - 缺陷] 数量解析边界：科学计数法（1.5E3 PCS / 1.5e+03）与畸形逗号（1,2,3支）绝不能静默错算数量或把指数当单位", () => {
  assert.deepEqual(parseQuantityCell("1,960.50支"), { quantity: "1960.5", unit: "支" });
  assert.deepEqual(parseQuantityCell("1200（含备品20支）支"), { quantity: "1200", unit: "支" });
  assert.deepEqual(parseQuantityCell("-5支"), { quantity: "", unit: "" });

  const sciWithUnit = parseQuantityCell("1.5E3 PCS");
  assert.notEqual(sciWithUnit.quantity, "1.5", "1.5E3 PCS 绝不能静默缩小 1000 倍变成 1.5");
  if (sciWithUnit.quantity !== "") {
    assert.deepEqual(sciWithUnit, { quantity: "1500", unit: "PCS" });
  }

  const sciPlain = parseQuantityCell("1.5e+03");
  assert.notEqual(sciPlain.unit, "e+03", "指数 e+03 绝不能被当作计量单位");
  if (sciPlain.quantity !== "") {
    assert.deepEqual(sciPlain, { quantity: "1500", unit: "" });
  }

  assert.deepEqual(parseQuantityCell("1,2,3支"), { quantity: "", unit: "" });
});

test("[导入 3.4] Excel 富文本单元格（richText）与带缓存结果的公式单元格（formula + result）可正常读取", async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("富文本与公式");
  ws.getCell("A1").value = { richText: [{ text: "客户单号：" }, { text: "SO-RICH-99" }] };
  ws.getCell("C1").value = "数量";
  ws.getCell("D1").value = { formula: "120*10", result: 1200 };
  ws.getCell("E1").value = "下单日期";
  ws.getCell("F1").value = "2026.6.18";
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  const parsed = parseSalesOrderWorkbook(buf);
  assert.equal(parsed.fields.order_no, "SO-RICH-99");
  assert.equal(parsed.fields.quantity, "1200");
  assert.equal(parsed.fields.order_date, "2026-06-18");
});

test("[导入 3.5 - 缺陷] Excel 公式错误值（#REF!/#N/A 及无 w 的原始 BIFF 错误格）绝不能当作有效业务字段导入", async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("公式错误测试");
  ws.getCell("A1").value = "客户单号：SO-ERR-1";
  ws.getCell("A2").value = "品名规格";
  ws.getCell("B2").value = { error: "#N/A" };
  ws.getCell("C2").value = "单位";
  ws.getCell("D2").value = { error: "#REF!" };
  const buf = Buffer.from(await wb.xlsx.writeBuffer());

  const parsed = parseSalesOrderWorkbook(buf);
  assert.equal(parsed.fields.product_name, undefined, "#N/A 公式错误绝不能当作有效品名规格填入");
  assert.equal(parsed.fields.unit, undefined, "#REF! 公式错误绝不能当作有效单位填入");

  const rawBook = XLSX.utils.book_new();
  const rawSheet = {
    "!ref": "A1:B2",
    A1: { t: "s", v: "客户单号：SO-ERR-RAW" },
    A2: { t: "s", v: "数量" },
    B2: { t: "e", v: 0x2a },
  };
  XLSX.utils.book_append_sheet(rawBook, rawSheet, "RawErr");
  const rawParsed = parseSalesOrderWorkbook(XLSX.write(rawBook, { type: "buffer", bookType: "xlsx" }));
  assert.equal(rawParsed.fields.quantity, undefined, "BIFF 错误码 0x2a(42) 绝不能被当成数量 42");
});

test("[导入 3.6 - 缺陷] 工作表含首行/首列空边距（!ref 从 B2 起）时，合并单元格分栏边界不失效、工艺栏不跨栏污染、核对地址精确指向真实单元格", () => {
  const wb = XLSX.utils.book_new();
  const ws = {
    "!ref": "B2:I6",
    "!merges": [{ s: { r: 4, c: 2 }, e: { r: 4, c: 6 } }],
    B2: { t: "s", v: "厦 门 迪 礼 伞 业 有 限 公 司" },
    B3: { t: "s", v: "客户单号：SO-SHIFT-01" },
    H3: { t: "s", v: "下单日期：2026.6.18" },
    B4: { t: "s", v: "数量" },
    C4: { t: "s", v: "100支" },
    E4: { t: "s", v: "品名规格：三折晴雨伞" },
    B5: { t: "s", v: "材料" },
    C5: { t: "s", v: "明  细" },
    I5: { t: "s", v: "工艺要求" },
    B6: { t: "s", v: "内标" },
    C6: { t: "s", v: "4x18cm 对折条码内标" },
    H6: { t: "s", v: "吊牌图稿发客人确认" },
  };
  XLSX.utils.book_append_sheet(wb, ws, "带边距生产单");
  const parsed = parseSalesOrderWorkbook(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));

  assert.equal(
    parsed.fields.inner_label_spec,
    "4x18cm 对折条码内标",
    "C5:G5 合并边界外的 H6 工艺内容绝不能跨栏污染左栏内标规格",
  );
  assert.equal(parsed.fields.hang_tag_note, "发客人确认");
  const orderNoFact = parsed.recognized.find((item) => item.field === "order_no");
  assert.equal(orderNoFact?.from, "B3", `B3 单元格的单号核对地址不能偏移成 ${orderNoFact?.from}`);
});

test("[导入 3.7 - 缺陷] 布量非括号单位（1.2 Y/DZ）/ 非数字（待定）与超长币种/单位：预览产出的 copy 载荷填齐客户后必须通过真实 SalesOrderDto 校验", async () => {
  const buf = makeWorkbookBuffer(
    "DTO兼容测试",
    [
      ["客户单号：SO-DTO-1", "", "下单日期：2026.6.18", "", "数量：100", "单位：" + "支".repeat(35), "币种：USD（按月结汇率结算）"],
      ["品名规格：三折伞"],
      ["材料", "明  细", "", "", "", "", "工艺要求"],
      ["伞骨", "50cm黑骨", "", "", "", "", ""],
      ["伞面", "1.2 Y/DZ"],
      ["伞带（Y/DZ)", "待定"],
    ],
    [[2, 1, 2, 5]],
  );

  const service = new SalesOrderImportService({
    customer: {
      findMany: async () => [
        { id: "3f2504e0-4f89-41d3-9a0c-0305e82c3301", name: "家百纳", customerCode: "JBN", currency: "USD", isActive: true, countryRegion: "日本" },
      ],
    },
    unit: { findMany: async () => [{ name: "支", isActive: true }] },
    salesOrder: { findFirst: async () => null },
  });

  const preview = await service.preview({ buffer: buf, originalname: "DTO兼容测试.xlsx" });
  assert.equal(preview.copy.fabric_usage_canopy, "1.2", "无括号的 1.2 Y/DZ 既然识别为布量就必须剥净单位");
  assert.equal(preview.copy.fabric_usage_strap, undefined, "非十进制文本「待定」不能写入数值型布量字段导致建单 400");

  const body = {
    ...preview.copy,
    customer_id: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
    currency: preview.copy.currency || "USD",
  };
  const pipe = new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true });
  const validated = await pipe.transform(body, { type: "body", metatype: SalesOrderDto });
  assert.equal(validated.order_no, "SO-DTO-1");
  assert.equal(validated.fabric_usage_canopy, "1.2");
});

test("[导入 3.8 - 缺陷] 多张明细子表合计必须受全局 SALES_ORDER_IMPORT_MAX_DETAIL_ROWS(200) 封顶并在截断时给出告警", () => {
  const table1Rows = Array.from({ length: 130 }, (_, i) => [`花色A-${i + 1}`, "", "PK", 10]);
  const table2Rows = Array.from({ length: 130 }, (_, i) => [`伞头B-${i + 1}`, "", "BK", 10]);
  const multiTableBuf = makeWorkbookBuffer(
    "多明细表",
    [
      ["客户单号：SO-CAP-1", "", "下单日期：2026.6.18", "", "数量：2600支", "", "品名规格：雨伞"],
      ["材料", "明  细", "", "", "", "", "工艺要求"],
      ["DL26 伞布明细"],
      ["品番/品名", "图片", "颜色", "数量"],
      ...table1Rows,
      ["DL26 伞头明细"],
      ["品番/品名", "图片", "颜色", "数量"],
      ...table2Rows,
    ],
    [[1, 1, 1, 5]],
  );
  const capped = parseSalesOrderWorkbook(multiTableBuf);
  assert.ok(
    capped.details.length <= SALES_ORDER_IMPORT_MAX_DETAIL_ROWS,
    `多张明细子表合计 ${capped.details.length} 行突破了全局上限 ${SALES_ORDER_IMPORT_MAX_DETAIL_ROWS}`,
  );
  assert.ok(
    capped.warnings.some((w) => w.includes("200") || w.includes("超过") || w.includes("上限")),
    "明细行超上限截断时必须在 warnings 中明确告知用户",
  );
});

test("[导入 3.9 - 缺陷] 左右并排双块明细左块不能跨进右块偷取单位列，且同类目第二款下方的续行必须追加到该追加款而非第一款", () => {
  const dualAndContBuf = makeWorkbookBuffer(
    "双栏与续行",
    [
      ["客户单号：SO-DUAL-1", "", "下单日期：2026.6.18", "", "数量：300支", "", "品名规格：雨伞"],
      ["材料", "明  细", "", "", "", "", "", "工艺要求"],
      ["伞布明细", "品番/品名", "颜色", "数量", "品番/品名", "颜色", "数量", "单位"],
      ["", "左款无单位", "PK", 100, "右款有单位", "NV", 200, "套"],
      ["伞头", "第一款：直柄银色"],
      ["伞头", "第二款：弯柄黑色"],
      ["", "配同色螺丝与挂绳"],
    ],
    [[1, 1, 1, 6]],
  );
  const dualParsed = parseSalesOrderWorkbook(dualAndContBuf);
  assert.equal(dualParsed.details.length, 2);
  assert.equal(dualParsed.details[0].unit, "", "左块没有单位列，不应跨进右块偷取右块的单位「套」");
  assert.equal(dualParsed.details[1].unit, "套");
  assert.equal(dualParsed.fields.handle_spec, "第一款：直柄银色", "第二款下方的续行不应串到第一款 handle_spec 上");
  assert.equal(dualParsed.extras[0]?.content, "第二款：弯柄黑色 配同色螺丝与挂绳");
});

test("[导入 3.10] 多层括号备注类目识别与 MATERIAL_EXTRA_LIMIT(20) 超限告警保护", () => {
  const unknownRows = Array.from({ length: 22 }, (_, i) => [`自定辅料${i + 1}`, `规格内容${i + 1}`]);
  const buf = makeWorkbookBuffer(
    "上限测试",
    [
      ["客户单号：SO-EXTRA-22", "", "下单日期：2026.6.18", "", "数量：100支", "", "品名规格：雨伞"],
      ["材料", "明  细", "", "", "", "", "工艺要求"],
      ["伞头（螺丝配色）（B级单）", "ABS磨砂黑伞头"],
      ...unknownRows,
    ],
    [[1, 1, 1, 5]],
  );
  const parsed = parseSalesOrderWorkbook(buf);
  assert.equal(parsed.fields.handle_spec, "ABS磨砂黑伞头");
  assert.equal(parsed.extras.length, 20);
  assert.ok(parsed.warnings.some((w) => w.includes("超过 20 行")));
});
