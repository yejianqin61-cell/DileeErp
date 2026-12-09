import { Injectable, NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { AuditService } from "../../platform/audit/audit.service";
import type { CurrentUser } from "../../platform/auth/auth.service";
import { parseQuantity } from "../../platform/database/quantity";
import { PrismaService } from "../../platform/database/prisma.service";

/**
 * 未关联订单的生产计量登记。
 *
 * 业务背景（T-0035）：现场有一部分工人的生产工序计量数据不能归属到具体订单，
 * 但既有的生产计量入口（工序日报 / 员工日报）都强制要求生产单与工序，现场没有地方登记。
 *
 * 为什么复用 `production_payroll_sources` 而不是新建一张表：
 *   本工单的硬约束禁止新增/修改 `prisma/migrations`，新建表无法随现有部署链路 apply 到生产库。
 *   该表本身就是“生产事实 -> 薪资来源”的事实表，且 `production_order_id` / `order_no`
 *   在 schema 里本来就是可空的，正好能表达“没有订单归属”的生产计量；数量、时长、金额、
 *   备注、审计列也都齐全。扩展字段（规格型号、工人姓名快照、单价）落在 `source_snapshot`。
 *
 * 这些行有意排除在工资汇总之外（见 employee-daily-reports.service.ts 的 refreshDraftPayrollLedgers）：
 * 本工单只要求“登记入口”，没有确认这类计量的计薪规则；在规则明确前不能让它们悄悄改变工资。
 * `source_snapshot.kind` 是识别标记，列表只返回带这个标记的行。
 */
const SOURCE_KIND = "standalone_measurement";
const MEASUREMENT_TYPES = ["piece_rate", "time_rate"] as const;
type MeasurementType = (typeof MEASUREMENT_TYPES)[number];

export type ProductionMeasurementInput = {
  employee_id: string;
  measurement_type: string;
  specification_model?: string;
  measurement_date?: string;
  duration_hours?: string;
  quantity?: string;
  unit_price: string;
  remark?: string;
};

export type ProductionMeasurementFilter = {
  employee_id?: string;
  from?: string;
  to?: string;
  page?: number;
  page_size?: number;
};

type SourceRow = {
  id: string;
  employeeId: string;
  periodStart: Date;
  wageMode: string;
  quantity: Prisma.Decimal;
  durationMinutes: Prisma.Decimal;
  amount: Prisma.Decimal;
  sourceSnapshot: Prisma.JsonValue;
  remark: string | null;
  createdAt: Date;
  updatedAt?: Date;
  employee?: { id: string; employeeNo: string; name: string } | null;
};

@Injectable()
export class ProductionMeasurementsService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  async list(filter: ProductionMeasurementFilter) {
    const page = this.positiveInt(filter.page, 1);
    const pageSize = this.positiveInt(filter.page_size, 20);
    // 未关联订单的来源行通常很少，一次取完再按标记过滤，避免依赖 PostgreSQL 的 JSON 路径语法。
    const rows = await this.prisma.productionPayrollSource.findMany({
      where: {
        deletedAt: null,
        productionOrderId: null,
        ...(filter.employee_id ? { employeeId: filter.employee_id } : {}),
        ...(filter.from || filter.to ? { periodStart: { ...(filter.from ? { gte: this.date(filter.from) } : {}), ...(filter.to ? { lte: this.date(filter.to) } : {}) } } : {}),
      },
      include: { employee: { select: { id: true, employeeNo: true, name: true } } },
      orderBy: [{ periodStart: "desc" }, { createdAt: "desc" }],
      take: 5000,
    });
    const data = rows.filter((row) => this.isStandalone(row)).map((row) => this.view(row));
    const start = (page - 1) * pageSize;
    return { data: data.slice(start, start + pageSize), total: data.length };
  }

  async create(input: ProductionMeasurementInput, user: CurrentUser) {
    const normalized = await this.normalizeInput(input);
    const { employee, measurementDate, type, remark, quantity, durationMinutes, amount, snapshot } = normalized;
    const created = await this.prisma.productionPayrollSource.create({
      data: {
        employeeId: employee.id,
        productionOrderId: null,
        orderNo: null,
        periodStart: measurementDate,
        periodEnd: measurementDate,
        wageMode: type,
        quantity,
        durationMinutes,
        amount,
        sourceSnapshot: snapshot as Prisma.InputJsonValue,
        remark,
        ...this.audit.create(user),
      },
      include: { employee: { select: { id: true, employeeNo: true, name: true } } },
    });
    await this.audit.record("production_measurement.create", "production_measurement", user.id, created.id, {
      employee_id: employee.id,
      measurement_type: type,
      measurement_date: snapshot.measurement_date,
      quantity: snapshot.quantity,
      duration_hours: snapshot.duration_hours,
      unit_price: snapshot.unit_price,
      amount: snapshot.amount,
    });
    return this.view(created);
  }

  /**
   * 更正一条未关联订单的生产计量。
   *
   * 入参按 PATCH 语义处理：没传的字段保留原值，传了的重新走与新增完全相同的校验与金额计算。
   * 这样「只改数量」「只改单价」「只改计量日期」都不会因为没带工人/规格而失败，也不会出现
   * 页面与接口两套计算口径。`reason` 只是可选审计说明，不填也不阻断更正。
   */
  async update(id: string, input: Partial<ProductionMeasurementInput> & { reason?: string }, user: CurrentUser) {
    const current = await this.requireStandalone(id);
    const snapshot = this.snapshot(current);
    const employeeChanged = input.employee_id !== undefined && input.employee_id !== current.employeeId;
    const merged: ProductionMeasurementInput = {
      employee_id: input.employee_id ?? current.employeeId,
      measurement_type: input.measurement_type ?? snapshot.measurement_type ?? current.wageMode,
      specification_model: input.specification_model ?? snapshot.specification_model ?? "",
      measurement_date: input.measurement_date ?? snapshot.measurement_date ?? current.periodStart.toISOString().slice(0, 10),
      duration_hours: input.duration_hours ?? snapshot.duration_hours ?? this.hoursText(current.durationMinutes),
      quantity: input.quantity ?? current.quantity.toString(),
      unit_price: input.unit_price ?? snapshot.unit_price ?? this.unitPriceText(current, snapshot),
      remark: input.remark ?? current.remark ?? "",
    };
    // 没换工人时允许更正历史记录（工人后来离职/停用，不应把旧账锁死）；换成停用工人仍然拒绝。
    const normalized = await this.normalizeInput(merged, { allowInactiveEmployee: !employeeChanged });
    const updated = await this.prisma.productionPayrollSource.update({
      where: { id },
      data: {
        employeeId: normalized.employee.id,
        periodStart: normalized.measurementDate,
        periodEnd: normalized.measurementDate,
        wageMode: normalized.type,
        quantity: normalized.quantity,
        durationMinutes: normalized.durationMinutes,
        amount: normalized.amount,
        sourceSnapshot: normalized.snapshot as Prisma.InputJsonValue,
        remark: normalized.remark,
        ...this.audit.update(user),
      },
      include: { employee: { select: { id: true, employeeNo: true, name: true } } },
    });
    await this.audit.record("production_measurement.update", "production_measurement", user.id, id, {
      employee_id: normalized.employee.id,
      measurement_type: normalized.type,
      measurement_date: normalized.snapshot.measurement_date,
      quantity: normalized.snapshot.quantity,
      duration_hours: normalized.snapshot.duration_hours,
      unit_price: normalized.snapshot.unit_price,
      amount: normalized.snapshot.amount,
      reason: input.reason?.trim() || null,
      before: {
        employee_id: current.employeeId,
        measurement_type: snapshot.measurement_type ?? current.wageMode,
        measurement_date: snapshot.measurement_date ?? current.periodStart.toISOString().slice(0, 10),
        quantity: current.quantity.toString(),
        unit_price: snapshot.unit_price ?? null,
        amount: current.amount.toString(),
      },
    });
    return this.view(updated);
  }

  /** 删除一条未关联订单的生产计量：只做软删除（保留审计与历史追溯），不物理删除。 */
  async remove(id: string, user: CurrentUser, reason?: string) {
    const current = await this.requireStandalone(id);
    const snapshot = this.snapshot(current);
    const removed = await this.prisma.productionPayrollSource.update({
      where: { id },
      data: { ...this.audit.softDelete(user) },
      include: { employee: { select: { id: true, employeeNo: true, name: true } } },
    });
    await this.audit.record("production_measurement.delete", "production_measurement", user.id, id, {
      employee_id: current.employeeId,
      measurement_type: snapshot.measurement_type ?? current.wageMode,
      measurement_date: snapshot.measurement_date ?? current.periodStart.toISOString().slice(0, 10),
      quantity: current.quantity.toString(),
      amount: current.amount.toString(),
      reason: reason?.trim() || null,
    });
    return this.view(removed);
  }

  /** 新增/更正共用的校验与计算：任何一条写入口径都只在这里，避免页面与接口各算一套。 */
  private async normalizeInput(input: ProductionMeasurementInput, options: { allowInactiveEmployee?: boolean } = {}) {
    const employee = await this.prisma.employee.findFirst({ where: { id: input.employee_id, deletedAt: null }, select: { id: true, name: true, employmentStatus: true } });
    if (!employee) throw new UnprocessableEntityException({ code: "PRODUCTION_MEASUREMENT_EMPLOYEE_REQUIRED", message: "请选择有效的工人", details: [] });
    if (employee.employmentStatus !== "active" && !options.allowInactiveEmployee) throw new UnprocessableEntityException({ code: "PRODUCTION_MEASUREMENT_EMPLOYEE_INACTIVE", message: "该工人已离职或停用，不能登记生产计量", details: [] });
    const measurementDate = this.measurementDate(input.measurement_date);
    const type = this.measurementType(input.measurement_type);
    const specificationModel = input.specification_model?.trim() || null;
    if (specificationModel && specificationModel.length > 200) throw new UnprocessableEntityException({ code: "INVALID_PRODUCTION_MEASUREMENT_SPEC", message: "规格型号最多 200 字", details: [] });
    const remark = input.remark?.trim() || null;
    if (remark && remark.length > 1000) throw new UnprocessableEntityException({ code: "INVALID_PRODUCTION_MEASUREMENT_REMARK", message: "备注最多 1000 字", details: [] });

    const quantity = input.quantity?.trim() ? this.decimal(input.quantity, "INVALID_PRODUCTION_MEASUREMENT_QUANTITY", "数量必须是大于等于零、最多 4 位小数的十进制数", true) : new Prisma.Decimal(0);
    const durationHours = input.duration_hours?.trim() ? this.decimal(input.duration_hours, "INVALID_PRODUCTION_MEASUREMENT_DURATION", "时长必须是大于零、最多 4 位的小时数") : null;
    if (type === "piece_rate" && !quantity.gt(0)) throw new UnprocessableEntityException({ code: "PRODUCTION_MEASUREMENT_QUANTITY_REQUIRED", message: "计件计量必须填写大于 0 的数量", details: [] });
    if (type === "time_rate" && !durationHours) throw new UnprocessableEntityException({ code: "PRODUCTION_MEASUREMENT_DURATION_REQUIRED", message: "计时计量必须填写大于 0 的时长（小时）", details: [] });
    if (!input.unit_price?.trim()) throw new UnprocessableEntityException({ code: "PRODUCTION_MEASUREMENT_UNIT_PRICE_REQUIRED", message: "请填写单价", details: [] });
    const unitPrice = this.decimal(input.unit_price, "INVALID_PRODUCTION_MEASUREMENT_UNIT_PRICE", "单价必须是非负十进制数，最多 4 位小数", true);
    const durationMinutes = durationHours ? durationHours.mul(60) : new Prisma.Decimal(0);
    const amount = type === "piece_rate" ? quantity.mul(unitPrice) : (durationHours as Prisma.Decimal).mul(unitPrice);
    this.assertStorable(durationMinutes, "INVALID_PRODUCTION_MEASUREMENT_DURATION", "时长超出可存储范围");
    this.assertStorable(amount, "INVALID_PRODUCTION_MEASUREMENT_AMOUNT", "金额超出可存储范围");

    const snapshot = {
      kind: SOURCE_KIND,
      employee_name: employee.name,
      measurement_type: type,
      specification_model: specificationModel,
      measurement_date: measurementDate.toISOString().slice(0, 10),
      duration_hours: durationHours ? this.trimZeros(durationHours.toFixed(4)) : "",
      quantity: quantity.toString(),
      unit_price: unitPrice.toString(),
      amount: amount.toString(),
    };
    return { employee, measurementDate, type, specificationModel, remark, quantity, durationMinutes, amount, snapshot };
  }

  /** 只允许操作带 standalone 标记、且订单/生产单都为空的记录；别的来源一律当不存在。 */
  private async requireStandalone(id: string) {
    const row = await this.prisma.productionPayrollSource.findFirst({
      where: { id, deletedAt: null, productionOrderId: null, orderNo: null },
      include: { employee: { select: { id: true, employeeNo: true, name: true } } },
    });
    if (!row || row.productionOrderId !== null || row.orderNo !== null || !this.isStandalone(row)) throw new NotFoundException({ code: "PRODUCTION_MEASUREMENT_NOT_FOUND", message: "生产计量不存在或已删除", details: [] });
    return row;
  }

  /** 历史行缺少快照单价时按金额反算，供 PATCH 合并原值时使用。 */
  private unitPriceText(row: SourceRow, snapshot: Record<string, string | null | undefined>) {
    const raw = snapshot.unit_price;
    if (typeof raw === "string" && raw.trim()) return raw.trim();
    const quantity = new Prisma.Decimal(row.quantity);
    const durationHours = new Prisma.Decimal(row.durationMinutes).div(60);
    if (row.wageMode === "time_rate" && durationHours.gt(0)) return row.amount.div(durationHours).toString();
    if (quantity.gt(0)) return row.amount.div(quantity).toString();
    return "";
  }

  private view(row: SourceRow) {
    const snapshot = this.snapshot(row);
    return {
      id: row.id,
      employee_id: row.employeeId,
      employee_no: row.employee?.employeeNo ?? "",
      worker_name: snapshot.employee_name ?? row.employee?.name ?? "",
      measurement_type: snapshot.measurement_type ?? row.wageMode,
      specification_model: snapshot.specification_model ?? "",
      measurement_date: snapshot.measurement_date ?? row.periodStart.toISOString().slice(0, 10),
      duration_hours: snapshot.duration_hours ?? this.hoursText(row.durationMinutes),
      quantity: row.quantity.toString(),
      unit_price: snapshot.unit_price ?? "",
      amount: row.amount.toString(),
      remark: row.remark ?? "",
      created_at: row.createdAt.toISOString(),
      updated_at: (row.updatedAt ?? row.createdAt).toISOString(),
    };
  }

  private isStandalone(row: { sourceSnapshot: Prisma.JsonValue }) {
    return this.snapshot(row).kind === SOURCE_KIND;
  }

  /** `source_snapshot` 是 JSON：历史行/异常行可能不是对象，一律按空对象处理，不让页面 500。 */
  private snapshot(row: { sourceSnapshot: Prisma.JsonValue }) {
    const value = row.sourceSnapshot;
    if (!value || typeof value !== "object" || Array.isArray(value)) return {} as Record<string, string | null | undefined>;
    return value as Record<string, string | null | undefined>;
  }

  private positiveInt(value: number | undefined, fallback: number) {
    return Number.isInteger(value) && (value as number) > 0 ? (value as number) : fallback;
  }

  private measurementType(value: string): MeasurementType {
    if (!MEASUREMENT_TYPES.includes(value as MeasurementType)) throw new UnprocessableEntityException({ code: "INVALID_PRODUCTION_MEASUREMENT_TYPE", message: "计量类型无效，请选择计件或计时", details: [] });
    return value as MeasurementType;
  }

  private measurementDate(value?: string) {
    if (!value) {
      const today = new Date();
      today.setUTCHours(0, 0, 0, 0);
      return today;
    }
    const date = this.date(value);
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    if (date > today) throw new UnprocessableEntityException({ code: "FUTURE_PRODUCTION_MEASUREMENT_DATE", message: "计量日期不能晚于今天", details: [] });
    return date;
  }

  private date(value: string) {
    const date = new Date(`${value}T00:00:00.000Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(date.valueOf())) throw new UnprocessableEntityException({ code: "INVALID_PRODUCTION_MEASUREMENT_DATE", message: "计量日期必须是有效日期", details: [] });
    return date;
  }

  private decimal(value: string, code: string, message: string, allowZero = false) {
    return parseQuantity(value, code, message, { allowZero });
  }

  private assertStorable(value: Prisma.Decimal, code: string, message: string) {
    if (new Prisma.Decimal(value).abs().gte(new Prisma.Decimal("1e14"))) throw new UnprocessableEntityException({ code, message, details: [] });
    return value;
  }

  private trimZeros(value: string) {
    return value.replace(/0+$/, "").replace(/\.$/, "");
  }

  private hoursText(durationMinutes: Prisma.Decimal | null | undefined) {
    if (durationMinutes === null || durationMinutes === undefined) return "";
    const hours = new Prisma.Decimal(durationMinutes).div(60);
    const text = this.trimZeros(hours.toFixed(4));
    return text !== "0" || hours.isZero() ? text : this.trimZeros(hours.toFixed(8));
  }
}
