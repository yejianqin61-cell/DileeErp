import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../platform/database/prisma.service";
import { BomMaterialCostService } from "./finance-report-cost.service";
import { OverheadAllocationService } from "./overhead-allocation.service";
import type { FinanceReportFilter } from "./finance-report.types";
import type {
  CashFlowDetailSource,
  CashFlowSummaryAmount,
  CostAccountingSource,
  PurchaseReconciliationDetailSource,
  SalesGrossProfitSource,
  SalesReconciliationDetailSource,
  SalesReconciliationSummarySource,
} from "./finance-report.tables";
import type { ForexReceiptRow } from "./finance-report-forex.tables";
import {
  queryPurchaseReconciliationDetail,
  querySalesReconciliationDetail,
  querySalesReconciliationSummary,
} from "./finance-report-reconciliation.helper";
import { queryCostAccounting, querySalesGrossProfit } from "./finance-report-profit-cost.helper";
import { queryCashFlowDetail, queryCashFlowSummary, queryForexReceipts } from "./finance-report-forex-cashflow.helper";

/** 单次导出行数上限。超出必须报错，不能静默截断（否则用户以为导出是全量）。 */
export const MAX_REPORT_ROWS = 20000;

/**
 * 「已出货」判据（与 `reorder.domain.ts` 的 `SHIPPED_OUTBOUND_STATUSES` 同值，
 * 由 `finance-report-shipped-scope.test.cjs` 源码守卫双端比对钉住）：
 *   ① 成品出库单 `finished_goods_outbounds` 状态 ∈ posted/shipped/signed；
 *   ② 外加工直装柜 `outsource_direct_shipments` 状态 = dispatched。
 */
export const SHIPPED_OUTBOUND_STATUSES = ["posted", "shipped", "signed"] as const;
export const DISPATCHED_DIRECT_SHIPMENT_STATUSES = ["dispatched"] as const;

const SHIPPED_STATUSES_CONFIG = {
  shippedOutboundStatuses: SHIPPED_OUTBOUND_STATUSES,
  dispatchedDirectShipmentStatuses: DISPATCHED_DIRECT_SHIPMENT_STATUSES,
} as const;

@Injectable()
export class FinanceReportQueryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cost: BomMaterialCostService,
    /** 月度管理费分摊登记（核算表专用输入，保留在末位参数）。 */
    private readonly overhead: OverheadAllocationService,
  ) {}

  /** 币种代码 → 中文标签（不过滤 `isActive`，历史已停用币种仍需显示中文）。 */
  async currencyLabels(): Promise<Map<string, string>> {
    const items = await this.prisma.dictionaryItem.findMany({
      where: { deletedAt: null, type: { key: "currency", deletedAt: null } },
      select: { key: true, label: true },
    });
    return new Map(items.map((item) => [item.key, item.label]));
  }

  /** 销售对账明细表取数（主表 = 应收来源，一条 = 一次成品出库过账）。 */
  async salesReconciliationDetail(filter: FinanceReportFilter): Promise<SalesReconciliationDetailSource[]> {
    return querySalesReconciliationDetail(this.prisma, filter, MAX_REPORT_ROWS);
  }

  /** 采购对账明细表取数（主表 = 应付条目，含采购应付、外加工应付与其他应付）。 */
  async purchaseReconciliationDetail(
    filter: FinanceReportFilter,
  ): Promise<{ rows: PurchaseReconciliationDetailSource[]; purchaseRowCount: number; otherRowCount: number }> {
    return queryPurchaseReconciliationDetail(this.prisma, filter, MAX_REPORT_ROWS);
  }

  /** 销售对账汇总表取数：按销售单汇总。 */
  async salesReconciliationSummary(filter: FinanceReportFilter): Promise<SalesReconciliationSummarySource[]> {
    return querySalesReconciliationSummary(this.prisma, filter, MAX_REPORT_ROWS);
  }

  /** 销售利润报表(毛利)取数：一个已出货销售单一行，成本 = BOM 原料成本。 */
  async salesGrossProfit(
    filter: FinanceReportFilter,
  ): Promise<{ rows: SalesGrossProfitSource[]; footnotes: string[] }> {
    return querySalesGrossProfit(
      { prisma: this.prisma, cost: this.cost },
      filter,
      SHIPPED_STATUSES_CONFIG,
      MAX_REPORT_ROWS,
    );
  }

  /** 核算表取数：一个已出货销售单一行，费用 = 原材料（BOM）+ 计件人工（日报）+ 月度管理费分摊。 */
  async costAccounting(
    filter: FinanceReportFilter,
  ): Promise<{ rows: CostAccountingSource[]; footnotes: string[] }> {
    return queryCostAccounting(
      { prisma: this.prisma, cost: this.cost, overhead: this.overhead },
      filter,
      SHIPPED_STATUSES_CONFIG,
      MAX_REPORT_ROWS,
    );
  }

  /** 外汇一览表取数：一行 = 一次成品出库，列的是本次出库应收与归属到它的收款。 */
  async forexReceipts(filter: FinanceReportFilter): Promise<{ rows: ForexReceiptRow[]; footnotes: string[] }> {
    return queryForexReceipts(this.prisma, filter, MAX_REPORT_ROWS);
  }

  /** 收支明细表取数（一行一条流水，`status = posted` 才计入）。 */
  async cashFlowDetail(filter: FinanceReportFilter): Promise<CashFlowDetailSource[]> {
    return queryCashFlowDetail(this.prisma, filter, MAX_REPORT_ROWS);
  }

  /** 收支汇总表取数：按业务科目（分类 × 科目 × 币种）聚合。 */
  async cashFlowSummary(filter: FinanceReportFilter): Promise<{
    items: Array<{ id: string; category: string; name: string }>;
    amounts: CashFlowSummaryAmount[];
    currencies: string[];
  }> {
    return queryCashFlowSummary(this.prisma, filter);
  }
}
