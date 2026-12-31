import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { SCRIPTED_API_SPECS, partitionE2eSpecs } from "./e2e-suites.mjs";

test("partitionE2eSpecs covers all repo specs with zero overlap", () => {
  const { scripted, shared } = partitionE2eSpecs();
  assert.deepEqual(scripted, [
    "agent-chat-ticket.spec.mjs",
    "agent-ui-layout.spec.mjs",
    "agent-tickets.spec.mjs",
  ]);
  const overlap = scripted.filter((name) => shared.includes(name));
  assert.deepEqual(overlap, []);
  assert.ok(shared.includes("agent-session.spec.mjs"));
  assert.ok(shared.includes("agent-long-answer.spec.mjs"));
  assert.ok(shared.includes("business-query-recovery.spec.mjs"));
});

test("partitionE2eSpecs automatically assigns new uncategorized spec to shared", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "dilee-e2e-partition-"));
  try {
    for (const name of [...SCRIPTED_API_SPECS, "existing.spec.mjs", "brand-new.spec.mjs"]) {
      writeFileSync(path.join(dir, name), "");
    }
    writeFileSync(path.join(dir, "helper.mjs"), "");
    const { scripted, shared } = partitionE2eSpecs(dir);
    assert.deepEqual(scripted, SCRIPTED_API_SPECS);
    assert.deepEqual(shared, ["brand-new.spec.mjs", "existing.spec.mjs"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("partitionE2eSpecs fails when a scripted spec is missing", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "dilee-e2e-partition-"));
  try {
    writeFileSync(path.join(dir, "agent-chat-ticket.spec.mjs"), "");
    assert.throws(() => partitionE2eSpecs(dir), /Missing scripted e2e spec/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
