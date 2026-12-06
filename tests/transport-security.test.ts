import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import tls from "node:tls";
import express, { type Request } from "express";
import { networkKey, registerLimits } from "../server/authLimits";
import { databaseTls } from "../server/databaseTls";
import { supabaseRoot } from "../server/supabaseRoot";

test("production verifies the CA and the identity of the configured database host", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "chedda-test-certificates-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("sh", ["test/make-database-certificates.sh", dir], { stdio: "pipe" });
  const file = (name: string) => readFileSync(path.join(dir, name), "utf8");
  const server = tls.createServer({ cert: file("server.crt"), key: file("server.key") }, socket => socket.end());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));

  async function connect(expectedHost: string, ca?: string) {
    const ssl = databaseTls("postgresql://" + expectedHost + "/fixture?sslmode=disable", true, ca);
    assert.ok(ssl);
    const socket = tls.connect({ ...ssl, host: "127.0.0.1", port: (server.address() as AddressInfo).port });
    try {
      await once(socket, "secureConnect");
      assert.equal(socket.authorized, true);
    } finally {
      socket.destroy();
    }
  }

  await connect("127.0.0.1", file("ca.crt"));
  await connect("localhost", file("ca.crt"));
  await assert.rejects(connect("wrong-host.example", file("ca.crt")), { code: "ERR_TLS_CERT_ALTNAME_INVALID" });
  await assert.rejects(connect("127.0.0.1"), /certificate|issuer/i);
  assert.equal(databaseTls("postgresql://localhost/fixture", false), false);
  const pooler = databaseTls("postgresql://aws-0-us-west-2.pooler.supabase.com/fixture", false);
  assert.ok(pooler);
  assert.equal(pooler.rejectUnauthorized, true);
  assert.equal(pooler.ca, supabaseRoot);
});

test("uses only a validated Railway edge address on explicitly trusted ingress", () => {
  const request = (headers: Record<string, string | string[]>) =>
    ({ headers, socket: { remoteAddress: "127.0.0.1" } }) as Request;
  const edge = { "x-real-ip": "192.0.2.8", "x-forwarded-for": "198.51.100.1" };
  assert.equal(networkKey(request(edge), true), "192.0.2.8");
  assert.equal(networkKey(request(edge), false), "127.0.0.1");
  for (const invalid of ["not-an-ip", "192.0.2.8, 192.0.2.9", ["192.0.2.8", "192.0.2.9"]]) {
    assert.equal(networkKey(request({ ...edge, "x-real-ip": invalid }), true), "127.0.0.1");
  }
  assert.equal(networkKey(request({ "x-forwarded-for": "192.0.2.8" }), true), "127.0.0.1");
  assert.equal(networkKey(request({ "x-real-ip": "2001:db8:1::1" }), true),
    networkKey(request({ "x-real-ip": "2001:db8:1::2" }), true));
});

test("auth enforces independent network and normalized account budgets", async t => {
  const previous = { trust: process.env.TRUST_RAILWAY_EDGE, env: process.env.RAILWAY_ENVIRONMENT_ID };
  process.env.TRUST_RAILWAY_EDGE = "true";
  process.env.RAILWAY_ENVIRONMENT_ID = "test-environment";
  t.after(() => {
    if (previous.trust === undefined) delete process.env.TRUST_RAILWAY_EDGE;
    else process.env.TRUST_RAILWAY_EDGE = previous.trust;
    if (previous.env === undefined) delete process.env.RAILWAY_ENVIRONMENT_ID;
    else process.env.RAILWAY_ENVIRONMENT_ID = previous.env;
  });

  const app = express();
  app.use(express.json());
  app.post("/fixture", registerLimits, (_, res) => res.sendStatus(200));
  const server = createHttpServer(app).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/fixture";
  async function send(ip: string, email: string) {
    const response = await fetch(url, {
      method: "POST", headers: { "content-type": "application/json", "x-real-ip": ip },
      body: JSON.stringify({ email }),
    });
    await response.text();
    return response.status;
  }

  for (let n = 1; n <= 5; n++) assert.equal(await send("192.0.2." + n, "owner@example.test"), 200);
  assert.equal(await send("192.0.2.6", " OWNER@EXAMPLE.TEST "), 429);
  for (let n = 0; n < 20; n++) assert.equal(await send("198.51.100.1", n + "@example.test"), 200);
  assert.equal(await send("198.51.100.1", "new@example.test"), 429);
  assert.equal(await send("198.51.100.2", "another@example.test"), 200);
});
