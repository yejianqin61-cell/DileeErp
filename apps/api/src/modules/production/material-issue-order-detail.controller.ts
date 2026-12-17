import { Controller, Get, Query, Res, UseGuards } from "@nestjs/common";
import { IsOptional, IsString, MaxLength } from "class-validator";
import type { Response } from "express";
import { AuthenticationGuard } from "../../platform/authorization/authentication.guard";
import { ModulePermissionGuard } from "../../platform/authorization/module-permission.guard";
import { RequireAnyModules } from "../../platform/authorization/require-any-modules.decorator";
import { MaterialIssueOrderDetailService } from "./material-issue-order-detail.service";
import { MaterialIssueOrderDetailExportService } from "./material-issue-order-detail-export.service";

/**
 * 按订单号查询领料 / 补料明细的筛选 DTO。
 *
 * `order_no` 允许为空：页面在用户还没输入时不会发请求，但接口仍按「空 = 无数据」处理，
 * 不返回 400 —— 空结果应该是空表，而不是一次报错。
 */
export class MaterialIssueOrderDetailQueryDto {
  @IsOptional() @IsString() @MaxLength(100) order_no?: string;
}

/**
 * 领料单 / 补料单页面的「按订单号查询明细」。
 *
 * 屏幕与导出共用同一个取数服务。权限取生产或仓库任一模块：生产要在页面上核对领用，
 * 仓库也从这个页面确认原料流转，两个角色都该看得见这张只读明细。
 */
@Controller()
@UseGuards(AuthenticationGuard, ModulePermissionGuard)
@RequireAnyModules("production", "warehouse")
export class MaterialIssueOrderDetailController {
  constructor(
    private readonly details: MaterialIssueOrderDetailService,
    private readonly exports: MaterialIssueOrderDetailExportService
  ) {}

  @Get("production/material-issue-order-details")
  async report(@Query() query: MaterialIssueOrderDetailQueryDto) {
    return this.details.report(query);
  }

  @Get("production/reports/material-issue-order-details.xlsx")
  async export(@Query() query: MaterialIssueOrderDetailQueryDto, @Res() response: Response) {
    const result = await this.exports.exportWorkbook(query);
    response.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    // 中文文件名必须 filename*=UTF-8'' + encodeURIComponent，否则浏览器按 Latin-1 解会乱码。
    response.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(result.fileName)}`);
    response.setHeader("Cache-Control", "no-store");
    return response.send(result.buffer);
  }
}
