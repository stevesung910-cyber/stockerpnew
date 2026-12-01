BEGIN;

ALTER TABLE "Item" ADD COLUMN "batchTracked" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "serialTracked" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "StockDocumentLine" ADD COLUMN "batchNumber" TEXT,
  ADD COLUMN "serialNumber" TEXT, ADD COLUMN "manufacturedOn" DATE, ADD COLUMN "expiresOn" DATE;
CREATE INDEX "StockDocumentLine_companyId_serialNumber_idx" ON "StockDocumentLine" ("companyId", "serialNumber");
CREATE INDEX "StockDocumentLine_companyId_itemId_batchNumber_idx" ON "StockDocumentLine" ("companyId", "itemId", "batchNumber");

ALTER TABLE "StockDocumentLine" ADD CONSTRAINT "StockDocumentLine_tracking_details" CHECK (
  ("batchNumber" IS NOT NULL OR ("manufacturedOn" IS NULL AND "expiresOn" IS NULL))
  AND ("manufacturedOn" IS NULL OR "expiresOn" IS NULL OR "manufacturedOn" <= "expiresOn")
  AND ("serialNumber" IS NULL OR abs("baseQuantity") = 1)
);

CREATE FUNCTION stockerp_guard_item_tracking() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW."batchTracked", NEW."serialTracked") IS DISTINCT FROM (OLD."batchTracked", OLD."serialTracked") THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW."companyId", 18723));
    IF EXISTS (SELECT 1 FROM "StockLedgerEntry" WHERE "companyId" = NEW."companyId" AND "itemId" = NEW.id) THEN
      RAISE EXCEPTION 'Posted ledger history fixes item tracking settings' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "Item_tracking_settings" BEFORE UPDATE OF "batchTracked", "serialTracked" ON "Item"
FOR EACH ROW EXECUTE FUNCTION stockerp_guard_item_tracking();

CREATE FUNCTION stockerp_tracking_error(tenant text, line_id text, location text, movement numeric)
RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE l "StockDocumentLine"%ROWTYPE; d "StockDocument"%ROWTYPE; p "Item"%ROWTYPE;
  batch record; serial record; available numeric; expiry date;
