\set ON_ERROR_STOP on

-- Isolated verification cluster only. Do not run against a shared PostgreSQL server.
CREATE ROLE stockerp_phase2_test_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT USAGE ON SCHEMA public TO stockerp_phase2_test_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO stockerp_phase2_test_runtime;
REVOKE ALL ON "_prisma_migrations" FROM stockerp_phase2_test_runtime;
REVOKE UPDATE, DELETE ON "StockLedgerEntry", "AuditEvent" FROM stockerp_phase2_test_runtime;
GRANT USAGE ON SEQUENCE stockerp_posting_order_seq TO stockerp_phase2_test_runtime;

SET ROLE stockerp_phase2_test_runtime;
DO $$
BEGIN
  IF has_schema_privilege(current_user, 'public', 'CREATE')
    OR has_table_privilege(current_user, '_prisma_migrations', 'SELECT')
    OR has_table_privilege(current_user, '"StockLedgerEntry"', 'UPDATE, DELETE, TRUNCATE')
    OR has_table_privilege(current_user, '"AuditEvent"', 'UPDATE, DELETE, TRUNCATE')
    OR NOT has_table_privilege(current_user, '"AuditEvent"', 'INSERT')
    OR NOT has_table_privilege(current_user, '"StockLedgerEntry"', 'INSERT')
    OR NOT has_sequence_privilege(current_user, 'stockerp_posting_order_seq', 'USAGE') THEN
    RAISE EXCEPTION 'Runtime account violates the inventory privilege contract';
  END IF;
END;
$$;
RESET ROLE;
