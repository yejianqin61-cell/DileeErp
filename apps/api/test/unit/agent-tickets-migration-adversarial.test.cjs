const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const { PrismaClient } = require("@prisma/client");

const testDbUrl = process.env.TEST_DATABASE_URL;
const isUniqueError = (err) => Boolean(err && (err.code === "P2002" || /23505|unique/i.test(String(err.message))));
const isFkError = (err) => Boolean(err && (err.code === "P2003" || /23503|foreign key/i.test(String(err.message))));
const isValueTooLong = (err) => Boolean(err && (err.code === "P2000" || /22001|value too long/i.test(String(err.message))));

const withPrisma = async (fn) => {
  const prisma = new PrismaClient({ datasources: { db: { url: testDbUrl } } });
  try {
    return await fn(prisma);
  } finally {
    await prisma.$disconnect();
  }
};

test("并发重复提交同一 (requester_id, client_request_id) 仅一条成功", { skip: !testDbUrl }, async () => {
  await withPrisma(async (prisma) => {
    const requesterId = randomUUID();
    const clientRequestId = `req-${randomUUID()}`;
    const createdIds = [];
    try {
      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () => {
          const id = randomUUID();
          return prisma
            .$executeRawUnsafe(
              `INSERT INTO "agent_tickets" ("id", "source", "requester_id", "title", "original_text", "client_request_id", "updated_at") VALUES ($1::uuid, 'web', $2::uuid, 't', 'body', $3, NOW())`,
              id,
              requesterId,
              clientRequestId
            )
            .then(() => {
              createdIds.push(id);
              return id;
            });
        })
      );
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 9);
      for (const r of rejected) assert.ok(isUniqueError(r.reason), String(r.reason));
    } finally {
      if (createdIds.length) {
        await prisma.$executeRawUnsafe(`DELETE FROM "agent_tickets" WHERE "id" = ANY($1::uuid[])`, createdIds);
      }
    }
  });
});

test("bot_ticket_id 唯一约束与 NULL 放行，requester_id 为 NULL 时相同 client_request_id 可并存", { skip: !testDbUrl }, async () => {
  await withPrisma(async (prisma) => {
    const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const botId = `tk_${randomUUID().slice(0, 12)}`;
    const reqKey = `dup-${randomUUID().slice(0, 12)}`;
    try {
      await prisma.$executeRawUnsafe(
        `INSERT INTO "agent_tickets" ("id", "source", "requester_id", "bot_ticket_id", "title", "original_text", "client_request_id", "updated_at") VALUES ($1::uuid, 'feishu', NULL, $2, 't1', 'b1', $3, NOW())`,
        ids[0],
        botId,
        reqKey
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO "agent_tickets" ("id", "source", "requester_id", "bot_ticket_id", "title", "original_text", "client_request_id", "updated_at") VALUES ($1::uuid, 'feishu', NULL, NULL, 't2', 'b2', $2, NOW())`,
        ids[1],
        reqKey
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO "agent_tickets" ("id", "source", "requester_id", "bot_ticket_id", "title", "original_text", "client_request_id", "updated_at") VALUES ($1::uuid, 'web', NULL, NULL, 't3', 'b3', NULL, NOW())`,
        ids[2]
      );
      await assert.rejects(
        () =>
          prisma.$executeRawUnsafe(
            `INSERT INTO "agent_tickets" ("id", "source", "requester_id", "bot_ticket_id", "title", "original_text", "updated_at") VALUES ($1::uuid, 'feishu', NULL, $2, 't4', 'b4', NOW())`,
            ids[3],
            botId
          ),
        isUniqueError
      );
      const rows = await prisma.$queryRawUnsafe(
        `SELECT "id" FROM "agent_tickets" WHERE "id" = ANY($1::uuid[])`,
        ids.slice(0, 3)
      );
      assert.equal(rows.length, 3);
    } finally {
      await prisma.$executeRawUnsafe(`DELETE FROM "agent_tickets" WHERE "id" = ANY($1::uuid[])`, ids);
    }
  });
});

