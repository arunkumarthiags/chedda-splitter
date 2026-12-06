import { createHmac, timingSafeEqual } from "node:crypto";

function signature(token: string) {
  return createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY!)
    .update("CheddaSplit password login v1\0" + token).digest("base64url");
}

// A provider session can predate a mailbox claim. Only a password login through
// this app after profile provisioning can issue this proof for protected users.
export function issueAppToken(token: string) {
  return "v1!" + token + "!" + signature(token);
}

export function readAppToken(value: string): { providerToken: string; appIssued: boolean } | null {
  if (!value.startsWith("v1!")) return { providerToken: value, appIssued: false };
  const parts = value.split("!");
  if (parts.length !== 3 || !parts[1]) return null;
  const expected = Buffer.from(signature(parts[1]));
  const actual = Buffer.from(parts[2]);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  return { providerToken: parts[1], appIssued: true };
}
