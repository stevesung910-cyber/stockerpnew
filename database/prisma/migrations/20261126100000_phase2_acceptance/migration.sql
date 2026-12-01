BEGIN;

ALTER TABLE "StockIdempotencyRecord" ADD COLUMN "resultSnapshot" JSONB;

CREATE UNIQUE INDEX "StockLedgerEntry_company_inverse_key"
ON "StockLedgerEntry" ("companyId", "reversalOfId") WHERE "reversalOfId" IS NOT NULL;

CREATE OR REPLACE FUNCTION stockerp_reject_ledger_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d "StockDocument"%ROWTYPE; l "StockDocumentLine"%ROWTYPE; original "StockLedgerEntry"%ROWTYPE;
  previous_quantity numeric; previous_value numeric; expected_cost numeric; expected_value numeric;
  location_quantity numeric;
  tenant text := nullif(current_setting('stockerp.company_id', true), '');
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'StockLedgerEntry is append-only' USING ERRCODE = '55000';
  END IF;
  IF tenant IS NOT NULL AND tenant <> NEW."companyId" THEN
    RAISE EXCEPTION 'Ledger company differs from transaction company' USING ERRCODE = '23514';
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
  IF NEW."signedBaseQuantity" < 0 THEN
    SELECT coalesce(sum("signedBaseQuantity"), 0) INTO location_quantity
    FROM "StockLedgerEntry" WHERE "companyId" = NEW."companyId" AND "itemId" = NEW."itemId" AND "locationId" = NEW."locationId";
    IF location_quantity < abs(NEW."signedBaseQuantity") THEN
      RAISE EXCEPTION 'Ledger movement would create negative stock at its location' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF d.type = 'REVERSAL' THEN
    SELECT * INTO original FROM "StockLedgerEntry" WHERE id = NEW."reversalOfId";
    IF d."reversalOfId" IS NULL OR original."documentId" IS DISTINCT FROM d."reversalOfId"
        OR original."companyId" IS DISTINCT FROM NEW."companyId"
        OR original."itemId" IS DISTINCT FROM NEW."itemId"
        OR original."locationId" IS DISTINCT FROM NEW."locationId"
        OR NOT EXISTS (
          SELECT 1 FROM "StockDocumentLine" source_line
          WHERE source_line.id = original."lineId" AND source_line."lineNumber" = l."lineNumber"
            AND source_line."locationId" = l."locationId"
            AND source_line."destinationLocationId" IS NOT DISTINCT FROM l."destinationLocationId"
            AND source_line."enteredUnitId" = l."enteredUnitId" AND source_line."conversionFactor" = l."conversionFactor"
            AND source_line."enteredQuantity" = -l."enteredQuantity" AND source_line."baseQuantity" = -l."baseQuantity"
            AND source_line."unitCost" = l."unitCost" AND source_line."lineValue" = l."lineValue"
        )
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
  IF d.type = 'REVERSAL' THEN RETURN NEW; END IF;

  IF NEW."signedBaseQuantity" < 0 THEN
    SELECT coalesce(sum("signedBaseQuantity"), 0), coalesce(sum("signedInventoryValue"), 0)
    INTO previous_quantity, previous_value
    FROM "StockLedgerEntry" WHERE "companyId" = NEW."companyId" AND "itemId" = NEW."itemId";
    IF previous_quantity < abs(NEW."signedBaseQuantity") THEN
      RAISE EXCEPTION 'Ledger issue exceeds available item quantity' USING ERRCODE = '23514';
    END IF;
    expected_cost := round(previous_value::numeric(70,48) / previous_quantity, 8);
    expected_value := CASE WHEN previous_quantity = abs(NEW."signedBaseQuantity")
      THEN -previous_value ELSE round(NEW."signedBaseQuantity" * expected_cost, 2) END;
  ELSIF d.type = 'TRANSFER' THEN
    SELECT * INTO original FROM "StockLedgerEntry"
      WHERE "companyId" = NEW."companyId" AND "documentId" = d.id AND "lineId" = l.id
        AND "locationId" = l."locationId" AND "signedBaseQuantity" < 0;
    expected_cost := original."unitCost";
    expected_value := -original."signedInventoryValue";
  ELSE
    expected_cost := l."unitCost";
    expected_value := round(NEW."signedBaseQuantity" * expected_cost, 2);
  END IF;
  IF expected_cost IS NULL OR NEW."unitCost" IS DISTINCT FROM expected_cost
      OR NEW."signedInventoryValue" IS DISTINCT FROM expected_value THEN
    RAISE EXCEPTION 'Ledger cost and value must match the movement valuation' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION stockerp_require_stock_document_metadata() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE tenant text := nullif(current_setting('stockerp.company_id', true), '');
