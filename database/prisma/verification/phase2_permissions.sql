\set ON_ERROR_STOP on
BEGIN READ ONLY;
SET LOCAL search_path = public, pg_catalog;
SELECT set_config('stockerp.audit_migration_role', :'migration_role', true);
DO $$
DECLARE
  migration_role name := current_setting('stockerp.audit_migration_role');
  relation record;
BEGIN
  IF current_user <> session_user OR current_user = migration_role
    OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = migration_role AND rolcanlogin)
    OR pg_has_role(current_user, migration_role, 'MEMBER')
    OR EXISTS (
      SELECT 1 FROM pg_roles r WHERE pg_has_role(current_user,r.oid,'MEMBER')
        AND (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls
          OR r.rolname IN ('pg_read_all_data','pg_write_all_data'))
    )
    OR has_database_privilege(current_user,current_database(),'CREATE')
    OR NOT has_schema_privilege(current_user,'public','USAGE')
    OR has_schema_privilege(current_user,'public','CREATE')
    OR NOT has_schema_privilege(migration_role,'public','USAGE')
    OR NOT has_schema_privilege(migration_role,'public','CREATE')
    OR EXISTS (
      SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname LIKE 'stockerp\_%'
        AND (pg_has_role(current_user,p.proowner,'MEMBER')
             OR NOT pg_has_role(migration_role,p.proowner,'USAGE'))
    )
  THEN RAISE EXCEPTION 'Role separation, schema privileges or function ownership failed'; END IF;

  FOR relation IN
    SELECT c.oid,c.relname,c.relowner,c.relkind FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r','p','S')
  LOOP
    IF pg_has_role(current_user,relation.relowner,'MEMBER') THEN
      RAISE EXCEPTION 'Runtime can assume owner of %', relation.relname;
    END IF;
    IF relation.relkind = 'S' THEN CONTINUE; END IF;
    IF relation.relname = '_prisma_migrations' THEN
      IF has_table_privilege(current_user,relation.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR has_any_column_privilege(current_user,relation.oid,'SELECT,INSERT,UPDATE,REFERENCES')
        OR NOT pg_has_role(migration_role,relation.relowner,'USAGE') THEN
        RAISE EXCEPTION 'Migration history privileges failed';
      END IF;
    ELSIF relation.relname IN ('StockLedgerEntry','AuditEvent') THEN
      IF NOT has_table_privilege(current_user,relation.oid,'SELECT')
        OR NOT has_table_privilege(current_user,relation.oid,'INSERT')
        OR has_table_privilege(current_user,relation.oid,'UPDATE,DELETE,TRUNCATE,TRIGGER')
        OR has_any_column_privilege(current_user,relation.oid,'UPDATE') THEN
        RAISE EXCEPTION 'Append-only privileges failed on %', relation.relname;
      END IF;
    END IF;
  END LOOP;
  IF NOT has_sequence_privilege(current_user,'public.stockerp_posting_order_seq','USAGE')
    OR has_sequence_privilege(current_user,'public.stockerp_posting_order_seq','UPDATE')
    OR NOT has_function_privilege(migration_role,'pg_catalog.pg_advisory_lock(bigint)','EXECUTE')
    OR NOT has_table_privilege(migration_role,'public."StockDocument"','SELECT')
    OR NOT has_table_privilege(migration_role,'public."StockDocument"','UPDATE')
    OR NOT has_table_privilege(migration_role,'public."StockBalance"','SELECT')
    OR NOT has_table_privilege(migration_role,'public."StockLedgerEntry"','SELECT')
    OR NOT has_table_privilege(migration_role,'public."CompanyRole"','SELECT')
    OR NOT has_table_privilege(migration_role,'public."Permission"','SELECT')
    OR NOT has_table_privilege(migration_role,'public."RolePermission"','INSERT')
    OR EXISTS (
      SELECT 1 FROM unnest(ARRAY['StockDocument','StockBalance','StockLedgerEntry','StockIdempotencyRecord']) AS t(name)
      JOIN pg_class c ON c.oid = to_regclass(format('public.%I',t.name))
      WHERE NOT pg_has_role(migration_role,c.relowner,'USAGE')
    )
  THEN RAISE EXCEPTION 'Posting sequence or migration DDL/DML privileges failed'; END IF;
END;
$$;
-- Individual checks avoid the any-of behavior of comma-separated privilege lists.
SELECT c.relname, has_table_privilege(c.oid,'SELECT') AS can_select,
       has_table_privilege(c.oid,'INSERT') AS can_insert,
       has_table_privilege(c.oid,'UPDATE') AS can_update,
       has_table_privilege(c.oid,'DELETE') AS can_delete
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
ORDER BY c.relname;
SELECT 'PASS' AS phase2_effective_privilege_assertions;
COMMIT;
