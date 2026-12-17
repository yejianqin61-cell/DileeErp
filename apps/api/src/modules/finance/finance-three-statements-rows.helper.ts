/**
 * 财务三大报表 —— 标准行定义、科目映射初始认领与覆盖度守卫（纯函数）。
 *
 * 从 `finance-three-statements.ts` 拆出，对齐财政部一般企业财务报表格式 2019：
 *   - 资产负债表（资产侧 1–34 行次 / 负债与所有者权益侧 1–34 行次）
 *   - 利润表（1–23 行次）
 *   - 现金流量表（1–35 行次）
 *   - `initialStatementRowClaimsOf` / `statementNotes` / `checkStatementCoverage`
 */

import { ACCOUNTING_SUBJECT_SEEDS, accountingSubjectKey } from "./accounting-subject-catalog";
import { type ScopeClaimSource, initialStatementRowClaims } from "./finance-statement-rows";
import {
  INVENTORY_ASSET_SUBJECT_NAMES,
  INVENTORY_COST_SUBJECT_NAMES,
  PERIOD_COST_SUBJECT_NAMES,
  type SubjectMatch,
  anyOf,
  named,
  only,
  prefixed,
} from "./finance-three-statements-subjects.helper";

/**
 * 一行报表定义。
 * - `row`：模板**行次**（不是 Excel 行号）。
 * - `side`：正常余额方向（默认借方；收入/负债/权益行显式写 `credit`）。
 * - `sumOf` / `minusRows`：模板里的公式（按**行次**引用同一侧的其它行）。
 * - `flow`：现金流量表专用，区分流入（`in`）与流出（`out`）。
 * - `manual`：导出留空手填（如每股收益）。
 * - `note`：口径或缺口说明，集中写入表尾（`statementNotes`）。
 */
export type StatementRow = {
  row: number | null;
  label: string;
  section?: boolean;
  match?: SubjectMatch;
  side?: "debit" | "credit";
  flow?: "in" | "out";
  sumOf?: readonly number[];
  minusRows?: readonly number[];
  manual?: boolean;
  note?: string;
};

/** 资产负债表 · 资产侧（模板行次 1–34；公式与模板 C 列逐行对齐）。 */
export const BALANCE_SHEET_ASSETS: readonly StatementRow[] = [
  { row: null, label: "流动资产：", section: true },
  { row: 1, label: "货币资金", match: only("资产类", prefixed("银行存款"), prefixed("库存现金"), named("其他货币资金")) },
  { row: 2, label: "交易性金融资产", match: only("资产类", named("短期投资")) },
  { row: 3, label: "衍生金融资产", note: "本系统无对应科目" },
  { row: 4, label: "应收票据", match: only("资产类", named("应收票据")) },
  { row: 5, label: "应收账款", match: only("资产类", named("应收账款")) },
  { row: 6, label: "应收款项融资", note: "本系统无对应科目" },
  { row: 7, label: "预付款项", match: only("资产类", named("预付账款")) },
  { row: 8, label: "其他应收款", match: only("资产类", named("应收股利", "应收利息"), prefixed("其他应收款")) },
  {
    row: 9, label: "存货",
    match: anyOf(only("资产类", named(...INVENTORY_ASSET_SUBJECT_NAMES)), only("成本类", named(...INVENTORY_COST_SUBJECT_NAMES))),
    note: "含成本类里在制品性质的科目（口径见设计文档 §8.1）",
  },
  { row: 10, label: "合同资产", note: "本系统无对应科目" },
  { row: 11, label: "持有待售资产", note: "本系统无对应科目" },
  { row: 12, label: "一年内到期的非流动资产", note: "本系统无对应科目" },
  { row: 13, label: "其他流动资产", note: "本系统无对应科目" },
  { row: 14, label: "流动资产合计", sumOf: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13] },
  { row: null, label: "非流动资产：", section: true },
  { row: 15, label: "债权投资", match: only("资产类", named("长期债券投资")) },
  { row: 16, label: "其他债权投资", note: "本系统无对应科目" },
  { row: 17, label: "长期应收款", note: "本系统无对应科目" },
  { row: 18, label: "长期股权投资", match: only("资产类", named("长期股权投资")) },
  { row: 19, label: "其他权益工具投资", note: "本系统无对应科目" },
  { row: 20, label: "其他非流动金融资产", note: "本系统无对应科目" },
  { row: 21, label: "投资性房地产", note: "本系统无对应科目" },
  { row: 22, label: "固定资产", match: only("资产类", named("固定资产", "累计折旧")) },
  { row: 23, label: "在建工程", match: only("资产类", named("在建工程", "工程物资")) },
  { row: 24, label: "生产性生物资产", match: only("资产类", named("生产性生物资产", "生产性生物资产累计折旧")) },
  { row: 25, label: "油气资产", note: "本系统无对应科目" },
  { row: 26, label: "使用权资产", note: "本系统无对应科目" },
  { row: 27, label: "无形资产", match: only("资产类", named("无形资产", "累计摊销")) },
  { row: 28, label: "开发支出", note: "本系统把「研发支出」按当期费用进利润表（口径见设计文档 §8.1）" },
  { row: 29, label: "商誉", note: "本系统无对应科目" },
  { row: 30, label: "长期待摊费用", match: only("资产类", named("长期待摊费用")) },
  { row: 31, label: "递延所得税资产", note: "本系统无对应科目" },
  { row: 32, label: "其他非流动资产", match: only("资产类", named("固定资产清理", "待处理财产损益")) },
  { row: 33, label: "非流动资产合计", sumOf: [15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32] },
  { row: 34, label: "资产总计", sumOf: [14, 33] },
];

