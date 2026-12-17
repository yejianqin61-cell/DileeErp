import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from "@nestjs/common";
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

// PATCH 语义：所有字段可选，没传的保留原值；校验约束与新增 DTO 保持一致。
class UpdateProductionMeasurementDto {
  @IsOptional() @IsUUID() employee_id?: string;
  @IsOptional() @IsIn(["piece_rate", "time_rate"]) measurement_type?: string;
  @IsOptional() @IsString() @MaxLength(200) specification_model?: string;
  @IsOptional() @IsDateString() measurement_date?: string;
  @IsOptional() @IsString() duration_hours?: string;
  @IsOptional() @IsString() quantity?: string;
  @IsOptional() @IsString() unit_price?: string;
  @IsOptional() @IsString() @MaxLength(1000) remark?: string;
  /** 可选的更正原因，只写进审计详情，不参与业务计算。 */
  @IsOptional() @IsString() @MaxLength(1000) reason?: string;
}

class DeleteProductionMeasurementDto {
  /** 可选的删除原因，只写进审计详情；不填也允许删除。 */
  @IsOptional() @IsString() @MaxLength(1000) reason?: string;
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

  @Patch(":id") async update(@Param("id") id: string, @Body() body: UpdateProductionMeasurementDto, @CurrentUser() user: CurrentUserType) {
    return { data: await this.measurements.update(id, body, user), meta: {} };
  }

  @Delete(":id") async remove(@Param("id") id: string, @Body() body: DeleteProductionMeasurementDto, @CurrentUser() user: CurrentUserType) {
    return { data: await this.measurements.remove(id, user, body?.reason), meta: {} };
  }
}
