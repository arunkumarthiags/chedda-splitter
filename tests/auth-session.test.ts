import assert from "node:assert/strict";
import { test } from "node:test";
import type { Request } from "express";
import { issueAppToken, readAppToken } from "../server/appToken";
import { sessionToken } from "../server/browserSession";
import { checkNewPassword, PasswordPolicyError } from "../server/passwordPolicy";

test("app session proofs bind to the provider token while legacy bearer values remain distinguishable", () => {
  const previous = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_SERVICE_ROLE_KEY = "local-unit-signing-key";
  try {
    const token = issueAppToken("provider.user.session");
    assert.deepEqual(readAppToken(token), { providerToken: "provider.user.session", appIssued: true });
    assert.deepEqual(readAppToken("legacy"), { providerToken: "legacy", appIssued: false });
    assert.equal(readAppToken(token.replace("provider.user.session", "different")), null);
    assert.equal(readAppToken("v1!broken"), null);
  } finally {
    if (previous === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = previous;
  }
});

test("browser sessions require an API header and the matching presence cookie", () => {
  const prefix = process.env.NODE_ENV === "production" ? "__Host-" : "";
  const token = prefix + "chedda_session=random~opaque";
  const presence = prefix + "chedda_presence=random";
  const request = (cookie: string, browser?: string) =>
    ({ get: (header: string) => header === "Cookie" ? cookie : header === "X-Chedda-Session" ? browser : undefined }) as Request;
  assert.equal(sessionToken(request(token + "; " + presence, "cookie")), "opaque");
  assert.equal(sessionToken(request(token + "; " + presence)), undefined);
  assert.equal(sessionToken(request(token, "cookie")), undefined);
  assert.equal(sessionToken(request(token + "; " + presence + "-other", "cookie")), undefined);
});

test("password checks reject malformed screening results and accept padded zero-count entries", async t => {
  const hash = "5BAA61E4C9B93F3F0682250B6CF8331B7EE68FD8";
  let reply = hash.slice(5) + ":0";
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://api.pwnedpasswords.com/range/" + hash.slice(0, 5));
    assert.equal(new Headers(options?.headers).get("Add-Padding"), "true");
    return new Response(reply);
  });
  await checkNewPassword("password");
  reply = hash.slice(5) + ":10";
  await assert.rejects(checkNewPassword("password"), err => err instanceof PasswordPolicyError && err.status === 400);
  reply = "<html>Upstream unavailable</html>";
  await assert.rejects(checkNewPassword("password"), err => err instanceof PasswordPolicyError && err.status === 503);
});
