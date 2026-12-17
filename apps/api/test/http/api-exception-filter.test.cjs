const assert = require("node:assert/strict");
const { test } = require("node:test");
const { ApiExceptionFilter } = require("../../dist/platform/http/api-exception.filter.js");

test("unique constraint errors identify the conflicting business field", () => {
  const filter = new ApiExceptionFilter();
  const response = { statusCode: 0, body: null, status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; } };
  filter.catch({ code: "P2002", meta: { target: ["idempotency_key"] } }, { switchToHttp: () => ({ getRequest: () => ({ method: "POST", url: "/production/employee-reports", header: () => "req-1" }), getResponse: () => response }) });
  assert.equal(response.statusCode, 409);
  assert.equal(response.body.error.code, "UNIQUE_VALUE_CONFLICT");
  assert.match(response.body.error.message, /工序员工日报/);
  assert.equal(response.body.error.details[0].field, "idempotency_key");
});

test("composite production alert conflicts use a business label", () => {
  const filter = new ApiExceptionFilter();
  const response = { statusCode: 0, body: null, status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; } };
  filter.catch({ code: "P2002", meta: { target: ["production_order_operation_id", "report_date", "alert_type"] } }, { switchToHttp: () => ({ getRequest: () => ({ method: "POST", url: "/production/employee-reports", header: () => "req-2" }), getResponse: () => response }) });
  assert.match(response.body.error.message, /工序员工日报/);
  assert.match(response.body.error.message, /工序与日期组合/);
});

// ── 4xx 必须留痕（2026-12-01 用户报「有库存，无法领料」）──────────────────
// 以前只对 5xx 记日志。可用户真正撞上的是 4xx（库存不足、状态不对、权限不够），
// 那些拒绝只回给前端一句 toast，服务端一个字都不留 —— 排查时只知道「用户点了保存得到 422」，
// 不知道是哪个 code、差多少，只能人工连生产库重算。这里钉住「4xx 也会被 warn 记录」。
test("4xx 业务拒绝会被记为 warn 日志（带 code 与 request_id）", () => {
  const filter = new ApiExceptionFilter();
  const logged = [];
  filter.logger.warn = (message) => logged.push(String(message));
  const response = { statusCode: 0, body: null, status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; } };
  const { UnprocessableEntityException } = require("@nestjs/common");
  const exception = new UnprocessableEntityException({ code: "INSUFFICIENT_INVENTORY", message: "原料库存不足：A 当前可领 1200码、本次需领 1600码、还差 400码", details: [] });
  filter.catch(exception, { switchToHttp: () => ({ getRequest: () => ({ method: "POST", url: "/production/material-movements/x/submit", header: () => "req-422" }), getResponse: () => response }) });

  assert.equal(response.statusCode, 422);
  const line = logged.find((item) => item.includes("422"));
  assert.ok(line, `4xx 必须留痕，实际日志：${JSON.stringify(logged)}`);
  assert.match(line, /INSUFFICIENT_INVENTORY/, "日志要有业务错误码，不能只有状态码");
  assert.match(line, /req-422/, "日志要带 request_id，才能和前端报错对上");
  assert.match(line, /还差 400/, "日志要带关键数字，否则仍然查不出原因");
});

test("5xx 仍然记 error（带堆栈），不因 4xx 的新分支而丢失", () => {
  const filter = new ApiExceptionFilter();
  const errors = [];
  filter.logger.error = (message) => errors.push(String(message));
  const response = { statusCode: 0, body: null, status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; } };
  filter.catch(new Error("boom"), { switchToHttp: () => ({ getRequest: () => ({ method: "GET", url: "/x", header: () => "req-500" }), getResponse: () => response }) });
  assert.equal(response.statusCode, 500);
  assert.ok(errors.some((item) => item.includes("GET") && item.includes("/x")));
});