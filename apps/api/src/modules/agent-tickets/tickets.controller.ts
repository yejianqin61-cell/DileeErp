import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, Req, Res, UseGuards } from "@nestjs/common";
import type { Request, Response } from "express";
import { CurrentUser } from "../../platform/audit/current-user.decorator";
import type { CurrentUser as CurrentUserType } from "../../platform/auth/auth.service";
import { AuthenticationGuard } from "../../platform/authorization/authentication.guard";
import { TicketEventsService } from "./ticket-events.service";
import {
  AcceptTicketDto,
  AppendMessageDto,
  CreateTicketDto,
  CreateTicketFromDraftDto,
  EditTicketDto,
  ListTicketsQueryDto,
  TicketActionDto,
} from "./tickets.dto";
import { TicketsService } from "./tickets.service";

@Controller("business-query/tickets")
@UseGuards(AuthenticationGuard)
export class TicketsController {
  constructor(
    private readonly tickets: TicketsService,
    private readonly events: TicketEventsService,
  ) {}

  @Post()
  async create(@CurrentUser() user: CurrentUserType, @Body() dto: CreateTicketDto) {
    return this.tickets.createTicket(user, dto);
  }

  @Get()
  async list(@CurrentUser() user: CurrentUserType, @Query() query: ListTicketsQueryDto) {
    return this.tickets.listTickets(user, query);
  }

  @Get("summary")
  async summary(@CurrentUser() user: CurrentUserType) {
    return this.tickets.getSummary(user);
  }

  @Get("events")
  async subscribeEvents(
    @CurrentUser() user: CurrentUserType,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    await this.events.subscribe(response, user.id, request.headers["last-event-id"]);
  }

  @Post("from-draft")
  async createFromDraft(@CurrentUser() user: CurrentUserType, @Body() dto: CreateTicketFromDraftDto) {
    return this.tickets.createTicketFromDraft(user, dto);
  }

  @Get(":id")
  async detail(@CurrentUser() user: CurrentUserType, @Param("id", new ParseUUIDPipe()) id: string) {
    return this.tickets.getTicket(user, id);
  }

  @Patch(":id")
  async edit(
    @CurrentUser() user: CurrentUserType,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body() dto: EditTicketDto,
  ) {
    return this.tickets.editTicket(user, id, dto);
  }

  @Post(":id/messages")
  async appendMessage(
    @CurrentUser() user: CurrentUserType,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body() dto: AppendMessageDto,
  ) {
    return this.tickets.appendMessage(user, id, dto);
  }

  @Post(":id/actions")
  @HttpCode(200)
  async action(
    @CurrentUser() user: CurrentUserType,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body() dto: TicketActionDto,
  ) {
    return this.tickets.performAction(user, id, dto);
  }

  @Get(":id/commands/:commandId")
  async command(
    @CurrentUser() user: CurrentUserType,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Param("commandId", new ParseUUIDPipe()) commandId: string,
  ) {
    return { data: await this.tickets.getCommand(user, id, commandId), meta: {} };
  }

  @Post(":id/acceptance")
  @HttpCode(200)
  async acceptance(
    @CurrentUser() user: CurrentUserType,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body() dto: AcceptTicketDto,
  ) {
    return this.tickets.acceptTicket(user, id, dto);
  }

  @Get(":id/attachments/:attachmentId")
  async downloadAttachment(
    @CurrentUser() user: CurrentUserType,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Param("attachmentId", new ParseUUIDPipe()) attachmentId: string,
    @Res() response: Response,
  ) {
    const { attachment, buffer } = await this.tickets.downloadAttachment(user, id, attachmentId);
    response.setHeader("content-type", attachment.mimeType);
    response.setHeader("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(attachment.fileName)}`);
    response.send(buffer);
  }
}
