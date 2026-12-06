import { createHash, createHmac } from "node:crypto";
import { sql } from "drizzle-orm";
import { users } from "@shared/schema";
import { db, getRandomColor } from "./storage";
import { authRequest, supabase } from "./supabase";

export class SignupError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function verifier(email: string) {
  return createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY!)
    .update("CheddaSplit signup PKCE v1\0" + email)
    .digest("base64url");
}

export async function sendSignupEmail(email: string, appUrl: string) {
  const [existing] = await db.execute(sql`SELECT 1 FROM public.users WHERE lower(email) = ${email} LIMIT 1`);
  if (existing) return;
  // Use the same exact allowlisted callback as recovery. Hosted Auth can replace
  // URLs with extra query parameters with its project-wide fallback URL.
  const query = new URLSearchParams({ redirect_to: appUrl.replace(/\/$/, "") });
  const response = await authRequest("otp?" + query, {
    email,
    create_user: true,
    code_challenge: createHash("sha256").update(verifier(email)).digest("base64url"),
    code_challenge_method: "s256",
  });
  if (response.status === 429) throw new SignupError(429, "Please wait a minute before requesting another email.");
  if (!response.ok) throw new Error("Confirmation email service unavailable");
}

export async function finishSignup(email: string, code: string, username: string, displayName: string, password: string) {
  // Test username availability before spending the single-use code.
  const [taken] = await db.execute(sql`SELECT 1 FROM public.users WHERE lower(username) = ${username} LIMIT 1`);
  if (taken) throw new SignupError(409, "That username is taken. Choose a different one.");
  const exchange = await authRequest("token?grant_type=pkce", { auth_code: code, code_verifier: verifier(email) });
  if (!exchange.ok) throw new SignupError(400, "Open a fresh signup link and enter the email address it was sent to.");
  const session = await exchange.json();
  if (!session.access_token || !session.user?.id || !session.user.email_confirmed_at ||
      session.user.email?.toLowerCase() !== email) {
    throw new SignupError(400, "Email confirmation failed. Request a fresh signup link.");
  }

  return db.transaction(async tx => {
    // An existing account can never be overwritten by this flow. The insert and
    // password change become visible to the app only after both succeed.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${email}, 4418))`);
    const [linked] = await tx.execute(sql`SELECT 1 FROM public.users
      WHERE auth_id = ${session.user.id} OR lower(email) = ${email} LIMIT 1`);
    if (linked) throw new SignupError(409, "This account already exists. Please sign in.");
    const [user] = await tx.insert(users).values({
      authId: session.user.id, requireAppSession: true, email, username, displayName, avatarColor: getRandomColor(),
    }).onConflictDoNothing().returning();
    if (!user) throw new SignupError(409, "That username is taken. Request a new link and choose a different username.");
    const revoked = await supabase.auth.admin.signOut(session.access_token, "global");
    if (revoked.error) throw new Error("Could not revoke prior provider sessions");
    // Magic-link users have a provider-generated temporary password. After
    // mailbox proof, replace it without asking for that unknowable password.
    const changed = await supabase.auth.admin.updateUserById(session.user.id, { password });
    if (changed.error) throw new SignupError(400, "The account could not be completed. Request a new link and try another password.");
    return user;
  });
}
