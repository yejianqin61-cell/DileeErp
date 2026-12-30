import { Module } from "@nestjs/common";
import { AttachmentsModule } from "../../platform/attachments/attachments.module";
import { AuditModule } from "../../platform/audit/audit.module";
import { WorkerAuthGuard } from "./worker-auth.guard";
import { WorkerController } from "./worker.controller";
import { TicketsController } from "./tickets.controller";
import { TicketsService } from "./tickets.service";
import { TicketCommandsService } from "./ticket-commands.service";
import { TICKET_CLOCK, TicketProjectionService } from "./ticket-projection.service";

@Module({
  imports: [AuditModule, AttachmentsModule],
  controllers: [WorkerController, TicketsController],
  providers: [
    { provide: TICKET_CLOCK, useValue: () => new Date() },
    WorkerAuthGuard,
    TicketCommandsService,
    TicketProjectionService,
    TicketsService,
  ],
  exports: [TICKET_CLOCK, TicketCommandsService, TicketProjectionService, TicketsService],
})
export class AgentTicketsModule {}
