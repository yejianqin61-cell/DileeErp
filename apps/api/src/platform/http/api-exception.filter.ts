import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from "@nestjs/common";
import type { Request, Response } from "express";

type ExceptionPayload = { code?: string; message?: string | string[]; details?: unknown[] };

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(ApiExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const context = host.switchToHttp();
    const request = context.getRequest<Request>();
    const response = context.getResponse<Response>();
    // SSE（business-query-agent）流中途出错时响应已提交：只终止连接，写 JSON 会再报写头错误。
    if (response.headersSent) {
      response.end();
      return;
    }
    const isUniqueViolation = exception && typeof exception === "object" && "code" in exception && exception.code === "P2002";
    const status = isUniqueViolation ? HttpStatus.CONFLICT : exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
    if (status >= HttpStatus.INTERNAL_SERVER_ERROR) {
      const error = exception instanceof Error ? exception : new Error(String(exception));
      this.logger.error(`${request.method} ${request.url}`, error.stack);
    }
    const payload = isUniqueViolation ? this.uniquePayload(exception) : exception instanceof HttpException ? exception.getResponse() : undefined;
    const normalized = this.normalizePayload(payload, status);
    /**
     * 4xx 也要留痕（2026-12-01 用户报「有库存，无法领料」的教训）。
     *
     * 以前只有 5xx 记日志。可 4xx 才是**用户真正撞上的那些拒绝**（库存不足、状态不对、
     * 权限不够、参数被业务规则否掉），它们只回给前端一句 toast，服务端一个字都不留。
     * 于是排查时只知道「用户点了保存、得到 422」，不知道是哪个 code、哪个物料、差多少 ——
     * 只能靠人工连生产库重算一遍，这次就这么花了几十分钟。
     *
     * 打 point：warn 级、单行、只带 code 与首行 message + request_id。
     * 不打印 details（可能很大）与堆栈（4xx 是预期内的业务拒绝，不是故障）。
     * 401/404 也记：它们能暴露「会话过期」与「前端调了不存在/被删的路由」两类常见问题。
     */
    if (status >= 400 && status < HttpStatus.INTERNAL_SERVER_ERROR) {
      const message = typeof normalized.message === "string" ? normalized.message.split("\n")[0].slice(0, 200) : "";
      this.logger.warn(
        `${status} ${request.method} ${request.url} code=${normalized.code} request_id=${request.header("x-request-id") ?? "-"} ${message}`,
      );
    }
    response.status(status).json({
      error: normalized,
      meta: { path: request.url, request_id: request.header("x-request-id") },
    });
  }

  private uniquePayload(exception: unknown) {
    const target = exception && typeof exception === "object" && "meta" in exception && Array.isArray((exception as { meta?: { target?: unknown } }).meta?.target)
      ? (exception as { meta: { target: string[] } }).meta.target
      : [];
    const labels: Record<string, string> = { idempotency_key: "幂等键", employee_no: "员工编号", operation_code: "工序编码", production_order_no: "生产单号", purchase_order_no: "采购单号", receipt_no: "到货单号", inbound_no: "入库单号", material_code: "物料编码", production_order_operation_id: "工序与日期组合", operation_daily_reports_active_business_key: "工序与日期组合", employee_daily_reports_active_business_key: "员工/工序/日期/计薪方式组合" };
    const field = target[0];
    const label = field ? labels[field] ?? field : "业务唯一字段";
    const objectType = field === "idempotency_key" || field === "production_order_operation_id" || field === "employee_daily_reports_active_business_key" ? "工序员工日报" : field === "operation_daily_reports_active_business_key" ? "工序日报" : "业务记录";
    return { code: "UNIQUE_VALUE_CONFLICT", message: `${objectType}的${label}已存在，请检查后重试`, details: [{ object: objectType, field: field ?? null, field_label: label, target }] };
  }

  private normalizePayload(payload: unknown, status: number) {
    if (typeof payload === "string") return { code: this.errorCode(status), message: payload, details: [] };

    const candidate = payload && typeof payload === "object" ? payload as ExceptionPayload : {};
    const message = Array.isArray(candidate.message) ? "请求参数校验失败" : candidate.message ?? (status === 500 ? "服务器内部错误" : "请求处理失败");
    const details = candidate.details ?? (Array.isArray(candidate.message) ? candidate.message.map((item) => ({ message: item })) : []);
    return { code: candidate.code ?? this.errorCode(status), message, details };
  }

  private errorCode(status: number) {
    if (status === 400) return "VALIDATION_ERROR";
    if (status === 401) return "UNAUTHENTICATED";
    if (status === 403) return "FORBIDDEN";
    if (status === 404) return "NOT_FOUND";
    if (status === 409) return "CONFLICT";
    if (status === 422) return "BUSINESS_RULE_VIOLATION";
    return "REQUEST_ERROR";
  }
}
