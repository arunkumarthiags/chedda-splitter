-- CI first grants the client roles access to mirror the original installation.
-- Applying the migration must remove every table grant, on fresh or older apps.
DO $$
DECLARE
  client_role text;
  table_name text;
  sequence_name text;
BEGIN
  FOREACH client_role IN ARRAY ARRAY['anon','authenticated'] LOOP
    FOREACH table_name IN ARRAY ARRAY['users','groups','group_members','expenses','expense_splits','settlements','audit_logs'] LOOP
      IF has_table_privilege(client_role, format('public.%I', table_name), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
        RAISE EXCEPTION 'Unexpected client grant for % on %', client_role, table_name;
      END IF;
      sequence_name := pg_get_serial_sequence(format('public.%I', table_name), 'id');
      IF sequence_name IS NOT NULL AND has_sequence_privilege(client_role, sequence_name, 'SELECT,UPDATE,USAGE') THEN
        RAISE EXCEPTION 'Unexpected client grant for % on sequence for %', client_role, table_name;
      END IF;
    END LOOP;
    IF has_schema_privilege(client_role, 'chedda_private', 'USAGE') THEN
      RAISE EXCEPTION 'Unexpected recovery schema access for %', client_role;
    END IF;
  END LOOP;
END $$;
