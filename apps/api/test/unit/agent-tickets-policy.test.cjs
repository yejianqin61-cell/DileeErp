require("reflect-metadata");
const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  resolveTicketVisibility,
  resolveTicketReadLevel,
  resolveTicketPermissions,
  resolveAvailableActions,
  resolveAcceptanceKind,
  isTicketActionRequired,
} = require("../../dist/modules/agent-tickets/ticket-policy.js");

test("resolveTicketVisibility 根据 finance_related、module、page_path 判定", () => {
  assert.equal(resolveTicketVisibility({}), "normal");
  assert.equal(resolveTicketVisibility({ module: "sales", pagePath: "/sales/orders" }), "normal");
  assert.equal(resolveTicketVisibility({ module: "finance" }), "finance");
  assert.equal(resolveTicketVisibility({ financeRelated: true }), "finance");
  assert.equal(resolveTicketVisibility({ pagePath: "/finance" }), "finance");
  assert.equal(resolveTicketVisibility({ pagePath: "/finance/receivables" }), "finance");
  assert.equal(resolveTicketVisibility({ pagePath: "/sales/finance" }), "normal");
});

const READ_MATRIX = [
  { roles: ["laoban"], isRequester: true, visibility: "normal", expected: "full" },
  { roles: ["laoban"], isRequester: false, visibility: "normal", expected: "full" },
  { roles: ["laoban"], isRequester: true, visibility: "finance", expected: "full" },
  { roles: ["laoban"], isRequester: false, visibility: "finance", expected: "full" },

  { roles: ["caiwu"], isRequester: true, visibility: "normal", expected: "full" },
  { roles: ["caiwu"], isRequester: false, visibility: "normal", expected: "full" },
  { roles: ["caiwu"], isRequester: true, visibility: "finance", expected: "full" },
  { roles: ["caiwu"], isRequester: false, visibility: "finance", expected: "full" },

  { roles: ["administrator"], isRequester: true, visibility: "normal", expected: "full" },
  { roles: ["administrator"], isRequester: false, visibility: "normal", expected: "full" },
  { roles: ["administrator"], isRequester: true, visibility: "finance", expected: "full" },
  { roles: ["administrator"], isRequester: false, visibility: "finance", expected: "redacted" },

  { roles: ["sales"], isRequester: true, visibility: "normal", expected: "full" },
  { roles: ["sales"], isRequester: false, visibility: "normal", expected: "full" },
  { roles: ["sales"], isRequester: true, visibility: "finance", expected: "full" },
  { roles: ["sales"], isRequester: false, visibility: "finance", expected: "none" },

  { roles: [], isRequester: true, visibility: "normal", expected: "none" },
  { roles: [], isRequester: false, visibility: "normal", expected: "none" },
  { roles: [], isRequester: true, visibility: "finance", expected: "none" },
  { roles: [], isRequester: false, visibility: "finance", expected: "none" },

  { roles: ["administrator", "caiwu"], isRequester: false, visibility: "finance", expected: "full" },
  { roles: ["administrator", "laoban"], isRequester: false, visibility: "finance", expected: "full" },
];

for (const row of READ_MATRIX) {
  test(`readLevel roles=[${row.roles.join(",")}] req=${row.isRequester} vis=${row.visibility}`, () => {
    assert.equal(resolveTicketReadLevel(row.roles, row.isRequester, row.visibility), row.expected);
  });
}

const PERM_MATRIX = [
  { roles: ["laoban"], req: true, vis: "normal", read: "full", operate: true, append: true, accept: "user" },
  { roles: ["laoban"], req: false, vis: "normal", read: "full", operate: true, append: true, accept: "delegate" },
  { roles: ["laoban"], req: true, vis: "finance", read: "full", operate: true, append: true, accept: "user" },
  { roles: ["laoban"], req: false, vis: "finance", read: "full", operate: true, append: true, accept: "delegate" },

  { roles: ["caiwu"], req: true, vis: "normal", read: "full", operate: true, append: true, accept: "user" },
  { roles: ["caiwu"], req: false, vis: "normal", read: "full", operate: false, append: true, accept: null },
  { roles: ["caiwu"], req: true, vis: "finance", read: "full", operate: true, append: true, accept: "user" },
  { roles: ["caiwu"], req: false, vis: "finance", read: "full", operate: false, append: true, accept: null },

  { roles: ["administrator"], req: true, vis: "normal", read: "full", operate: true, append: true, accept: "user" },
  { roles: ["administrator"], req: false, vis: "normal", read: "full", operate: true, append: true, accept: "delegate" },
  { roles: ["administrator"], req: true, vis: "finance", read: "full", operate: true, append: true, accept: "user" },
  { roles: ["administrator"], req: false, vis: "finance", read: "redacted", operate: true, append: false, accept: "delegate" },

  { roles: ["sales"], req: true, vis: "normal", read: "full", operate: true, append: true, accept: "user" },
  { roles: ["sales"], req: false, vis: "normal", read: "full", operate: false, append: true, accept: null },
  { roles: ["sales"], req: true, vis: "finance", read: "full", operate: true, append: true, accept: "user" },
  { roles: ["sales"], req: false, vis: "finance", read: "none", operate: false, append: false, accept: null },

  { roles: [], req: true, vis: "normal", read: "none", operate: false, append: false, accept: null },
];

