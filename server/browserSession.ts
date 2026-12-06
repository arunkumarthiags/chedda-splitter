import { randomBytes } from "node:crypto";
import type { Request, Response } from "express";

const browserHeader = "X-Chedda-Session";

function cookieNames() {
  const prefix = process.env.NODE_ENV === "production" ? "__Host-" : "";
  return { token: prefix + "chedda_session", presence: prefix + "chedda_presence" };
}

export function wantsBrowserSession(req: Request) {
  return req.get(browserHeader) === "cookie";
}

export function sessionToken(req: Request): string | undefined {
  const header = req.get("Authorization");
  if (header) return header.startsWith("Bearer ") ? header.slice(7) : undefined;
  // Cross-site forms cannot add a custom header. No cross-origin credentials are enabled.
  if (!wantsBrowserSession(req)) return;
  const cookies = new Map((req.get("Cookie") ?? "").split(";").map(item => {
    const [name, ...value] = item.trim().split("=");
    return [name, value.join("=")] as const;
  }));
  const names = cookieNames();
  const session = cookies.get(names.token);
  const presence = cookies.get(names.presence);
  if (!presence || !session?.startsWith(presence + "~")) return;
  return session.slice(presence.length + 1);
}

const cookieOptions = () => ({ path: "/", secure: process.env.NODE_ENV === "production", sameSite: "strict" as const });

export function setBrowserSession(res: Response, token: string) {
  const names = cookieNames();
  const presence = randomBytes(24).toString("base64url");
  // Removing the companion cookie signs this browser out even while offline.
  res.cookie(names.token, presence + "~" + token, { ...cookieOptions(), httpOnly: true });
  res.cookie(names.presence, presence, cookieOptions());
}

export function clearBrowserSession(res: Response) {
  const names = cookieNames();
  res.clearCookie(names.token, { ...cookieOptions(), httpOnly: true });
  res.clearCookie(names.presence, cookieOptions());
}
