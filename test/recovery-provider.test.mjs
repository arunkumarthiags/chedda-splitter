import assert from "node:assert/strict";
import { createHmac, createHash } from "node:crypto";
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

async function post(path, data, expected, auth = {}) {
  const response = await fetch(appUrl + "/api/auth/" + path, {
    method: "POST", headers: { "Content-Type": "application/json", ...auth }, body: JSON.stringify(data),
  });
  assert.equal(response.status, expected, path + " HTTP status");
  return response.json();
}

async function emailLink(address, afterId) {
  const mailbox = "http://127.0.0.1:" + process.env.MAILPIT_PORT + "/api/v1";
  for (let attempt = 0; attempt < 25; attempt++) {
    const response = await fetch(mailbox + "/messages");
    assert.equal(response.status, 200);
    const { messages } = await response.json();
    const letter = messages.find(message => message.ID !== afterId && message.To.some(to => to.Address === address));
    if (letter) {
      const detail = await (await fetch(mailbox + "/message/" + letter.ID)).json();
      const href = detail.HTML.match(/href=["']([^"']+)["']/i)?.[1];
      assert.ok(href, "Recovery email should contain a link");
      const link = new URL(href.replaceAll("&amp;", "&"));
      assert.equal(link.origin, providerUrl);
      assert.equal(link.pathname, "/verify");
      assert.equal(link.searchParams.get("redirect_to"), appUrl);
      return { link, id: letter.ID };
    }
    await delay(300);
  }
  assert.fail("Recovery email did not arrive in the local inbox");
}

async function confirmEmail(email, previousLetter) {
  const { link, id } = await emailLink(email, previousLetter);
  const verified = await fetch(link, { redirect: "manual" });
  assert.ok([302, 303].includes(verified.status));
  const callback = new URL(verified.headers.get("location"));
  assert.equal(callback.origin, appUrl);
  const code = callback.searchParams.get("code");
  assert.ok(code, "The local Auth server must return a PKCE code after the emailed link is opened");
  return { code, id, type: link.searchParams.get("type") };
}

test("signup requires mailbox proof, then supports password changes and one-time recovery", async t => {
  // Neither fixture passwords nor their hash prefixes are sent outside this runner.
  const actualFetch = globalThis.fetch;
  const blocked = "fixture-compromised-password";
  const hash = createHash("sha1").update(blocked).digest("hex").toUpperCase();
  let screeningAvailable = true;
  t.mock.method(globalThis, "fetch", (input, options) => {
    const url = new URL(String(input));
    if (url.origin === "https://api.pwnedpasswords.com") {
      assert.match(url.pathname, /^\/range\/[A-F0-9]{5}$/);
      assert.equal(new Headers(options.headers).get("Add-Padding"), "true");
      if (!screeningAvailable) return Promise.resolve(new Response("", { status: 503 }));
      const range = url.pathname.endsWith(hash.slice(0, 5)) ? hash.slice(5) + ":1" : "0".repeat(35) + ":0";
      return Promise.resolve(new Response(range));
    }
    assert.equal(url.hostname, "127.0.0.1");
    return actualFetch(input, options);
  });

  const email = "signup@example.test";
  const username = "signup_owner";
  const newPassword = "new-fixture-password";
  // The project permits provider-only signup with autoconfirm. That identity
  // must not get application access before or after the mailbox owner claims it.
  const orphanPassword = "unused-fixture-password";
  const orphanResponse = await fetch(providerUrl + "/signup", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: orphanPassword }),
  });
  assert.equal(orphanResponse.status, 200);
  const orphan = await orphanResponse.json();
  assert.ok(orphan.access_token);
  const access = async token => (await fetch(appUrl + "/api/auth/me", { headers: { Authorization: "Bearer " + token } })).status;
  assert.equal(await access(orphan.access_token), 401);

  const registration = await post("register", { email, password: orphanPassword, username, displayName: "Unused" }, 409);
  assert.equal(registration.token, undefined);
  await post("login", { username, password: orphanPassword }, 401);
  const mail = await confirmEmail(email);
  assert.match(mail.type, /^(magiclink|signup)$/);
  const form = { email: email.toUpperCase(), code: mail.code, username, displayName: "Mailbox owner", password: newPassword };
  await post("complete-signup", { ...form, password: blocked }, 400);
  screeningAvailable = false;
  await post("complete-signup", form, 503);
  screeningAvailable = true;
  await post("complete-signup", form, 201);
  await post("complete-signup", form, 409);
  assert.equal(await access(orphan.access_token), 401);
  await post("login", { username, password: orphanPassword }, 401);
  const account = await post("login", { username, password: newPassword }, 200);
  assert.equal(await access(account.token), 200);
  const safeCookieLogin = await fetch(appUrl + "/api/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Chedda-Session": "cookie" },
    body: JSON.stringify({ username, password: newPassword }),
  });
  assert.equal(safeCookieLogin.status, 200);
  assert.equal((await safeCookieLogin.json()).token, undefined);
  const cookies = safeCookieLogin.headers.getSetCookie();
  assert.ok(cookies.some(c => c.startsWith("chedda_session=") && /HttpOnly/.test(c) && /SameSite=Strict/.test(c)));
  const cookie = cookies.map(c => c.split(";")[0]).join("; ");
  assert.equal((await fetch(appUrl + "/api/auth/me", { headers: { Cookie: cookie } })).status, 401);
  assert.equal((await fetch(appUrl + "/api/auth/me", { headers: { Cookie: cookie, "X-Chedda-Session": "cookie" } })).status, 200);
  await post("change-password", { currentPassword: newPassword, newPassword: blocked }, 400, { Authorization: "Bearer " + account.token });
  const changed = "changed-fixture-password";
  await post("change-password", { currentPassword: newPassword, newPassword: changed }, 200, { Authorization: "Bearer " + account.token });
  await post("login", { username, password: newPassword }, 401);
  await post("login", { username, password: changed }, 200);
  await post("reset-password", { token: account.token, newPassword }, 400);

  await delay(1200);
  await post("forgot-password", { email }, 200);
  const reset = await confirmEmail(email, mail.id);
  assert.equal(reset.type, "recovery");
  await post("reset-password", { email, code: reset.code, newPassword: blocked }, 400);
  await post("reset-password", { email, code: reset.code, newPassword }, 200);
  await post("reset-password", { email, code: reset.code, newPassword: "replayed-fixture-password" }, 400);
  await post("login", { username, password: changed }, 401);
  const signedIn = await post("login", { username, password: newPassword }, 200);
  assert.equal(signedIn.id, account.id);
  await post("register", { email }, 202);
});

test("a new mailbox receives a signup link and can request another", async () => {
  const email = "fresh@example.test";
  await post("register", { email }, 202);
  const first = await emailLink(email);
  await delay(1200);
  await post("register", { email }, 202);
  const next = await confirmEmail(email, first.id);
  assert.match(next.type, /^(magiclink|signup)$/);
});