for (const row of PERM_MATRIX) {
  test(`permissions roles=[${row.roles.join(",")}] req=${row.req} vis=${row.vis}`, () => {
    const p = resolveTicketPermissions(row.roles, row.req, row.vis);
    assert.equal(p.readLevel, row.read);
    assert.equal(p.canOperate, row.operate);
    assert.equal(p.canAppend, row.append);
    assert.equal(p.acceptanceKind, row.accept);
    assert.equal(resolveAcceptanceKind(row.roles, row.req), row.accept);
  });
}

test("resolveAvailableActions 状态矩阵", () => {
  const base = {
    ticketNo: "T-0001",
    execState: null,
    execSnapshot: null,
    cancelledAt: null,
    acceptedAt: null,
    revertOfTicketId: null,
    revertedByTicketNo: null,
  };

  assert.deepEqual(resolveAvailableActions(["sales"], true, "normal", { ...base, ticketNo: null }), ["edit", "append", "cancel"]);
  assert.deepEqual(resolveAvailableActions(["sales"], true, "normal", { ...base, ticketNo: null, canEditBrief: true }), ["edit", "edit_brief", "append", "cancel"]);
  assert.deepEqual(resolveAvailableActions(["sales"], false, "normal", { ...base, ticketNo: null }), ["append"]);
  assert.deepEqual(resolveAvailableActions(["administrator"], false, "finance", { ...base, ticketNo: null, canEditBrief: true }), ["edit", "cancel"]);
  assert.deepEqual(resolveAvailableActions(["sales"], false, "finance", { ...base, ticketNo: null }), []);

  assert.deepEqual(resolveAvailableActions(["laoban"], false, "normal", { ...base, execState: "queued" }), ["edit", "append", "cancel"]);
  assert.deepEqual(resolveAvailableActions(["laoban"], false, "normal", { ...base, execState: "needs_info" }), ["edit", "append", "cancel", "retry"]);
  assert.deepEqual(resolveAvailableActions(["laoban"], false, "normal", { ...base, execState: "building" }), ["edit", "append", "kill"]);
  assert.deepEqual(
    resolveAvailableActions(["laoban"], false, "normal", {
      ...base,
      execState: "building",
      execSnapshot: { watch: { asked_at: "2026-12-30T10:00:00.000Z", detail: "stuck", decided: null } },
    }),
    ["edit", "append", "kill", "continue"],
  );
  assert.deepEqual(resolveAvailableActions(["laoban"], false, "normal", { ...base, execState: "deploying" }), ["edit", "append"]);
  assert.deepEqual(resolveAvailableActions(["laoban"], false, "normal", { ...base, execState: "done", hasPendingFeedback: true }), [
    "edit",
    "append",
    "revert_preview",
    "revert_confirm",
  ]);
  assert.deepEqual(resolveAvailableActions(["sales"], true, "normal", { ...base, execState: "done", hasPendingFeedback: true }), [
    "edit",
    "append",
    "revert_preview",
    "revert_confirm",
  ]);
  assert.deepEqual(
    resolveAvailableActions(["laoban"], false, "normal", {
      ...base,
      execState: "gated",
      execSnapshot: { deploy: { ok: false } },
    }),
    ["edit", "append", "redeploy"],
  );
  assert.deepEqual(resolveAvailableActions(["laoban"], false, "normal", { ...base, execState: "rolled_back" }), ["edit", "append", "redeploy"]);
  assert.deepEqual(resolveAvailableActions(["laoban"], false, "normal", { ...base, execState: "failed" }), ["edit", "append", "retry"]);

  assert.deepEqual(resolveAvailableActions(["sales"], true, "normal", { ...base, execState: "done" }), [
    "edit",
    "append",
    "revert_preview",
    "revert_confirm",
    "accept",
  ]);
  assert.deepEqual(resolveAvailableActions(["laoban"], false, "normal", { ...base, execState: "done", acceptedAt: new Date() }), [
    "append",
    "revert_preview",
    "revert_confirm",
  ]);
  assert.deepEqual(resolveAvailableActions(["laoban"], false, "normal", { ...base, execState: "done", revertedByTicketNo: "T-0002" }), [
    "edit",
    "append",
    "accept",
  ]);
  assert.deepEqual(resolveAvailableActions(["sales"], true, "normal", { ...base, execState: "queued", cancelledAt: new Date() }), []);
  assert.deepEqual(resolveAvailableActions(["sales"], true, "normal", { ...base, execState: "done", revertOfTicketId: "00000000-0000-0000-0000-000000000001" }), ["edit", "accept"]);
});

