# T17 通用附件接口补齐权限

## 1. 任务位置

- **来源**：用户 2026-12-31 决定「先修附件权限」，上线前完成。
- **推进**：堵住 `/api/v1/attachments/:id` 的三处越权：下载、关联、删除。
- **先后**：基于 `governance/g0-g2`；上线等它完成。

## 2. 须知

**先读**

- `apps/api/src/platform/attachments/attachments.controller.ts`、`attachments.service.ts`：现在四个接口都只检查登录。
- `apps/api/src/platform/authorization/module-permission.guard.ts`：模块权限与「管理员级」怎么判定。
- `apps/api/src/modules/agent-tickets/tickets.service.ts` 的 `downloadAttachment`：工单附件自己的检查，以及它如何调用 `AttachmentsService.download`。
- `apps/web/components/production/material-movement-voucher.tsx`：唯一调用关联和删除接口的页面。
- `apps/api/test/integration/agent-tickets-public-api.test.cjs`：真实应用加真实库的测试怎么搭。

**已定**（PM 2026-12-31 裁定，不再讨论）

1. **上传**：不变，登录即可。
2. **下载**，满足任一条才放行，否则一律 404 `NOT_FOUND`「附件不存在」，与附件真的不存在时的响应完全相同：
   - 本人上传的附件；
   - 附件由**上传者本人**关联到一张存在且未删除的原料流转单（`raw_material_movement`），并且当前用户有 `production` 模块权限。他人建立的遗留关联不算。
   关联到工单（`agent_ticket`、`agent_ticket_message`）或任何其他类型，都不构成放行理由。工单附件只走工单自己的下载接口。
3. **关联**，按此顺序检查：
   - 附件不存在、已删除或不是本人上传：404 `NOT_FOUND`；
   - `entity_type` 不是 `raw_material_movement`：400 `INVALID_ATTACHMENT_TARGET`；
   - 没有 `production` 模块权限：403；
   - 原料流转单不存在或已删除：404 `ATTACHMENT_TARGET_NOT_FOUND`。
   工单附件由工单接口建立关联，不经过这里。
4. **删除**：只有上传者本人可以，其他人一律 404 `NOT_FOUND`。管理员也不例外。
5. **模块权限判定**只能有一份逻辑：与 `ModulePermissionGuard` 共用，管理员级照旧视为拥有全部模块，已删除的角色不算。
6. 路径里的 `:id` 不是 UUID 时返回 400，不能是 500。

**边界与测试缝**

- 只动 `platform/attachments`、`platform/authorization`（仅限抽出共用判定）和对应测试。不改前端、数据库结构、工单接口的行为。
- 测试缝：真实 HTTP 接口加真实 PostgreSQL，新建 `apps/api/test/integration/attachments-permission.test.cjs`。

**运行**

- `npm run build -w @dilee/api && npm run typecheck`
- `timeout 300 node --test --test-concurrency=1 apps/api/test/integration/attachments-permission.test.cjs apps/api/test/integration/agent-tickets-*.test.cjs`
- `timeout 600 npm run test:unit:api`
- `timeout 300 npm run test:unit --workspace=@dilee/web -- material-movement-voucher`

**停止条件**

- 发现有其他代码或页面在用通用下载、关联或删除接口，而上面的规则会让它失效：停下并报告。
- 必须改工单接口或现有测试的预期才能通过：停下并报告。`authorization-matrix-contract.test.cjs` 里 `attachments.download` 的 `note` 说明文字可以更新，预期状态码不变。

## 3. 步骤

1. 读完上面的文件，用一句话复述任务。
2. 写用例 1 的失败测试，确认它在现有代码上返回 200。
3. 抽出共用的模块权限判定，守卫改为调用它，跑单元测试确认行为不变。
4. 实现下载规则，再补用例 2 至 5，先红后绿。
5. 实现关联和删除规则，补用例 6 至 11，先红后绿。
6. 跑全部运行命令，提交一次。

## 4. 用例

| 编号 | 输入 | 期望 |
|---|---|---|
| 1 | 乙下载甲上传、未关联的附件 | 404，响应体与随机 UUID 的一致，不含文件名 |
| 2 | 甲下载自己的附件 | 200，内容一致 |
| 3 | 财务可见工单的附件：无权查看的乙走通用接口；工单提出人走工单接口 | 404；200 |
| 4 | 流转单凭证：有生产权限的乙；只有销售权限的丙；流转单删除后的乙 | 200；404；404 |
| 5 | 管理员通过通用接口下载他人的工单附件 | 404 |
| 6 | 乙把甲的附件关联到流转单，或关联到乙自己的工单 | 都是 404，不产生关联行 |
| 7 | 甲把自己的附件用通用接口关联到 `agent_ticket` | 400，不产生关联行 |
| 8 | 甲有生产权限，关联到存在的流转单；关联到不存在的流转单 | 成功；404 |
| 9 | 只有销售权限的丙把自己的附件关联到流转单 | 403，不产生关联行 |
| 10 | 乙删除甲的附件；管理员删除甲的附件；甲删除自己的 | 404；404；成功，之后甲下载 404 |
| 11 | `:id` 为 `abc` 的下载、关联、删除 | 都是 400 |
| 12 | 库里有一条由乙建立的遗留关联，把甲的附件挂到流转单；有生产权限的乙下载 | 404 |

## 5. 修订记录

- 2026-12-31 首轮评审后：遗留的他人关联不放行；通用接口的 404 沿用原错误码 `NOT_FOUND`，与现有接口契约测试一致。
