import { Body, Controller, HttpCode, Param, ParseUUIDPipe, Post, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import { WorkerAuthGuard } from "./worker-auth.guard";
import { TicketCommandsService } from "./ticket-commands.service";
import { TicketProjectionService } from "./ticket-projection.service";
import {
  AckCommandDto,
  ClaimCommandDto,
  HeartbeatDto,
  ImportTicketsDto,
  WorkerEventsDto,
} from "./worker.dto";

@Controller("internal/ticket-worker")
@UseGuards(WorkerAuthGuard)
export class WorkerController {
  constructor(
    private readonly commands: TicketCommandsService,
    private readonly projection: TicketProjectionService,
  ) {}

  @Post("claim")
  @HttpCode(200)
  async claim(
    @Body() dto: ClaimCommandDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const controller = new AbortController();
    const onClose = () => {
      if (!response.writableEnded) {
        controller.abort();
      }
    };
    response.once("close", onClose);
    try {
      return await this.commands.claim(dto, controller.signal);
    } finally {
      response.off("close", onClose);
    }
  }

  @Post("commands/:command_id/ack")
  @HttpCode(200)
  async ack(
    @Param("command_id", new ParseUUIDPipe()) commandId: string,
    @Body() dto: AckCommandDto,
  ) {
    return this.commands.ack(commandId, dto);
  }

  @Post("events")
  @HttpCode(200)
  async events(@Body() dto: WorkerEventsDto) {
    return this.projection.ingestEvents(dto.events);
  }

  @Post("heartbeat")
  @HttpCode(200)
  async heartbeat(@Body() dto: HeartbeatDto) {
    return this.projection.recordHeartbeat(dto);
  }

  @Post("import")
  @HttpCode(200)
  async importTickets(@Body() dto: ImportTicketsDto) {
    return this.projection.importTickets(dto.tickets);
  }
}
