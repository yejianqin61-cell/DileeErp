import { Body, Controller, Get, Post, Query, UseGuards } from "@nestjs/common";
import { Type } from "class-transformer";
import { IsDateString, IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from "class-validator";
import { CurrentUser } from "../../platform/audit/current-user.decorator";
import type { CurrentUser as CurrentUserType } from "../../platform/auth/auth.service";
import { AuthenticationGuard } from "../../platform/authorization/authentication.guard";
import { ModulePermissionGuard } from "../../platform/authorization/module-permission.guard";
import { RequireModules } from "../../platform/authorization/require-modules.decorator";
import { MAX_PAGE_SIZE } from "../../platform/http/pagination-query.dto";
import { ProductionMeasurementsService } from "./production-measurements.service";

class CreateProductionMeasurementDto {
  @IsUUID() employee_id!: string;
  @IsIn(["piece_rate", "time_rate"]) measurement_type!: string;
  @IsOptional() @IsString() @MaxLength(200) specification_model?: string;
  @IsOptional() @IsDateString() measurement_date?: string;
  @IsOptional() @IsString() duration_hours?: string;
  @IsOptional() @IsString() quantity?: string;
  @IsString() unit_price!: string;
  @IsOptional() @IsString() @MaxLength(1000) remark?: string;
}

class ProductionMeasurementQueryDto {
  @IsOptional() @IsUUID() employee_id?: string;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page = 1;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(MAX_PAGE_SIZE) page_size = 20;
}

@Controller("production/measurements")
@UseGuards(AuthenticationGuard, ModulePermissionGuard)
@RequireModules("production")
export class ProductionMeasurementsController {
  constructor(private readonly measurements: ProductionMeasurementsService) {}

  @Get() async list(@Query() query: ProductionMeasurementQueryDto) {
    const result = await this.measurements.list(query);
    return { data: result.data, meta: { page: query.page, page_size: query.page_size, total: result.total } };
  }

  @Post() async create(@Body() body: CreateProductionMeasurementDto, @CurrentUser() user: CurrentUserType) {
    return { data: await this.measurements.create(body, user), meta: {} };
  }
}