test("isTicketActionRequired 统一规则矩阵", () => {
  const base = {
    source: "web",
    execState: null,
    execSnapshot: null,
    cancelledAt: null,
    acceptedAt: null,
    revertedByTicketNo: null,
  };

  assert.equal(isTicketActionRequired(["sales"], true, { ...base, execState: "needs_info" }), true);
  assert.equal(isTicketActionRequired(["sales"], true, { ...base, execState: "done" }), true);
  assert.equal(isTicketActionRequired(["sales"], true, { ...base, execState: "rolled_back" }), true);
  assert.equal(isTicketActionRequired(["sales"], true, { ...base, execState: "gated", execSnapshot: { deploy: { ok: false } } }), true);
  assert.equal(isTicketActionRequired(["sales"], true, { ...base, execState: "failed" }), true);
  assert.equal(isTicketActionRequired(["sales"], true, { ...base, execState: "building", execSnapshot: { watch: { asked_at: "2026-12-30T10:00:00.000Z", decided: null } } }), true);
  assert.equal(isTicketActionRequired(["sales"], true, { ...base, execState: "building", execSnapshot: { watch: { asked_at: "2026-12-30T10:00:00.000Z", decided: "continue" } } }), false);
  assert.equal(isTicketActionRequired(["sales"], true, { ...base, execState: "done", acceptedAt: new Date() }), false);
  assert.equal(isTicketActionRequired(["sales"], true, { ...base, execState: "queued" }), false);

  assert.equal(isTicketActionRequired(["sales"], false, { ...base, execState: "needs_info" }), false);
  assert.equal(isTicketActionRequired(["sales"], false, { ...base, execState: "done" }), false);
  assert.equal(isTicketActionRequired(["sales"], false, { ...base, execState: "rolled_back" }), false);
  assert.equal(isTicketActionRequired(["sales"], false, { ...base, execState: "failed" }), false);
  assert.equal(isTicketActionRequired(["sales"], false, { ...base, execState: "building", execSnapshot: { watch: { asked_at: "2026-12-30T10:00:00.000Z", decided: null } } }), false);

  assert.equal(isTicketActionRequired(["caiwu"], false, { ...base, execState: "rolled_back" }), false);
  assert.equal(isTicketActionRequired(["caiwu"], false, { ...base, execState: "building", execSnapshot: { watch: { asked_at: "2026-12-30T10:00:00.000Z", decided: null } } }), false);

  for (const role of ["laoban", "administrator"]) {
    assert.equal(isTicketActionRequired([role], false, { ...base, execState: "rolled_back" }), true);
    assert.equal(isTicketActionRequired([role], false, { ...base, execState: "gated", execSnapshot: { deploy: { ok: false } } }), true);
    assert.equal(isTicketActionRequired([role], false, { ...base, execState: "building", execSnapshot: { watch: { asked_at: "2026-12-30T10:00:00.000Z", decided: null } } }), true);
    assert.equal(isTicketActionRequired([role], false, { ...base, execState: "needs_info" }), false);
    assert.equal(isTicketActionRequired([role], false, { ...base, execState: "done" }), false);
    assert.equal(isTicketActionRequired([role], false, { ...base, execState: "failed" }), false);
  }

  assert.equal(isTicketActionRequired(["laoban"], true, { ...base, execState: "needs_info", cancelledAt: new Date() }), false);
  assert.equal(isTicketActionRequired(["laoban"], true, { ...base, execState: "done", revertedByTicketNo: "T-0002" }), false);
  assert.equal(isTicketActionRequired(["laoban"], true, { ...base, source: "import", execState: "rolled_back" }), false);
  assert.equal(isTicketActionRequired(["sales"], true, { ...base, source: "import", execState: "failed" }), false);
  assert.equal(isTicketActionRequired([], true, { ...base, execState: "needs_info" }), false);
});
