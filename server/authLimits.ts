import { createHash } from "node:crypto";
import { isIP } from "node:net";
import type { Request } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";

// Railway overwrites X-Real-IP on its public HTTP edge. Enable this only when
// every path to the service is trusted (no public TCP proxy or untrusted private peers).
export function networkKey(req: Request, trustEdge =
  process.env.TRUST_RAILWAY_EDGE === "true" && Boolean(process.env.RAILWAY_ENVIRONMENT_ID)) {
  const edgeIp = req.headers["x-real-ip"];
  const address = trustEdge && typeof edgeIp === "string" && edgeIp.length <= 45 && isIP(edgeIp)
    ? edgeIp
    : req.socket.remoteAddress;
  return address ? ipKeyGenerator(address) : "unknown-peer";
}

type Identity = "username" | "email" | "userId";

function identity(req: Request, field: Identity): string {
  if (field === "userId") return req.user ? String(req.user.id) : "";
  const value = req.body?.[field];
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function authLimits(field: Identity, minutes: number, network: number, account: number, skipSuccessful = false) {
  const options = {
    windowMs: minutes * 60_000,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: "Too many attempts. Please try again later." },
  };
  return [
    rateLimit({ ...options, limit: network, keyGenerator: req => networkKey(req) }),
    rateLimit({
      ...options,
      limit: account,
      skipSuccessfulRequests: skipSuccessful,
      skip: req => !identity(req, field),
      keyGenerator: req => createHash("sha256").update(identity(req, field)).digest("hex"),
    }),
  ];
}

export const registerLimits = authLimits("email", 60, 20, 5);
export const completeSignupLimits = authLimits("email", 15, 60, 20);
export const loginLimits = authLimits("username", 15, 60, 10, true);
export const forgotPasswordLimits = authLimits("email", 60, 20, 5);
export const resetPasswordLimits = authLimits("email", 15, 60, 20);
export const changePasswordLimits = authLimits("userId", 15, 60, 10, true);
