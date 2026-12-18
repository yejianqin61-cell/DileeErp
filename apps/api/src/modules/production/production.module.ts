import { Module } from "@nestjs/common";
import { AuditModule } from "../../platform/audit/audit.module";
import { ProductionMasterDataController } from "./production-master-data.controller";
import { ProductionMeasurementsController } from "./production-measurements.controller";
import { ProductionMasterDataService } from "./production-master-data.service";
import { ProductionMeasurementsService } from "./production-measurements.service";
import { ProductionOrdersController } from "./production-orders.controller";
import { ProductionOrdersService } from "./production-orders.service";
import { RawMaterialMovementsController } from "./raw-material-movements.controller";
import { RawMaterialMovementsService } from "./raw-material-movements.service";
import { OperationDailyReportsController } from "./operation-daily-reports.controller";
import { OperationDailyReportsService } from "./operation-daily-reports.service";
import { EmployeeDailyReportsController } from "./employee-daily-reports.controller";
import { EmployeeDailyReportsService } from "./employee-daily-reports.service";
import { ProductionDailyAlertsController } from "./production-daily-alerts.controller";
import { ProductionDailyAlertsService } from "./production-daily-alerts.service";
import { OutsourceLogisticsController } from "./outsource-logistics.controller";
import { OutsourceLogisticsService } from "./outsource-logistics.service";
import { ProductionProgressController } from "./production-progress.controller";
import { ProductionProgressService } from "./production-progress.service";
import { FinishedGoodsQcController } from "./finished-goods-qc.controller";
import { FinishedGoodsQcService } from "./finished-goods-qc.service";
import { FinishedGoodsInboundNoticesController, WarehouseFinishedGoodsInboundNoticeController } from "./finished-goods-inbound-notices.controller";
import { FinishedGoodsInboundNoticesService } from "./finished-goods-inbound-notices.service";
import { FinishedGoodsOutboundController } from "../warehouse/finished-goods-outbound.controller";
import { FinishedGoodsOutboundService } from "../warehouse/finished-goods-outbound.service";
import { FinishedGoodsOutboundExportService } from "../warehouse/finished-goods-outbound-export.service";
import { FinishedGoodsInventoryController } from "../warehouse/finished-goods-inventory.controller";
import { FinishedGoodsInventoryService } from "../warehouse/finished-goods-inventory.service";
import { FinishedGoodsStorageReportService } from "../warehouse/finished-goods-storage-report.service";
import { FinishedGoodsStorageExportService } from "../warehouse/finished-goods-storage-export.service";
// 仓库模块没有自己的 module 文件（历史原因），仓库侧控制器统一挂在这里。
import { StocktakeController } from "../warehouse/stocktake.controller";
import { StocktakeService } from "../warehouse/stocktake.service";
import { WarehouseTransferController } from "../warehouse/warehouse-transfer.controller";
import { WarehouseTransferService } from "../warehouse/warehouse-transfer.service";
import { ProductionPayrollExportController } from "./production-payroll-export.controller";
import { ProductionPayrollExportService } from "./production-payroll-export.service";
import { MaterialSlipExportController } from "./material-slip-export.controller";
import { MaterialSlipExportService } from "./material-slip-export.service";
import { MaterialIssueOrderDetailController } from "./material-issue-order-detail.controller";
import { MaterialIssueOrderDetailService } from "./material-issue-order-detail.service";
import { MaterialIssueOrderDetailExportService } from "./material-issue-order-detail-export.service";

@Module({ imports: [AuditModule], controllers: [ProductionMasterDataController, ProductionMeasurementsController, ProductionOrdersController, RawMaterialMovementsController, OperationDailyReportsController, EmployeeDailyReportsController, ProductionDailyAlertsController, OutsourceLogisticsController, ProductionProgressController, FinishedGoodsQcController, FinishedGoodsInboundNoticesController, WarehouseFinishedGoodsInboundNoticeController, FinishedGoodsInventoryController, FinishedGoodsOutboundController, StocktakeController, WarehouseTransferController, ProductionPayrollExportController, MaterialSlipExportController, MaterialIssueOrderDetailController], providers: [ProductionMasterDataService, ProductionMeasurementsService, ProductionOrdersService, RawMaterialMovementsService, OperationDailyReportsService, EmployeeDailyReportsService, ProductionDailyAlertsService, OutsourceLogisticsService, ProductionProgressService, FinishedGoodsQcService, FinishedGoodsInboundNoticesService, FinishedGoodsInventoryService, FinishedGoodsStorageReportService, FinishedGoodsStorageExportService, FinishedGoodsOutboundService, FinishedGoodsOutboundExportService, StocktakeService, WarehouseTransferService, ProductionPayrollExportService, MaterialSlipExportService, MaterialIssueOrderDetailService, MaterialIssueOrderDetailExportService], exports: [ProductionMasterDataService, ProductionMeasurementsService, ProductionOrdersService, RawMaterialMovementsService, OperationDailyReportsService, EmployeeDailyReportsService, ProductionDailyAlertsService, OutsourceLogisticsService, ProductionProgressService, FinishedGoodsQcService, FinishedGoodsInboundNoticesService, FinishedGoodsInventoryService, FinishedGoodsStorageReportService, FinishedGoodsStorageExportService, FinishedGoodsOutboundService, FinishedGoodsOutboundExportService, MaterialSlipExportService, MaterialIssueOrderDetailService, MaterialIssueOrderDetailExportService] })
export class ProductionModule {}
