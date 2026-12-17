// 销售单细化字段清单与纯函数的测试（node:test，不是 vitest —— 纯函数按仓库约定走 node --test）。
//
// 最要紧的一条：这份清单必须与后端 `SPEC_SCALAR_FIELDS` **逐键一致**。
// 分叉的后果是「界面填了、库里没存」——最难查的一类错，所以两边用同一组向量：
// 这里断言的是 37 个键、顺序、以及「表头→布量→材料→工艺」的分组。
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_SPEC_DETAIL_LABELS, MATERIAL_EXTRA_CONTENT_MAX_LENGTH, MATERIAL_EXTRA_LABEL_MAX_LENGTH, MATERIAL_EXTRA_LIMIT,
  SPEC_DETAIL_COLUMNS, SPEC_DETAIL_LABEL_KEYS, SPEC_DETAIL_LABEL_MAX_LENGTH,
  SPEC_FABRIC_FIELDS, SPEC_HEADER_FIELDS, SPEC_MATERIAL_FIELDS, SPEC_PROCESS_FIELDS, SPEC_SCALAR_KEYS,
  detailLabelsWithDefaults, emptyMaterialExtraRow, emptySpecDetailRow, isBlankMaterialExtra, isBlankSpecDetail, imageSummaryFrom, materialExtrasFromOrder,
  materialExtrasPayload, normalizeSpecUnit, ROW_IMAGE_LIMIT, rowImagesFrom, slotImagesFromOrder, slotImagesPayload, snakeToCamel, specDetailLabelsFromOrder, specFromOrder, specPayload, specQuantityNotice,
  validateMaterialExtras, validateSpecDetailLabels, validateSpecDetails,
} from "../lib/sales-order-spec.ts";

test("字段清单：37 个标量，顺序是「表头 → 布量 → 材料 → 工艺」", () => {
  assert.equal(SPEC_SCALAR_KEYS.length, 37);
  assert.equal(new Set(SPEC_SCALAR_KEYS).size, 37, "键不能重复");
  assert.equal(SPEC_SCALAR_KEYS[0], "factory");
  assert.equal(SPEC_SCALAR_KEYS[5], "fabric_usage_canopy");
  assert.equal(SPEC_SCALAR_KEYS[10], "rib_spec", "伞骨是材料第一行");
  assert.equal(SPEC_SCALAR_KEYS.at(-1), "qc_requirement", "质检报告是工艺最后一条");
  assert.equal(SPEC_HEADER_FIELDS.length + SPEC_FABRIC_FIELDS.length + SPEC_MATERIAL_FIELDS.length + SPEC_PROCESS_FIELDS.length, 37);
  assert.equal(SPEC_MATERIAL_FIELDS.length, 18);
  assert.equal(SPEC_PROCESS_FIELDS.length, 9);
});

test("两样本并集：样本1 独有与样本2 独有的字段都在", () => {
  const keys = SPEC_SCALAR_KEYS;
  for (const key of ["handle_strap_spec", "strap_fastener_spec", "woven_label_spec"]) assert.ok(keys.includes(key), `样本1 独有缺 ${key}`);
  for (const key of ["top_fabric_spec", "wood_ear_spec", "keychain_spec", "printing_spec"]) assert.ok(keys.includes(key), `样本2 独有缺 ${key}`);
});

test("明细列与后端 SpecDetailDto 的字段名一一对应", () => {
  assert.deepEqual(SPEC_DETAIL_COLUMNS.map(([key]) => key), ["group_name", "name", "color", "barcode", "quantity", "unit"]);
});

test("载荷：每个标量键都带上（空串 = 清除这一格），空明细行不提交", () => {
  const details = [
    { group_name: "伞布明细", name: "27621 流水花扇PKGY", color: "PKGY", barcode: "", quantity: "100", unit: "pcs" },
    emptySpecDetailRow(),
  ];
  const payload = specPayload({ factory: "JBN", attention_note: "" }, details);

  for (const key of SPEC_SCALAR_KEYS) assert.ok(key in payload, `载荷缺 ${key}`);
  assert.equal(payload.factory, "JBN");
  assert.equal(payload.attention_note, "", "删空的格子要发空串（后端据此清空），不能省略这个键");
  assert.equal(payload.spec_details.length, 1, "整行空的行不提交");
  assert.deepEqual(payload.spec_details[0], { group_name: "伞布明细", name: "27621 流水花扇PKGY", color: "PKGY", barcode: "", quantity: "100", unit: "pcs", sort_order: 0 });
});

test("载荷：一格都不填时 37 个键全是空串 —— 这是新建销售单的默认形态，后端必须收得下", () => {
  // 2026-09-20 的现场问题：这个形态**每次**都被后端判 400（5 个布量是数值列，
  // `@IsOptional()` 不跳过空串，"" 撞上 @Matches/@IsDecimal）。
  // 前端这边不能「聪明地」把空键删掉来绕过 —— 删了就等于永远清不掉一格（见 specPayload 的注释）。
  // 所以契约是：前端照发空串，后端负责把数值列的空串归一成「清空」。
  const payload = specPayload({}, [emptySpecDetailRow()]);
  for (const key of SPEC_SCALAR_KEYS) assert.equal(payload[key], "", `${key} 应是空串（而不是被省略）`);
  assert.deepEqual(payload.spec_details, [], "只有一行空行时不提交任何明细");
});

