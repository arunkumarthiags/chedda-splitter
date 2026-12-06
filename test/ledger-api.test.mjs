// Run on Node 22 after creating the project's tables in a disposable chedda_test database.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import express from "express";
import postgres from "postgres";

const target = new URL(process.env.CHEDDA_TEST_DATABASE_URL ?? "about:blank");
assert.ok(
  ["postgres:", "postgresql:"].includes(target.protocol) &&
  ["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) &&
  target.pathname === "/chedda_test" && target.username === "chedda_test" &&
  !target.search,
  "Set CHEDDA_TEST_DATABASE_URL to a disposable local chedda_test database owned by chedda_test",
);
process.env.DATABASE_URL = target.href;
process.env.NODE_ENV = "test";
process.env.APP_URL = "http://chedda.example.test";
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SERVICE_ROLE_KEY = "unused-test-key";

const { registerRoutes } = await import("../server/routes.ts");
const { supabase } = await import("../server/supabase.ts");
const { storage } = await import("../server/storage.ts");
const sql = postgres(target.href, { max: 1 });
const app = express();
const http = createServer(app);
let origin;
const identity = new Map();

before(async () => {
  // Only the hosted identity provider is replaced. Authorization and persistence use the application.
  supabase.auth.getUser = async (token) => ({
    data: { user: identity.has(token) ? { id: identity.get(token) } : null },
    error: null,
  });
  app.use(express.json());
  await registerRoutes(http, app);
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  origin = "http://127.0.0.1:" + http.address().port;
});
after(async () => {
  http.closeAllConnections();
  if (http.listening) await new Promise(resolve => http.close(resolve));
  await sql.end();
});

async function user() {
  const authId = randomUUID();
  const username = "u_" + authId.slice(0, 8);
  const email = username + "@example.test";
  const created = await storage.createUser({ username, displayName: username, email, password: "", authId });
  const token = randomUUID();
  identity.set(token, authId);
  return { id: created.id, token, email, authId };
}

async function request(actor, method, path, data, status = 200) {
  const response = await fetch(origin + "/api" + path, {
    method,
    headers: {
      Authorization: "Bearer " + actor.token,
      "Content-Type": "application/json",
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const body = await response.json();
  assert.equal(response.status, status, method + " " + path + ": " + JSON.stringify(body));
  return body;
}

async function trip() {
  const owner = await user();
  const guest = await user();
  const group = await request(owner, "POST", "/groups", { name: "Trip" });
  await request(guest, "POST", "/groups/join", { inviteCode: group.inviteCode });
  const path = "/groups/" + group.id;
  return { owner, guest, group, path };
}

function expense(payer, debtor, amount) {
  return {
    description: "Lunch", category: "food", amount,
    paidById: payer.id, splitType: "exact", splits: [{ userId: debtor.id, amount }],
  };
}

test("on-behalf expenses and partial payments keep audit attribution and one-cent debts", async () => {
  const { owner, guest, path } = await trip();
  await request(owner, "POST", path + "/expenses", expense(guest, owner, 10));
  const payment = await request(guest, "POST", path + "/settlements", {
    paidById: owner.id, paidToId: guest.id, amount: 9.99,
  });
  const debts = await request(owner, "GET", path + "/debts");
  assert.equal(debts.length, 1);
  assert.deepEqual(
    [debts[0].fromUserId, debts[0].toUserId, debts[0].amount],
    [owner.id, guest.id, 0.01],
  );
  const logs = await request(owner, "GET", path + "/audit");
  assert.equal(logs.find(e => e.action === "expense_created").userId, owner.id);
  assert.equal(logs.find(e => e.action === "settlement_created").userId, guest.id);
  await request(guest, "POST", path + "/leave", undefined, 409);
  await request(owner, "DELETE", "/settlements/" + payment.id);
  assert.equal((await request(owner, "GET", path + "/debts"))[0].amount, 10);
});

test("failed split insert during an edit rolls back its header, shares and audit", async () => {
  const { owner, guest, path } = await trip();
  const created = await request(owner, "POST", path + "/expenses", expense(owner, guest, 5));
  const uri = "/expenses/" + created.id;
  const read = () => request(owner, "GET", path + "/expenses");
  const original = await read();
  const logs = await request(owner, "GET", path + "/audit");
  // A disposable constraint simulates a database failure after the update has started.
  const constraint = sql("test_fail_split_" + created.id);
  await sql`alter table expense_splits add constraint ${constraint}
    check (amount <> 7) not valid`;
  try {
    await request(owner, "PATCH", uri, { ...expense(guest, owner, 7), description: "Updated" }, 500);
  } finally {
    await sql`alter table expense_splits drop constraint ${constraint}`;
  }
  assert.deepEqual(await read(), original);
  assert.deepEqual(await request(owner, "GET", path + "/audit"), logs);
  await request(owner, "PATCH", uri, { ...expense(guest, owner, 7), description: "Updated" });
  assert.equal((await read())[0].amount, 7);
  await request(owner, "DELETE", uri);
  assert.deepEqual(await read(), []);
});

test("removal rotates the invitation and leaving transfers group ownership", async () => {
  const { owner, guest, group, path } = await trip();
  const successor = await user();
  await request(successor, "POST", "/groups/join", { inviteCode: group.inviteCode });
  await request(owner, "DELETE", path + "/members/" + guest.id);
  const current = await request(owner, "GET", path);
  assert.notEqual(current.inviteCode, group.inviteCode);
  await request(guest, "POST", "/groups/join", { inviteCode: group.inviteCode }, 404);
  await request(guest, "POST", "/groups/join", { inviteCode: current.inviteCode });
  await request(owner, "POST", path + "/leave");
  assert.equal((await request(successor, "GET", path)).createdBy, successor.id);
  await request(owner, "DELETE", path + "/members/" + guest.id, undefined, 403);
});

test("owner removal immediately ends access while preserving balances and peer privacy", async () => {
  const { owner, guest, group, path } = await trip();
  const outsider = await user();
  const created = await request(owner, "POST", path + "/expenses", expense(owner, guest, 9.75));
  const peerFields = ["avatarColor", "displayName", "id", "username"];
  const members = await request(guest, "GET", path + "/members");
  assert.deepEqual(Object.keys(members.find(m => m.userId === owner.id).user).sort(), peerFields);
  assert.equal((await request(owner, "GET", "/auth/me")).email, owner.email);

  await request(guest, "DELETE", path + "/members/" + owner.id, undefined, 403);
  await request(guest, "POST", path + "/leave", undefined, 409);
  await request(owner, "DELETE", path + "/members/" + guest.id);
  const balances = () => request(owner, "GET", path + "/balances");
  const former = (await balances()).find(row => row.userId === guest.id);
  assert.equal(former.amount, -9.75);
  assert.equal(former.isCurrentMember, false);
  assert.equal(former.canSettle, true);
  assert.equal((await request(guest, "GET", "/groups")).some(g => g.id === group.id), false);
  for (const suffix of ["", "/members", "/expenses", "/settlements", "/balances", "/debts", "/activity", "/audit", "/export"]) {
    await request(guest, "GET", path + suffix, undefined, 403);
  }
  await request(guest, "PATCH", "/expenses/" + created.id, { description: "Changed", metadataOnly: true }, 403);
  await request(guest, "DELETE", "/expenses/" + created.id, undefined, 403);
  await request(guest, "POST", path + "/expenses", expense(owner, guest, 1), 403);
  await request(guest, "POST", "/groups/join", { inviteCode: group.inviteCode }, 404);
  await request(owner, "POST", path + "/expenses", expense(owner, guest, 1), 400);

  const records = await request(owner, "GET", path + "/expenses");
  assert.deepEqual(Object.keys(records[0].paidBy).sort(), peerFields);
  assert.deepEqual(Object.keys(records[0].splits[0].user).sort(), peerFields);
  const uri = path + "/settlements";
  const pay = { paidById: guest.id, paidToId: owner.id, amount: 3.75 };
  await request(guest, "POST", uri, pay, 403);
  await request(owner, "POST", uri, { ...pay, paidById: outsider.id }, 400);
  await request(owner, "POST", uri, { ...pay, paidById: owner.id, paidToId: guest.id }, 400);
  await request(owner, "POST", uri, { ...pay, amount: 9.76 }, 400);
  const partial = await request(owner, "POST", uri, pay);
  assert.equal((await balances()).find(row => row.userId === guest.id).amount, -6);
  const payments = await request(owner, "GET", uri);
  assert.deepEqual(Object.keys(payments[0].paidBy).sort(), peerFields);
  assert.deepEqual(Object.keys(payments[0].paidTo).sort(), peerFields);
  await request(guest, "DELETE", "/settlements/" + partial.id, undefined, 403);
  // Two simultaneous payments must not settle the same outstanding balance twice.
  const finished = await Promise.all([1, 2].map(() => fetch(origin + "/api" + uri, {
    method: "POST", headers: { Authorization: "Bearer " + owner.token, "Content-Type": "application/json" },
    body: JSON.stringify({ ...pay, amount: 6 }),
  })));
  assert.deepEqual(finished.map(response => response.status).sort(), [200, 400]);
  assert.equal((await balances()).some(row => row.userId === guest.id), false);
  assert.deepEqual(await request(owner, "GET", path + "/debts"), []);
  await request(owner, "POST", uri, { ...pay, amount: 0.01 }, 400);
  await request(guest, "GET", path, undefined, 403);
});

test("settlements can pay a removed creditor while unproven legacy references stay ineligible", async () => {
  const { owner, guest, group, path } = await trip();
  const outsider = await user();
  await request(owner, "POST", path + "/expenses", expense(guest, owner, 2));
  await request(owner, "DELETE", path + "/members/" + guest.id);
  const pay = { paidById: owner.id, paidToId: guest.id, amount: 2 };
  await request(owner, "POST", path + "/settlements", pay);
  assert.deepEqual(await request(owner, "GET", path + "/debts"), []);
  // Model a legacy import whose payment references a user with no group membership history.
  await sql`insert into settlements(group_id, paid_by_id, paid_to_id, amount)
    values (${group.id}, ${outsider.id}, ${owner.id}, 2)`;
  const rows = await request(owner, "GET", path + "/balances");
  assert.equal(rows.find(row => row.userId === outsider.id).canSettle, false);
  await request(owner, "POST", path + "/settlements", { ...pay, paidToId: outsider.id }, 400);
});

test("group creation accepts only public fields and rolls back membership and audit together", async () => {
  const owner = await user();
  const other = await user();
  const forgedId = 2147483646;
  const group = await request(owner, "POST", "/groups", {
    name: "Weekend", category: "trip", description: "Friends", id: forgedId,
    inviteCode: "IGNORED", createdBy: other.id, createdAt: "1900-01-01",
  });
  assert.notEqual(group.id, forgedId);
  assert.equal(group.createdBy, owner.id);
  assert.notEqual(group.inviteCode, "IGNORED");
  assert.notEqual(group.createdAt, "1900-01-01");
  assert.equal(group.description, "Friends");
  await request(owner, "POST", "/groups", { name: "   " }, 400);
  await request(owner, "POST", "/groups", { category: "trip" }, 400);
  const failingName = "Rollback-" + randomUUID();
  const constraint = sql("test_fail_group_" + owner.id);
  const before = await request(owner, "GET", "/groups");
  await sql`alter table audit_logs add constraint ${constraint}
    check (action <> 'group_created') not valid`;
  try {
    await request(owner, "POST", "/groups", { name: failingName }, 500);
  } finally {
    await sql`alter table audit_logs drop constraint ${constraint}`;
  }
  assert.deepEqual(await request(owner, "GET", "/groups"), before);
  assert.deepEqual(Array.from(await sql`select id from groups where name = ${failingName}`), []);
});

test("only the active owner can replace an invite without removing anyone", async () => {
  const { owner, guest, group, path } = await trip();
  const newcomer = await user();
  await request(guest, "POST", path + "/invite/rotate", undefined, 403);
  const { inviteCode } = await request(owner, "POST", path + "/invite/rotate");
  assert.notEqual(inviteCode, group.inviteCode);
  await request(newcomer, "POST", "/groups/join", { inviteCode: group.inviteCode }, 404);
  assert.equal((await request(guest, "GET", path)).id, group.id);
  await request(newcomer, "POST", "/groups/join", { inviteCode });
  assert.equal((await request(owner, "GET", path + "/audit")).find(e => e.action === "invite_rotated").userId, owner.id);
});

test("old departures remain visible in the balances without restoring group access", async () => {
  const { owner, guest, group, path } = await trip();
  await request(owner, "POST", path + "/expenses", expense(owner, guest, 2.01));
  await sql`delete from group_members where group_id = ${group.id} and user_id = ${guest.id}`;
  const rows = await request(owner, "GET", path + "/balances");
  assert.equal(rows.find(r => r.userId === owner.id).amount, 2.01);
  assert.equal(rows.find(r => r.userId === guest.id).amount, -2.01);
  await request(guest, "GET", path, undefined, 403);
});

test("recovery uses the latest successfully mailed PKCE challenge once", async t => {
  const account = await user();
  const originalFetch = globalThis.fetch;
  const code = randomUUID();
  const sessionToken = randomUUID();
  let challenge;
  let exchanged = false;
  let passwordUpdates = 0;
  let recoverAttempts = 0;

  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(String(input));
    if (url.origin === origin) return originalFetch(input, options);
    if (url.origin === "https://api.pwnedpasswords.com") return new Response("0".repeat(35) + ":0");
    assert.equal(url.origin, process.env.SUPABASE_URL);
    const body = JSON.parse(options.body);
    if (url.pathname === "/auth/v1/recover") {
      assert.equal(url.searchParams.get("redirect_to"), process.env.APP_URL);
      assert.equal(body.email, account.email);
      assert.equal(body.code_challenge_method, "s256");
      recoverAttempts++;
      if (recoverAttempts > 1) return Response.json({}, { status: 429 });
      challenge = body.code_challenge;
      return Response.json({});
    }
    if (url.pathname === "/auth/v1/token") {
      assert.equal(url.searchParams.get("grant_type"), "pkce");
      assert.equal(createHash("sha256").update(body.code_verifier).digest("base64url"), challenge);
      if (body.auth_code !== code || exchanged) return Response.json({}, { status: 400 });
      exchanged = true;
      return Response.json({ access_token: sessionToken, user: { id: account.authId } });
    }
    assert.equal(url.pathname, "/auth/v1/user");
    assert.equal(options.method, "PUT");
    assert.equal(new Headers(options.headers).get("Authorization"), "Bearer " + sessionToken);
    assert.equal(body.password, "example-new-password");
    passwordUpdates++;
    return Response.json({});
  });

  const reset = "/auth/reset-password";
  const forgot = "/auth/forgot-password";
  const form = { email: account.email, code, newPassword: "example-new-password" };
  await request(account, "POST", reset, { token: account.token, newPassword: form.newPassword }, 400);
  await request(account, "POST", forgot, { email: account.email });
  await request(account, "POST", forgot, { email: account.email });
  assert.equal(recoverAttempts, 2);
  await request(account, "POST", reset, { ...form, code: account.token }, 400);
  await request(account, "POST", reset, form);
  await request(account, "POST", reset, form, 400);
  assert.equal(passwordUpdates, 1);
  const pending = await sql`select user_id from chedda_private.password_recovery where user_id = ${account.id}`;
  assert.equal(pending.length, 0);
});

test("the last owner can rejoin an empty group and manage it again", async () => {
  const { owner, guest, group, path } = await trip();
  await request(guest, "POST", path + "/leave");
  await request(owner, "POST", path + "/leave");
  await request(owner, "GET", path, undefined, 403);
  await request(guest, "POST", "/groups/join", { inviteCode: group.inviteCode }, 404);
  const restored = await request(owner, "POST", "/groups/join", { inviteCode: group.inviteCode });
  assert.equal(restored.createdBy, owner.id);
  assert.notEqual(restored.inviteCode, group.inviteCode);
  await request(guest, "POST", "/groups/join", { inviteCode: group.inviteCode }, 404);
  await request(guest, "POST", "/groups/join", { inviteCode: restored.inviteCode });
  await request(owner, "DELETE", path + "/members/" + guest.id);
});

import { registerLedgerReadCases } from "./ledger-read-cases.mjs";
registerLedgerReadCases({ trip, request, sql, getOrigin: () => origin });
