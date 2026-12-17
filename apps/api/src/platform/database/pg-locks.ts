/**
 * PostgreSQL 事务级行锁与咨询锁平台原语。
 *
 * 业务模块（`src/modules/**`）严禁直接调用 `$queryRawUnsafe` / `$executeRawUnsafe`，
 * 一律通过本模块经表名白名单校验后加锁：
 *   1. `lockRowForUpdate`：编译期联合类型 + 运行期白名单双重校验表名，参数化 `$1::uuid`，杜绝拼接注入；
 *   2. `advisoryXactLock`：内部固定走 `$executeRaw*`，规避 Prisma `$queryRaw*` 反序列化 `void` 列抛 500 的故障。
 */

import { Prisma } from "@prisma/client";

export const LOCKABLE_TABLES = new Set([
  "units",
  "materials",
  "suppliers",
  "stocktakes",
  "sales_orders",
  "purchase_orders",
  "purchase_order_items",
  "production_orders",
  "outsource_logistics_batches",
  "raw_material_movements",
  "vouchers",
] as const);

export type LockableTable =
  | "units"
  | "materials"
  | "suppliers"
  | "stocktakes"
  | "sales_orders"
  | "purchase_orders"
  | "purchase_order_items"
  | "production_orders"
  | "outsource_logistics_batches"
  | "raw_material_movements"
  | "vouchers";

export type QueryRawCapableTx = {
  $queryRawUnsafe?: (query: string, ...values: unknown[]) => Promise<unknown>;
  $queryRaw?: (query: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) => Promise<unknown>;
};

export type ExecuteRawCapableTx = {
  $executeRawUnsafe?: (query: string, ...values: unknown[]) => Promise<unknown>;
  $executeRaw?: (query: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) => Promise<unknown>;
};

/** 锁定指定表中的单行记录（必须在 `$transaction` 回调内调用）。 */
export async function lockRowForUpdate(tx: QueryRawCapableTx, table: LockableTable, id: string): Promise<void> {
  if (!LOCKABLE_TABLES.has(table)) {
    throw new Error(`Disallowed table for FOR UPDATE lock: ${String(table)}`);
  }
  if (typeof tx.$queryRawUnsafe === "function") {
    await tx.$queryRawUnsafe(`SELECT id FROM ${table} WHERE id = $1::uuid FOR UPDATE`, id);
    return;
  }
  if (typeof tx.$queryRaw === "function") {
    await tx.$queryRaw`SELECT id FROM ${Prisma.raw(table)} WHERE id = ${id}::uuid FOR UPDATE`;
    return;
  }
  throw new TypeError("Transaction client does not support $queryRawUnsafe or $queryRaw");
}

/** 获取当前事务作用域的 PostgreSQL 咨询锁（事务结束自动释放）。 */
export async function advisoryXactLock(tx: ExecuteRawCapableTx, lockKey: string): Promise<void> {
  if (typeof tx.$executeRawUnsafe === "function") {
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1::text))`, lockKey);
    return;
  }
  if (typeof tx.$executeRaw === "function") {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}::text))`;
    return;
  }
  throw new TypeError("Transaction client does not support $executeRawUnsafe or $executeRaw");
}

/** 事务客户端具备 `$executeRaw*` 能力时获取咨询锁（兼容仅提供 `$queryRaw` 的轻量单测桩）。 */
export async function tryAdvisoryXactLock(tx: ExecuteRawCapableTx, lockKey: string): Promise<void> {
  if (typeof tx.$executeRawUnsafe === "function" || typeof tx.$executeRaw === "function") {
    await advisoryXactLock(tx, lockKey);
  }
}