/** 资产负债表 · 负债和所有者权益侧（模板行次 1–34；「未分配利润」的值由 `buildBalanceSheet` 算）。 */
export const BALANCE_SHEET_EQUITIES: readonly StatementRow[] = [
  { row: null, label: "流动负债：", section: true },
  { row: 1, label: "短期借款", match: only("负债类", named("短期借款")), side: "credit" },
  { row: 2, label: "交易性金融负债", note: "本系统无对应科目" },
  { row: 3, label: "衍生金融负债", note: "本系统无对应科目" },
  { row: 4, label: "应付票据", match: only("负债类", named("应付票据")), side: "credit" },
  { row: 5, label: "应付账款", match: only("负债类", named("应付账款")), side: "credit" },
  { row: 6, label: "预收款项", match: only("负债类", named("预收账款")), side: "credit" },
  { row: 7, label: "合同负债", note: "本系统无对应科目" },
  { row: 8, label: "应付职工薪酬", match: only("负债类", named("应付职工薪酬")), side: "credit" },
  { row: 9, label: "应交税费", match: only("负债类", prefixed("应交税费")), side: "credit" },
  { row: 10, label: "其他应付款", match: only("负债类", named("其他应付款", "应付利息", "应付利润")), side: "credit" },
  { row: 11, label: "持有待售负债", note: "本系统无对应科目" },
  { row: 12, label: "一年内到期的非流动负债", note: "本系统无对应科目" },
  { row: 13, label: "其他流动负债", note: "本系统无对应科目" },
  { row: 14, label: "流动负债合计", sumOf: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13] },
  { row: null, label: "非流动负债：", section: true },
  { row: 15, label: "长期借款", match: only("负债类", named("长期借款")), side: "credit" },
  { row: 16, label: "应付债券", note: "本系统无对应科目" },
  { row: 17, label: "租赁负债", note: "本系统无对应科目" },
  { row: 18, label: "长期应付款", match: only("负债类", named("长期应付款")), side: "credit" },
  { row: 19, label: "预计负债", note: "本系统无对应科目" },
  { row: 20, label: "递延收益", match: only("负债类", named("递延收益")), side: "credit" },
  { row: 21, label: "递延所得税负债", note: "本系统无对应科目" },
  { row: 22, label: "其他非流动负债", note: "本系统无对应科目" },
  { row: 23, label: "非流动负债合计", sumOf: [15, 16, 17, 18, 19, 20, 21, 22] },
  { row: 24, label: "负债合计", sumOf: [14, 23] },
  { row: null, label: "所有者权益（或股东权益）：", section: true },
  { row: 25, label: "实收资本（或股本）", match: only("所有者权益类", named("实收资本")), side: "credit" },
  { row: 26, label: "其他权益工具", note: "本系统无对应科目" },
  { row: 27, label: "资本公积", match: only("所有者权益类", named("资本公积")), side: "credit" },
  { row: 28, label: "减：库存股", note: "本系统无对应科目" },
  { row: 29, label: "其他综合收益", note: "本系统无对应科目" },
  { row: 30, label: "专项储备", note: "本系统无对应科目" },
  { row: 31, label: "盈余公积", match: only("所有者权益类", named("盈余公积")), side: "credit" },
  {
    row: 32, label: "未分配利润",
    match: only("所有者权益类", named("本年利润", "利润分配")), side: "credit",
    note: "= 利润分配 + 本年利润 + 未结转的损益（收入 − 支出；系统没有结转损益凭证，见设计文档 §4）",
  },
  { row: 33, label: "所有者权益（或股东权益）合计", sumOf: [25, 26, 27, 29, 30, 31, 32], minusRows: [28] },
  { row: 34, label: "负债和所有者权益总计", sumOf: [24, 33] },
];

