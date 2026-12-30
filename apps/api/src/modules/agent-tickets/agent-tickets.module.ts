import { Module } from "@nestjs/common";
import { AttachmentsModule } from "../../platform/attachments/attachments.module";
import { AuditModule } from "../../platform/audit/audit.module";
import { WorkerAuthGuard } from "./worker-auth.guard";
import { WorkerController } from "./worker.controller";
import { TicketsController } from "./tickets.controller";
import { NotificationsController } from "./notifications.controller";
import { TicketsService } from "./tickets.service";
import { TicketCommandsService } from "./ticket-commands.service";
import { TICKET_CLOCK, TicketProjectionService } from "./ticket-projection.service";
import { TicketEventsService } from "./ticket-events.service";
import { TicketNotificationsService } from "./ticket-notifications.service";
import { TicketAutoCompleteService } from "./ticket-auto-complete.service";
import { TicketIntakeReadService } from "./ticket-intake-read.service";

@Module({
  imports: [AuditModule, AttachmentsModule],
  controllers: [WorkerController, TicketsController, NotificationsController],
  providers: [
    { provide: TICKET_CLOCK, useValue: () => new Date() },
    WorkerAuthGuard,
    TicketEventsService,
    TicketNotificationsService,
    TicketCommandsService,
    TicketProjectionService,
    TicketAutoCompleteService,
    TicketsService,
    TicketIntakeReadService,
  ],
  exports: [
    TICKET_CLOCK,
    TicketEventsService,
    TicketNotificationsService,
    TicketCommandsService,
    TicketProjectionService,
    TicketAutoCompleteService,
    TicketsService,
    TicketIntakeReadService,
  ],
})
export class AgentTicketsModule {}
