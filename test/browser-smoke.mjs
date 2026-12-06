// Exercises both build outputs with a disposable database and a loopback identity provider.
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import postgres from "postgres";

test("a trip can be created, edited and partially settled in Chrome", { timeout: 90000 }, async t => {
  const target = new URL(process.env.CHEDDA_TEST_DATABASE_URL ?? "about:blank");
  assert.ok(target.protocol === "postgresql:" && target.hostname === "127.0.0.1" &&
    target.pathname === "/chedda_test" && target.username === "chedda_test" && !target.search);
  const sql = postgres(target.href);
  t.after(() => sql.end());
  const tag = randomUUID().slice(0, 8);
  const password = "fixture-only-" + tag;
  async function addUser(name) {
    const authId = randomUUID();
    const username = name + tag;
    const email = username + "@example.test";
    const [user] = await sql`insert into users (auth_id, username, display_name, email)
      values (${authId}, ${username}, ${name}, ${email}) returning id`;
    return { authId, username, email, id: user.id };
  }
  const owner = await addUser("owner");
  const guest = await addUser("guest");
  const identity = { id: owner.authId, email: owner.email, aud: "authenticated", role: "authenticated" };
  const segment = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const token = [segment({ alg: "HS256", typ: "JWT" }),
    segment({ sub: owner.authId, exp: Math.floor(Date.now() / 1000) + 3600 }), "dGVzdA"].join(".");
  const provider = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/auth/v1/token?grant_type=password" && req.method === "POST") {
      let body = "";
      for await (const part of req) body += part;
      const credentials = JSON.parse(body);
      if (credentials.email === owner.email && credentials.password === password) {
        return res.end(JSON.stringify({ user: identity, access_token: token, refresh_token: tag,
          token_type: "bearer", expires_in: 3600 }));
      }
    }
    if (req.url === "/auth/v1/user" && req.headers.authorization === "Bearer " + token) {
      return res.end(JSON.stringify(identity));
    }
    res.writeHead(401).end(JSON.stringify({ message: "Invalid test identity" }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => { provider.closeAllConnections(); return new Promise(resolve => provider.close(resolve)); });
  // Railway terminates HTTPS before forwarding to Express. Mirror that boundary
  // so Chrome exercises the production Secure, host-only session cookies.
  const upstream = "http://127.0.0.1:5039";
  const edge = createHttpsServer({
    key: await readFile(process.env.BROWSER_TEST_TLS_KEY),
    cert: await readFile(process.env.BROWSER_TEST_TLS_CERT),
  }, (req, res) => {
    const outgoing = request(new URL(req.url, upstream), { method: req.method, headers: req.headers }, reply => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    outgoing.on("error", () => res.destroy());
    req.pipe(outgoing);
  });
  edge.listen(0, "127.0.0.1");
  await once(edge, "listening");
  t.after(() => { edge.closeAllConnections(); return new Promise(resolve => edge.close(resolve)); });
  const origin = "https://127.0.0.1:" + edge.address().port;
  const app = spawn(process.execPath, ["dist/index.cjs"], {
    env: { ...process.env, NODE_ENV: "production", PORT: "5039", APP_URL: origin,
      DATABASE_URL: target.href, SUPABASE_URL: "http://127.0.0.1:" + provider.address().port,
      SUPABASE_SERVICE_ROLE_KEY: "test-service-key" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (app.exitCode !== null || app.signalCode !== null) return;
    const stopped = once(app, "exit");
    app.kill();
    return stopped;
  });
  let logs = "";
  app.stdout.on("data", data => { logs += data; });
  app.stderr.on("data", data => { logs += data; });
  for (let i = 0; i < 100; i++) {
    assert.equal(app.exitCode, null, "Production server terminated during startup");
    if (await fetch(upstream + "/api/health/ready").then(r => r.ok, () => false)) break;
    await delay(100);
  }

  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright-core");
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ ignoreHTTPSErrors: true });
  page.setDefaultTimeout(10000);
  const requestedPaths = new Set();
  page.on("request", request => requestedPaths.add(new URL(request.url()).pathname));
  const byId = (id) => page.getByTestId(id);
  // Use keyboard navigation and check real layout at desktop and phone widths.
  await mkdir("appearance-previews", { recursive: true });
  const appearance = () => page.getByRole("button", { name: "Appearance" });
  async function selectAppearance(label) {
    await appearance().focus();
    await page.keyboard.press("Enter");
    await page.getByRole("menuitemradio", { name: label, exact: true }).click();
    await page.getByRole("menu").waitFor({ state: "hidden" });
  }
  async function checkAccessibility(selector) {
    const source = await readFile(process.env.AXE_SCRIPT, "utf8");
    await page.evaluate(source);
    const failures = await page.evaluate(async selector => {
      const { violations } = await window.axe.run(selector, {
        runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] },
      });
      return violations.map(v => ({ rule: v.id, targets: v.nodes.map(n => n.target) }));
    }, selector);
    assert.deepEqual(failures, [], "Accessibility findings in " + selector);
  }
  await page.goto(origin);
  await page.getByRole("heading", { name: "Welcome back." }).waitFor();
  assert.ok(!requestedPaths.has("/api/auth/me"), "A new visitor should not wait for session restoration");
  assert.ok(![...requestedPaths].some(p => /\/(dashboard|group|SpendingChart)-.*\.js$/.test(p)));
  const entryPath = [...requestedPaths].find(p => /\/assets\/index-.*\.js$/.test(p));
  assert.ok(entryPath);
  const entry = await page.request.get(origin + entryPath, { headers: { "Accept-Encoding": "gzip" } });
  assert.equal(entry.headers()["content-encoding"], "gzip");
  assert.match(entry.headers()["cache-control"], /immutable/);
  assert.doesNotMatch((await page.request.get(origin)).headers()["cache-control"] ?? "", /immutable/);
  assert.equal((await page.request.get(origin + "/assets/missing-old-build.js")).status(), 404);

  await checkAccessibility(".auth-shell");
  await page.screenshot({ path: "appearance-previews/sign-in-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 320, height: 760 });
  await selectAppearance("Holiday");
  await selectAppearance("Dark");
  await assertFits();
  await checkAccessibility(".auth-shell");
  const signInBox = await byId("button-submit-auth").boundingBox();
  assert.ok(signInBox && signInBox.y + signInBox.height <= 760, "Phone sign-in button should be in view");
  await page.screenshot({ path: "appearance-previews/sign-in-phone.png", fullPage: true });
  await page.getByRole("button", { name: "Forgot password?" }).click();
  await page.getByRole("heading", { name: "Reset your password" }).waitFor();
  await page.getByRole("button", { name: "Back to sign in" }).click();
  await byId("button-toggle-auth").click();
  await byId("input-email").waitFor();
  await page.getByRole("button", { name: "Back to sign in" }).click();
  await byId("input-password").fill(password);
  await page.getByRole("button", { name: "Show password" }).click();
  assert.equal(await byId("input-password").getAttribute("type"), "text");
  await page.getByRole("button", { name: "Hide password" }).click();
  assert.equal(await byId("input-password").getAttribute("type"), "password");
  await selectAppearance("Light");
  await page.setViewportSize({ width: 1280, height: 720 });
  await byId("input-username").fill(owner.username);
  await byId("input-password").fill(password);
  await byId("button-submit-auth").click();
  await byId("button-create-group").waitFor();
  const sessionCookie = (await page.context().cookies(origin)).find(cookie => cookie.name === "__Host-chedda_session");
  assert.ok(sessionCookie?.httpOnly && sessionCookie.secure && sessionCookie.sameSite === "Strict");
  assert.equal(await page.evaluate(() => localStorage.getItem("splittrip_token")), null);
  assert.equal(await page.evaluate(() => document.cookie.includes("__Host-chedda_session=")), false);
  const denied = await page.request.post(origin + "/api/groups", {
    headers: { Origin: "https://other.example.test" }, data: { name: "Untrusted origin" },
  });
  assert.ok([401, 403].includes(denied.status()));
  await byId("button-create-group").click();
  await byId("input-group-name").fill("Trip " + tag);
  await byId("button-confirm-create-group").click();
  const card = page.getByTestId(/^card-group-/);
  await card.waitFor();
  const [group] = await sql`select id, invite_code from groups where created_by = ${owner.id}`;
  // The second member is a fixture. All ledger operations below go through the UI.
  await sql`insert into group_members (group_id, user_id) values (${group.id}, ${guest.id})`;
  await card.click();
  await byId("button-add-expense").click();
  const description = "Dinner " + tag;
  await byId("input-expense-desc").fill(description);
  await byId("input-expense-amount").fill("20.00");
  await byId("button-confirm-expense").click();
  await page.getByTestId(/^button-edit-expense-/).click();
  await byId("input-edit-expense-desc").fill(description + " edited");
  await byId("input-edit-expense-amount").fill("24.00");
  await byId("button-confirm-edit-expense").click();
  await page.getByTestId(/^card-expense-/).getByText(description + " edited", { exact: true }).waitFor();
  assert.ok(!requestedPaths.has(`/api/groups/${group.id}/audit`));
  assert.ok(!requestedPaths.has(`/api/groups/${group.id}/debts`));
  assert.ok(![...requestedPaths].some(p => p.includes("/SpendingChart-")));
  await byId("tab-stats").click();
  await page.locator(".recharts-pie").waitFor();
  assert.ok([...requestedPaths].some(p => p.includes("/SpendingChart-")));
  await byId("tab-audit").click();
  await page.getByRole("tabpanel", { name: "Audit" }).getByText(/expense/i).last().waitFor();
  await page.waitForFunction(() => document.querySelector('[role="tabpanel"][data-state="active"] .divide-y'));
  assert.ok(requestedPaths.has(`/api/groups/${group.id}/audit`));
  await byId("tab-expenses").click();
  await byId("button-settle-up").click();
  await byId("suggested-debt-0").click();
  assert.equal(await byId("input-settle-amount").inputValue(), "12.00");
  await byId("input-settle-amount").fill("5.00");
  await byId("button-confirm-settle").click();
  await page.getByTestId(/^card-settlement-/).getByText("$5.00", { exact: true }).waitFor();
  await byId("button-back").click();
  await byId("dashboard-page").getByText("+$7.00", { exact: true }).waitFor();
  await byId("dashboard-page").getByText("You Are Owed", { exact: true }).locator("..")
    .getByText("$7.00", { exact: true }).waitFor();

  await selectAppearance("Holiday");
  await selectAppearance("Light");
  await page.reload();
  await byId("dashboard-page").getByText("+$7.00", { exact: true }).waitFor();
  assert.equal(await page.locator("html").getAttribute("data-palette"), "holiday");
  assert.equal(await page.locator("html").evaluate(el => el.classList.contains("dark")), false);
  await checkAccessibility(".balance-overview");
  await page.screenshot({ path: "appearance-previews/holiday-dashboard.png", fullPage: true });
  await page.setViewportSize({ width: 320, height: 760 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  async function assertFits() {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "Page overflows phone viewport");
  }
  await assertFits();
  await selectAppearance("Dark");
  assert.equal(await page.locator("html").evaluate(el => el.classList.contains("dark")), true);
  await checkAccessibility(".balance-overview");
  await page.screenshot({ path: "appearance-previews/holiday-phone.png", fullPage: true });
  await card.click();
  await byId("button-add-expense").waitFor();
  await assertFits();
  await checkAccessibility(".group-summary");
  await byId("tab-balances").click();
  await assertFits();
  await selectAppearance("Everyday");
  await page.reload();
  await byId("button-add-expense").waitFor();
  assert.equal(await page.locator("html").getAttribute("data-palette"), "everyday");
  assert.equal(await page.locator("html").evaluate(el => el.classList.contains("dark")), true);
  await selectAppearance("Use device setting");
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForFunction(() => !document.documentElement.classList.contains("dark"));

  // Remove a member carrying debt, then reconcile from the remaining owner's view.
  await byId("tab-members").click();
  page.once("dialog", dialog => dialog.accept());
  await byId("button-remove-member-" + guest.id).click();
  await byId("member-" + guest.id).waitFor({ state: "detached" });
  await byId("tab-balances").click();
  await byId("balance-" + guest.id).getByText(/former member/).waitFor();
  await byId("button-settle-up").click();
  await byId("suggested-debt-0").click();
  assert.equal(await byId("input-settle-amount").inputValue(), "7.00");
  await byId("button-confirm-settle").click();
  await page.getByText("All settled up", { exact: true }).waitFor();
  await byId("tab-members").click();
  assert.equal(await byId("member-" + guest.id).count(), 0);

  await page.goto(origin);
  await byId("button-user-menu").click();
  await page.context().setOffline(true);
  await byId("button-logout").click();
  await byId("button-submit-auth").waitFor();
  await page.context().setOffline(false);
  await page.reload();
  await byId("button-submit-auth").waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("splittrip_token")), null);
  assert.equal((await page.request.get(origin + "/api/auth/me", {
    headers: { "X-Chedda-Session": "cookie" },
  })).status(), 401);

  await page.goto(origin + "/?code=fixture-recovery-code");
  await page.getByRole("button", { name: "Finish creating my account" }).click();
  await page.getByRole("textbox", { name: /username/i }).waitFor();
  await page.goto(origin + "/?code=fixture-recovery-code");
  await page.getByRole("button", { name: "Reset my password" }).click();
  await page.locator("#recoveryEmail").waitFor();
  // An older browser holding only its legacy token must still restore its session.
  const legacy = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    await legacy.addInitScript(token => localStorage.setItem("splittrip_token", token), token);
    const existingUser = await legacy.newPage();
    await existingUser.goto(origin);
    await existingUser.getByTestId("button-create-group").waitFor();
    assert.equal(await existingUser.evaluate(() => localStorage.getItem("splittrip_token")), null);
    assert.ok((await legacy.cookies(origin)).some(cookie => cookie.name === "__Host-chedda_session"));
  } finally {
    await legacy.close();
  }

  assert.match(logs, /POST \/api\/auth\/login 200/);
  assert.match(logs, /POST \/api\/groups\/:id\/settlements 200/);
  for (const privateValue of [token, password, group.invite_code, description]) {
    assert.ok(!logs.includes(privateValue), "Private fixture value appeared in application logs");
  }
});