/** 利润表（模板行次 1–23；「减：」开头的行在模板里也用正数填列，靠公式减）。 */
export const INCOME_STATEMENT: readonly StatementRow[] = [
  { row: 1, label: "一、营业收入", match: only("损益类", named("主营业务收入", "其他业务收入")), side: "credit" },
  {
    row: 2, label: "减：营业成本",
    match: anyOf(only("损益类", named("主营业务成本", "其他业务成本")), only("成本类", named(...PERIOD_COST_SUBJECT_NAMES))),
    note: "含当期费用性质的成本类科目（口径见设计文档 §8.1）",
  },
  { row: 3, label: "减：税金及附加", match: only("损益类", named("营业税金及附加")) },
  { row: 4, label: "减：销售费用", match: only("损益类", prefixed("销售")) },
  { row: 5, label: "减：管理费用", match: only("损益类", prefixed("管理"), named("其他管理费用")) },
  { row: 6, label: "减：研发费用", note: "本系统把「研发支出」按当期费用并入营业成本（口径见设计文档 §8.1）" },
  { row: 7, label: "减：财务费用", match: only("损益类", named("财务费用", "外账财务费", "银行手续费")) },
  { row: 8, label: "加：其他收益", note: "本系统无对应科目" },
  { row: 9, label: "加：投资收益（损失以“-”号填列）", match: only("损益类", named("投资收益")), side: "credit" },
  { row: 10, label: "加：公允价值变动收益（损失以“-”号填列）", note: "本系统无对应科目" },
  { row: 11, label: "减：信用减值损失（损失以“-”号填列）", note: "本系统无对应科目" },
  { row: 12, label: "减：资产减值损失（损失以“-”号填列）", note: "本系统无对应科目" },
  { row: 13, label: "加：资产处置收益（损失以“-”号填列）", note: "本系统无对应科目" },
  { row: 14, label: "二、营业利润（亏损以“-”号填列）", sumOf: [1, 8, 9, 10, 13], minusRows: [2, 3, 4, 5, 6, 7, 11, 12] },
  { row: 15, label: "加：营业外收入", match: only("损益类", named("营业外收入")), side: "credit" },
  { row: 16, label: "减：营业外支出", match: only("损益类", named("营业外支出")) },
  { row: 17, label: "三、利润总额（亏损总额以“-”号填列）", sumOf: [14, 15], minusRows: [16] },
  { row: 18, label: "减：所得税费用", match: only("损益类", named("所得税费用")) },
  { row: 19, label: "四、净利润（净亏损以“-”号填列）", sumOf: [17], minusRows: [18] },
  { row: 20, label: "五、其他综合收益的税后净额", note: "本系统无对应科目（本期恒为 0）" },
  { row: 21, label: "六、综合收益总额", sumOf: [19, 20] },
  { row: null, label: "七、每股收益：", section: true },
  { row: 22, label: "（一）基本每股收益", manual: true, note: "需要加权平均普通股股数，系统无此数据" },
  { row: 23, label: "（二）稀释每股收益", manual: true, note: "需要加权平均普通股股数，系统无此数据" },
];

