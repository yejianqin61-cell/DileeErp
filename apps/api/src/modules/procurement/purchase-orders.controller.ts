import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from "@nestjs/common";
import { ArrayMaxSize, ArrayNotEmpty, IsArray, IsBoolean, IsDateString, IsOptional, IsObject, IsString, IsUUID, Matches, MaxLength, ValidateNested } from "class-validator";
import { Type } from "class-transformer";
import { CurrentUser } from "../../platform/audit/current-user.decorator";
import type { CurrentUser as CurrentUserType } from "../../platform/auth/auth.service";
import { AuthenticationGuard } from "../../platform/authorization/authentication.guard";
import { ModulePermissionGuard } from "../../platform/authorization/module-permission.guard";
import { RequireModules } from "../../platform/authorization/require-modules.decorator";
import { PurchaseOrdersService } from "./purchase-orders.service";
import { PurchasePlansService } from "./purchase-plans.service";
import { WAREHOUSE_CATALOG } from "./warehouse-catalog";

class ItemDto { @IsUUID() material_id!: string; @IsUUID() unit_id!: string; @IsOptional() @IsUUID() bom_item_id?: string; @IsOptional() @IsUUID() supplier_id?: string; @IsOptional() @IsDateString() expected_date?: string; @IsOptional() @IsString() model?: string; @IsString() quantity!: string; @IsString() unit_price!: string; @IsOptional() @IsString() tax_rate?: string; @IsOptional() @IsString() extra_fee?: string; @IsOptional() @IsObject() extension_data?: Record<string, unknown>; }
class PurchaseOrderDto { @IsString() order_no!: string; @IsOptional() @IsUUID() bom_id?: string; @IsOptional() bom_version?: number; @IsOptional() @IsUUID() supplier_id?: string; @IsOptional() @IsDateString() purchase_date?: string; @IsOptional() @IsDateString() expected_date?: string; @IsOptional() @IsString() currency?: string; @IsOptional() @IsString() remark?: string; @IsOptional() @IsObject() extension_data?: Record<string, unknown>; @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => ItemDto) items?: ItemDto[]; }
class ReceiptDto { @IsString() quantity!: string; @IsDateString() received_date!: string; /** 到货通知发出日期；不传默认北京时间当天。 */ @IsOptional() @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: "通知日期必须是 YYYY-MM-DD 格式" }) notice_date?: string; @IsOptional() @IsString() reference_no?: string; @IsOptional() @IsString() remark?: string; @IsOptional() @IsString() idempotency_key?: string; @IsOptional() @IsString() over_receipt_reason?: string; /** 入库地点：同安仓 / 晋江仓 / 大田仓；不传按历史口径回落同安仓。 */ @IsOptional() @IsString() @MaxLength(30) warehouse_code?: string; }
// 按供应商收束：groups 里每一组生成一张采购单（同供应商的物料合在一张单上）。
// `supplier_id` 可空 = 这一组是「刚导入、还没定供应商」的行；保存草稿允许，下单时会被 service 拒掉。
class SplitGroupDto { @IsOptional() @IsUUID() supplier_id?: string; @IsOptional() @IsString() @MaxLength(10) currency?: string; @IsOptional() @IsDateString() expected_date?: string; @IsOptional() @IsString() @MaxLength(1000) remark?: string; @IsArray() @ValidateNested({ each: true }) @Type(() => ItemDto) items!: ItemDto[]; }
class PurchaseOrderSplitDto { @IsString() order_no!: string; @IsOptional() @IsUUID() bom_id?: string; @IsOptional() @IsDateString() purchase_date?: string; @IsOptional() @IsString() @MaxLength(10) currency?: string; @IsOptional() @IsString() @MaxLength(1000) remark?: string; @IsOptional() @IsBoolean() place_order?: boolean; @IsOptional() @IsObject() extension_data?: Record<string, unknown>; @IsArray() @ValidateNested({ each: true }) @Type(() => SplitGroupDto) groups!: SplitGroupDto[]; }
/** 收束一张**已经存在**的采购单（POST /purchase-orders/:id/split）：收束已下单的单同样要写原因。 */
class PurchaseOrderSplitExistingDto extends PurchaseOrderSplitDto { @IsOptional() @IsString() @MaxLength(1000) reason?: string; }
/** BOM 行下单情况的查询入参（新建采购单时给采购员看哪几行已经买过）。 */
class BomItemOrderStatusQueryDto { @IsUUID() bom_id!: string; }
class ReceiptUpdateDto { @IsString() quantity!: string; /** 修改通知日期；不传保持原值。 */ @IsOptional() @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: "通知日期必须是 YYYY-MM-DD 格式" }) notice_date?: string; @IsOptional() @IsString() reference_no?: string; @IsOptional() @IsString() remark?: string; @IsOptional() @IsString() over_receipt_reason?: string; @IsString() reason!: string; /** 修改入库地点；不传保持原值。 */ @IsOptional() @IsString() @MaxLength(30) warehouse_code?: string; }
class ReasonDto { @IsString() @MaxLength(1000) reason!: string; }
/**
 * 批量到货（2026-12-07，T-0039）：采购单列表勾选多张单，一次性按每行剩余数量登记到货。
 *
 * 只收「要哪几张单 + 这批的入库地点/参考号/备注」，**不收数量**：
 * 这个入口的语义就是「这些单这一批全到了」，每行取「计划数量 − 已到货数量」。
 * 需要分批或部分到货时仍走采购单详情逐行登记。
 */
