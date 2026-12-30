import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from "class-validator";

import { TICKET_MODULES } from "./ticket-intake-utils";

export { TICKET_MODULES };

export const TICKET_SCOPES = ["mine", "all", "action_required"] as const;

export const TICKET_ACTIONS = [
  "cancel",
  "kill",
  "continue",
  "retry",
  "redeploy",
  "revert_preview",
  "revert_confirm",
] as const;

export const TICKET_ACCEPTANCE_VERDICTS = ["ok", "not_ok"] as const;

export class CreateTicketDto {
  @IsString()
  @MinLength(8)
  @MaxLength(64)
  client_request_id!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(5000)
  text!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  title?: string;

  @IsOptional()
  @IsIn(TICKET_MODULES)
  module?: (typeof TICKET_MODULES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(300)
  page_path?: string;

  @IsOptional()
  @IsBoolean()
  finance_related?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @IsUUID("all", { each: true })
  attachment_ids?: string[];
}

export class CreateTicketFromDraftDto {
  @IsUUID()
  run_id!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(60)
  title!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(3000)
  goal!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(5)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  acceptance!: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  open_questions?: string[];

  @IsOptional()
  @IsIn(TICKET_MODULES)
  module?: (typeof TICKET_MODULES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(300)
  page_path?: string;

  @IsOptional()
  @IsBoolean()
  finance_related?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @IsUUID("all", { each: true })
  attachment_ids?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsUUID("all", { each: true })
  context_run_ids?: string[];
}

export class ListTicketsQueryDto {
  @IsOptional()
  @IsIn(TICKET_SCOPES)
  scope?: (typeof TICKET_SCOPES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(30)
  status?: string;

  @IsOptional()
  @IsIn(TICKET_MODULES)
  module?: (typeof TICKET_MODULES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(200)
  q?: string;

  @IsOptional()
  @IsString()
  @MaxLength(400)
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

export class AppendMessageDto {
  @IsString()
  @MinLength(8)
  @MaxLength(64)
  client_request_id!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(5000)
  body!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @IsUUID("all", { each: true })
  attachment_ids?: string[];
}

export class TicketActionDto {
  @IsString()
  @MinLength(8)
  @MaxLength(64)
  client_request_id!: string;

  @IsIn(TICKET_ACTIONS)
  action!: (typeof TICKET_ACTIONS)[number];

  @IsOptional()
  @IsUUID()
  preview_command_id?: string;
}

export class AcceptTicketDto {
  @IsString()
  @MinLength(8)
  @MaxLength(64)
  client_request_id!: string;

  @IsIn(TICKET_ACCEPTANCE_VERDICTS)
  verdict!: (typeof TICKET_ACCEPTANCE_VERDICTS)[number];

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  body?: string;
}

export class EditTicketExpectedDto {
  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  title?: string;

  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsIn(TICKET_MODULES)
  module?: (typeof TICKET_MODULES)[number] | null;

  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsString()
  brief?: string | null;
}

export class EditTicketDto {
  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @MaxLength(120)
  title?: string;

  @IsOptional()
  @IsIn(TICKET_MODULES)
  module?: (typeof TICKET_MODULES)[number] | null;

  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @MaxLength(8000)
  brief?: string;

  @IsObject()
  @ValidateNested()
  @Type(() => EditTicketExpectedDto)
  expected!: EditTicketExpectedDto;
}
