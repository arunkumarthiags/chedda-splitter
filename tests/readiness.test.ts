import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { readiness } from "../server/readiness";

test("release readiness checks the database, hides failures and coalesces concurrent probes", async () => {
  let calls = 0;
  let clock = 100;
  let fail = true;
  const app = express();
  app.get("/ready", readiness(async () => {
    calls++;
    await new Promise(resolve => setTimeout(resolve, 25));
    if (fail) throw new Error("private database diagnostics");
  }, () => clock));
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const url = `http://127.0.0.1:${address.port}/ready`;
    const unavailable = await fetch(url);
    assert.equal(unavailable.status, 503);
    assert.doesNotMatch(await unavailable.text(), /private database/);
    fail = false;
    const healthy = await Promise.all([fetch(url), fetch(url)]);
    assert.deepEqual(healthy.map(r => r.status), [200, 200]);
    assert.equal(calls, 2);
    assert.equal((await fetch(url)).headers.get("cache-control"), "no-store");
    assert.equal(calls, 2);
    clock += 5001;
    fail = true;
    assert.equal((await fetch(url)).status, 503);
    assert.equal(calls, 3);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
