import { Body, Controller, Get, HttpCode, Post, Query, UseGuards } from "@nestjs/common";
import { Type } from "class-transformer";
import { ArrayMaxSize, IsArray, IsInt, IsOptional, IsString, IsUUID, Max, Min } from "class-validator";
import { CurrentUser } from "../../platform/audit/current-user.decorator";
import type { CurrentUser as CurrentUserType } from "../../platform/auth/auth.service";
import { AuthenticationGuard } from "../../platform/authorization/authentication.guard";
import { TicketNotificationsService } from "./ticket-notifications.service";

class ListNotificationsQueryDto {
  @IsOptional()
  @IsString()
  unread?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

class ReadNotificationsDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID("all", { each: true })
  ids?: string[];

  @IsOptional()
  @IsUUID()
  ticket_id?: string;
}

@Controller("notifications")
@UseGuards(AuthenticationGuard)
export class NotificationsController {
  constructor(private readonly notifications: TicketNotificationsService) {}

  @Get()
  async list(@CurrentUser() user: CurrentUserType, @Query() query: ListNotificationsQueryDto) {
    return this.notifications.list(user, query);
  }

  @Post("read")
  @HttpCode(200)
  async markRead(@CurrentUser() user: CurrentUserType, @Body() dto: ReadNotificationsDto) {
    return this.notifications.markRead(user, dto);
  }
}
