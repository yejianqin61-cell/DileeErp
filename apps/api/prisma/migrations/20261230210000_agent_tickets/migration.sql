CREATE TABLE "agent_tickets" (
  "id" UUID NOT NULL,
  "bot_ticket_id" VARCHAR(64),
  "ticket_no" VARCHAR(20),
  "source" VARCHAR(10) NOT NULL,
  "requester_id" UUID,
  "title" VARCHAR(120) NOT NULL,
  "original_text" TEXT NOT NULL,
  "brief" TEXT,
  "module" VARCHAR(20),
  "page_path" VARCHAR(300),
  "visibility" VARCHAR(10) NOT NULL DEFAULT 'normal',
  "client_request_id" VARCHAR(64),
  "exec_state" VARCHAR(20),
  "exec_snapshot" JSONB,
  "last_seq" INTEGER NOT NULL DEFAULT 0,
  "live_release" VARCHAR(64),
  "live_at" TIMESTAMP(3),
  "accepted_at" TIMESTAMP(3),
  "accepted_by" UUID,
  "acceptance_kind" VARCHAR(20),
  "cancelled_at" TIMESTAMP(3),
  "revert_of_ticket_id" UUID,
  "reverted_by_ticket_no" VARCHAR(20),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "agent_tickets_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "agent_ticket_messages" (
  "id" UUID NOT NULL,
  "ticket_id" UUID NOT NULL,
  "author_id" UUID,
  "kind" VARCHAR(20) NOT NULL,
  "body" TEXT NOT NULL,
  "client_request_id" VARCHAR(64),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "agent_ticket_messages_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "agent_ticket_commands" (
  "id" UUID NOT NULL,
  "ticket_id" UUID NOT NULL,
  "queue_no" BIGSERIAL NOT NULL,
  "type" VARCHAR(20) NOT NULL,
  "payload" JSONB NOT NULL,
  "actor_id" UUID NOT NULL,
  "client_request_id" VARCHAR(64),
  "state" VARCHAR(12) NOT NULL DEFAULT 'pending',
  "attempt" INTEGER NOT NULL DEFAULT 0,
  "lease_until" TIMESTAMP(3),
  "leased_by" VARCHAR(80),
  "result" JSONB,
  "settled_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "agent_ticket_commands_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "agent_ticket_events" (
  "id" UUID NOT NULL,
  "ingest_no" BIGSERIAL NOT NULL,
  "ticket_id" UUID NOT NULL,
  "seq" INTEGER NOT NULL,
  "type" VARCHAR(20) NOT NULL,
  "data" JSONB NOT NULL,
  "at" TIMESTAMP(3) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "agent_ticket_events_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "agent_notifications" (
  "id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "ticket_id" UUID NOT NULL,
  "kind" VARCHAR(30) NOT NULL,
  "dedupe_key" VARCHAR(120) NOT NULL,
  "read_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "agent_notifications_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "agent_ticket_workers" (
  "worker_id" VARCHAR(80) NOT NULL,
  "version" VARCHAR(80) NOT NULL,
  "queue_length" INTEGER NOT NULL,
  "current_ticket_no" VARCHAR(20),
  "last_seen_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "agent_ticket_workers_pkey" PRIMARY KEY ("worker_id")
);

CREATE UNIQUE INDEX "agent_tickets_bot_ticket_id_key" ON "agent_tickets"("bot_ticket_id");
CREATE UNIQUE INDEX "agent_tickets_ticket_no_key" ON "agent_tickets"("ticket_no");
CREATE UNIQUE INDEX "agent_tickets_requester_id_client_request_id_key" ON "agent_tickets"("requester_id", "client_request_id");
CREATE INDEX "agent_tickets_requester_id_updated_at_idx" ON "agent_tickets"("requester_id", "updated_at");
CREATE INDEX "agent_tickets_exec_state_idx" ON "agent_tickets"("exec_state");
CREATE INDEX "agent_tickets_updated_at_id_idx" ON "agent_tickets"("updated_at", "id");
CREATE INDEX "agent_tickets_revert_of_ticket_id_idx" ON "agent_tickets"("revert_of_ticket_id");

CREATE UNIQUE INDEX "agent_ticket_messages_ticket_id_client_request_id_key" ON "agent_ticket_messages"("ticket_id", "client_request_id");
CREATE INDEX "agent_ticket_messages_ticket_id_created_at_idx" ON "agent_ticket_messages"("ticket_id", "created_at");

CREATE UNIQUE INDEX "agent_ticket_commands_queue_no_key" ON "agent_ticket_commands"("queue_no");
CREATE UNIQUE INDEX "agent_ticket_commands_ticket_id_client_request_id_key" ON "agent_ticket_commands"("ticket_id", "client_request_id");
CREATE INDEX "agent_ticket_commands_state_queue_no_idx" ON "agent_ticket_commands"("state", "queue_no");
CREATE INDEX "agent_ticket_commands_ticket_id_queue_no_idx" ON "agent_ticket_commands"("ticket_id", "queue_no");

CREATE UNIQUE INDEX "agent_ticket_events_ingest_no_key" ON "agent_ticket_events"("ingest_no");
CREATE UNIQUE INDEX "agent_ticket_events_ticket_id_seq_key" ON "agent_ticket_events"("ticket_id", "seq");
CREATE INDEX "agent_ticket_events_type_created_at_idx" ON "agent_ticket_events"("type", "created_at");

CREATE UNIQUE INDEX "agent_notifications_user_id_dedupe_key_key" ON "agent_notifications"("user_id", "dedupe_key");
CREATE INDEX "agent_notifications_user_id_read_at_idx" ON "agent_notifications"("user_id", "read_at");
CREATE INDEX "agent_notifications_ticket_id_read_at_idx" ON "agent_notifications"("ticket_id", "read_at");
CREATE INDEX "agent_notifications_user_id_created_at_idx" ON "agent_notifications"("user_id", "created_at");

ALTER TABLE "agent_ticket_messages" ADD CONSTRAINT "agent_ticket_messages_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "agent_tickets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "agent_ticket_commands" ADD CONSTRAINT "agent_ticket_commands_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "agent_tickets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "agent_ticket_events" ADD CONSTRAINT "agent_ticket_events_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "agent_tickets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "agent_notifications" ADD CONSTRAINT "agent_notifications_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "agent_tickets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