/** 现金流量表（模板行次 1–35）。 */
export const CASH_FLOW_STATEMENT: readonly StatementRow[] = [
  { row: null, label: "一、经营活动产生的现金流量：", section: true },
  {
    row: 1, label: "销售商品、提供劳务收到的现金", flow: "in",
    match: anyOf(
      only("损益类", named("主营业务收入", "其他业务收入")),
      only("资产类", named("应收票据", "应收账款")),
      only("负债类", named("预收账款", "应交税费-销项税")),
    ),
  },
  { row: 2, label: "收到的税费返还", flow: "in", match: anyOf(only("负债类", named("应交税费")), only("损益类", named("营业外收入"))), note: "退税口径待财务确认（设计文档 §8.3）" },
  {
    row: 3, label: "收到其他与经营活动有关的现金", flow: "in",
    match: anyOf(
      only("资产类", named("应收股利", "应收利息"), prefixed("其他应收款")),
      only("负债类", named("其他应付款", "应付利息", "应付利润")),
    ),
  },
  { row: 4, label: "经营活动现金流入小计", sumOf: [1, 2, 3] },
  {
    row: 5, label: "购买商品、接受劳务支付的现金", flow: "out",
    match: anyOf(
      only("资产类", named(...INVENTORY_ASSET_SUBJECT_NAMES, "预付账款")),
      only("负债类", named("应付账款", "应付票据")),
      only("损益类", named("主营业务成本", "其他业务成本")),
      only("成本类", named("加工费", "货拉拉 物流费", "顺丰快递")),
      only("负债类", named("应交税费-进项税", "应交税费-进项税--祥恩线业")),
    ),
  },
  {
    row: 6, label: "支付给职工以及为职工支付的现金", flow: "out",
    match: anyOf(
      only("负债类", named("应付职工薪酬")),
      only("成本类", named("工资支付", "临时工资", "基本生产成本", "生产成本", "辅助生产成本", "劳务成本")),
    ),
  },
  {
    row: 7, label: "支付的各项税费", flow: "out",
    match: anyOf(only("负债类", named("应交税费")), only("损益类", named("营业税金及附加", "所得税费用"))),
  },
  {
    row: 8, label: "支付其他与经营活动有关的现金", flow: "out",
    match: anyOf(
      only("损益类", prefixed("销售"), prefixed("管理"), named("其他管理费用", "财务费用", "外账财务费", "银行手续费", "营业外支出")),
      only("成本类", named("水电费", "房租费", "生产用品", "机台维修费", "印刷费", "研发支出", "制造费用", "工程施工", "机械作业")),
    ),
  },
  { row: 9, label: "经营活动现金流出小计", sumOf: [5, 6, 7, 8] },
  { row: 10, label: "经营活动产生的现金流量净额", sumOf: [4], minusRows: [9] },
  { row: null, label: "二、投资活动产生的现金流量：", section: true },
  { row: 11, label: "收回投资收到的现金", flow: "in", note: "本系统无对应科目（长期资产不产生凭证，见设计文档 §2）" },
  { row: 12, label: "取得投资收益收到的现金", flow: "in", match: only("损益类", named("投资收益")) },
  { row: 13, label: "处置固定资产、无形资产和其他长期资产收回的现金净额", flow: "in", match: only("资产类", named("固定资产清理")) },
  { row: 14, label: "处置子公司及其他营业单位收到的现金净额", flow: "in", note: "本系统无对应科目" },
  { row: 15, label: "收到其他与投资活动有关的现金", flow: "in", note: "本系统无对应科目" },
  { row: 16, label: "投资活动现金流入小计", sumOf: [11, 12, 13, 14, 15] },
  { row: 17, label: "购建固定资产、无形资产和其他长期资产支付的现金", flow: "out", match: only("资产类", named("固定资产", "累计折旧", "在建工程", "工程物资", "无形资产", "累计摊销", "长期待摊费用")) },
  { row: 18, label: "投资支付的现金", flow: "out", match: only("资产类", named("短期投资", "长期股权投资", "长期债券投资")) },
  { row: 19, label: "取得子公司及其他营业单位支付的现金净额", flow: "out", note: "本系统无对应科目" },
  { row: 20, label: "支付其他与投资活动有关的现金", flow: "out", note: "本系统无对应科目" },
  { row: 21, label: "投资活动现金流出小计", sumOf: [17, 18, 19, 20] },
  { row: 22, label: "投资活动产生的现金流量净额", sumOf: [16], minusRows: [21] },
  { row: null, label: "三、筹资活动产生的现金流量：", section: true },
  { row: 23, label: "吸收投资收到的现金", flow: "in", match: only("所有者权益类", named("实收资本", "资本公积")) },
  { row: 24, label: "取得借款收到的现金", flow: "in", match: only("负债类", named("短期借款", "长期借款")) },
  { row: 25, label: "收到其他与筹资活动有关的现金", flow: "in", note: "本系统无对应科目" },
  { row: 26, label: "筹资活动现金流入小计", sumOf: [23, 24, 25] },
  { row: 27, label: "偿还债务支付的现金", flow: "out", match: only("负债类", named("短期借款", "长期借款", "长期应付款")) },
  { row: 28, label: "分配股利、利润或偿付利息支付的现金", flow: "out", match: only("负债类", named("应付利息", "应付利润")) },
  { row: 29, label: "支付其他与筹资活动有关的现金", flow: "out", note: "本系统无对应科目" },
  { row: 30, label: "筹资活动现金流出小计", sumOf: [27, 28, 29] },
  { row: 31, label: "筹资活动产生的现金流量净额", sumOf: [26], minusRows: [30] },
  { row: 32, label: "四、汇率变动对现金及现金等价物的影响", note: "外币资金按「期初汇率 / 期末汇率」分别折算后的差额（设计文档 §8.2）；本币或无外币时为 0" },
  { row: 33, label: "五、现金及现金等价物净增加额", sumOf: [10, 22, 31, 32] },
  { row: 34, label: "加：期初现金及现金等价物余额", note: "来自银行账户档案的期初余额 + 上年累计" },
  { row: 35, label: "六、期末现金及现金等价物余额", sumOf: [33, 34] },
];