BEGIN
  SELECT * INTO l FROM "StockDocumentLine" WHERE id = line_id AND "companyId" = tenant;
  SELECT * INTO d FROM "StockDocument" WHERE id = l."documentId" AND "companyId" = tenant;
  SELECT * INTO p FROM "Item" WHERE id = l."itemId" AND "companyId" = tenant;

  IF p."batchTracked" IS DISTINCT FROM (l."batchNumber" IS NOT NULL)
    OR p."serialTracked" IS DISTINCT FROM (l."serialNumber" IS NOT NULL)
    OR (p."serialTracked" AND abs(movement) <> 1) THEN
    RETURN 'Line tracking details must match the item. Each serialized line must move one base unit.';
  END IF;

  IF p."batchTracked" THEN
    SELECT line."manufacturedOn", line."expiresOn" INTO batch
    FROM "StockDocumentLine" line
    JOIN "StockLedgerEntry" e ON e."lineId" = line.id AND e."companyId" = tenant
    JOIN "StockDocument" doc ON doc.id = e."documentId" AND doc."companyId" = tenant
    WHERE line."companyId" = tenant AND line."itemId" = l."itemId" AND line."batchNumber" = l."batchNumber"
    ORDER BY doc."postingOrder", line."lineNumber", e."signedBaseQuantity" DESC LIMIT 1;
    IF FOUND THEN
      IF (l."expiresOn" IS NOT NULL AND l."expiresOn" IS DISTINCT FROM batch."expiresOn")
        OR (l."manufacturedOn" IS NOT NULL AND l."manufacturedOn" IS DISTINCT FROM batch."manufacturedOn") THEN
        RETURN 'Batch dates differ from the original receipt.';
      END IF;
      expiry := batch."expiresOn";
    ELSE
      expiry := l."expiresOn";
    END IF;
    IF l."manufacturedOn" > d."effectiveDate" THEN RETURN 'Manufacture date follows the movement date.'; END IF;

    IF movement < 0 THEN
      SELECT coalesce(sum(e."signedBaseQuantity"), 0) INTO available
      FROM "StockLedgerEntry" e
      JOIN "StockDocumentLine" line ON line.id = e."lineId" AND line."companyId" = tenant
      WHERE e."companyId" = tenant AND e."itemId" = l."itemId" AND e."locationId" = location
        AND line."batchNumber" = l."batchNumber";
      IF available < -movement THEN RETURN 'Insufficient stock for this batch at the location.'; END IF;
      IF d.type = 'ISSUE' AND expiry < greatest(d."effectiveDate",
        (CURRENT_TIMESTAMP AT TIME ZONE (SELECT timezone FROM "Company" WHERE id = tenant))::date) THEN
        RETURN 'Expired batches cannot be issued.';
      END IF;
    END IF;
  END IF;

  IF p."serialTracked" THEN
    SELECT e."itemId", e."locationId", e."signedBaseQuantity", e."documentId", e."lineId", e."entryType", line."batchNumber" INTO serial
    FROM "StockDocumentLine" line
    JOIN "StockLedgerEntry" e ON e."lineId" = line.id AND e."companyId" = tenant
    JOIN "StockDocument" doc ON doc.id = e."documentId" AND doc."companyId" = tenant
    WHERE line."companyId" = tenant AND line."serialNumber" = l."serialNumber"
    ORDER BY doc."postingOrder" DESC, line."lineNumber" DESC, e."signedBaseQuantity" DESC LIMIT 1;
    IF movement < 0 THEN
      IF NOT FOUND OR serial."signedBaseQuantity" < 0 OR serial."locationId" <> location
        OR serial."itemId" <> l."itemId" OR serial."batchNumber" IS DISTINCT FROM l."batchNumber" THEN
        RETURN 'Serial number is unavailable for this item, batch and location.';
      END IF;
    ELSIF FOUND THEN
      IF serial."signedBaseQuantity" > 0 OR serial."itemId" <> l."itemId"
        OR serial."batchNumber" IS DISTINCT FROM l."batchNumber" OR NOT (
          d.type = 'REVERSAL'
          OR (d.type = 'TRANSFER' AND serial."documentId" = d.id AND serial."lineId" = l.id)
          OR (d.type = 'RECEIPT' AND serial."entryType" = 'ISSUE' AND coalesce(d."movementKind", '') IN ('CUSTOMER_RETURN', 'JOB_WORK_RETURN'))
        ) THEN
        RETURN 'Serial number already belongs to posted stock history. Previously issued serials require a return.';
      END IF;
    ELSIF d.type IN ('TRANSFER', 'REVERSAL') THEN
      RETURN 'Serial movement requires existing history.';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION stockerp_validate_tracking() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE rejection text;
BEGIN
  rejection := stockerp_tracking_error(NEW."companyId", NEW."lineId", NEW."locationId", NEW."signedBaseQuantity");
  IF rejection IS NOT NULL THEN RAISE EXCEPTION '%', rejection USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "StockLedgerEntry_tracking" BEFORE INSERT ON "StockLedgerEntry"
FOR EACH ROW EXECUTE FUNCTION stockerp_validate_tracking();

CREATE FUNCTION stockerp_fifo_pick(tenant text, item text, location text, requested numeric, batch text, serial text)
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
      AND line."batchNumber" IS NOT DISTINCT FROM batch AND line."serialNumber" IS NOT DISTINCT FROM serial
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


CREATE OR REPLACE FUNCTION stockerp_write_fifo_allocations() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE source_entry text; l "StockDocumentLine"%ROWTYPE; allocation_quantity numeric; allocation_value numeric;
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
    SELECT * INTO l FROM "StockDocumentLine" WHERE id = NEW."lineId";
    INSERT INTO "StockFifoAllocation" ("companyId", "entryId", "originId", quantity, value)
      SELECT NEW."companyId", NEW.id, pick.origin, -pick.quantity, -pick.value
      FROM stockerp_fifo_pick(NEW."companyId", NEW."itemId", NEW."locationId", -NEW."signedBaseQuantity", l."batchNumber", l."serialNumber") pick;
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

DROP FUNCTION stockerp_fifo_pick(text, text, text, numeric);

COMMIT;
