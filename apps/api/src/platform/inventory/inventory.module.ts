import { Global, Module } from "@nestjs/common";
import { InventoryService } from "./inventory.service";
import { InventoryController } from "./inventory.controller";
import { RawMaterialStockReportExportService } from "./raw-material-stock-report-export.service";
import { RawMaterialStockReportService } from "./raw-material-stock-report.service";

@Global()
@Module({ controllers: [InventoryController], providers: [InventoryService, RawMaterialStockReportService, RawMaterialStockReportExportService], exports: [InventoryService] })
export class InventoryModule {}
