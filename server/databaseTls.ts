import { checkServerIdentity, type ConnectionOptions } from "node:tls";
import { supabaseRoot } from "./supabaseRoot";

export function databaseTls(databaseUrl: string, production: boolean, customCa?: string): ConnectionOptions | false {
  const host = new URL(databaseUrl).hostname.replace(/^\[|\]$/g, "");
  if (!production && ["localhost", "127.0.0.1", "::1"].includes(host) && !customCa) return false;

  const supabaseHost = host.endsWith(".pooler.supabase.com") || /^db\.[a-z0-9]+\.supabase\.co$/.test(host);
  const ca = customCa?.replace(/\\n/g, "\n") || (supabaseHost ? supabaseRoot : undefined);
  return {
    ca,
    rejectUnauthorized: true,
    // Postgres.js does not set an SNI name on IP connections. Verify the configured host in both cases.
    checkServerIdentity: (_, cert) => checkServerIdentity(host, cert),
  };
}
