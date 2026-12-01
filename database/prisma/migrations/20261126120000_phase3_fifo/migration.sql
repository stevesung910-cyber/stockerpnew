BEGIN;

CREATE TYPE "StockValuationMethod" AS ENUM ('WEIGHTED_AVERAGE', 'FIFO');
ALTER TABLE "Company" ADD COLUMN "stockValuationMethod" "StockValuationMethod" NOT NULL DEFAULT 'WEIGHTED_AVERAGE';
ALTER TABLE "StockLedgerEntry" ADD COLUMN "valuationMethod" "StockValuationMethod" NOT NULL DEFAULT 'WEIGHTED_AVERAGE';

CREATE TABLE "StockFifoAllocation" (
  "companyId" TEXT NOT NULL,
  "entryId" TEXT NOT NULL,
  "originId" TEXT NOT NULL,
  "quantity" DECIMAL(20,6) NOT NULL CHECK ("quantity" <> 0),
  "value" DECIMAL(20,2) NOT NULL CHECK ("value" = 0 OR sign("value") = sign("quantity")),
  CONSTRAINT "StockFifoAllocation_pkey" PRIMARY KEY ("companyId", "entryId", "originId"),
  CONSTRAINT "StockFifoAllocation_entryId_companyId_fkey" FOREIGN KEY ("entryId", "companyId")
    REFERENCES "StockLedgerEntry" ("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "StockFifoAllocation_originId_companyId_fkey" FOREIGN KEY ("originId", "companyId")
    REFERENCES "StockLedgerEntry" ("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "StockFifoAllocation_companyId_originId_idx" ON "StockFifoAllocation" ("companyId", "originId");

CREATE FUNCTION stockerp_guard_valuation_policy() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."stockValuationMethod" IS DISTINCT FROM OLD."stockValuationMethod" THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.id, 18723));
    IF EXISTS (
      SELECT 1 FROM "StockDocument" WHERE "companyId" = NEW.id AND status <> 'DRAFT'
    ) THEN
      RAISE EXCEPTION 'Posted stock history fixes the company valuation method' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "Company_valuation_policy" BEFORE UPDATE OF "stockValuationMethod" ON "Company"
FOR EACH ROW EXECUTE FUNCTION stockerp_guard_valuation_policy();

-- Only the ledger trigger inserts allocation events. An origin is the first receipt of a layer.
CREATE FUNCTION stockerp_guard_fifo_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' AND pg_trigger_depth() = 2 THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'FIFO allocations are append-only ledger records' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER "StockFifoAllocation_guard" BEFORE INSERT OR UPDATE OR DELETE ON "StockFifoAllocation"
FOR EACH ROW EXECUTE FUNCTION stockerp_guard_fifo_allocation();
CREATE TRIGGER "StockFifoAllocation_no_truncate" BEFORE TRUNCATE ON "StockFifoAllocation"
FOR EACH STATEMENT EXECUTE FUNCTION stockerp_guard_fifo_allocation();

CREATE FUNCTION stockerp_fifo_pick(tenant text, item text, location text, requested numeric)
RETURNS TABLE(origin text, quantity numeric, value numeric) LANGUAGE plpgsql STABLE AS $$
DECLARE layer record; remaining numeric := requested; taken numeric;
BEGIN
  IF requested <= 0 THEN
    RAISE EXCEPTION 'FIFO consumption requires a positive quantity' USING ERRCODE = '23514';
  END IF;
  FOR layer IN
    SELECT a."originId",
      sum(a."quantity") AS available, sum(a."value") AS carrying_value
    FROM "StockLedgerEntry" movement
    JOIN "StockFifoAllocation" a ON a."companyId" = movement."companyId" AND a."entryId" = movement.id
    JOIN "StockLedgerEntry" receipt ON receipt.id = a."originId" AND receipt."companyId" = tenant
    JOIN "StockDocument" document ON document.id = receipt."documentId" AND document."companyId" = tenant
    JOIN "StockDocumentLine" line ON line.id = receipt."lineId" AND line."companyId" = tenant
    WHERE movement."companyId" = tenant AND movement."itemId" = item AND movement."locationId" = location
    GROUP BY a."originId", document."postingOrder", line."lineNumber"
    HAVING sum(a."quantity") > 0
    ORDER BY document."postingOrder", line."lineNumber", a."originId"
  LOOP
    taken := least(remaining, layer.available);
    origin := layer."originId";
    quantity := taken;
    value := CASE WHEN taken = layer.available THEN layer.carrying_value
      ELSE round((layer.carrying_value * taken)::numeric(70,36) / layer.available, 2) END;
    RETURN NEXT;
    remaining := remaining - taken;
    EXIT WHEN remaining = 0;
  END LOOP;
  IF remaining <> 0 THEN
    RAISE EXCEPTION 'Insufficient FIFO stock at the source location' USING ERRCODE = '23514';
  END IF;
END;
$$;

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
      FROM stockerp_fifo_pick(NEW."companyId", NEW."itemId", NEW."locationId", -NEW."signedBaseQuantity");
    expected_cost := round(expected_value::numeric(70,36) / NEW."signedBaseQuantity", 8);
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


CREATE FUNCTION stockerp_write_fifo_allocations() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE source_entry text; allocation_quantity numeric; allocation_value numeric;
BEGIN
  IF NEW."valuationMethod" <> 'FIFO' THEN RETURN NEW; END IF;
  IF NEW."entryType" = 'REVERSAL' OR (NEW."entryType" = 'TRANSFER' AND NEW."signedBaseQuantity" > 0) THEN
    source_entry := NEW."reversalOfId";
    IF NEW."entryType" = 'TRANSFER' THEN
      SELECT id INTO source_entry FROM "StockLedgerEntry"
        WHERE "companyId" = NEW."companyId" AND "documentId" = NEW."documentId" AND "lineId" = NEW."lineId"
          AND "signedBaseQuantity" < 0;
    END IF;
    INSERT INTO "StockFifoAllocation" ("companyId", "entryId", "originId", quantity, value)
      SELECT NEW."companyId", NEW.id, "originId", -quantity, -value
      FROM "StockFifoAllocation" WHERE "companyId" = NEW."companyId" AND "entryId" = source_entry;
  ELSIF NEW."signedBaseQuantity" < 0 THEN
    INSERT INTO "StockFifoAllocation" ("companyId", "entryId", "originId", quantity, value)
      SELECT NEW."companyId", NEW.id, pick.origin, -pick.quantity, -pick.value
      FROM stockerp_fifo_pick(NEW."companyId", NEW."itemId", NEW."locationId", -NEW."signedBaseQuantity") pick;
  ELSE
    INSERT INTO "StockFifoAllocation" ("companyId", "entryId", "originId", quantity, value)
      VALUES (NEW."companyId", NEW.id, NEW.id, NEW."signedBaseQuantity", NEW."signedInventoryValue");
  END IF;

  SELECT sum(quantity), sum(value) INTO allocation_quantity, allocation_value
  FROM "StockFifoAllocation" WHERE "companyId" = NEW."companyId" AND "entryId" = NEW.id;
  IF allocation_quantity IS DISTINCT FROM NEW."signedBaseQuantity" OR allocation_value IS DISTINCT FROM NEW."signedInventoryValue" THEN
    RAISE EXCEPTION 'FIFO allocations must reconcile with the ledger movement' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "StockLedgerEntry_fifo_allocations" AFTER INSERT ON "StockLedgerEntry"
FOR EACH ROW EXECUTE FUNCTION stockerp_write_fifo_allocations();

COMMIT;