test("存在子记录时删除 agent_tickets 被 ON DELETE RESTRICT 拒绝", { skip: !testDbUrl }, async () => {
  await withPrisma(async (prisma) => {
    const ticketId = randomUUID();
    const userId = randomUUID();
    const cases = [
      {
        name: "messages",
        insert: () =>
          prisma.$executeRawUnsafe(
            `INSERT INTO "agent_ticket_messages" ("id", "ticket_id", "kind", "body") VALUES ($1::uuid, $2::uuid, 'original', 'hi')`,
            randomUUID(),
            ticketId
          ),
        cleanup: () => prisma.$executeRawUnsafe(`DELETE FROM "agent_ticket_messages" WHERE "ticket_id" = $1::uuid`, ticketId),
      },
      {
        name: "commands",
        insert: () =>
          prisma.$executeRawUnsafe(
            `INSERT INTO "agent_ticket_commands" ("id", "ticket_id", "type", "payload", "actor_id", "updated_at") VALUES ($1::uuid, $2::uuid, 'submit', '{}'::jsonb, $3::uuid, NOW())`,
            randomUUID(),
            ticketId,
            userId
          ),
        cleanup: () => prisma.$executeRawUnsafe(`DELETE FROM "agent_ticket_commands" WHERE "ticket_id" = $1::uuid`, ticketId),
      },
      {
        name: "events",
        insert: () =>
          prisma.$executeRawUnsafe(
            `INSERT INTO "agent_ticket_events" ("id", "ticket_id", "seq", "type", "data", "at") VALUES ($1::uuid, $2::uuid, 1, 'snapshot', '{}'::jsonb, NOW())`,
            randomUUID(),
            ticketId
          ),
        cleanup: () => prisma.$executeRawUnsafe(`DELETE FROM "agent_ticket_events" WHERE "ticket_id" = $1::uuid`, ticketId),
      },
      {
        name: "notifications",
        insert: () =>
          prisma.$executeRawUnsafe(
            `INSERT INTO "agent_notifications" ("id", "user_id", "ticket_id", "kind", "dedupe_key", "updated_at") VALUES ($1::uuid, $2::uuid, $3::uuid, 'failed', $4, NOW())`,
            randomUUID(),
            userId,
            ticketId,
            `${ticketId}:failed:1`
          ),
        cleanup: () => prisma.$executeRawUnsafe(`DELETE FROM "agent_notifications" WHERE "ticket_id" = $1::uuid`, ticketId),
      },
    ];
    try {
      await prisma.$executeRawUnsafe(
        `INSERT INTO "agent_tickets" ("id", "source", "title", "original_text", "updated_at") VALUES ($1::uuid, 'web', 't', 'b', NOW())`,
        ticketId
      );
      for (const c of cases) {
        await c.insert();
        await assert.rejects(
          () => prisma.$executeRawUnsafe(`DELETE FROM "agent_tickets" WHERE "id" = $1::uuid`, ticketId),
          isFkError,
          c.name
        );
        await c.cleanup();
      }
    } finally {
      for (const c of cases) await c.cleanup();
      await prisma.$executeRawUnsafe(`DELETE FROM "agent_tickets" WHERE "id" = $1::uuid`, ticketId);
    }
  });
});

