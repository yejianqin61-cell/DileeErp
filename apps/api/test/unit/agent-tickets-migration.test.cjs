const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { randomUUID } = require("node:crypto");
const { PrismaClient } = require("@prisma/client");
const { liveUniqueGuards, columnsOf } = require("../helpers/migration-guards.cjs");

const prismaRoot = join(__dirname, "..", "..", "prisma");
const migrationPath = join(prismaRoot, "migrations", "20261230210000_agent_tickets", "migration.sql");
const read = (path) => readFileSync(path, "utf8");

const TABLES = [
  "agent_tickets",
  "agent_ticket_messages",
  "agent_ticket_commands",
  "agent_ticket_events",
  "agent_notifications",
  "agent_ticket_workers",
];

const testDbUrl = process.env.TEST_DATABASE_URL;

test("迁移 SQL 只新增六张表，不含 DROP、改旧表、UPDATE、DELETE", () => {
  const sql = read(migrationPath);
  for (const table of TABLES) {
    assert.match(sql, new RegExp(`CREATE TABLE "${table}"`));
  }
  assert.doesNotMatch(sql, /\bDROP\b/i);
  assert.doesNotMatch(sql, /\bUPDATE\b(?!\s+CASCADE)/i);
  assert.doesNotMatch(sql, /\bDELETE\b(?!\s+RESTRICT)/i);
  const alters = sql.match(/ALTER TABLE\s+"([^"]+)"/gi) ?? [];
  for (const stmt of alters) {
    const table = /ALTER TABLE\s+"([^"]+)"/i.exec(stmt)[1];
    assert.ok(TABLES.includes(table), `unexpected ALTER TABLE on ${table}`);
  }
});

test("schema 与迁移包含全部六个模型和唯一索引", () => {
  const schema = read(join(prismaRoot, "schema.prisma"));
  const models = [
    ["AgentTicket", "agent_tickets"],
    ["AgentTicketMessage", "agent_ticket_messages"],
    ["AgentTicketCommand", "agent_ticket_commands"],
    ["AgentTicketEvent", "agent_ticket_events"],
    ["AgentNotification", "agent_notifications"],
    ["AgentTicketWorker", "agent_ticket_workers"],
  ];
  for (const [modelName, tableName] of models) {
    const block = new RegExp(`model ${modelName} \\{[\\s\\S]*?\\n\\}`).exec(schema)?.[0] ?? "";
    assert.match(block, new RegExp(`@@map\\("${tableName}"\\)`));
  }
  const guards = liveUniqueGuards(read(migrationPath))
    .map((g) => `${g.table}:${g.columns.join("+")}`)
    .sort();
  assert.deepEqual(guards, [
    "agent_notifications:user_id+dedupe_key",
    "agent_ticket_commands:queue_no",
    "agent_ticket_commands:ticket_id+client_request_id",
    "agent_ticket_events:ingest_no",
    "agent_ticket_events:ticket_id+seq",
    "agent_ticket_messages:ticket_id+client_request_id",
    "agent_tickets:bot_ticket_id",
    "agent_tickets:requester_id+client_request_id",
    "agent_tickets:ticket_no",
  ]);
});

test("迁移 SQL 不含 TRUNCATE", () => {
  assert.doesNotMatch(read(migrationPath), /\bTRUNCATE\b/i);
});

test("visibility 默认值为 normal", () => {
  const sql = read(migrationPath);
  const schema = read(join(prismaRoot, "schema.prisma"));
  const block = /model AgentTicket \{[\s\S]*?\n\}/.exec(schema)?.[0] ?? "";
  assert.match(sql, /"visibility"\s+VARCHAR\(10\)\s+NOT NULL\s+DEFAULT\s+'normal'/);
  assert.match(block, /visibility\s+String\s+@default\("normal"\)\s+@db\.VarChar\(10\)/);
});

