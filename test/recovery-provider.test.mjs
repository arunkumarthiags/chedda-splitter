import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer, request as forward } from "node:http";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import express from "express";

// Only connect to the disposable runner-local services.
const appUrl = "http://127.0.0.1:5800";
const providerUrl = "http://127.0.0.1:9999";
const databaseUrl = new URL(process.env.CHEDDA_TEST_DATABASE_URL ?? "about:blank");
assert.equal(databaseUrl.hostname, "127.0.0.1");
assert.equal(databaseUrl.protocol, "postgresql:");
assert.equal(databaseUrl.username, "chedda_test");
assert.equal(databaseUrl.pathname, "/chedda_test");
assert.equal(databaseUrl.search, "");
assert.match(process.env.MAILPIT_PORT ?? "", /^\d+$/);
process.env.DATABASE_URL = databaseUrl.href;
process.env.NODE_ENV = "test";
process.env.APP_URL = appUrl;
process.env.SUPABASE_URL = appUrl;
// Issue the local Auth admin credential for this job only.
const secret = process.env.CHEDDA_TEST_JWT_SECRET;
assert.match(secret ?? "", /^[a-f0-9]{64}$/);
const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
const header = encode({ alg: "HS256", typ: "JWT" });
const claims = encode({ role: "service_role", iss: "chedda-test", exp: Math.floor(Date.now() / 1000) + 900 });
const signature = createHmac("sha256", secret).update(header + "." + claims).digest("base64url");
process.env.SUPABASE_SERVICE_ROLE_KEY = [header, claims, signature].join(".");

const { registerRoutes } = await import("../server/routes.ts");
const app = express();
const server = createServer(app);

before(async () => {
  // Hosted Supabase mounts GoTrue at /auth/v1. Forward the unmodified HTTP
  // exchange to the actual container under the same prefix used by the app.
  app.use("/auth/v1", (req, res) => {
    const upstream = forward(providerUrl + req.url, { method: req.method, headers: req.headers }, reply => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    upstream.on("error", () => res.sendStatus(502));
    req.pipe(upstream);
  });
  app.use(express.json());
  await registerRoutes(server, app);
  server.listen(5800, "127.0.0.1");
  await once(server, "listening");
});

after(async () => {
  server.closeAllConnections();
  if (server.listening) await new Promise(resolve => server.close(resolve));
});

async function post(path, data, expected) {
  const response = await fetch(appUrl + "/api/auth/" + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  });
  assert.equal(response.status, expected, path + " HTTP status");
  return response.json();
}

async function emailLink(address) {
  const mailbox = "http://127.0.0.1:" + process.env.MAILPIT_PORT + "/api/v1";
  for (let attempt = 0; attempt < 25; attempt++) {
    const response = await fetch(mailbox + "/messages");
    assert.equal(response.status, 200);
    const { messages } = await response.json();
    const letter = messages.find(message => message.To.some(to => to.Address === address));
    if (letter) {
      const detail = await (await fetch(mailbox + "/message/" + letter.ID)).json();
      const href = detail.HTML.match(/href=["']([^"']+)["']/i)?.[1];
      assert.ok(href, "Recovery email should contain a link");
      const link = new URL(href.replaceAll("&amp;", "&"));
      assert.equal(link.origin, providerUrl);
      assert.equal(link.pathname, "/verify");
      return link;
    }
    await delay(300);
  }
  assert.fail("Recovery email did not arrive in the local inbox");
}

test("emailed recovery code changes the password once; a login session cannot reset it", async () => {
  const email = "recovery@example.test";
  const username = "recovery_smoke";
  const oldPassword = "old-fixture-password";
  const newPassword = "new-fixture-password";
  const account = await post("register", { username, displayName: "Recovery test", email, password: oldPassword }, 200);
  assert.ok(account.token);
  await post("reset-password", { token: account.token, newPassword }, 400);
  await post("login", { username, password: oldPassword }, 200);
  await post("forgot-password", { email }, 200);

  const verify = await fetch(await emailLink(email), { redirect: "manual" });
  assert.ok([302, 303].includes(verify.status));
  const callback = new URL(verify.headers.get("location"));
  assert.equal(callback.origin, appUrl);
  const code = callback.searchParams.get("code");
  assert.ok(code, "Supabase should return a PKCE authorization code");

  await post("reset-password", { email, code, newPassword }, 200);
  await post("reset-password", { email, code, newPassword: "replayed-fixture-password" }, 400);
  await post("login", { username, password: oldPassword }, 401);
  const signedIn = await post("login", { username, password: newPassword }, 200);
  assert.equal(signedIn.id, account.id);
});
