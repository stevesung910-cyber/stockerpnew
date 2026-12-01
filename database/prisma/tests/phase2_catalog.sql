\set ON_ERROR_STOP on
BEGIN READ ONLY;

DO $$
DECLARE missing text;
BEGIN
  SELECT string_agg(expected.name, ', ') INTO missing
  FROM (VALUES
    ('StockLedgerEntry', 'StockLedgerEntry_validate_insert', 'stockerp_reject_ledger_mutation', 7),
    ('StockLedgerEntry', 'StockLedgerEntry_append_only', 'stockerp_reject_ledger_mutation', 27),
    ('StockLedgerEntry', 'StockLedgerEntry_no_truncate', 'stockerp_reject_audit_mutation', 34),
    ('StockDocumentLine', 'StockDocumentLine_lifecycle_guard', 'stockerp_guard_stock_document_line', 31),
    ('StockDocument', 'StockDocument_lifecycle_guard', 'stockerp_guard_stock_document', 27),
    ('StockDocument', 'StockDocument_posting_order', 'stockerp_assign_posting_order', 23),
    ('StockDocument', 'StockDocument_metadata', 'stockerp_require_stock_document_metadata', 23),
    ('StockDocument', 'StockDocument_complete', 'stockerp_require_complete_stock_document', 21),
    ('AuditEvent', 'AuditEvent_append_only', 'stockerp_reject_audit_mutation', 58)
  ) AS expected(relation, name, function_name, event_mask)
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE t.tgrelid = format('public.%I', expected.relation)::regclass AND t.tgname = expected.name
      AND p.proname = expected.function_name AND t.tgenabled = 'O' AND t.tgtype = expected.event_mask
      AND (t.tgname <> 'StockDocument_complete' OR (t.tgdeferrable AND t.tginitdeferred))
  );
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'Missing or mismatched trigger: %', missing; END IF;

  IF EXISTS (
    SELECT 1 FROM (VALUES
      ('StockDocument_postingOrder_key'), ('StockIdempotencyRecord_companyId_operation_key_key'),
      ('StockDocument_companyId_reversalOfId_key'), ('StockLedgerEntry_company_inverse_key')
    ) expected(name)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relname = expected.name AND i.indisunique AND i.indisvalid
    )
  ) OR EXISTS (
    SELECT 1 FROM (VALUES ('StockDocument_posting_order_status'), ('StockBalance_nonnegative_quantity'),
      ('StockLedgerEntry_lineId_companyId_fkey'), ('StockIdempotencyRecord_resultDocumentId_companyId_fkey')) expected(name)
    WHERE NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = expected.name AND convalidated)
  ) THEN RAISE EXCEPTION 'Missing stock constraint or unique index'; END IF;
END;
$$;

SELECT t.tgname, pg_get_triggerdef(t.oid) AS definition
FROM pg_trigger t
WHERE NOT t.tgisinternal AND t.tgrelid IN (
  '"StockDocument"'::regclass, '"StockDocumentLine"'::regclass, '"StockLedgerEntry"'::regclass, '"AuditEvent"'::regclass
)
ORDER BY t.tgname;

COMMIT;
