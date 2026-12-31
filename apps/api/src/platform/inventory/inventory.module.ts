import { Global, Module } from "@nestjs/common";
import { InventoryService } from "./inventory.service";
import { InventoryController } from "./inventory.controller";
import { RawMaterialStockReportExportService } from "./raw-material-stock-report-export.service";
import { RawMaterialStockReportService } from "./raw-material-stock-report.service";
import { RawMaterialInboundReportExportService } from "./raw-material-inbound-report-export.service";
import { RawMaterialInboundReportService } from "./raw-material-inbound-report.service";

@Global()
@Module({ controllers: [InventoryController], providers: [InventoryService, RawMaterialStockReportService, RawMaterialStockReportExportService, RawMaterialInboundReportService, RawMaterialInboundReportExportService], exports: [InventoryService] })
export class InventoryModule {}