test("回填：接口给的是 camelCase 列名（真实形状），37 格都必须读出来", () => {
  // 2026-09-20 现场问题：「材料明细，我是写了，然后还保存了，但是再打开就又没有了」。
  // 根因就在这里：接口 `GET /sales-orders/:id` 返回的是 Prisma 整行 —— 键是**列名 camelCase**
  // （`ribSpec` / `fabricUsageCanopy`），而表单按**请求键 snake_case** 取值。
  // 拿请求键去索引 camelCase 行，除了 `factory`（两种名字恰好一样）之外全是 undefined。
  const fromApi = {
    factory: "JBN", completionRemark: "进仓", attentionNote: "都需使用防水线",
    fabricUsageCanopy: "1.2", fabricUsageStrap: null,
    ribSpec: "50cm*5K三折手开双碳纤骨", qcRequirement: "所有材料和成品都要质检报告",
    shippingMarkFront: "（正唛图稿）",
  };
  const spec = specFromOrder(fromApi);

  assert.equal(spec.rib_spec, "50cm*5K三折手开双碳纤骨");
  assert.equal(spec.fabric_usage_canopy, "1.2");
  assert.equal(spec.qc_requirement, "所有材料和成品都要质检报告");
  assert.equal(spec.attention_note, "都需使用防水线");
  assert.equal(spec.shipping_mark_front, "（正唛图稿）");
  assert.equal(spec.factory, "JBN");
  // 没填的字段是空串（表单初值），不能是 "undefined"/"null" 这种字符串
  assert.equal(spec.fabric_usage_strap, "");
  assert.equal(spec.canopy_spec, "");
  for (const key of SPEC_SCALAR_KEYS) assert.equal(typeof spec[key], "string", `${key} 必须是字符串`);
  // 37 格全在（少一格就是「界面填了、库里没存」的镜像问题：库里存了、界面不显示）
  assert.equal(Object.keys(spec).length, 37);
});

test("回填：Decimal / null / 缺键 都要变成能放进输入框的文本", () => {
  // 布量在库里是 Decimal(18,4)，序列化进 JSON 是字符串（decimal.js 的 toJSON 走 toString，
  // 所以 1.2000 出来是 "1.2"）；这里约束的是**透传**：前端不做四舍五入、也不截断。
  const spec = specFromOrder({ fabricUsageCanopy: "1.2", fabricUsageBag: null, ribSpec: undefined });
  assert.equal(spec.fabric_usage_canopy, "1.2", "数值列照原样进输入框，不在前端做四舍五入");
  assert.equal(spec.fabric_usage_bag, "", "null = 没填 = 空串");
  assert.equal(spec.rib_spec, "", "缺键 = 没填 = 空串（不能变成 \"undefined\"）");
});

test("回填：版本快照形状（请求键 snake_case）也认 —— 两种键名都要认", () => {
  // `sales_order_versions.snapshot` 存的是请求键；只认列名的话，从快照渲染的路径又会断一次。
  const spec = specFromOrder({ rib_spec: "快照里的伞骨", attention_note: "快照里的注意事项" });
  assert.equal(spec.rib_spec, "快照里的伞骨");
  assert.equal(spec.attention_note, "快照里的注意事项");
  // 两种同时出现时以请求键为准（快照优先），并保持一致
  assert.equal(specFromOrder({ rib_spec: "请求键", ribSpec: "列名" }).rib_spec, "请求键");
});

test("snakeToCamel：37 个请求键都能机械转成后端列名（这把「再抄一份映射表」省掉了）", () => {
  // 后端 `SPEC_SCALAR_FIELDS` 是「请求键 → 列」的权威表；这里只允许依赖「列名 = 请求键的驼峰」
  // 这一条假设，而它由 apps/api/test/unit/sales-order-dto.test.cjs 逐键钉住。
  assert.equal(snakeToCamel("rib_spec"), "ribSpec");
  assert.equal(snakeToCamel("fabric_usage_wood_ear"), "fabricUsageWoodEar");
  assert.equal(snakeToCamel("top_stitch_requirement"), "topStitchRequirement");
  assert.equal(snakeToCamel("factory"), "factory", "没有下划线的键原样返回");
  assert.equal(snakeToCamel("hang_tag_note"), "hangTagNote");
});

test("明细校验：分组名与品番品名必填、数量必须是数字，逐行报错且整行空的不报", () => {
  const errors = validateSpecDetails([
    { group_name: "", name: "只有名字", color: "", barcode: "", quantity: "", unit: "" },
    { group_name: "伞头配色", name: "", color: "", barcode: "", quantity: "abc", unit: "打" },
    emptySpecDetailRow(),
  ]);
  assert.deepEqual(errors, [
    { row: 1, reason: "分组名不能为空（例如：伞布明细 / 伞头配色）" },
    { row: 2, reason: "品番/品名不能为空" },
    { row: 2, reason: "数量必须是不小于 0 的数字" },
  ]);
});

