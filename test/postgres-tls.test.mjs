// Use only the disposable PostgreSQL service started by the regression workflow.
import assert from "node:assert/strict";
import test from "node:test";
import postgres from "postgres";
import { databaseTls } from "../server/databaseTls.ts";

test("Postgres accepts the staging CA and rejects an untrusted certificate", async () => {
  const url = new URL(process.env.CHEDDA_TEST_DATABASE_URL ?? "about:blank");
  assert.equal(url.protocol, "postgresql:");
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.username, "chedda_test");
  assert.equal(url.pathname, "/chedda_test");
  assert.equal(url.search, "");
  assert.ok(process.env.DATABASE_CA_CERT?.includes("BEGIN CERTIFICATE"));
  url.searchParams.set("sslmode", "disable");

  async function read(ca) {
    const client = postgres(url.href, { ssl: databaseTls(url.href, true, ca), max: 1, connect_timeout: 5 });
    try {
      const [row] = await client`select ssl from pg_stat_ssl where pid = pg_backend_pid()`;
      return row.ssl;
    } finally {
      await client.end({ timeout: 1 });
    }
  }
  assert.equal(await read(process.env.DATABASE_CA_CERT), true);
  await assert.rejects(read(undefined), /certificate|issuer/i);
});