test("schema 与迁移包含全部普通索引", () => {
  const sql = read(migrationPath);
  const schema = read(join(prismaRoot, "schema.prisma"));
  const sqlIndexes = [];
  for (const stmt of sql.split(";")) {
    const match = /CREATE INDEX(?: IF NOT EXISTS)?\s+"?([\w.]+)"?\s+ON\s+"?([\w.]+)"?\s*\(([^)]*)\)/i.exec(stmt);
    if (!match) continue;
    sqlIndexes.push(`${match[2].replace(/"/g, "")}:${columnsOf(match[3]).join("+")}`);
  }
  sqlIndexes.sort();
  assert.deepEqual(sqlIndexes, [
    "agent_notifications:ticket_id+read_at",
    "agent_notifications:user_id+created_at",
    "agent_notifications:user_id+read_at",
    "agent_ticket_commands:state+queue_no",
    "agent_ticket_commands:ticket_id+queue_no",
    "agent_ticket_events:type+created_at",
    "agent_ticket_messages:ticket_id+created_at",
    "agent_tickets:exec_state",
    "agent_tickets:requester_id+updated_at",
    "agent_tickets:revert_of_ticket_id",
    "agent_tickets:updated_at+id",
  ]);
  const models = [
    ["AgentTicket", "agent_tickets"],
    ["AgentTicketMessage", "agent_ticket_messages"],
    ["AgentTicketCommand", "agent_ticket_commands"],
    ["AgentTicketEvent", "agent_ticket_events"],
    ["AgentNotification", "agent_notifications"],
    ["AgentTicketWorker", "agent_ticket_workers"],
  ];
  const schemaIndexes = [];
  for (const [modelName, tableName] of models) {
    const block = new RegExp(`model ${modelName} \\{[\\s\\S]*?\\n\\}`).exec(schema)?.[0] ?? "";
    for (const m of block.matchAll(/@@index\(\[([^\]]+)\]\)/g)) {
      schemaIndexes.push(`${tableName}:${m[1].split(",").map((s) => s.trim()).join("+")}`);
    }
  }
  schemaIndexes.sort();
  assert.deepEqual(schemaIndexes, [
    "agent_notifications:ticketId+readAt",
    "agent_notifications:userId+createdAt",
    "agent_notifications:userId+readAt",
    "agent_ticket_commands:state+queueNo",
    "agent_ticket_commands:ticketId+queueNo",
    "agent_ticket_events:type+createdAt",
    "agent_ticket_messages:ticketId+createdAt",
    "agent_tickets:execState",
    "agent_tickets:requesterId+updatedAt",
    "agent_tickets:revertOfTicketId",
    "agent_tickets:updatedAt+id",
  ]);
});

test("脱敏脚本一并清空六张表", () => {
  const script = read(join(__dirname, "..", "..", "..", "..", "scripts", "snapshot", "desensitize.sql"));
  const truncates = script.split("\n").filter((line) => line.startsWith("TRUNCATE")).join("\n");
  for (const table of TABLES) assert.ok(truncates.includes(table), table);
});

test("六张表在真实 PostgreSQL 中存在", { skip: !testDbUrl }, async () => {
  const prisma = new PrismaClient({ datasources: { db: { url: testDbUrl } } });
  try {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1::text[]) ORDER BY table_name`,
      TABLES
    );
    assert.deepEqual(rows.map((r) => r.table_name), [...TABLES].sort());
  } finally {
    await prisma.$disconnect();
  }
});

test("同一 (ticket_id, seq) 插入两次触发唯一冲突", { skip: !testDbUrl }, async () => {
  const prisma = new PrismaClient({ datasources: { db: { url: testDbUrl } } });
  const ticketId = randomUUID();
  try {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "agent_tickets" ("id", "source", "title", "original_text", "updated_at") VALUES ($1::uuid, 'web', 't1', 'body1', NOW())`,
      ticketId
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "agent_ticket_events" ("id", "ticket_id", "seq", "type", "data", "at") VALUES ($1::uuid, $2::uuid, 1, 'snapshot', '{}'::jsonb, NOW())`,
      randomUUID(),
      ticketId
    );
    await assert.rejects(
      () =>
        prisma.$executeRawUnsafe(
          `INSERT INTO "agent_ticket_events" ("id", "ticket_id", "seq", "type", "data", "at") VALUES ($1::uuid, $2::uuid, 1, 'snapshot', '{}'::jsonb, NOW())`,
          randomUUID(),
          ticketId
        ),
      (err) => err && (err.code === "P2002" || /23505|unique/i.test(String(err.message)))
    );
  } finally {
    await prisma.$executeRawUnsafe(`DELETE FROM "agent_ticket_events" WHERE "ticket_id" = $1::uuid`, ticketId);
    await prisma.$executeRawUnsafe(`DELETE FROM "agent_tickets" WHERE "id" = $1::uuid`, ticketId);
    await prisma.$disconnect();
  }
});

test("两行 ticket_no 为空都可成功插入", { skip: !testDbUrl }, async () => {
  const prisma = new PrismaClient({ datasources: { db: { url: testDbUrl } } });
  const id1 = randomUUID();
  const id2 = randomUUID();
  try {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "agent_tickets" ("id", "source", "title", "original_text", "ticket_no", "updated_at") VALUES ($1::uuid, 'web', 't1', 'body1', NULL, NOW())`,
      id1
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "agent_tickets" ("id", "source", "title", "original_text", "ticket_no", "updated_at") VALUES ($1::uuid, 'web', 't2', 'body2', NULL, NOW())`,
      id2
    );
    const rows = await prisma.$queryRawUnsafe(
      `SELECT "id" FROM "agent_tickets" WHERE "id" = ANY($1::uuid[])`,
      [id1, id2]
    );
    assert.equal(rows.length, 2);
  } finally {
    await prisma.$executeRawUnsafe(`DELETE FROM "agent_tickets" WHERE "id" = ANY($1::uuid[])`, [id1, id2]);
    await prisma.$disconnect();
  }
});
