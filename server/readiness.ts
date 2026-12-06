import type { RequestHandler } from "express";

// Railway checks database connectivity before switching traffic to a release.
// Concurrent probes share one check and receive no database or TLS details.
export function readiness(check: () => Promise<unknown>, now = Date.now): RequestHandler {
  let goodUntil = 0;
  let checking: Promise<boolean> | undefined;
  return async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (now() >= goodUntil) {
      checking ??= Promise.resolve().then(check).then(() => true, () => false);
      const current = checking;
      const healthy = await current;
      if (checking === current) checking = undefined;
      if (!healthy) {
        res.sendStatus(503);
        return;
      }
      goodUntil = now() + 5000;
    }
    res.sendStatus(200);
  };
}
