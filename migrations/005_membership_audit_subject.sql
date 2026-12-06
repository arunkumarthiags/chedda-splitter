-- Keep access revocation attributable to its actor and its affected participant.
ALTER TABLE public.audit_logs
  ADD COLUMN IF NOT EXISTS subject_user_id integer REFERENCES public.users(id);