BEGIN
  IF tenant IS NOT NULL AND tenant <> NEW."companyId" THEN
    RAISE EXCEPTION 'Stock document company differs from transaction company' USING ERRCODE = '23514';
  END IF;
  IF (TG_OP = 'INSERT' AND NEW.status <> 'DRAFT')
      OR (NEW.status = 'DRAFT' AND (NEW."postedAt" IS NOT NULL OR NEW."postedByUserId" IS NOT NULL))
      OR (NEW.status <> 'DRAFT' AND (NEW."postedAt" IS NULL OR nullif(btrim(NEW."postedByUserId"), '') IS NULL))
      OR (NEW.status = 'REVERSED' AND (NEW.type IN ('OPENING','REVERSAL')
          OR NEW."reversedAt" IS NULL OR nullif(btrim(NEW."reversedByUserId"), '') IS NULL))
      OR (NEW.status <> 'REVERSED' AND (NEW."reversedAt" IS NOT NULL OR NEW."reversedByUserId" IS NOT NULL))
      OR ((NEW.type = 'REVERSAL') <> (NEW."reversalOfId" IS NOT NULL)) THEN
    RAISE EXCEPTION 'Invalid stock document lifecycle metadata' USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'POSTED' AND NOT EXISTS (
    SELECT 1 FROM "FinancialYear" fy WHERE fy.id = NEW."financialYearId" AND fy."companyId" = NEW."companyId"
      AND fy.status = 'OPEN' AND NEW."effectiveDate" BETWEEN fy."startDate" AND fy."endDate" FOR SHARE
  ) THEN
    RAISE EXCEPTION 'A posted stock document requires an open financial year' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "StockDocument_metadata" BEFORE INSERT OR UPDATE ON "StockDocument"
FOR EACH ROW EXECUTE FUNCTION stockerp_require_stock_document_metadata();

CREATE FUNCTION stockerp_require_complete_stock_document() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  current_document "StockDocument"%ROWTYPE;
  source_document "StockDocument"%ROWTYPE;
  inverse_document "StockDocument"%ROWTYPE;
BEGIN
  IF NEW.status = 'DRAFT' THEN RETURN NULL; END IF;
  SELECT * INTO current_document FROM "StockDocument" WHERE id = NEW.id;
  IF NOT FOUND OR current_document.status = 'DRAFT' THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT 1 FROM "StockDocumentLine" WHERE "documentId" = current_document.id)
      OR EXISTS (
        SELECT 1 FROM "StockDocumentLine" l WHERE l."documentId" = current_document.id
        AND (SELECT count(*) FROM "StockLedgerEntry" e WHERE e."lineId" = l.id
          AND e."documentId" = current_document.id) <> CASE
            WHEN current_document.type = 'TRANSFER' THEN 2
            WHEN current_document.type = 'REVERSAL' AND l."destinationLocationId" IS NOT NULL THEN 2 ELSE 1 END
      ) THEN
    RAISE EXCEPTION 'Posted stock document requires complete ledger movements' USING ERRCODE = '23514';
  END IF;
  IF current_document.type = 'REVERSAL' THEN
    SELECT * INTO source_document FROM "StockDocument" WHERE id = current_document."reversalOfId";
    IF source_document.status IS DISTINCT FROM 'REVERSED' OR EXISTS (
      SELECT 1 FROM "StockLedgerEntry" source_entry WHERE source_entry."documentId" = source_document.id
      AND NOT EXISTS (SELECT 1 FROM "StockLedgerEntry" inverse_entry
        WHERE inverse_entry."documentId" = current_document.id AND inverse_entry."reversalOfId" = source_entry.id)
    ) THEN
      RAISE EXCEPTION 'Reversal requires a reversed original and one inverse per movement' USING ERRCODE = '23514';
    END IF;
  ELSIF current_document.status = 'REVERSED' THEN
    SELECT * INTO inverse_document FROM "StockDocument"
      WHERE "companyId" = current_document."companyId" AND "reversalOfId" = current_document.id;
    IF inverse_document.status IS DISTINCT FROM 'POSTED' OR inverse_document.type IS DISTINCT FROM 'REVERSAL' THEN
      RAISE EXCEPTION 'Reversed document requires a posted reversal' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "StockDocument_complete"
AFTER INSERT OR UPDATE ON "StockDocument" DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION stockerp_require_complete_stock_document();

COMMIT;
