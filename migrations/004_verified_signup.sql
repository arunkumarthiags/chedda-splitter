-- Existing accounts keep their previously issued sessions during rollout.
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS require_app_session boolean NOT NULL DEFAULT false;