test("单位归一：支 / pcs 是同一个单位（模板样本1 就是表头写支、明细写 pcs）", () => {
  for (const unit of ["支", "pcs", "PCS", "piece", "个"]) assert.equal(normalizeSpecUnit(unit), "piece", unit);
  for (const unit of ["打", "dz", "dozen"]) assert.equal(normalizeSpecUnit(unit), "dozen", unit);
  assert.equal(normalizeSpecUnit("米"), "米");
  assert.equal(normalizeSpecUnit(""), null);
});

test("数量核对：模板样本1 的 12 款花色合计 1960支 不提示", () => {
  const quantities = ["100", "200", "200", "100", "120", "120", "200", "200", "120", "200", "200", "200"];
  const details = quantities.map((quantity) => ({ ...emptySpecDetailRow(), group_name: "伞布明细", name: "x", quantity, unit: "pcs" }));
  assert.equal(specQuantityNotice("1960", "支", details), null);
});

test("数量核对：模板样本2 的 15×167打 不提示；不一致时给提示；跨单位不硬算", () => {
  const rows = (quantity, unit, count) => Array.from({ length: count }, () => ({ ...emptySpecDetailRow(), group_name: "伞头配色", name: "x", quantity, unit }));
  assert.equal(specQuantityNotice("2505", "打", rows("167", "打", 15)), null);

  assert.match(specQuantityNotice("1960", "支", rows("100", "pcs", 12)), /明细数量合计 1200 与单头数量 1960支 不一致/);
  assert.match(specQuantityNotice("5", "打", rows("60", "支", 1)), /跨单位不做合计/);
});

test("数量核对：没有数字的行、或单头数量没填时不提示（免得一进页面就报警）", () => {
  assert.equal(specQuantityNotice("", "支", []), null);
  assert.equal(specQuantityNotice("1960", "支", [emptySpecDetailRow()]), null);
  assert.equal(specQuantityNotice("1960", "支", [{ ...emptySpecDetailRow(), name: "只填了名字" }]), null);
});

test("isBlankSpecDetail：全空才算空行，只填一格就不算", () => {
  assert.equal(isBlankSpecDetail(emptySpecDetailRow()), true);
  assert.equal(isBlankSpecDetail({ ...emptySpecDetailRow(), name: "x" }), false);
  assert.equal(isBlankSpecDetail({ ...emptySpecDetailRow(), group_name: "  " }), true, "纯空白也算空");
});

// ------------------------------------------------------------------ 细分明细的自定义列名（2026-09-30）

test("列名清单：6 个列键与后端 SPEC_DETAIL_LABELS 同序同键，默认名非空", () => {
  assert.deepEqual(SPEC_DETAIL_LABEL_KEYS, ["group_name", "name", "color", "barcode", "quantity", "unit"]);
  assert.deepEqual(DEFAULT_SPEC_DETAIL_LABELS, { group_name: "分组名", name: "品番/品名", color: "颜色/配色", barcode: "条码", quantity: "数量", unit: "单位" });
  assert.equal(SPEC_DETAIL_LABEL_MAX_LENGTH, 20, "与后端 SPEC_DETAIL_LABEL_MAX_LENGTH 同一口径");
});

test("列名回填：接口的列名形状与快照的请求键形状都认（只认一种就是又一轮「再打开就没了」）", () => {
  assert.deepEqual(specDetailLabelsFromOrder({ specDetailLabels: { name: "品名", color: "配色" } }), { name: "品名", color: "配色" });
  assert.deepEqual(specDetailLabelsFromOrder({ spec_detail_labels: { name: "品名" } }), { name: "品名" });
  // 认不出的键、空白值、超长的值都不进覆盖（超长的会被后端拒，读侧不该把它当成生效中的列名）
  assert.deepEqual(specDetailLabelsFromOrder({ specDetailLabels: { price: "单价", color: "   ", unit: "单".repeat(30) } }), {});
  assert.deepEqual(specDetailLabelsFromOrder({}), {});
  assert.deepEqual(specDetailLabelsFromOrder({ specDetailLabels: null }), {});
});

test("列名合并：默认名打底、覆盖优先、空覆盖回落默认名", () => {
  const merged = detailLabelsWithDefaults({ name: "伞头英文名", quantity: " " });
  assert.equal(merged.name, "伞头英文名");
  assert.equal(merged.quantity, "数量", "空值 = 用默认名");
  assert.equal(merged.barcode, "条码");
  assert.equal(Object.keys(merged).length, 6);
  assert.deepEqual(detailLabelsWithDefaults(null), DEFAULT_SPEC_DETAIL_LABELS);
});

