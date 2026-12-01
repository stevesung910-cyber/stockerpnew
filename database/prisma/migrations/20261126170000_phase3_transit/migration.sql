BEGIN;
ALTER TABLE "StockDocumentLine" ADD COLUMN "receiptDestinationId" TEXT;
ALTER TABLE "StockDocumentLine" ADD CONSTRAINT "StockDocumentLine_receiptDestinationId_companyId_fkey"
  FOREIGN KEY ("receiptDestinationId","companyId") REFERENCES "WarehouseLocation" (id,"companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "StockTransit" (
  "companyId" TEXT NOT NULL,
  "dispatchId" TEXT NOT NULL,
  "locationId" TEXT NOT NULL,
  "receiptId" TEXT,
  CONSTRAINT "StockTransit_pkey" PRIMARY KEY ("dispatchId","companyId"),
  CONSTRAINT "StockTransit_dispatchId_companyId_fkey" FOREIGN KEY ("dispatchId","companyId") REFERENCES "StockDocument" (id,"companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "StockTransit_receiptId_companyId_fkey" FOREIGN KEY ("receiptId","companyId") REFERENCES "StockDocument" (id,"companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "StockTransit_locationId_companyId_fkey" FOREIGN KEY ("locationId","companyId") REFERENCES "WarehouseLocation" (id,"companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CHECK ("dispatchId" IS DISTINCT FROM "receiptId")
);
CREATE UNIQUE INDEX "StockTransit_locationId_companyId_key" ON "StockTransit" ("locationId","companyId");
CREATE UNIQUE INDEX "StockTransit_receiptId_companyId_key" ON "StockTransit" ("receiptId","companyId");

CREATE FUNCTION stockerp_guard_transit_link() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW."receiptId" IS NULL AND EXISTS (
    SELECT 1 FROM "StockDocument" d JOIN "WarehouseLocation" w ON w."companyId" = d."companyId"
    WHERE d.id = NEW."dispatchId" AND d."companyId" = NEW."companyId" AND d.type = 'TRANSFER' AND d.status = 'DRAFT'
      AND w.id = NEW."locationId" AND w."stockCondition" = 'TRANSIT'
  ) THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND OLD."receiptId" IS NULL AND NEW."receiptId" IS NOT NULL
    AND (NEW."companyId", NEW."dispatchId", NEW."locationId") = (OLD."companyId", OLD."dispatchId", OLD."locationId")
    AND EXISTS (
      SELECT 1 FROM "StockDocument" a JOIN "StockDocument" b ON b."companyId" = a."companyId"
      WHERE a.id = NEW."dispatchId" AND a."companyId" = NEW."companyId" AND a.status = 'POSTED'
        AND b.id = NEW."receiptId" AND b.type = 'TRANSFER' AND b.status = 'DRAFT'
    ) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Invalid transit link lifecycle' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER "StockTransit_guard" BEFORE INSERT OR UPDATE OR DELETE ON "StockTransit"
FOR EACH ROW EXECUTE FUNCTION stockerp_guard_transit_link();

CREATE FUNCTION stockerp_validate_transit_entry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t "StockTransit"%ROWTYPE; l "StockDocumentLine"%ROWTYPE;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "WarehouseLocation" WHERE id = NEW."locationId" AND "companyId" = NEW."companyId" AND "stockCondition" = 'TRANSIT'
  ) OR NEW."entryType" = 'REVERSAL' THEN RETURN NEW; END IF;
  SELECT * INTO t FROM "StockTransit" WHERE "locationId" = NEW."locationId" AND "companyId" = NEW."companyId";
  SELECT * INTO l FROM "StockDocumentLine" WHERE id = NEW."lineId" AND "companyId" = NEW."companyId";
  IF NEW."entryType" = 'TRANSFER' AND (
    (NEW."documentId" = t."dispatchId" AND NEW."signedBaseQuantity" > 0 AND l."receiptDestinationId" IS NOT NULL)
    OR (NEW."documentId" = t."receiptId" AND NEW."signedBaseQuantity" < 0 AND EXISTS (
      SELECT 1 FROM "StockDocumentLine" dispatched WHERE dispatched."documentId" = t."dispatchId"
        AND dispatched."companyId" = t."companyId" AND dispatched."lineNumber" = l."lineNumber"
        AND dispatched."receiptDestinationId" = l."destinationLocationId" AND dispatched."itemId" = l."itemId"
        AND dispatched."baseQuantity" = l."baseQuantity"
        AND dispatched."batchNumber" IS NOT DISTINCT FROM l."batchNumber"
        AND dispatched."serialNumber" IS NOT DISTINCT FROM l."serialNumber"
    ))
  ) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Transit stock can only move through its linked dispatch and receipt' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER "StockLedgerEntry_transit_guard" BEFORE INSERT ON "StockLedgerEntry"
FOR EACH ROW EXECUTE FUNCTION stockerp_validate_transit_entry();

CREATE FUNCTION stockerp_require_transit_completion() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t "StockTransit"%ROWTYPE;
BEGIN
  SELECT * INTO t FROM "StockTransit" WHERE "companyId" = NEW."companyId" AND "dispatchId" = NEW."dispatchId";
  IF NOT EXISTS (SELECT 1 FROM "StockDocument" WHERE id = t."dispatchId" AND status = 'POSTED')
    OR EXISTS (
      SELECT 1 FROM "StockDocumentLine" l WHERE l."companyId" = t."companyId" AND l."documentId" = t."dispatchId"
        AND (l."destinationLocationId" IS DISTINCT FROM t."locationId" OR l."receiptDestinationId" IS NULL)
    ) OR (t."receiptId" IS NOT NULL AND (
      NOT EXISTS (SELECT 1 FROM "StockDocument" WHERE id = t."receiptId" AND status = 'POSTED')
      OR (SELECT count(*) FROM "StockDocumentLine" WHERE "companyId" = t."companyId" AND "documentId" = t."receiptId")
        <> (SELECT count(*) FROM "StockDocumentLine" WHERE "companyId" = t."companyId" AND "documentId" = t."dispatchId")
      OR EXISTS (
        SELECT 1 FROM "StockDocumentLine" l WHERE l."companyId" = t."companyId" AND l."documentId" = t."receiptId"
          AND l."locationId" IS DISTINCT FROM t."locationId"
      )
  )) THEN
    RAISE EXCEPTION 'Dispatch and receipt links require complete posted transfers' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "StockTransit_complete" AFTER INSERT OR UPDATE ON "StockTransit"
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION stockerp_require_transit_completion();

CREATE FUNCTION stockerp_guard_transit_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'REVERSED' AND EXISTS (
    SELECT 1 FROM "StockTransit" t JOIN "StockDocument" receipt ON receipt.id = t."receiptId" AND receipt."companyId" = t."companyId"
    WHERE t."dispatchId" = NEW.id AND t."companyId" = NEW."companyId" AND receipt.status = 'POSTED'
  ) THEN
    RAISE EXCEPTION 'Reverse the transit receipt before the dispatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "StockDocument_transit_reversal" BEFORE UPDATE OF status ON "StockDocument"
FOR EACH ROW EXECUTE FUNCTION stockerp_guard_transit_reversal();

CREATE OR REPLACE FUNCTION stockerp_reject_ledger_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d "StockDocument"%ROWTYPE; l "StockDocumentLine"%ROWTYPE; original "StockLedgerEntry"%ROWTYPE;
  previous_quantity numeric; previous_value numeric; expected_cost numeric; expected_value numeric;
  dispatch_value "StockLedgerEntry"%ROWTYPE;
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
  IF NEW."valuationMethod" IS DISTINCT FROM (
    SELECT "stockValuationMethod" FROM "Company" WHERE id = NEW."companyId"
  ) THEN
    RAISE EXCEPTION 'Ledger valuation method differs from company policy' USING ERRCODE = '23514';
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
            AND source_line."batchNumber" IS NOT DISTINCT FROM l."batchNumber"
            AND source_line."serialNumber" IS NOT DISTINCT FROM l."serialNumber"
            AND source_line."manufacturedOn" IS NOT DISTINCT FROM l."manufacturedOn"
            AND source_line."expiresOn" IS NOT DISTINCT FROM l."expiresOn"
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

  IF NEW."signedBaseQuantity" < 0 AND NEW."valuationMethod" = 'FIFO' THEN
    SELECT -sum(value) INTO expected_value
      FROM stockerp_fifo_pick(NEW."companyId", NEW."itemId", NEW."locationId", -NEW."signedBaseQuantity", l."batchNumber", l."serialNumber");
    expected_cost := round(expected_value::numeric(70,36) / NEW."signedBaseQuantity", 8);
  ELSIF NEW."signedBaseQuantity" < 0 AND d.type = 'TRANSFER' AND EXISTS (
    SELECT 1 FROM "StockTransit" WHERE "receiptId" = d.id AND "companyId" = d."companyId"
  ) THEN
    SELECT e.* INTO dispatch_value FROM "StockTransit" t
    JOIN "StockDocumentLine" dl ON dl."documentId" = t."dispatchId" AND dl."companyId" = t."companyId" AND dl."lineNumber" = l."lineNumber"
    JOIN "StockLedgerEntry" e ON e."lineId" = dl.id AND e."companyId" = t."companyId" AND e."locationId" = t."locationId"
    WHERE t."receiptId" = d.id AND t."companyId" = d."companyId";
    expected_cost := dispatch_value."unitCost";
    expected_value := -dispatch_value."signedInventoryValue";
  ELSIF NEW."signedBaseQuantity" < 0 THEN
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


COMMIT;
