import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsDateString,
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
  ValidateNested,
} from "class-validator";

export const COMMAND_REFUSAL_CODES = [
  "TICKET_NOT_FOUND",
  "INVALID_STATE",
  "NOT_ACTIVE",
  "PREVIEW_STALE",
  "NOTHING_TO_REVERT",
  "REVERT_BLOCKED",
  "WORKSPACE_UNAVAILABLE",
  "INVALID_PAYLOAD",
  "INTERNAL_ERROR",
] as const;

export class ClaimCommandDto {
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  worker_id!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(80)
  version!: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(20000)
  wait_ms?: number;
}

export class AckCommandDto {
  @IsIn(["accepted", "rejected"])
  status!: "accepted" | "rejected";

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(20)
  ticket_no?: string;

  @IsOptional()
  @IsIn(COMMAND_REFUSAL_CODES)
  code?: (typeof COMMAND_REFUSAL_CODES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  message?: string;

  @IsOptional()
  @IsObject()
  data?: Record<string, unknown>;
}

export class WorkerEventItemDto {
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  bot_ticket_id!: string;

  @IsOptional()
  @IsUUID()
  web_ticket_id?: string | null;

  @IsString()
  @MinLength(1)
  @MaxLength(20)
  ticket_no!: string;

  @IsInt()
  @Min(1)
  seq!: number;

  @IsIn(["snapshot", "progress", "notice"])
  type!: "snapshot" | "progress" | "notice";

  @IsDateString()
  at!: string;

  @IsObject()
  data!: Record<string, unknown>;
}

export class WorkerEventsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => WorkerEventItemDto)
  events!: WorkerEventItemDto[];
}

export class HeartbeatDto {
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  worker_id!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(80)
  version!: string;

  @IsInt()
  @Min(0)
  queue_length!: number;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  current_ticket_no?: string | null;
}

export class ImportTurnDto {
  @IsString()
  text!: string;

  @IsDateString()
  at!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(20)
  kind!: string;
}

export class ImportTicketDto {
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  bot_ticket_id!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(20)
  ticket_no!: string;

  @IsInt()
  @Min(0)
  last_seq!: number;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ImportTurnDto)
  turns!: ImportTurnDto[];

  @IsObject()
  snapshot!: Record<string, unknown>;
}

export class ImportTicketsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ImportTicketDto)
  tickets!: ImportTicketDto[];
}