test("列名载荷：只发非空的项（清空一格 = 不发这个键 = 后端删掉覆盖 = 回到默认名）", () => {
  const payload = specPayload({}, [emptySpecDetailRow()], undefined, { name: "品名", color: "  ", price: "单价" });
  assert.deepEqual(payload.spec_detail_labels, { name: "品名" }, "空值与不认识的值都不该发出去");
  // 整块替换语义：传了 `{}` 就是"全部恢复默认"，所以这个键必须发出去（不能因为空就省略）
  assert.deepEqual(specPayload({}, [emptySpecDetailRow()], undefined, {}).spec_detail_labels, {});
  // 不传 = 不动这一块（undefined 是后端约定好的第三种语义，返单/其它调用方依赖它）
  assert.equal("spec_detail_labels" in specPayload({}, [emptySpecDetailRow()]), false);
});

test("列名校验：超过 20 字给出人话（保存前拦下，别等一个来回）", () => {
  assert.equal(validateSpecDetailLabels({ name: "品".repeat(SPEC_DETAIL_LABEL_MAX_LENGTH) }), null);
  assert.match(validateSpecDetailLabels({ name: "品".repeat(SPEC_DETAIL_LABEL_MAX_LENGTH + 1) }), /超过 20 字/);
  assert.equal(validateSpecDetailLabels({}), null);
});

// ------------------------------------------------------------------ 「其它」自定义类目行（2026-10-08）
//
// 用户原话：「材料明细最后还需要加一个『其它』，可以自行添加类目。有时候还需要别的物料。
// 允许用户增删改」。
//
// 这一组钉住四件事：① 上限与后端同一组数字；② 载荷形状（类目 + 内容 + 可选引用 + sort_order，
// 空行不提交）；③ 回填认两种键名（接口的列名 / 预览与快照的请求键）；④ 逐行校验的口径。

test("「其它」的上限与后端同一组数字（分叉的后果是界面放过去、后端 422，或者反过来）", () => {
  assert.equal(MATERIAL_EXTRA_LIMIT, 20);
  assert.equal(MATERIAL_EXTRA_LABEL_MAX_LENGTH, 50);
  assert.equal(MATERIAL_EXTRA_CONTENT_MAX_LENGTH, 1000);
});

test("「其它」载荷：丢整行空、去空格、按顺序补 sort_order、没引用就不发 material_id", () => {
  const payload = materialExtrasPayload([
    { label: "  弹簧 ", content: " 5cm 不锈钢 ", material: null },
    emptyMaterialExtraRow(),
    { label: "胶袋", content: "", material: { id: "m-9", materialCode: "MAT-9", name: "胶袋" } },
  ]);
  assert.deepEqual(payload, [
    { label: "弹簧", content: "5cm 不锈钢", sort_order: 0 },
    { label: "胶袋", content: "", material_id: "m-9", sort_order: 1 },
  ]);
  assert.deepEqual(materialExtrasPayload([]), []);
});

test("「其它」回填：接口的列名形状（materialExtras）与预览/快照的请求键形状（material_extras）都要认", () => {
  const fromApi = { materialExtras: [{ label: "弹簧", content: "5cm", material: { id: "m-1", materialCode: "MAT-1", name: "弹簧" } }, { label: "", content: "" }] };
  const rows = materialExtrasFromOrder(fromApi);
  assert.equal(rows.length, 1, "整行空的回填行丢掉（用户加了行又没填）");
  assert.equal(rows[0].label, "弹簧");
  assert.equal(rows[0].material.id, "m-1", "行上带的物料摘要要认：返单预览靠它显示芯片，不依赖物料池请求成功");

  const fromPreview = { material_extras: [{ label: "胶袋", content: "200x300", material_id: "m-9" }] };
  assert.deepEqual(materialExtrasFromOrder(fromPreview).map((row) => [row.label, row.content, row.material]), [["胶袋", "200x300", null]]);
  // 没有这一块 / 形状不对时是空数组，而不是 undefined（渲染侧直接 map）
  assert.deepEqual(materialExtrasFromOrder({}), []);
  assert.deepEqual(materialExtrasFromOrder({ materialExtras: { unexpected: true } }), []);
});

test("「其它」校验：类目必填、内容与引用至少有一个、长度与条数上限；整行空的不报错", () => {
  assert.deepEqual(validateMaterialExtras([emptyMaterialExtraRow()]), [], "整行空 = 还没填，不该报错");
  assert.deepEqual(validateMaterialExtras([{ label: "弹簧", content: "5cm", material: null }]), []);
  assert.deepEqual(validateMaterialExtras([{ label: "胶袋", content: "", material: { id: "m-9" } }]), [], "只引用物料也合法（导出用物料摘要兜底）");

  assert.deepEqual(validateMaterialExtras([{ label: "", content: "有内容", material: null }]), [{ row: 1, reason: "类目不能为空（例如：弹簧 / 螺丝 / 胶袋）" }]);
  assert.deepEqual(validateMaterialExtras([{ label: "弹簧", content: "", material: null }]), [{ row: 1, reason: "内容与引用的物料至少要有一个" }]);
  assert.equal(validateMaterialExtras([{ label: "弹".repeat(MATERIAL_EXTRA_LABEL_MAX_LENGTH + 1), content: "x", material: null }])[0].reason, `类目名超过 ${MATERIAL_EXTRA_LABEL_MAX_LENGTH} 字`);
  assert.match(validateMaterialExtras([{ label: "弹簧", content: "x".repeat(MATERIAL_EXTRA_CONTENT_MAX_LENGTH + 1), material: null }])[0].reason, /内容超过 1000 字/);
  // 行号按"丢过空行之后"的位置算：与提交的数组一一对应，用户点得到是哪一行。
  assert.deepEqual(validateMaterialExtras([emptyMaterialExtraRow(), { label: "", content: "x", material: null }]).map((item) => item.row), [1]);
  const tooMany = Array.from({ length: MATERIAL_EXTRA_LIMIT + 1 }, () => ({ label: "弹簧", content: "x", material: null }));
  assert.equal(validateMaterialExtras(tooMany).at(-1).reason, `最多 ${MATERIAL_EXTRA_LIMIT} 行（工艺单是一张 A4 纸），当前 ${MATERIAL_EXTRA_LIMIT + 1} 行`);
});