test("并发写入 commands 与 events 获得唯一 queue_no/ingest_no 且默认字段正确", { skip: !testDbUrl }, async () => {
  await withPrisma(async (prisma) => {
    const ticketId = randomUUID();
    const actorId = randomUUID();
    try {
      await prisma.$executeRawUnsafe(
        `INSERT INTO "agent_tickets" ("id", "source", "title", "original_text", "updated_at") VALUES ($1::uuid, 'web', 't', 'b', NOW())`,
        ticketId
      );
      const [ticket] = await prisma.$queryRawUnsafe(
        `SELECT "visibility", "last_seq", "created_at" FROM "agent_tickets" WHERE "id" = $1::uuid`,
        ticketId
      );
      assert.equal(ticket.visibility, "normal");
      assert.equal(ticket.last_seq, 0);
      assert.ok(ticket.created_at instanceof Date);

      await Promise.all(
        Array.from({ length: 10 }, () =>
          prisma.$executeRawUnsafe(
            `INSERT INTO "agent_ticket_commands" ("id", "ticket_id", "type", "payload", "actor_id", "updated_at") VALUES ($1::uuid, $2::uuid, 'append', '{}'::jsonb, $3::uuid, NOW())`,
            randomUUID(),
            ticketId,
            actorId
          )
        )
      );
      const cmds = await prisma.$queryRawUnsafe(
        `SELECT "queue_no", "state", "attempt" FROM "agent_ticket_commands" WHERE "ticket_id" = $1::uuid`,
        ticketId
      );
      assert.equal(cmds.length, 10);
      assert.equal(new Set(cmds.map((c) => String(c.queue_no))).size, 10);
      for (const c of cmds) {
        assert.equal(c.state, "pending");
        assert.equal(c.attempt, 0);
      }

      await Promise.all(
        Array.from({ length: 10 }, (_, idx) =>
          prisma.$executeRawUnsafe(
            `INSERT INTO "agent_ticket_events" ("id", "ticket_id", "seq", "type", "data", "at") VALUES ($1::uuid, $2::uuid, $3, 'progress', '{}'::jsonb, NOW())`,
            randomUUID(),
            ticketId,
            idx + 1
          )
        )
      );
      const evs = await prisma.$queryRawUnsafe(
        `SELECT "ingest_no" FROM "agent_ticket_events" WHERE "ticket_id" = $1::uuid`,
        ticketId
      );
      assert.equal(evs.length, 10);
      assert.equal(new Set(evs.map((e) => String(e.ingest_no))).size, 10);
    } finally {
      await prisma.$executeRawUnsafe(`DELETE FROM "agent_ticket_commands" WHERE "ticket_id" = $1::uuid`, ticketId);
      await prisma.$executeRawUnsafe(`DELETE FROM "agent_ticket_events" WHERE "ticket_id" = $1::uuid`, ticketId);
      await prisma.$executeRawUnsafe(`DELETE FROM "agent_tickets" WHERE "id" = $1::uuid`, ticketId);
    }
  });
});