class BatchReceiptDto {
  @IsArray() @ArrayNotEmpty() @ArrayMaxSize(100) @IsUUID(undefined, { each: true }) purchase_order_ids!: string[];
  @IsDateString() received_date!: string;
  /** 到货通知发出日期；不传默认北京时间当天。 */
  @IsOptional() @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: "通知日期必须是 YYYY-MM-DD 格式" }) notice_date?: string;
  @IsOptional() @IsString() @MaxLength(30) warehouse_code?: string;
  @IsOptional() @IsString() @MaxLength(1000) reference_no?: string;
  @IsOptional() @IsString() @MaxLength(1000) remark?: string;
}

/**
 * 采购单打印表上的字段（用户 2026-09-16：「系统中采购单也要支持对这些字段进行填写和设置」）。
 *
 * 全是可选的：只传要改的那几格。`expected_date` / `remark` 传 `null` 表示清空这一格；
 * 其余文本传空串同样按清除处理（服务层 optionalText）。付款方式**不做枚举校验**：
 * 业务给的是「月结30天 / 月结60天 / 当月付款」三项，存文本则以后加「月结90天」不用改后端。
 */
class PrintFieldsDto {
  @IsOptional() @IsString() @MaxLength(50) payment_terms?: string | null;
  @IsOptional() @IsString() @MaxLength(1000) delivery_terms?: string | null;
  @IsOptional() @IsString() @MaxLength(300) delivery_address?: string | null;
  @IsOptional() @IsDateString() expected_date?: string | null;
  @IsOptional() @IsString() @MaxLength(1000) remark?: string | null;
  @IsOptional() @IsString() @MaxLength(1000) supplier_reply?: string | null;
  @IsOptional() @IsString() @MaxLength(200) supplier_signed?: string | null;
  @IsOptional() @IsString() @MaxLength(200) supervisor_signature?: string | null;
}

/**
 * `PATCH /purchase-orders/:id`（口径 7）：**只收打印信息**。
 *
 * 明细键（`items`/`supplier_id`/`currency`/…）仍然 declared 出来，但服务层见到就 422
 * `PURCHASE_ORDER_DETAIL_READONLY`：老客户端（含已发布的打印页）还在发它们，
 * 让它们拿到一句"明细只能在采购计划里改"，比一个 400/404 有用得多。
 * 数量/单价/供应商的唯一编辑点因此落在采购计划上。
 */