/** 三张表各自的行定义（键与导出 / 预览的路由子路径一致）。 */
export const STATEMENT_ROWS: Record<string, readonly StatementRow[]> = {
  "balance-sheet": [...BALANCE_SHEET_ASSETS, ...BALANCE_SHEET_EQUITIES],
  "income-statement": INCOME_STATEMENT,
  "cash-flow-statement": CASH_FLOW_STATEMENT,
};

export type StatementId = keyof typeof STATEMENT_ROWS;

/** 四个认领域与它们各自的行定义（资产负债表左右两侧行次各自从 1 开始，分开查映射）。 */
export const STATEMENT_SCOPE_ROWS: readonly ScopeClaimSource[] = [
  { scope: "balance-sheet-assets", rows: BALANCE_SHEET_ASSETS },
  { scope: "balance-sheet-equities", rows: BALANCE_SHEET_EQUITIES },
  { scope: "income-statement", rows: INCOME_STATEMENT },
  { scope: "cash-flow-statement", rows: CASH_FLOW_STATEMENT },
];

/** 按 `named()/prefixed()` 规则算出初始映射（迁移 SQL 生成器与守卫测试共用）。 */
export function initialStatementRowClaimsOf(seeds: readonly { category: string; name: string }[] = ACCOUNTING_SUBJECT_SEEDS) {
  return initialStatementRowClaims(STATEMENT_SCOPE_ROWS, seeds);
}

/** 表尾要写的口径与缺口（行定义上带 `note` 的行）。 */
export function statementNotes(rows: readonly StatementRow[]): string[] {
  return rows.filter((row) => row.note).map((row) => `${row.row === null ? row.label : `行次 ${row.row} ${row.label}`}：${row.note}`);
}

export type CoverageReport = {
  /** 科目表里有、但没有任何一行认领的科目。 */
  unclaimed: string[];
  /** 同一张表（现金流分流入/流出两套）里被两行同时认领的科目。 */
  doubleClaimed: string[];
  /** 声明了 `match` 却一个科目都没匹配到的行。 */
  emptyRows: string[];
};

/** 映射表的覆盖度检查（守卫测试与运行期告警共用）。 */
export function checkStatementCoverage(
  seeds: readonly { category: string; name: string }[] = ACCOUNTING_SUBJECT_SEEDS,
  statements: Record<string, readonly StatementRow[]> = STATEMENT_ROWS,
): CoverageReport {
  const names = Object.keys(statements);
  const claims = new Map<string, string[]>();
  const matched = new Set<string>();

  for (const statement of names) {
    for (const row of statements[statement]) {
      if (!row.match || row.row === null) continue;
      const flow = row.flow ?? "";
      for (const seed of seeds) {
        if (!row.match(seed.category, seed.name)) continue;
        const key = `${statement}|${flow}|${accountingSubjectKey(seed.category, seed.name)}`;
        claims.set(key, [...(claims.get(key) ?? []), String(row.row)]);
        matched.add(`${statement}|${flow}|${row.row}`);
      }
    }
  }

  const unclaimed = seeds
    .map((seed) => accountingSubjectKey(seed.category, seed.name))
    .filter((subjectKey) => !names.some((statement) => (claims.get(`${statement}||${subjectKey}`) ?? []).length > 0));
  const doubleClaimed = [...claims.entries()]
    .filter(([, rows]) => rows.length > 1)
    .map(([key, rows]) => `${key} → 行次 ${rows.join("、")}`)
    .sort();
  const emptyRows = names.flatMap((statement) => statements[statement]
    .filter((row) => row.match && row.row !== null && !matched.has(`${statement}|${row.flow ?? ""}|${row.row}`))
    .map((row) => `${statement}|${row.flow ?? ""}|行次 ${row.row} ${row.label}`));

  return { unclaimed, doubleClaimed, emptyRows };
}
