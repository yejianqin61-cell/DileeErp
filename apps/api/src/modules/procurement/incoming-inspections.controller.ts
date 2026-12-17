import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from "@nestjs/common";
import { IsIn, IsObject, IsOptional, IsString, IsUUID, MaxLength } from "class-validator";
import { CurrentUser } from "../../platform/audit/current-user.decorator";
import type { CurrentUser as CurrentUserType } from "../../platform/auth/auth.service";
import { AuthenticationGuard } from "../../platform/authorization/authentication.guard";
import { ModulePermissionGuard } from "../../platform/authorization/module-permission.guard";
import { RequireModules } from "../../platform/authorization/require-modules.decorator";
import { IncomingInspectionsService } from "./incoming-inspections.service";

const QC_RESULTS = ["all_inbound", "rejected", "partial_inbound"] as const;
class IncomingInspectionDto { @IsUUID() purchase_receipt_id!: string; @IsString() inspected_quantity!: string; @IsString() accepted_quantity!: string; @IsString() conditional_quantity!: string; @IsString() rejected_quantity!: string; @IsOptional() @IsIn(QC_RESULTS) qc_result?: string; @IsOptional() @IsObject() extension_data?: Record<string, unknown>; @IsOptional() @IsString() remark?: string; }
class IncomingInspectionUpdateDto { @IsString() inspected_quantity!: string; @IsString() accepted_quantity!: string; @IsString() conditional_quantity!: string; @IsString() rejected_quantity!: string; @IsOptional() @IsIn(QC_RESULTS) qc_result?: string; @IsOptional() @IsObject() extension_data?: Record<string, unknown>; @IsOptional() @IsString() remark?: string; @IsString() reason!: string; }
class TransitionDto { @IsString() target!: string; @IsOptional() @IsString() reason?: string; }
class ReturnDto { @IsString() @MaxLength(1000) reason!: string; }
@Controller("incoming-inspections") @UseGuards(AuthenticationGuard, ModulePermissionGuard) @RequireModules("warehouse")
export class IncomingInspectionsController { constructor(private readonly inspections: IncomingInspectionsService) {} @Get() async list(@Query("order_no") orderNo?: string, @Query("view") view?: string) { return { data: await this.inspections.list(orderNo, view), meta: {} }; } @Post() async create(@Body() body: IncomingInspectionDto, @CurrentUser() user: CurrentUserType) { return { data: await this.inspections.create(body, user), meta: {} }; } @Patch(":id/status") async transition(@Param("id") id: string, @Body() body: TransitionDto, @CurrentUser() user: CurrentUserType) { return { data: await this.inspections.transition(id, body.target, body.reason, user), meta: {} }; } @Post(":id/return") async returnToSupplier(@Param("id") id: string, @Body() body: ReturnDto, @CurrentUser() user: CurrentUserType) { return { data: await this.inspections.returnToSupplier(id, body.reason, user), meta: {} }; } @Patch(":id") async update(@Param("id") id: string, @Body() body: IncomingInspectionUpdateDto, @CurrentUser() user: CurrentUserType) { return { data: await this.inspections.update(id, body, user), meta: {} }; } }
