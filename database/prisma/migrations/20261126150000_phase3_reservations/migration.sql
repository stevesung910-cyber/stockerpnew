BEGIN;

CREATE TABLE "StockReservation" (
  id TEXT PRIMARY KEY,
  "companyId" TEXT NOT NULL,
  "itemId" TEXT NOT NULL,
  "locationId" TEXT NOT NULL,
  "batchNumber" TEXT,
  "serialNumber" TEXT,
  quantity DECIMAL(20,6) NOT NULL CHECK (quantity > 0 AND ("serialNumber" IS NULL OR quantity = 1)),
  reference TEXT NOT NULL CHECK (btrim(reference) <> ''),
  "createdByUserId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "releasedByUserId" TEXT,
  "releasedAt" TIMESTAMP(3),
  CONSTRAINT "StockReservation_release_metadata" CHECK (("releasedAt" IS NULL) = ("releasedByUserId" IS NULL)),
  CONSTRAINT "StockReservation_itemId_companyId_fkey" FOREIGN KEY ("itemId", "companyId")
    REFERENCES "Item" ("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "StockReservation_locationId_companyId_fkey" FOREIGN KEY ("locationId", "companyId")
    REFERENCES "WarehouseLocation" ("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "StockReservation_companyId_reference_key" ON "StockReservation" ("companyId", reference);
CREATE INDEX "StockReservation_companyId_itemId_locationId_releasedAt_idx"
  ON "StockReservation" ("companyId", "itemId", "locationId", "releasedAt");

CREATE FUNCTION stockerp_tracking_quantity(tenant text, item text, location text, batch text, serial text)
RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT coalesce((
    SELECT sum(e."signedBaseQuantity")
    FROM "StockLedgerEntry" e
    JOIN "StockDocumentLine" l ON l.id = e."lineId" AND l."companyId" = tenant
    WHERE e."companyId" = tenant AND e."itemId" = item AND e."locationId" = location
      AND l."batchNumber" IS NOT DISTINCT FROM batch AND l."serialNumber" IS NOT DISTINCT FROM serial
  ),0);
$$;

CREATE FUNCTION stockerp_unreserved_quantity(tenant text, item text, location text, batch text, serial text)
RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT stockerp_tracking_quantity(tenant,item,location,batch,serial) - coalesce((
    SELECT sum(r.quantity) FROM "StockReservation" r
    WHERE r."companyId" = tenant AND r."itemId" = item AND r."locationId" = location AND r."releasedAt" IS NULL
      AND r."batchNumber" IS NOT DISTINCT FROM batch AND r."serialNumber" IS NOT DISTINCT FROM serial
  ),0);
$$;

CREATE FUNCTION stockerp_guard_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p "Item"%ROWTYPE;
  tenant text := nullif(current_setting('stockerp.company_id', true), '');
BEGIN
  IF TG_OP IN ('DELETE','TRUNCATE') THEN
    RAISE EXCEPTION 'Stock reservation history is retained' USING ERRCODE = '55000';
  END IF;
  IF tenant IS NOT NULL AND tenant <> NEW."companyId" THEN
    RAISE EXCEPTION 'Reservation company differs from transaction company' USING ERRCODE = '23514';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW."companyId", 18723));
  IF TG_OP = 'UPDATE' THEN
    IF OLD."releasedAt" IS NOT NULL OR NEW."releasedAt" IS NULL
      OR (to_jsonb(NEW) - ARRAY['releasedAt','releasedByUserId']) IS DISTINCT FROM
         (to_jsonb(OLD) - ARRAY['releasedAt','releasedByUserId']) THEN
      RAISE EXCEPTION 'A reservation can only transition from held to released' USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO p FROM "Item" WHERE "companyId" = NEW."companyId" AND id = NEW."itemId" AND active;
  IF NOT FOUND OR NEW."releasedAt" IS NOT NULL
    OR p."batchTracked" IS DISTINCT FROM (NEW."batchNumber" IS NOT NULL)
    OR p."serialTracked" IS DISTINCT FROM (NEW."serialNumber" IS NOT NULL)
    OR stockerp_unreserved_quantity(NEW."companyId", NEW."itemId", NEW."locationId", NEW."batchNumber", NEW."serialNumber") < NEW.quantity THEN
    RAISE EXCEPTION 'Reservation exceeds eligible unreserved stock' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "StockReservation_guard" BEFORE INSERT OR UPDATE OR DELETE ON "StockReservation"
FOR EACH ROW EXECUTE FUNCTION stockerp_guard_reservation();
CREATE TRIGGER "StockReservation_no_truncate" BEFORE TRUNCATE ON "StockReservation"
FOR EACH STATEMENT EXECUTE FUNCTION stockerp_guard_reservation();

CREATE FUNCTION stockerp_guard_reserved_stock() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE l "StockDocumentLine"%ROWTYPE;
BEGIN
  IF NEW."signedBaseQuantity" < 0 THEN
    SELECT * INTO l FROM "StockDocumentLine" WHERE id = NEW."lineId" AND "companyId" = NEW."companyId";
    IF EXISTS (SELECT 1 FROM "StockReservation" r
      WHERE r."companyId" = NEW."companyId" AND r."itemId" = NEW."itemId" AND r."locationId" = NEW."locationId" AND r."releasedAt" IS NULL)
      AND stockerp_unreserved_quantity(NEW."companyId", NEW."itemId", NEW."locationId", l."batchNumber", l."serialNumber") < -NEW."signedBaseQuantity" THEN
      RAISE EXCEPTION 'Movement would consume held stock' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "StockLedgerEntry_reservation_guard" BEFORE INSERT ON "StockLedgerEntry"
FOR EACH ROW EXECUTE FUNCTION stockerp_guard_reserved_stock();

CREATE OR REPLACE FUNCTION stockerp_validate_physical_count() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE counted "StockDocumentLine"%ROWTYPE; kind text; previous_quantity numeric;
BEGIN
  SELECT * INTO counted FROM "StockDocumentLine" WHERE id = NEW."lineId";
  SELECT "movementKind" INTO kind FROM "StockDocument" WHERE id = NEW."documentId";
  IF (kind IS NOT DISTINCT FROM 'PHYSICAL_COUNT') <> (counted."systemQuantity" IS NOT NULL) THEN
    RAISE EXCEPTION 'Physical count snapshots must belong to a physical count document' USING ERRCODE = '23514';
  END IF;
  IF counted."systemQuantity" IS NOT NULL THEN
    previous_quantity := stockerp_tracking_quantity(
      NEW."companyId", NEW."itemId", NEW."locationId", counted."batchNumber", counted."serialNumber"
    );
    IF counted."systemQuantity" <> previous_quantity THEN
      RAISE EXCEPTION 'Physical count snapshot differs from current ledger quantity' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

COMMIT;
