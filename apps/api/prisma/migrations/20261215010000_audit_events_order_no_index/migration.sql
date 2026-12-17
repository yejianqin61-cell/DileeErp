-- 补齐订单时间线（OrderWorkbenchService.timeline）按 order_no + created_at 查询的复合索引，消除 audit_events 全表扫描。
-- order_no 为可空列（非订单级审计事件无单号），因此只建普通复合索引，不改任何数据或非空约束。
CREATE INDEX "audit_events_order_no_created_at_idx" ON "audit_events"("order_no", "created_at");
