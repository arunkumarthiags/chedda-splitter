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
  await request(guest, "POST", "/groups/join", { inviteCode: group.inviteCode });
  await request(owner, "POST", "/groups/join", { inviteCode: group.inviteCode });
  assert.equal((await request(owner, "GET", path)).createdBy, owner.id);
  await request(owner, "DELETE", path + "/members/" + guest.id);
});
