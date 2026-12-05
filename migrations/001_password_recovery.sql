-- Apply using the application's Postgres owner before deploying the new server.
-- Keep the private schema outside Supabase's exposed API schemas.
BEGIN;
CREATE SCHEMA IF NOT EXISTS chedda_private;
REVOKE ALL ON SCHEMA chedda_private FROM PUBLIC, anon, authenticated;
CREATE TABLE IF NOT EXISTS chedda_private.password_recovery (
  user_id integer PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  verifier text NOT NULL
);
REVOKE ALL ON TABLE chedda_private.password_recovery FROM PUBLIC, anon, authenticated;
COMMIT;
