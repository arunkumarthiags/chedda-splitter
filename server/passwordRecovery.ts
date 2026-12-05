import { randomBytes, createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "./storage";

async function authRequest(path: string, body: object, accessToken?: string, method = "POST") {
  const url = new URL("/auth/v1/" + path, process.env.SUPABASE_URL!);
  return fetch(url, {
    method,
    headers: {
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY!,
      ...(accessToken && { Authorization: "Bearer " + accessToken }),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
}

export async function sendRecoveryEmail(email: string, appUrl: string) {
  await db.transaction(async tx => {
    // Serialize mail requests for this account across server instances. A throttled
    // request must leave the verifier for the last successfully issued link intact.
    const [account] = await tx.execute<{ id: number }>(sql`
      SELECT id FROM public.users WHERE lower(email) = lower(${email}) FOR NO KEY UPDATE
    `);

    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    if (account) await tx.execute(sql`
      INSERT INTO chedda_private.password_recovery (user_id, verifier) VALUES (${account.id}, ${verifier})
      ON CONFLICT (user_id) DO UPDATE SET verifier = excluded.verifier
    `);
    // Contact Auth even for unknown addresses to preserve its account privacy behavior.
    const query = new URLSearchParams({ redirect_to: appUrl });
    const response = await authRequest("recover?" + query, {
      email, code_challenge: challenge, code_challenge_method: "s256",
    });
    if (!response.ok) throw new Error("Recovery email service returned " + response.status);
  });
}

export async function finishRecovery(email: string, code: string, newPassword: string) {
  const [account] = await db.execute<{ id: number; auth_id: string; verifier: string }>(sql`
    SELECT u.id, u.auth_id, r.verifier FROM public.users u
    JOIN chedda_private.password_recovery r ON r.user_id = u.id WHERE lower(u.email) = lower(${email})
  `);
  if (!account) return false;

  // The one-time code must belong to the S256 challenge sent exclusively on
  // this account's recovery request. Ordinary sign-in sessions cannot be used.
  const exchange = await authRequest("token?grant_type=pkce", {
    auth_code: code, code_verifier: account.verifier,
  });
  if (!exchange.ok) return false;
  const session = await exchange.json() as { user?: { id: string }; access_token?: string };
  if (session.user?.id !== account.auth_id || !session.access_token) return false;

  // Use the freshly exchanged user session and Supabase's normal password policy.
  const updated = await authRequest("user", { password: newPassword }, session.access_token, "PUT");
  if (!updated.ok) {
    if (updated.status >= 400 && updated.status < 500) return false;
    throw new Error("Password update service returned " + updated.status);
  }
  await db.execute(sql`
    DELETE FROM chedda_private.password_recovery
    WHERE user_id = ${account.id} AND verifier = ${account.verifier}
  `);
  return true;
}
