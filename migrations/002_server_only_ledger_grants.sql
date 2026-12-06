-- Application reads and writes use the backend database role. Supabase Auth
-- manages a separate schema. Client API roles need no direct ledger access.
BEGIN;
SET LOCAL lock_timeout = '5s';
REVOKE ALL PRIVILEGES ON TABLE
  public.users, public.groups, public.group_members, public.expenses,
  public.expense_splits, public.settlements, public.audit_logs
FROM PUBLIC, anon, authenticated;

DO $$
DECLARE
  table_name text;
  sequence_name regclass;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['users','groups','group_members','expenses','expense_splits','settlements','audit_logs']
  LOOP
    sequence_name := pg_get_serial_sequence(format('public.%I', table_name), 'id')::regclass;
    IF sequence_name IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM PUBLIC, anon, authenticated', sequence_name);
    END IF;
  END LOOP;
END $$;
COMMIT;