test("「其它」进载荷：传了才发（整块替换），空数组 = 全部删掉，不传 = 不动", () => {
  const extras = [{ label: "弹簧", content: "5cm", material: null }];
  const payload = specPayload({}, [emptySpecDetailRow()], undefined, undefined, extras);
  assert.deepEqual(payload.material_extras, [{ label: "弹簧", content: "5cm", sort_order: 0 }]);
  assert.deepEqual(specPayload({}, [emptySpecDetailRow()], undefined, undefined, []).material_extras, [], "空数组是合法值（= 全部删掉），不能被当成「没传」");
  assert.equal("material_extras" in specPayload({}, [emptySpecDetailRow()]), false, "不传 = 这一块不动（返单与别的调用方依赖这个语义）");
  // 37 个标量键不受影响：这一块是**加**上去的，不是替掉的。
  for (const key of SPEC_SCALAR_KEYS) assert.ok(key in payload, `载荷缺 ${key}`);
});

test("isBlankMaterialExtra：整行空才算空；只填一格就不算", () => {
  assert.equal(isBlankMaterialExtra(emptyMaterialExtraRow()), true);
  assert.equal(isBlankMaterialExtra({ label: "  ", content: "", material: null, specKey: null }), true, "纯空白也算空");
  assert.equal(isBlankMaterialExtra({ label: "弹簧", content: "", material: null, specKey: null }), false);
  assert.equal(isBlankMaterialExtra({ label: "", content: "", material: { id: "m-1" }, specKey: null }), false, "只引用了物料也不算空行");
});

// ------------------------------------------------------------------ 「同类目再加一款」（2026-10-29）
//
// 用户原话：「材料明细那边可以在现有基础上自行添加类目。比如我这一单有3款伞头，2款伞布。
// 就支持自行添加类目来填写。同时，销售单的导出件也要同步跟上」。
// 做法：行上多一个 `specKey`（属于固定类目）；类目名由类目键推，不让用户重复打。

test("「再加一款」：类目名由类目键推、载荷带 spec_key、回填两种形状都认", () => {
  assert.equal(emptyMaterialExtraRow("handle_spec").label, "伞头", "新建的追加款自带类目名（用户不该重新打一遍）");
  assert.equal(emptyMaterialExtraRow("handle_spec").specKey, "handle_spec");
  assert.equal(emptyMaterialExtraRow().specKey, null, "不传 = 原有「其它」自由类目行");

  const payload = materialExtrasPayload([
    { label: "", content: "直柄银色", material: null, specKey: "handle_spec" },
    { label: "", content: "190T 黑", material: null, specKey: "canopy_spec" },
    { label: "弹簧", content: "5cm", material: null, specKey: null },
  ]);
  assert.deepEqual(payload, [
    { spec_key: "handle_spec", label: "伞头", content: "直柄银色", sort_order: 0 },
    { spec_key: "canopy_spec", label: "伞布规格", content: "190T 黑", sort_order: 1 },
    { label: "弹簧", content: "5cm", sort_order: 2 },
  ], "追加款带上 spec_key 与系统类目名；自由行与新功能之前一模一样");

  // 回填：接口给的是列名 `specKey`，返单预览/版本快照给的是请求键 `spec_key` —— 两种都要认。
  const fromApi = materialExtrasFromOrder({ materialExtras: [
    { label: "伞头", content: "直柄银色", specKey: "handle_spec" },
    { label: "", content: "190T 黑", spec_key: "canopy_spec" },
    { label: "弹簧", content: "5cm" },
  ] });
  assert.deepEqual(fromApi.map((row) => [row.specKey, row.label]), [["handle_spec", "伞头"], ["canopy_spec", "伞布规格"], [null, "弹簧"]], "label 空时按类目键补，否则界面上那行会没有类目");
});

