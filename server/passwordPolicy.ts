import { createHash } from "node:crypto";

export class PasswordPolicyError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export async function checkNewPassword(password: unknown): Promise<void> {
  if (typeof password !== "string" || password.length < 8 || Buffer.byteLength(password) > 256) {
    throw new PasswordPolicyError(400, "Choose a password with at least 8 characters and at most 256 bytes.");
  }
  // The range service receives only a five-character hash prefix. The match is local.
  const hash = createHash("sha1").update(password, "utf8").digest("hex").toUpperCase();
  try {
    const response = await fetch("https://api.pwnedpasswords.com/range/" + hash.slice(0, 5), {
      headers: { "Add-Padding": "true", "User-Agent": "CheddaSplit-Password-Screening" },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("Password range service unavailable");
    const records = (await response.text()).trim().split(/\r?\n/);
    if (!records.length || records.some(line => !/^[0-9A-F]{35}:\d+$/i.test(line))) {
      throw new Error("Invalid password range response");
    }
    if (records.some(line => line.slice(0, 35).toUpperCase() === hash.slice(5) && Number(line.slice(36)) > 0)) {
      throw new PasswordPolicyError(400, "This password appears in a known data breach. Choose a different password.");
    }
  } catch (error) {
    if (error instanceof PasswordPolicyError) throw error;
    throw new PasswordPolicyError(503, "Password screening is temporarily unavailable. Please try again shortly.");
  }
}
