import { Controller, Get, Query, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import { PrismaService } from "../database/prisma.service";
import { AuthenticationGuard } from "../authorization/authentication.guard";
import { ModulePermissionGuard } from "../authorization/module-permission.guard";
import { RequireModules } from "../authorization/require-modules.decorator";
import { RequireAnyModules } from "../authorization/require-any-modules.decorator";
import { InventoryService } from "./inventory.service";
import { RawMaterialStockReportExportService } from "./raw-material-stock-report-export.service";
import { RawMaterialStockReportService } from "./raw-material-stock-report.service";
import { RawMaterialInboundReportExportService } from "./raw-material-inbound-report-export.service";
import { RawMaterialInboundReportService } from "./raw-material-inbound-report.service";
import type { RawMaterialInboundReportFilter } from "@dilee/shared";

@Controller("inventory")
@UseGuards(AuthenticationGuard, ModulePermissionGuard)
@RequireAnyModules("warehouse", "procurement")
export class InventoryController {
  constructor(
    private readonly inventory: InventoryService,
    private readonly prisma: PrismaService,
    private readonly stockReport: RawMaterialStockReportService,
    private readonly stockReportExports: RawMaterialStockReportExportService,
    private readonly inboundReport: RawMaterialInboundReportService,
    private readonly inboundReportExports: RawMaterialInboundReportExportService,
  ) {}
  @Get("balances") async balances(@Query("category") category?: "finished_goods" | "defective_goods", @Query("order_no") orderNo?: string, @Query("production_order_id") productionOrderId?: string, @Query("unit_id") unitId?: string) { return { data: await this.inventory.finishedGoodsBalances({ category, orderNo, productionOrderId, unitId }), meta: {} }; }
  /**
   * 原料库存余额。
   *
   * 默认按「物料 + 单位」聚合（向下兼容，响应绝不出现 supplier_* 字段）；
   * 带上 `group_by=supplier` 时，按「物料 + 单位 + 供应商」拆分，返回 supplier_id /
   * supplier_code / supplier_name 三个字段，供前端领料时按供应商展示档位结存。
   */
  @Get("raw-material-balances") async rawMaterialBalances(@Query("material_ids") materialIds?: string, @Query("group_by") groupBy?: string) {
    const ids = (materialIds ?? "").split(",").filter(Boolean);
    if (groupBy === "supplier") {
      const buckets = await Promise.all(ids.length === 0 ? [] : ids.map(async (materialId) => {
        // 每个 material 取其 default 单位上的桶；前端若需更细粒度可再按 unit 过滤。
        const material = await this.inventory.defaultUnitOf(this.prisma, materialId);
        if (!material) return [];
        return this.inventory.rawMaterialSupplierBuckets(this.prisma, materialId, material.unit_id);
      }));
      const data = buckets.flat().map((row) => ({ ...row, quantity: row.quantity.toString() }));
      return { data, meta: {} };
    }
    return { data: await this.inventory.rawMaterialBalances(ids), meta: {} };
  }
  /** 物料库存情况明细表：只读实时库存，筛选口径与页面搜索一致。 */
  @Get("raw-material-stock-report") async rawMaterialStockReport(@Query("keyword") keyword?: string, @Query("order_no") orderNo?: string) {
    return this.stockReport.report({ keyword, order_no: orderNo });
  }
  @Get("raw-material-stock-report/export.xlsx") async exportRawMaterialStockReport(@Query("keyword") keyword: string | undefined, @Query("order_no") orderNo: string | undefined, @Res() response: Response) {
    const result = await this.stockReportExports.exportWorkbook({ keyword, order_no: orderNo });
    response.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    response.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(result.fileName)}`);
    response.setHeader("Cache-Control", "no-store");
    return response.send(result.buffer);
  }
  /** 原料入库单明细表：只读实时取数，逐笔入库分行不汇总，筛选口径与导出共用。 */
  @Get("raw-material-inbound-report") async rawMaterialInboundReport(@Query() query: RawMaterialInboundReportFilter) {
    return this.inboundReport.report(query);
  }
  @Get("raw-material-inbound-report/export.xlsx") async exportRawMaterialInboundReport(@Query() query: RawMaterialInboundReportFilter, @Res() response: Response) {
    const result = await this.inboundReportExports.exportWorkbook(query);
    response.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    response.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(result.fileName)}`);
    response.setHeader("Cache-Control", "no-store");
    return response.send(result.buffer);
  }
  @Get("order-summary") async orderSummary(@Query("order_no") orderNo?: string) { if (!orderNo) return { data: [], meta: {} }; return { data: await this.inventory.finishedGoodsOrderSummary(orderNo), meta: {} }; }
}
