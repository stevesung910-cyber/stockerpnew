BEGIN;
CREATE TYPE "StockCondition" AS ENUM ('AVAILABLE', 'DAMAGED', 'REJECTED', 'TRANSIT');
ALTER TABLE "WarehouseLocation" ADD COLUMN "stockCondition" "StockCondition" NOT NULL DEFAULT 'AVAILABLE';
ALTER TABLE "WarehouseLocation" ADD CONSTRAINT "WarehouseLocation_stock_condition_storage"
  CHECK ("stockCondition" = 'AVAILABLE' OR type IN ('WAREHOUSE','BIN'));

CREATE FUNCTION stockerp_guard_stock_condition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."stockCondition" IS DISTINCT FROM OLD."stockCondition" AND EXISTS (
    SELECT 1 FROM "StockLedgerEntry" WHERE "companyId" = OLD."companyId" AND "locationId" = OLD.id
  ) THEN
    RAISE EXCEPTION 'Posted history fixes the storage condition' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "WarehouseLocation_condition_guard" BEFORE UPDATE OF "stockCondition" ON "WarehouseLocation"
FOR EACH ROW EXECUTE FUNCTION stockerp_guard_stock_condition();

CREATE FUNCTION stockerp_reject_condition_issue() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."entryType" = 'ISSUE' AND EXISTS (
    SELECT 1 FROM "WarehouseLocation" w WHERE w."companyId" = NEW."companyId" AND w.id = NEW."locationId"
      AND w."stockCondition" <> 'AVAILABLE'
  ) AND NOT EXISTS (
    SELECT 1 FROM "StockDocument" d JOIN "WarehouseLocation" w ON w.id = NEW."locationId" AND w."companyId" = d."companyId"
    WHERE d.id = NEW."documentId" AND d."movementKind" = 'PURCHASE_RETURN' AND w."stockCondition" IN ('DAMAGED','REJECTED')
  ) THEN
    RAISE EXCEPTION 'Stock condition prevents ordinary issue' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "StockLedgerEntry_condition_guard" BEFORE INSERT ON "StockLedgerEntry"
FOR EACH ROW EXECUTE FUNCTION stockerp_reject_condition_issue();

CREATE FUNCTION stockerp_reject_condition_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "WarehouseLocation" WHERE "companyId" = NEW."companyId" AND id = NEW."locationId" AND "stockCondition" = 'AVAILABLE'
  ) THEN
    RAISE EXCEPTION 'Stock condition prevents reservation' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "StockReservation_condition_guard" BEFORE INSERT ON "StockReservation"
FOR EACH ROW EXECUTE FUNCTION stockerp_reject_condition_reservation();

-- Replacement checks widen only the set of legal count rows. Existing data stays intact.
ALTER TABLE "StockDocumentLine" DROP CONSTRAINT "StockDocumentLine_line_nonzero_qty_check",
  ADD CONSTRAINT "StockDocumentLine_line_nonzero_qty_check" CHECK (
    "baseQuantity" <> 0 OR ("physicalQuantity" IS NOT NULL AND "systemQuantity" IS NOT NULL AND "physicalQuantity" = "systemQuantity")
  );
ALTER TABLE "StockDocumentLine" DROP CONSTRAINT "StockDocumentLine_tracking_details",
  ADD CONSTRAINT "StockDocumentLine_tracking_details" CHECK (
    ("batchNumber" IS NOT NULL OR ("manufacturedOn" IS NULL AND "expiresOn" IS NULL))
    AND ("manufacturedOn" IS NULL OR "expiresOn" IS NULL OR "manufacturedOn" <= "expiresOn")
    AND ("serialNumber" IS NULL OR abs("baseQuantity") = 1 OR ("baseQuantity" = 0 AND "physicalQuantity" IS NOT NULL))
  );

CREATE FUNCTION stockerp_validate_count_post() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE l "StockDocumentLine"%ROWTYPE;
BEGIN
  IF OLD.status = 'DRAFT' AND NEW.status = 'POSTED' AND NEW."movementKind" = 'PHYSICAL_COUNT' THEN
    FOR l IN SELECT * FROM "StockDocumentLine" WHERE "documentId" = NEW.id AND "companyId" = NEW."companyId" LOOP
      IF l."systemQuantity" IS DISTINCT FROM stockerp_tracking_quantity(
        l."companyId", l."itemId", l."locationId", l."batchNumber", l."serialNumber"
      ) THEN RAISE EXCEPTION 'Physical count is missing its snapshot or is stale' USING ERRCODE = '23514'; END IF;
    END LOOP;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "StockDocument_count_snapshot" BEFORE UPDATE OF status ON "StockDocument"
FOR EACH ROW EXECUTE FUNCTION stockerp_validate_count_post();

CREATE OR REPLACE FUNCTION stockerp_require_complete_stock_document() RETURNS trigger LANGUAGE plpgsql AS $$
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
            WHEN current_document."movementKind" = 'PHYSICAL_COUNT' AND l."baseQuantity" = 0
              AND l."physicalQuantity" = l."systemQuantity" THEN 0
            WHEN current_document.type = 'TRANSFER'  THEN 2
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
COMMIT;