test("字符串列长度边界精确生效，超长被拒绝", { skip: !testDbUrl }, async () => {
  await withPrisma(async (prisma) => {
    const ticketId = randomUUID();
    const userId = randomUUID();
    const extraId = randomUUID();
    try {
      await prisma.$executeRawUnsafe(
        `INSERT INTO "agent_tickets" ("id", "source", "title", "original_text", "page_path", "ticket_no", "updated_at") VALUES ($1::uuid, 'web', $2, 'body', $3, $4, NOW())`,
        ticketId,
        "a".repeat(120),
        "/" + "p".repeat(299),
        "T".repeat(20)
      );
      await assert.rejects(
        () =>
          prisma.$executeRawUnsafe(
            `INSERT INTO "agent_tickets" ("id", "source", "title", "original_text", "updated_at") VALUES ($1::uuid, 'web', $2, 'body', NOW())`,
            extraId,
            "a".repeat(121)
          ),
        isValueTooLong
      );
      await assert.rejects(
        () =>
          prisma.$executeRawUnsafe(
            `INSERT INTO "agent_tickets" ("id", "source", "title", "original_text", "page_path", "updated_at") VALUES ($1::uuid, 'web', 't', 'body', $2, NOW())`,
            extraId,
            "/" + "p".repeat(300)
          ),
        isValueTooLong
      );
      await assert.rejects(
        () =>
          prisma.$executeRawUnsafe(
            `INSERT INTO "agent_tickets" ("id", "source", "title", "original_text", "ticket_no", "updated_at") VALUES ($1::uuid, 'web', 't', 'body', $2, NOW())`,
            extraId,
            "T".repeat(21)
          ),
        isValueTooLong
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO "agent_notifications" ("id", "user_id", "ticket_id", "kind", "dedupe_key", "updated_at") VALUES ($1::uuid, $2::uuid, $3::uuid, 'not_live', $4, NOW())`,
        randomUUID(),
        userId,
        ticketId,
        "k".repeat(120)
      );
      await assert.rejects(
        () =>
          prisma.$executeRawUnsafe(
            `INSERT INTO "agent_notifications" ("id", "user_id", "ticket_id", "kind", "dedupe_key", "updated_at") VALUES ($1::uuid, $2::uuid, $3::uuid, 'not_live', $4, NOW())`,
            randomUUID(),
            userId,
            ticketId,
            "k".repeat(121)
          ),
        isValueTooLong
      );
    } finally {
      await prisma.$executeRawUnsafe(`DELETE FROM "agent_notifications" WHERE "ticket_id" = $1::uuid`, ticketId);
      await prisma.$executeRawUnsafe(`DELETE FROM "agent_tickets" WHERE "id" = ANY($1::uuid[])`, [ticketId, extraId]);
    }
  });
});

test("通知去重键按用户隔离，同用户重复冲突，心跳表主键唯一", { skip: !testDbUrl }, async () => {
  await withPrisma(async (prisma) => {
    const ticketId = randomUUID();
    const userA = randomUUID();
    const userB = randomUUID();
    const workerId = `w-${randomUUID().slice(0, 12)}`;
    const dedupeKey = `${ticketId}:not_live:3`;
    try {
      await prisma.$executeRawUnsafe(
        `INSERT INTO "agent_tickets" ("id", "source", "title", "original_text", "updated_at") VALUES ($1::uuid, 'web', 't', 'b', NOW())`,
        ticketId
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO "agent_notifications" ("id", "user_id", "ticket_id", "kind", "dedupe_key", "updated_at") VALUES ($1::uuid, $2::uuid, $3::uuid, 'not_live', $4, NOW())`,
        randomUUID(),
        userA,
        ticketId,
        dedupeKey
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO "agent_notifications" ("id", "user_id", "ticket_id", "kind", "dedupe_key", "updated_at") VALUES ($1::uuid, $2::uuid, $3::uuid, 'not_live', $4, NOW())`,
        randomUUID(),
        userB,
        ticketId,
        dedupeKey
      );
      await assert.rejects(
        () =>
          prisma.$executeRawUnsafe(
            `INSERT INTO "agent_notifications" ("id", "user_id", "ticket_id", "kind", "dedupe_key", "updated_at") VALUES ($1::uuid, $2::uuid, $3::uuid, 'not_live', $4, NOW())`,
            randomUUID(),
            userA,
            ticketId,
            dedupeKey
          ),
        isUniqueError
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO "agent_ticket_workers" ("worker_id", "version", "queue_length", "current_ticket_no", "last_seen_at") VALUES ($1, '1.0.0', 0, NULL, NOW())`,
        workerId
      );
      await assert.rejects(
        () =>
          prisma.$executeRawUnsafe(
            `INSERT INTO "agent_ticket_workers" ("worker_id", "version", "queue_length", "current_ticket_no", "last_seen_at") VALUES ($1, '1.0.1', 1, 'T-0001', NOW())`,
            workerId
          ),
        isUniqueError
      );
    } finally {
      await prisma.$executeRawUnsafe(`DELETE FROM "agent_ticket_workers" WHERE "worker_id" = $1`, workerId);
      await prisma.$executeRawUnsafe(`DELETE FROM "agent_notifications" WHERE "ticket_id" = $1::uuid`, ticketId);
      await prisma.$executeRawUnsafe(`DELETE FROM "agent_tickets" WHERE "id" = $1::uuid`, ticketId);
    }
  });
});