test("「再加一款」校验：没有类目必填这一条（类目名是系统给的），空行不报错", () => {
  assert.deepEqual(validateMaterialExtras([emptyMaterialExtraRow("handle_spec")]), [], "加了行还没填 = 保存时丢掉，不该报错");
  assert.deepEqual(validateMaterialExtras([{ label: "", content: "", material: { id: "m-1" }, specKey: "handle_spec" }]), [], "只引用物料也合法");
  assert.deepEqual(validateMaterialExtras([{ label: "", content: "直柄银色", material: null, specKey: "handle_spec" }]), []);
  assert.deepEqual(validateMaterialExtras([{ label: "", content: "  ", material: null, specKey: "handle_spec" }]), [], "只有空格 = 空行");
});

// ------------------------------------------------------------- 行级图片：一条物料最多 3 张（2026-11-05）
//
// 上一轮（2026-11-04）每个位置只能挂 1 张；用户 2026-11-05：「一条物料支持导入 3 张图片，现在只有 1 张」。
// 这一组钉住：
//   ① 18 格图的载荷形状（`slot_images[].image_ids` 数组，整块替换）；
//   ② 行上的 `image_ids` 载荷（明细行 / 「其它」行，空数组不带键）；
//   ③ 回填认三种形状：详情三关系（image/image2/image3 + imageId…）、返单/复制数组（images/image_ids）、
//      以及上一轮的单张旧形状（旧单/旧快照仍可读）；
//   ④ 18 格按 `slotIndex` 聚成数组（详情一行 = 一格的一张图）；
//   ⑤ 判空口径：有**任意一张**图的行不算空行（用户先传图再填字，丢掉整行就是把图静默丢了）。

const rowImage = (extra = {}) => ({ id: "img-1", width: 1600, height: 1200, byteSize: 51234, sha256: "sha-img-1", ...extra });
const rowImages3 = () => [rowImage({ id: "img-1", sha256: "sha-1" }), rowImage({ id: "img-2", sha256: "sha-2" }), rowImage({ id: "img-3", sha256: "sha-3" })];

test("18 格图载荷：`slot_images[].image_ids` 是数组（最多 3 张、整块替换），只发有图的格、顺序照材料明细清单", () => {
  assert.equal(ROW_IMAGE_LIMIT, 3, "与后端同一个上限");
  const slotImages = Object.fromEntries(SPEC_MATERIAL_FIELDS.map(([key]) => [key, []]));
  slotImages.canopy_spec = rowImages3();
  slotImages.rib_spec = [rowImage({ id: "img-9", sha256: "sha-9" })];

  assert.deepEqual(slotImagesPayload(slotImages), [
    { spec_key: "rib_spec", image_ids: ["img-9"] },
    { spec_key: "canopy_spec", image_ids: ["img-1", "img-2", "img-3"] },
  ], "顺序照 18 项清单（不是用户传图的先后），格内顺序 = 上传顺序");

  const payload = specPayload({}, [emptySpecDetailRow()], undefined, undefined, undefined, slotImages);
  assert.deepEqual(payload.slot_images, [
    { spec_key: "rib_spec", image_ids: ["img-9"] },
    { spec_key: "canopy_spec", image_ids: ["img-1", "img-2", "img-3"] },
  ]);
  for (const key of SPEC_SCALAR_KEYS) assert.ok(key in payload, `载荷缺 ${key}`);

  // 不传 = 不动这一块（返单与其它调用方依赖这个语义）；传全空 = 清空所有格（「删掉一格的图」必须表达得出来）。
  assert.equal("slot_images" in specPayload({}, [emptySpecDetailRow()]), false);
  assert.deepEqual(specPayload({}, [emptySpecDetailRow()], undefined, undefined, undefined, {}).slot_images, []);
  assert.deepEqual(slotImagesPayload(null), []);
  assert.deepEqual(slotImagesPayload({}), []);
  // 只有空数组的格不算有图，不发。
  assert.deepEqual(slotImagesPayload(Object.fromEntries(SPEC_MATERIAL_FIELDS.map(([key]) => [key, []]))), []);
});


test("行上的图载荷：明细行与「其它」行带 `image_ids` 数组，没图的行不带这个键", () => {
  const withImages = { ...emptySpecDetailRow(), group_name: "伞布明细", name: "27621 流水花扇PKGY", images: rowImages3() };
  const payload = specPayload({}, [withImages]);
  assert.deepEqual(payload.spec_details[0], {
    group_name: "伞布明细", name: "27621 流水花扇PKGY", color: "", barcode: "", quantity: "", unit: "", image_ids: ["img-1", "img-2", "img-3"], sort_order: 0,
  });

  // 没图的行：连键都不出现（整块替换语义下「没带」= 这一行没有自己的图）。
  const plain = specPayload({}, [{ ...emptySpecDetailRow(), group_name: "伞布明细", name: "x" }]);
  assert.equal("image_ids" in plain.spec_details[0], false);

  const extras = materialExtrasPayload([
    { label: "弹簧", content: "5cm", material: null, specKey: null, images: [rowImage({ id: "img-9" }), rowImage({ id: "img-8" })] },
    { label: "胶袋", content: "200x300", material: null, specKey: null, images: [] },
  ]);
  assert.deepEqual(extras, [
    { label: "弹簧", content: "5cm", image_ids: ["img-9", "img-8"], sort_order: 0 },
    { label: "胶袋", content: "200x300", sort_order: 1 },
  ]);
});

