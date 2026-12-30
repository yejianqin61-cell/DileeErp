import { Module } from "@nestjs/common";
import { WorkerAuthGuard } from "./worker-auth.guard";
import { WorkerController } from "./worker.controller";
import { TicketCommandsService } from "./ticket-commands.service";
import { TICKET_CLOCK, TicketProjectionService } from "./ticket-projection.service";

@Module({
  controllers: [WorkerController],
  providers: [
    { provide: TICKET_CLOCK, useValue: () => new Date() },
    WorkerAuthGuard,
    TicketCommandsService,
    TicketProjectionService,
  ],
  exports: [TICKET_CLOCK, TicketCommandsService, TicketProjectionService],
})
export class AgentTicketsModule {}