class PurchaseOrderPatchDto extends PrintFieldsDto {
  @IsOptional() @IsString() order_no?: string;
  @IsOptional() @IsUUID() bom_id?: string;
  @IsOptional() @IsObject() bom_version?: unknown;
  @IsOptional() @IsUUID() supplier_id?: string;
  @IsOptional() @IsDateString() purchase_date?: string;
  @IsOptional() @IsString() currency?: string;
  @IsOptional() @IsArray() items?: unknown[];
  @IsOptional() @IsString() @MaxLength(1000) reason?: string;
}

@Controller("purchase-orders")
@UseGuards(AuthenticationGuard, ModulePermissionGuard)
@RequireModules("procurement")
export class PurchaseOrdersController {
  constructor(private readonly orders: PurchaseOrdersService, private readonly plans: PurchasePlansService) {}
  @Get() async list(@Query("order_no") orderNo?: string, @Query("view") view?: string) { return { data: await this.orders.list(orderNo, view), meta: {} }; }
  // 必须声明在 @Get(":id") **之前**：否则 "bom-item-status" 会被当成一个采购单 id 吃掉（Nest 按声明顺序匹配）。
  @Get("bom-item-status") async bomItemStatus(@Query() query: BomItemOrderStatusQueryDto) { return { data: await this.orders.bomItemOrderStatus(query.bom_id), meta: {} }; }
  /** 收货仓库档案：登记到货的「入库地点」下拉；静态档案不查库，避免未迁移的库选不到值。 */
  @Get("warehouses") async warehouses() { return { data: WAREHOUSE_CATALOG, meta: {} }; }
  @Post() async create(@Body() body: PurchaseOrderDto, @CurrentUser() user: CurrentUserType) { return { data: await this.orders.create(body, user), meta: {} }; }
  // 必须声明在 @Post(":id/...") 之前语义上更清晰；本例路径为单段 "split"，与 ":id" 的 POST 不冲突。
  @Post("split") async split(@Body() body: PurchaseOrderSplitDto, @CurrentUser() user: CurrentUserType) { return { data: await this.orders.createSplit(body, user), meta: {} }; }
  /**
   * 批量到货：采购单列表勾选多张单后一次性登记到货。
   *
   * 返回体给出每张单生成的到货批次；到货批次同时生成 `incoming_inspections`（待质检），
   * 仓库入库仍要等质检判定后走「通知入库」，这个入口不会绕过质量门禁。
   */
  @Post("batch-receipts") async batchReceipts(@Body() body: BatchReceiptDto, @CurrentUser() user: CurrentUserType) { return { data: await this.orders.batchReceiptV2(body, user), meta: {} }; }
  // `ParseUUIDPipe`：这个端点现在是**全可选**的打印字段 DTO，没有必填字段兜底 ——
  // 不加管道的话，一个非 UUID 的 :id 会直接落到 Prisma 的 UUID 列上炸成 500；
  // 加了就是 400（契约测试里那条"非 UUID 的 :id 也要先走校验层"靠它成立）。
  @Patch(":id") async patch(@Param("id", new ParseUUIDPipe()) id: string, @Body() body: PurchaseOrderPatchDto, @CurrentUser() user: CurrentUserType) { return { data: await this.orders.update(id, body as never, user), meta: {} }; }
  // 按供应商收束一张已经存在的采购单：第一组沿用这张单（单号不变），其余组新建。
  // 与 PATCH :id 的区别是「可以变成多张」；两者共用同一套编辑前置校验，见 service.assertEditable。
  @Post(":id/split") async splitExisting(@Param("id") id: string, @Body() body: PurchaseOrderSplitExistingDto, @CurrentUser() user: CurrentUserType) { return { data: await this.orders.splitExisting(id, body, user), meta: {} }; }
  // 打印信息（付款方式/交期条款/交货地址/交货日期/备注/回签三格）：**任何未取消的状态**都能改，
  // 因为厂家回签本来就是下单之后才发生的；它不碰明细与金额，所以不走「草稿才可整体编辑」那道门。
  @Patch(":id/print-fields") async updatePrintFields(@Param("id") id: string, @Body() body: PrintFieldsDto, @CurrentUser() user: CurrentUserType) { return { data: await this.orders.updatePrintFields(id, body, user), meta: {} }; }
  @Get(":id") async get(@Param("id") id: string) { return { data: await this.orders.get(id), meta: {} }; }
  @Get(":id/impact-preview") async impact(@Param("id") id: string) { return { data: await this.orders.impactPreview(id), meta: {} }; }
  @Post(":id/order") async order(@Param("id") id: string, @CurrentUser() user: CurrentUserType) { return { data: await this.orders.order(id, user), meta: {} }; }
  /**
   * 退回采购计划（口径 15 ③，替换原来的 `revert-draft`）。
   *
   * 实现在 `PurchasePlansService` 上：退回的落点是**计划行**（断开 1:1 链接），
   * 由计划那一侧负责才不会让两条服务互相依赖。路径仍留在 `/purchase-orders/:id`——
   * 用户手里的对象是那张采购单。
   */
  @Post(":id/revert-to-plan") async revertToPlan(@Param("id") id: string, @Body() body: ReasonDto, @CurrentUser() user: CurrentUserType) { return { data: await this.plans.revertPurchaseOrder(id, body.reason, user), meta: {} }; }
  /**
   * **行级退回**：只把这一行退回采购计划（2026-11-12）。
   *
   * 分工与整单退回完全一致：用户手里的对象是那张采购单（所以路径在这里），
   * 落点是计划行（所以实现在 `PurchasePlansService`）。
   *
   * 为什么要有它：审计 `docs/audit/procurement-audit-2026-11-12.md` §2.1 B3·B4 ——
   * 改一行以前必须整张单退回（N 行一起回到未下单、重新分组、换单号），
   * 而"已有到货的单"连整单退都退不了。行级退回把粒度降到一行，
   * 退完改完重新收束会**并回同一张单**（采购单号不变）。
   */
  @Post(":id/items/:itemId/revert-to-plan") async revertItemToPlan(@Param("id", new ParseUUIDPipe()) id: string, @Param("itemId", new ParseUUIDPipe()) itemId: string, @Body() body: ReasonDto, @CurrentUser() user: CurrentUserType) { return { data: await this.plans.revertPurchaseOrderItem(id, itemId, body.reason, user), meta: {} }; }
  @Post(":id/revert-arrivals") async revertArrivals(@Param("id") id: string, @Body() body: ReasonDto, @CurrentUser() user: CurrentUserType) { return { data: await this.orders.revertArrivals(id, body.reason, user), meta: {} }; }
  @Post(":id/close-arrivals") async closeArrivals(@Param("id") id: string, @CurrentUser() user: CurrentUserType) { return { data: await this.orders.closeArrivalsV2(id, user), meta: {} }; }
  @Post(":id/items/:itemId/receipts") async receipt(@Param("id") id: string, @Param("itemId") itemId: string, @Body() body: ReceiptDto, @CurrentUser() user: CurrentUserType) { return { data: await this.orders.receiptV2(id, itemId, body, user), meta: {} }; }
  @Patch("receipts/:receiptId") async updateReceipt(@Param("receiptId") receiptId: string, @Body() body: ReceiptUpdateDto, @CurrentUser() user: CurrentUserType) { return { data: await this.orders.updateReceiptV2(receiptId, body, user), meta: {} }; }
  @Post("receipts/:receiptId/cancel") async cancelReceipt(@Param("receiptId") receiptId: string, @Body("reason") reason: string, @CurrentUser() user: CurrentUserType) { return { data: await this.orders.cancelReceiptV2(receiptId, reason, user), meta: {} }; }
}
