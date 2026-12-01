BEGIN;

ALTER TABLE "StockDocument"
  ADD COLUMN "movementKind" TEXT,
  ADD COLUMN "referenceType" TEXT,
  ADD COLUMN "referenceId" TEXT,
  ADD COLUMN "referenceNumber" TEXT,
  ADD COLUMN remarks TEXT;
ALTER TABLE "StockDocument" ADD CONSTRAINT "StockDocument_reference_pair"
  CHECK (("referenceType" IS NULL) = ("referenceId" IS NULL));
ALTER TABLE "StockDocument" ADD CONSTRAINT "StockDocument_movement_kind"
  CHECK ("movementKind" IS NULL OR (type = 'OPENING' AND "movementKind" IN ('INITIAL_OPENING'))
  OR (type = 'RECEIPT' AND "movementKind" IN ('MATERIAL_INWARD', 'PURCHASE_RECEIPT', 'CUSTOMER_RETURN', 'JOB_WORK_RETURN', 'PRODUCTION_RECEIPT', 'OTHER_INWARD'))
  OR (type = 'ISSUE' AND "movementKind" IN ('MATERIAL_ISSUE', 'INTERNAL_CONSUMPTION', 'AUTHORIZED_ISSUE', 'JOB_WORK_DISPATCH', 'SALES_DELIVERY', 'PURCHASE_RETURN', 'OTHER_OUTWARD'))
  OR (type = 'TRANSFER' AND "movementKind" IN ('IMMEDIATE_TRANSFER'))
  OR (type = 'ADJUSTMENT' AND "movementKind" IN ('PHYSICAL_COUNT', 'POSITIVE_ADJUSTMENT', 'NEGATIVE_ADJUSTMENT', 'DAMAGED', 'REJECTED', 'EXPIRED', 'WRITE_OFF', 'OTHER_ADJUSTMENT')));
CREATE INDEX "StockDocument_source_reference_idx" ON "StockDocument" ("companyId", "referenceType", "referenceId");

ALTER TABLE "StockDocumentLine"
  ADD COLUMN "systemQuantity" DECIMAL(20,6),
  ADD COLUMN "physicalQuantity" DECIMAL(20,6);
ALTER TABLE "StockDocumentLine" ADD CONSTRAINT "StockDocumentLine_physical_count"
  CHECK (("systemQuantity" IS NULL AND "physicalQuantity" IS NULL) OR
    ("systemQuantity" IS NOT NULL AND "physicalQuantity" IS NOT NULL AND
    "systemQuantity" >= 0 AND "physicalQuantity" >= 0 AND "conversionFactor" = 1 AND
    "baseQuantity" = "physicalQuantity" - "systemQuantity"));

CREATE OR REPLACE FUNCTION stockerp_guard_stock_document() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD."status"<>'DRAFT' THEN RAISE EXCEPTION 'Posted stock documents cannot be deleted' USING ERRCODE='55000'; END IF;
    RETURN OLD;
  END IF;
  IF OLD."status"='REVERSED' THEN RAISE EXCEPTION 'Reversed stock documents are immutable' USING ERRCODE='55000'; END IF;
  IF OLD."status"='DRAFT' AND NEW."status" NOT IN ('DRAFT','POSTED') THEN RAISE EXCEPTION 'Invalid stock document lifecycle transition' USING ERRCODE='55000'; END IF;
  IF OLD."status"='POSTED' THEN
    IF NEW."status"<>'REVERSED' OR (NEW."id",NEW."companyId",NEW."financialYearId",NEW."openingBatchId",NEW."type",NEW."documentNumber",NEW."effectiveDate",NEW."reason",NEW."movementKind",NEW."referenceType",NEW."referenceId",NEW."referenceNumber",NEW.remarks,NEW."reversalOfId",NEW."createdByUserId",NEW."postedByUserId",NEW."postedAt",NEW."createdAt") IS DISTINCT FROM (OLD."id",OLD."companyId",OLD."financialYearId",OLD."openingBatchId",OLD."type",OLD."documentNumber",OLD."effectiveDate",OLD."reason",OLD."movementKind",OLD."referenceType",OLD."referenceId",OLD."referenceNumber",OLD.remarks,OLD."reversalOfId",OLD."createdByUserId",OLD."postedByUserId",OLD."postedAt",OLD."createdAt") OR NEW."reversedAt" IS NULL OR NEW."reversedByUserId" IS NULL THEN
      RAISE EXCEPTION 'Posted stock documents are immutable except for their single reversal transition' USING ERRCODE='55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION stockerp_validate_physical_count() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE counted "StockDocumentLine"%ROWTYPE; kind text; previous_quantity numeric;
BEGIN
  SELECT * INTO counted FROM "StockDocumentLine" WHERE id = NEW."lineId";
  SELECT "movementKind" INTO kind FROM "StockDocument" WHERE id = NEW."documentId";
  IF (kind IS NOT DISTINCT FROM 'PHYSICAL_COUNT') <> (counted."systemQuantity" IS NOT NULL) THEN
    RAISE EXCEPTION 'Physical count snapshots must belong to a physical count document' USING ERRCODE = '23514';
  END IF;
  IF counted."systemQuantity" IS NOT NULL THEN
    SELECT coalesce(sum("signedBaseQuantity"), 0) INTO previous_quantity
    FROM "StockLedgerEntry"
    WHERE "companyId" = NEW."companyId" AND "itemId" = NEW."itemId" AND "locationId" = NEW."locationId";
    IF counted."systemQuantity" <> previous_quantity THEN
      RAISE EXCEPTION 'Physical count snapshot differs from current ledger quantity' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "StockLedgerEntry_physical_count" BEFORE INSERT ON "StockLedgerEntry"
FOR EACH ROW EXECUTE FUNCTION stockerp_validate_physical_count();

COMMIT;
