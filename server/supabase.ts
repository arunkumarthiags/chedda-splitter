import { createClient } from "@supabase/supabase-js";

export const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } },
);

export async function authRequest(path: string, body: object, accessToken?: string, method = "POST") {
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