test("18 格图回填：详情按 `slotIndex` 聚成数组（一行 = 一格的一张图），返单/复制认 `image_ids`/`images` 数组", () => {
  // 详情接口：`slotImages` 一行 = 一格的一张图，按 [specKey asc, slotIndex asc] 排序。
  const fromApi = {
    slotImages: [
      { id: "slot-0", specKey: "canopy_spec", slotIndex: 0, imageId: "img-1", image: { id: "img-1", width: 800, height: 600, byteSize: 51234, sha256: "sha-1" } },
      { id: "slot-1", specKey: "canopy_spec", slotIndex: 1, imageId: "img-2", image: { id: "img-2", width: 400, height: 300, sha256: "sha-2" } },
      { id: "slot-2", specKey: "canopy_spec", slotIndex: 2, imageId: "img-3", image: { id: "img-3", width: 400, height: 300, sha256: "sha-3" } },
      // 认不出的键：没有格子可挂，静默丢掉（后端也会 422）
      { specKey: "not_a_material_key", slotIndex: 0, imageId: "img-9" },
    ],
  };
  const api = slotImagesFromOrder(fromApi);
  assert.deepEqual(api.canopy_spec.map((image) => image.id), ["img-1", "img-2", "img-3"], "按 slotIndex 聚合，顺序不能乱");
  assert.deepEqual(api.canopy_spec[0], { id: "img-1", width: 800, height: 600, sha256: "sha-1", byteSize: 51234 });
  assert.equal(api.not_a_material_key, undefined, "不认识的栏位键不该造出一个野键");
  assert.deepEqual(api.rib_spec, [], "没有图的格是空数组（渲染侧直接取）");
  assert.equal(Object.keys(api).length, SPEC_MATERIAL_FIELDS.length, "18 个格键一个不少");

  // 中间那张被删掉（脏数据/稀疏槽位）：不能把它压掉导致第 3 张错位成第 2 张。
  const sparse = slotImagesFromOrder({ slotImages: [
    { specKey: "rib_spec", slotIndex: 0, imageId: "img-1", image: { id: "img-1", width: 1, height: 1, sha256: "s1" } },
    { specKey: "rib_spec", slotIndex: 2, imageId: "img-3", image: { id: "img-3", width: 1, height: 1, sha256: "s3" } },
  ] });
  assert.deepEqual(sparse.rib_spec.map((image) => image.id), ["img-1", "img-3"], "空槽丢掉但顺序保持");

  // 返单/复制：一行 = 一格，行里已经是 `image_ids` / `images` 数组（请求键形状，没有 slotIndex）。
  const fromCopy = {
    slot_images: [
      { spec_key: "canopy_spec", image_ids: ["img-1", "img-2"], images: [
        { id: "img-1", width: 400, height: 300, sha256: "sha-1" },
        { id: "img-2", width: 400, height: 300, sha256: "sha-2" },
      ] },
      // 上一轮的单张旧形状（旧快照/老前端）：`image_id` + `image`
      { spec_key: "rib_spec", image_id: "img-3", image: { id: "img-3", width: 400, height: 300, sha256: "sha-3" } },
      // 只有 id 数组、没有摘要：id 必须保留（保存时后端要靠它克隆字节）
      { spec_key: "handle_spec", image_ids: ["img-4"] },
    ],
  };
  const copied = slotImagesFromOrder(fromCopy);
  assert.deepEqual(copied.canopy_spec.map((image) => image.id), ["img-1", "img-2"]);
  assert.deepEqual(copied.canopy_spec[1], { id: "img-2", width: 400, height: 300, sha256: "sha-2" }, "`images` 摘要要认");
  assert.deepEqual(copied.rib_spec, [{ id: "img-3", width: 400, height: 300, sha256: "sha-3" }], "旧单张形状也要能回填");
  assert.deepEqual(copied.handle_spec, [{ id: "img-4", width: 0, height: 0, sha256: "" }], "只有 id 的也保留 id");

  // 没有这一块时是 18 个空数组，而不是 undefined（渲染侧直接取键）
  const empty = Object.fromEntries(SPEC_MATERIAL_FIELDS.map(([key]) => [key, []]));
  assert.deepEqual(slotImagesFromOrder({}), empty);
  assert.deepEqual(slotImagesFromOrder({ slotImages: { unexpected: true } }), empty);
});

