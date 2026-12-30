import { Module } from "@nestjs/common";
import { HealthController } from "./health.controller";
import { ConfigModule } from "@nestjs/config";
import { DatabaseModule } from "./platform/database/database.module";
import { InventoryModule } from "./platform/inventory/inventory.module";
import { AuthModule } from "./platform/auth/auth.module";
import { AuthorizationModule } from "./platform/authorization/authorization.module";
import { AuditModule } from "./platform/audit/audit.module";
import { DictionariesModule } from "./platform/dictionaries/dictionaries.module";
import { CurrencyModule } from "./platform/currency/currency.module";
import { StateMachineModule } from "./platform/state-machine/state-machine.module";
import { AttachmentsModule } from "./platform/attachments/attachments.module";
import { validateEnvironment } from "./platform/config/validate-environment";
import { SalesModule } from "./modules/sales/sales.module";
import { FormsModule } from "./platform/forms/forms.module";
import { ProcurementModule } from "./modules/procurement/procurement.module";
import { ProductionModule } from "./modules/production/production.module";
import { FinanceModule } from "./modules/finance/finance.module";
import { HrModule } from "./modules/hr/hr.module";
import { OrderWorkbenchModule } from "./modules/order-workbench/order-workbench.module";
import { ReorderModule } from "./modules/reorder/reorder.module";
import { ReportsModule } from "./modules/reports/reports.module";
import { AlertsModule } from "./modules/alerts/alerts.module";
import { TaskRemindersModule } from "./modules/task-reminders/task-reminders.module";
import { BusinessQueryAgentModule } from "./modules/business-query-agent/business-query-agent.module";
import { AgentTicketsModule } from "./modules/agent-tickets/agent-tickets.module";

@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true, validate: validateEnvironment }), DatabaseModule, InventoryModule, AuthModule, AuthorizationModule, AuditModule, DictionariesModule, CurrencyModule, StateMachineModule, AttachmentsModule, FormsModule, ProcurementModule, ProductionModule, SalesModule, FinanceModule, HrModule, OrderWorkbenchModule, ReorderModule, ReportsModule, AlertsModule, TaskRemindersModule, BusinessQueryAgentModule, AgentTicketsModule],
  controllers: [HealthController],
})
export class AppModule {}
