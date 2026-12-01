BEGIN;

CREATE SEQUENCE stockerp_posting_order_seq AS integer;
ALTER TABLE "StockDocument" ADD COLUMN "postingOrder" INTEGER;
ALTER TABLE "StockDocument" DISABLE TRIGGER "StockDocument_lifecycle_guard";
WITH ordered AS (
  SELECT id, row_number() OVER (ORDER BY "postedAt" NULLS LAST, "createdAt", id)::integer AS ordinal
  FROM "StockDocument" WHERE status <> 'DRAFT'
)
UPDATE "StockDocument" d SET "postingOrder" = ordered.ordinal FROM ordered WHERE d.id = ordered.id;
ALTER TABLE "StockDocument" ENABLE TRIGGER "StockDocument_lifecycle_guard";
SELECT setval('stockerp_posting_order_seq', COALESCE(max("postingOrder"), 1), count("postingOrder") > 0) FROM "StockDocument";
ALTER SEQUENCE stockerp_posting_order_seq OWNED BY "StockDocument"."postingOrder";
CREATE UNIQUE INDEX "StockDocument_postingOrder_key" ON "StockDocument"("postingOrder");

CREATE FUNCTION stockerp_assign_posting_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status <> 'DRAFT' THEN
    IF NEW."postingOrder" IS DISTINCT FROM OLD."postingOrder" THEN
      RAISE EXCEPTION 'Posting order is immutable' USING ERRCODE = '55000';
    END IF;
  ELSIF NEW.status = 'POSTED' THEN
    NEW."postingOrder" := nextval('stockerp_posting_order_seq');
  ELSE
    NEW."postingOrder" := NULL;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "StockDocument_posting_order" BEFORE INSERT OR UPDATE ON "StockDocument"
FOR EACH ROW EXECUTE FUNCTION stockerp_assign_posting_order();
ALTER TABLE "StockDocument" ADD CONSTRAINT "StockDocument_posting_order_status"
CHECK ((status = 'DRAFT') = ("postingOrder" IS NULL));

CREATE OR REPLACE FUNCTION stockerp_reject_ledger_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d "StockDocument"%ROWTYPE; l "StockDocumentLine"%ROWTYPE; original "StockLedgerEntry"%ROWTYPE;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'StockLedgerEntry is append-only' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO d FROM "StockDocument" WHERE id = NEW."documentId" FOR SHARE;
  SELECT * INTO l FROM "StockDocumentLine" WHERE id = NEW."lineId";
  IF d.status IS DISTINCT FROM 'POSTED'
      OR d."companyId" IS DISTINCT FROM NEW."companyId"
      OR d."effectiveDate" IS DISTINCT FROM NEW."effectiveDate"
      OR d.type IS DISTINCT FROM NEW."entryType"
      OR l."companyId" IS DISTINCT FROM NEW."companyId"
      OR l."documentId" IS DISTINCT FROM NEW."documentId"
      OR l."itemId" IS DISTINCT FROM NEW."itemId"
      OR NEW."signedBaseQuantity" = 0 THEN
    RAISE EXCEPTION 'Ledger entry must match its posted document and line' USING ERRCODE = '23514';
  END IF;
  IF d.type = 'REVERSAL' THEN
    SELECT * INTO original FROM "StockLedgerEntry" WHERE id = NEW."reversalOfId";
    IF d."reversalOfId" IS NULL OR original."documentId" IS DISTINCT FROM d."reversalOfId"
        OR original."companyId" IS DISTINCT FROM NEW."companyId"
        OR original."itemId" IS DISTINCT FROM NEW."itemId"
        OR original."locationId" IS DISTINCT FROM NEW."locationId"
        OR NEW."signedBaseQuantity" IS DISTINCT FROM -original."signedBaseQuantity"
        OR NEW."signedInventoryValue" IS DISTINCT FROM -original."signedInventoryValue"
        OR NEW."unitCost" IS DISTINCT FROM original."unitCost" THEN
      RAISE EXCEPTION 'Reversal entry must invert its linked movement' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW."reversalOfId" IS NOT NULL OR NOT (
    CASE d.type
      WHEN 'TRANSFER' THEN (
        (NEW."locationId" = l."locationId" AND NEW."signedBaseQuantity" = -abs(l."baseQuantity"))
        OR (NEW."locationId" = l."destinationLocationId" AND NEW."signedBaseQuantity" = abs(l."baseQuantity")))
      WHEN 'ISSUE' THEN NEW."locationId" = l."locationId" AND NEW."signedBaseQuantity" = -abs(l."baseQuantity")
      ELSE NEW."locationId" = l."locationId" AND NEW."signedBaseQuantity" = l."baseQuantity"
    END
  ) IS TRUE THEN
    RAISE EXCEPTION 'Ledger movement must match the line quantity and location' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "StockLedgerEntry_validate_insert" BEFORE INSERT ON "StockLedgerEntry"
FOR EACH ROW EXECUTE FUNCTION stockerp_reject_ledger_mutation();

CREATE OR REPLACE FUNCTION stockerp_guard_stock_document_line() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_status "StockDocumentStatus";
BEGIN
  IF TG_OP <> 'INSERT' THEN
    SELECT status INTO parent_status FROM "StockDocument"
    WHERE id = OLD."documentId" AND "companyId" = OLD."companyId" FOR SHARE;
    IF parent_status IS DISTINCT FROM 'DRAFT' THEN
      RAISE EXCEPTION 'Posted stock document lines are immutable' USING ERRCODE = '55000';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  END IF;

  SELECT status INTO parent_status FROM "StockDocument"
  WHERE id = NEW."documentId" AND "companyId" = NEW."companyId" FOR SHARE;
  IF parent_status = 'DRAFT' THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Stock document lines require an editable parent' USING ERRCODE = '55000';
END;
$$;

ALTER TABLE "StockBalance" ADD CONSTRAINT "StockBalance_nonnegative_quantity" CHECK ("baseQuantity" >= 0);

CREATE FUNCTION stockerp_reject_audit_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Audit events are append-only' USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER "AuditEvent_append_only" BEFORE UPDATE OR DELETE OR TRUNCATE ON "AuditEvent"
FOR EACH STATEMENT EXECUTE FUNCTION stockerp_reject_audit_mutation();
CREATE TRIGGER "StockLedgerEntry_no_truncate" BEFORE TRUNCATE ON "StockLedgerEntry"
FOR EACH STATEMENT EXECUTE FUNCTION stockerp_reject_audit_mutation();

INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT r.id, p.id FROM "CompanyRole" r CROSS JOIN "Permission" p
WHERE r."isSystem" AND (
  (r.code = 'COMPANY_ADMIN' AND p.key IN (
    'financial_years.view', 'financial_years.manage', 'items.view', 'items.manage', 'taxes.view', 'taxes.manage',
    'inventory.opening.manage', 'inventory.receive', 'inventory.issue', 'inventory.transfer', 'inventory.adjust', 'inventory.reports.view'
  )) OR
  (r.code IN ('STORE_MANAGER', 'STORE_KEEPER') AND p.key IN (
    'items.view', 'financial_years.view', 'inventory.receive', 'inventory.issue', 'inventory.transfer', 'inventory.reports.view'
  )) OR
  (r.code = 'STORE_MANAGER' AND p.key = 'inventory.adjust')
)
ON CONFLICT DO NOTHING;

COMMIT;