test("行图回填：「其它」/「再加一款」行认详情三关系、复制数组与旧单张三种形状", () => {
  const rows = materialExtrasFromOrder({ material_extras: [
    // 详情：三关系 + 三标量
    { label: "弹簧", content: "5cm", imageId: "img-1", image: { id: "img-1", width: 400, height: 300, sha256: "sha-1" },
      imageId2: "img-2", image2: { id: "img-2", width: 400, height: 300, sha256: "sha-2" },
      imageId3: "img-3", image3: { id: "img-3", width: 400, height: 300, sha256: "sha-3" } },
    // 复制/返单：数组形状
    { label: "胶袋", content: "200x300", image_ids: ["img-4", "img-5"], images: [{ id: "img-4", width: 10, height: 10, sha256: "s4" }] },
    // 旧单张形状
    { label: "螺丝", content: "M4", image_id: "img-6" },
    // 没有图
    { label: "扣子", content: "15mm" },
  ] });
  assert.deepEqual(rows.map((row) => row.images.map((image) => image.id)), [
    ["img-1", "img-2", "img-3"],
    ["img-4", "img-5"],
    ["img-6"],
    [],
  ]);
  assert.equal(rows[1].images[1].sha256, "", "`images` 里没给摘要的那张（只在 image_ids 里）保留 id");

  // 「再加一款」行同一条口径（请求键形状也认）
  const category = materialExtrasFromOrder({ materialExtras: [
    { label: "伞头", content: "直柄银色", specKey: "handle_spec", images: [{ id: "img-7", width: 1, height: 1, sha256: "s7" }] },
  ] });
  assert.deepEqual(category[0].images.map((image) => image.id), ["img-7"]);
});

test("rowImagesFrom：详情三关系按槽位取（中间空了不挤位）、复制数组优先、去重且最多 3 张", () => {
  // 详情：第 1、3 槽有图，第 2 槽空 —— 顺序必须还是 [1,3]，不能把 3 挤到第 2 位。
  assert.deepEqual(rowImagesFrom({
    imageId: "img-1", image: { id: "img-1", width: 2, height: 1, sha256: "s1" },
    imageId2: null, image2: null,
    imageId3: "img-3", image3: { id: "img-3", width: 2, height: 1, sha256: "s3" },
  }).map((image) => image.id), ["img-1", "img-3"]);

  // 复制/返单：`images` 摘要 + `image_ids` 合在一起，摘要优先（同一个 id 不重复）。
  const copied = rowImagesFrom({
    images: [{ id: "img-1", width: 800, height: 600, sha256: "s1" }],
    image_ids: ["img-1", "img-2", "img-3"],
  });
  assert.deepEqual(copied.map((image) => image.id), ["img-1", "img-2", "img-3"]);
  assert.deepEqual(copied[0], { id: "img-1", width: 800, height: 600, sha256: "s1" }, "有摘要就用摘要");

  // 超过 3 个（脏数据/旧接口）：只留前 3 张。
  assert.equal(rowImagesFrom({ image_ids: ["a", "b", "c", "d"] }).length, ROW_IMAGE_LIMIT);
  // 三种空形状都是 []，而不是 null（渲染侧直接 map）。
  assert.deepEqual(rowImagesFrom({}), []);
  assert.deepEqual(rowImagesFrom(null), []);
  assert.deepEqual(rowImagesFrom({ image: null, imageId: null }), []);
});

test("行图摘要解析：形状不对时给 null（不许拿半个对象去拼图片地址）", () => {
  assert.deepEqual(imageSummaryFrom({ id: "img-1", width: "800", height: "600", sha256: "s" }), { id: "img-1", width: 800, height: 600, sha256: "s" });
  assert.equal(imageSummaryFrom(null), null);
  assert.equal(imageSummaryFrom({ width: 800 }), null, "没有 id 就不是一张图");
  assert.equal(imageSummaryFrom({ id: "img-1", width: 1, height: 1, byte_size: 999, sha256: "s" }).byteSize, 999, "对方用 snake_case 的 byte_size 也要认");
  // 只有 id、没有摘要时也保留 id（返单/复制保存要拿它克隆字节）
  assert.deepEqual(rowImagesFrom({ image_id: "img-7" }), [{ id: "img-7", width: 0, height: 0, sha256: "" }]);
});

test("判空口径：有任意一张图的行不算空行（否则用户先传图再填字，保存时整行被丢掉）", () => {
  assert.equal(isBlankSpecDetail({ ...emptySpecDetailRow(), images: rowImages3() }), false);
  assert.equal(isBlankMaterialExtra({ ...emptyMaterialExtraRow(), images: rowImages3() }), false);
  assert.equal(isBlankMaterialExtra({ ...emptyMaterialExtraRow("handle_spec"), images: [rowImage()] }), false, "「再加一款」行同一条口径");

  // 有图的「其它」行不会被判空丢掉 —— 载荷里能看到它（内容/引用仍是必填之一，由 validateMaterialExtras 拦）。
  const payload = materialExtrasPayload([{ label: "", content: "", material: null, specKey: null, images: rowImages3() }]);
  assert.deepEqual(payload, [{ label: "", content: "", image_ids: ["img-1", "img-2", "img-3"], sort_order: 0 }]);

  // 只有图、没有内容也没有引用的行仍会被逐行校验拦下（图不能单独印在工艺单上）。
  assert.deepEqual(validateMaterialExtras([{ label: "弹簧", content: "", material: null, images: [rowImage()] }]), [
    { row: 1, reason: "内容与引用的物料至少要有一个" },
  ]);
});
